import gzip
import json
import sqlite3
import time
import tempfile
import unittest
from unittest.mock import patch
import archive
from pathlib import Path
from types import SimpleNamespace

from archive import Bucket, check_retention, sync_charts
from chart_archive import DAY, HOUR, backfill, capture
from collect_history import first_hour


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.charts = self.root / "history"

    def test_older_files_supply_counts_but_never_invent_uptime_or_fill_long_gaps(self):
        sample = {"communityStats": {"allPostCount": 3, "allReplyCount": 4,
                                     "dayPostCount": 0, "weekActiveUserCount": 1}}
        doc = {"network": {}, "clients": {"5chan": sample},
               "communities": {"a.bso": dict(sample, clientId="5chan")}}
        (self.root / "2026-11-11T00:59:50.000Z").write_text(json.dumps(doc))
        rows = list(backfill([self.root], 1794600000))
        self.assertEqual(len(set(t for t, _, _ in rows)), 1)
        values = {k: v for _, k, v in rows}
        self.assertEqual(values["overview/5chan/totalPosts"], 7)
        self.assertEqual(values["community/5chan/a.bso/posts"], 0)
        self.assertNotIn("overview/5chan/postsLastDay", values)
        self.assertNotIn("community/5chan/a.bso/online", values)

    def test_self_host_keeps_first_hour_across_restarts(self):
        self.assertEqual(first_hour(self.root, DAY + 17), DAY)
        self.assertEqual(first_hour(self.root, DAY * 2), DAY)

    def test_keep_closed_hours_only_and_refuse_stale(self):
        def api(route, interval):
            self.assertEqual(interval, "7d")
            return dict(services=[], routers=[], nameResolvers=[], gateways=[], pubsubProviders=[],
                        clients=[], peers={"series": {"pubsub": [0, 5, 12345]}},
                        range={"start": DAY, "end": DAY + 2 * HOUR, "step": HOUR})
        newest = capture(self.root, DAY + 2 * HOUR, charts=self.charts, api=api)
        self.assertEqual(newest, DAY + HOUR)
        day = json.loads(gzip.decompress((self.charts / f"{DAY}.json.gz").read_bytes()))
        self.assertEqual(day["peers/pubsub"][:3], [0, 5, None])
        def live(route, interval):
            snapshot = api(route, interval)
            snapshot["peers"]["series"]["pubsub"] = [99, 12, 33]
            return snapshot
        capture(self.root, DAY + 2 * HOUR, charts=self.charts, api=live, since=DAY + HOUR)
        day = json.loads(gzip.decompress((self.charts / f"{DAY}.json.gz").read_bytes()))
        self.assertEqual(day["peers/pubsub"][:3], [0, 12, None])
        with self.assertRaises(RuntimeError):
            capture(self.root, DAY * 2, charts=self.charts, api=api)

    def test_bootstrap_retains_two_hour_weights_only_outside_hourly_coverage(self):
        def api(route, interval):
            coarse = interval == "14d"
            return dict(services=[dict(id="test", history=[0, 0, 0] if coarse else [1, 1, 1])],
                        routers=[], nameResolvers=[], gateways=[], pubsubProviders=[],
                        clients=[], peers={"series": {}},
                        range={"start": DAY if coarse else DAY + 2 * HOUR,
                               "end": DAY + 4 * HOUR, "step": 2 * HOUR if coarse else HOUR})
        capture(self.root, DAY + 4 * HOUR, charts=self.charts, api=api,
                monitor=self.root, bootstrap=True)
        day = json.loads(gzip.decompress((self.charts / f"{DAY}.json.gz").read_bytes()))
        self.assertEqual(day["status/services/test"][:4], [0, None, 1, 1])
        self.assertEqual(day["hours/status/services/test"][:4], [2, None, None, None])

    def test_pruning_requires_fresh_remote_success_and_verified_hours(self):
        self.charts.mkdir()
        now = int(time.time()) + 8 * DAY
        (self.root / "r2-ok").write_text(str(now))
        (self.charts / "2026-11-11T00:59:50.000Z").touch()
        db = sqlite3.connect(self.root / "raw-receipts.sqlite3")
        db.execute("CREATE TABLE verified (key TEXT, stream TEXT)")
        with self.assertRaisesRegex(RuntimeError, "no receipt"):
            check_retention(self.root, self.charts, now, 6)
        db.execute("INSERT INTO verified VALUES ('raw/v1/monitor/2026/11/11/00.tar.zst','monitor')")
        db.commit()
        db.close()
        check_retention(self.root, self.charts, now, 6)
        with self.assertRaisesRegex(RuntimeError, "stale"):
            check_retention(self.root, self.charts, now + 4 * HOUR, 6)

    def test_raw_upload_continues_when_dashboard_is_down(self):
        with patch.object(archive, "ROOT", self.root), patch.object(archive, "Bucket"), \
                patch.object(archive, "capture", side_effect=OSError("dashboard down")), \
                patch.object(archive, "run_raw", return_value={}) as raw, \
                patch("sys.argv", ["archive.py"]), patch("os.umask"):
            with self.assertRaisesRegex(OSError, "dashboard down"):
                archive.main()
            raw.assert_called_once()
            self.assertTrue((self.root / "r2-ok").exists())
            self.assertFalse((self.root / "charts-ok").exists())

    def test_upload_retry_and_verified_restore(self):
        self.charts.mkdir()
        target = self.charts / "86400.json.gz"
        target.write_bytes(gzip.compress(b'{}'))
        def fail(*_):
            raise OSError("offline")
        with self.assertRaises(OSError):
            sync_charts(self.root, self.charts, fail, 90000)
        uploaded = {}
        def upload(key, path):
            uploaded[key] = path.read_bytes()
        self.assertEqual(sync_charts(self.root, self.charts, upload, 90001), 1)
        self.assertEqual(sync_charts(self.root, self.charts, upload, 90002), 0)
        target.write_bytes(gzip.compress(b'{"sample":[]}'))
        self.assertEqual(sync_charts(self.root, self.charts, upload, 90003), 1)
        bucket = Bucket.__new__(Bucket)
        bucket.name = "test"
        bucket.client = SimpleNamespace(get_paginator=lambda _: SimpleNamespace(
            paginate=lambda **_: [{"Contents": [{"Key": k} for k in uploaded]}]))
        import io
        bucket.read = lambda key: io.BytesIO(uploaded[key])
        out = self.root / "restored"
        self.assertEqual(bucket.restore(out), 1)
        self.assertEqual((out / target.name).read_bytes(), target.read_bytes())
        uploaded[max(uploaded)] = b"bad"
        with self.assertRaises(ValueError):
            bucket.restore(out)


if __name__ == "__main__":
    unittest.main()
