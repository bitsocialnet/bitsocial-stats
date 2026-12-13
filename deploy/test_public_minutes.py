import gzip
import hashlib
import io
import json
import sqlite3
import subprocess
import tarfile
import tempfile
import unittest
from contextlib import closing, redirect_stderr
from datetime import datetime, timezone
from pathlib import Path

from public_minutes import DAY, HOUR, export_minutes


DAY_START = int(datetime(2026, 12, 12, tzinfo=timezone.utc).timestamp())
PEERS = "peers/pubsub"
POSTS = "community/5chan/public.bso/posts"


def snapshot(peers, posts=None):
    return json.dumps({
        "network": {"pubsubPeerCount": peers, "private": "do not export"},
        "clients": {"private": {"communityStats": {"allPostCount": 777}}},
        "communities": {
            "public.bso": {"clientId": "5chan", "communityStats": {"dayPostCount": posts}},
            "private.bso": {"clientId": "5chan", "communityStats": {"dayPostCount": 888}},
        },
        "diagnostics": {"url": "http://private", "key": "secret"},
    }).encode()


class MinuteExportTest(unittest.TestCase):
    name = "test"

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.client = self
        self.requests, self.objects = [], {}
        with closing(self.connect()) as db:
            db.execute("CREATE TABLE verified (key TEXT PRIMARY KEY, stream TEXT, start INTEGER)")
            db.execute("INSERT INTO verified VALUES ('unrelated', 'prometheus', 0)")
            db.commit()

    def connect(self):
        return sqlite3.connect(self.root / "raw-receipts.sqlite3")

    def add_hour(self, hour, members):
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w") as archive:
            for name, data in members:
                entry = tarfile.TarInfo(name)
                if data is None:
                    entry.type = tarfile.SYMTYPE
                    entry.linkname = "elsewhere"
                    data = b""
                entry.size = len(data)
                archive.addfile(entry, io.BytesIO(data))
        payload = subprocess.check_output(["zstd", "-q", "-c"], input=buf.getvalue())
        key = f"raw/v1/monitor/2026/12/12/{hour:02}.tar.zst"
        self.objects[key] = (payload, hashlib.sha256(payload).hexdigest())
        with closing(self.connect()) as db:
            db.execute("INSERT INTO verified VALUES (?, 'monitor', ?)",
                       (key, DAY_START + hour * HOUR + 60))
            db.commit()
        return key

    def get_object(self, *, Bucket, Key):
        self.assertEqual(Bucket, self.name)
        self.requests.append(Key)
        payload, sha = self.objects[Key]
        return {"Body": io.BytesIO(payload), "Metadata": {"sha256": sha}}

    def export(self, allowed=(PEERS, POSTS)):
        result = export_minutes(self.root, self, DAY_START, set(allowed))
        self.assertEqual(list(result), [DAY_START])
        return json.loads(gzip.decompress(result[DAY_START].read_bytes()))

    def test_public_metrics_only_with_exact_times_and_nulls(self):
        self.add_hour(12, [("2026-12-12T12:01:00.909Z", snapshot("secret", 5))])
        self.add_hour(10, [
            ("2026-12-12T10:01:00.000Z", snapshot(0)),
            ("2026-12-12T10:02:00.124Z", snapshot(12, True)),
            ("2026-12-12T10:03:00.001Z", snapshot(float("nan"), 3)),
        ])
        self.assertEqual(export_minutes(self.root, self, DAY_START - DAY, {PEERS}), {})
        self.assertEqual(self.requests, [])
        start = (DAY_START + 10 * HOUR) * 1000
        self.assertEqual(self.export(), {
            "timestamps": [start + 60000, start + 120124, start + 180001, start + 7260909],
            "series": {PEERS: [0, 12, None, None], POSTS: [None, None, 3, 5]},
        })
        self.assertEqual(len(self.requests), 2)

    def test_resume_and_rebuild_on_late_hour_corruption_or_reduced_allowlist(self):
        self.add_hour(1, [("2026-12-12T01:01:00.000Z", snapshot(1, 3))])
        first = self.export()
        self.assertEqual(self.export(), first)
        self.assertEqual(len(self.requests), 1)
        path = self.root / "public-minutes" / f"{DAY_START}.json.gz"
        path.write_bytes(b"torn")
        self.assertEqual(self.export(), first)
        self.assertEqual(len(self.requests), 2)
        self.add_hour(2, [("2026-12-12T02:01:00.000Z", snapshot(2, 4))])
        self.assertEqual(self.export()["series"], {PEERS: [1, 2], POSTS: [3, 4]})
        self.assertEqual(self.export([PEERS])["series"], {PEERS: [1, 2]})

    def test_verified_empty_day_is_a_gap_and_late_samples_reopen_it(self):
        self.add_hour(1, [("2026-12-12T01:01:00.000Z", b"")])
        with redirect_stderr(io.StringIO()):
            for _ in range(2):
                self.assertEqual(export_minutes(self.root, self, DAY_START, {PEERS}), {DAY_START: None})
            self.assertEqual(len(self.requests), 1)
            self.add_hour(2, [("2026-12-12T02:02:00.000Z", snapshot(2))])
            self.assertEqual(self.export([PEERS])["series"], {PEERS: [2]})

    def test_torn_monitor_samples_are_omitted(self):
        self.add_hour(1, [
            ("2026-12-12T01:01:00.000Z", b""),
            ("2026-12-12T01:02:00.000Z", b'{"secret":'),
            ("2026-12-12T01:03:00.000Z", snapshot(4)),
        ])
        errors = io.StringIO()
        with redirect_stderr(errors):
            self.assertEqual(self.export()["series"], {PEERS: [4]})
        self.assertNotIn("secret", errors.getvalue())

    def test_mismatched_digest_rejected_before_decoding(self):
        key = self.add_hour(1, [("2026-12-12T01:01:00.000Z", snapshot(1))])
        self.objects[key] = (b"not an archive", self.objects[key][1])
        with self.assertRaisesRegex(ValueError, "checksum mismatch"):
            self.export()
        self.assertFalse(list((self.root / "public-minutes").iterdir()))

    def test_wrong_hour_rejected(self):
        self.add_hour(2, [("2026-12-12T01:01:00.000Z", snapshot(4))])
        with self.assertRaisesRegex(ValueError, "Invalid monitor member"):
            self.export()

    def test_links_rejected(self):
        self.add_hour(2, [("2026-12-12T02:01:00.000Z", None)])
        with self.assertRaisesRegex(ValueError, "Invalid monitor member"):
            self.export()


if __name__ == "__main__":
    unittest.main()
