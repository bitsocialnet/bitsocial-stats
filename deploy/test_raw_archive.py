import io
import json
import os
import subprocess
import tarfile
import tempfile
import unittest
from contextlib import redirect_stderr
from datetime import datetime, timezone
from pathlib import Path

from raw_archive import HOUR, run_raw


NOON = int(datetime(2026, 12, 12, 12, tzinfo=timezone.utc).timestamp())
HOUR_KEY = "raw/v1/monitor/2026/12/12/11.tar.zst"


def unpack(payload):
    data = subprocess.check_output(["zstd", "-dq", "-c"], input=payload)
    with tarfile.open(fileobj=io.BytesIO(data)) as archive:
        return {f.name: archive.extractfile(f).read() for f in archive}


class RawHistoryTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.history = self.root / "live-history"
        self.prom = self.root / "live-prom"
        self.backup = self.root / "bootstrap"
        for folder in [self.history, self.prom, self.backup / "monitor", self.backup / "prometheus"]:
            folder.mkdir(parents=True)
        self.files = {}
        self.sample("12:04")
        self.block(self.prom, 1, -20, -2)

    def sample(self, time, folder=None):
        path = (folder or self.history) / f"2026-12-12T{time}:00.000Z"
        path.write_text(json.dumps({"time": time}))
        return path

    def block(self, folder, number, start, end):
        block = folder / f"{number:026d}"
        (block / "chunks").mkdir(parents=True)
        (block / "chunks/000001").write_bytes(b"samples")
        (block / "index").write_bytes(b"index")
        (block / "tombstones").write_bytes(b"tombstones")
        (block / "meta.json").write_text(json.dumps({
            "ulid": block.name,
            "minTime": (NOON + start * HOUR) * 1000 + 13381,
            "maxTime": (NOON + end * HOUR) * 1000,
        }))
        return block

    def upload(self, key, path):
        self.assertNotIn(key, self.files)
        self.files[key] = path.read_bytes()

    def archive(self, now=NOON + 300, upload=None):
        return run_raw(self.root, upload or self.upload, now,
                       monitor_dir=self.history, prometheus_dir=self.prom)

    def test_closed_hours_and_compacted_blocks(self):
        first = self.sample("11:57", self.backup / "monitor")
        second = self.sample("11:58")
        os.link(second, self.backup / "monitor" / second.name)
        self.sample("11:59")
        # An old bootstrap fragment already included in the 18h block,
        # and one recent 2h block still awaiting its parent.
        self.block(self.backup / "prometheus", 3, -38, -32)
        self.block(self.prom, 4, -38, -20)
        self.block(self.prom, 5, -2, 0)
        self.assertEqual(self.archive(), {"monitor": 1, "prometheus": 2, "gaps": 0})
        self.assertEqual(unpack(self.files[HOUR_KEY]), {
            f"2026-12-12T11:{m}:00.000Z": json.dumps({"time": f"11:{m}"}).encode()
            for m in (57, 58, 59)
        })
        self.assertTrue(first.exists() and second.exists())
        for number, day in [(1, 11), (4, 10)]:
            name = f"{number:026d}"
            files = unpack(self.files[f"raw/v1/prometheus/2026/12/{day}/{name}.tar.zst"])
            self.assertEqual(files[f"{name}/chunks/000001"], b"samples")
            self.assertEqual(files[f"{name}/tombstones"], b"tombstones")
            self.assertEqual(files[f"{name}/index"], b"index")
            self.assertEqual(json.loads(files[f"{name}/meta.json"])["ulid"], name)
        self.assertEqual(self.archive(), {"monitor": 0, "prometheus": 0, "gaps": 0})

    def test_old_partial_and_missing_hour_are_detected_on_catchup(self):
        self.sample("09:59")
        self.sample("11:00")
        self.block(self.backup / "prometheus", 3, -26, -24)
        errors = io.StringIO()
        with redirect_stderr(errors):
            self.assertEqual(self.archive(), {"monitor": 2, "prometheus": 2, "gaps": 2})
        self.assertIn("Raw monitor gap", errors.getvalue())
        self.assertIn("Raw prometheus gap", errors.getvalue())

    def test_failed_readback_is_retried_without_reuploading_verified_objects(self):
        self.sample("11:59")
        pending = {}

        def fail(key, path):
            if key == HOUR_KEY:
                return self.upload(key, path)
            pending[key] = path.read_bytes()
            raise IOError("failed checksum")

        with self.assertRaisesRegex(IOError, "failed checksum"):
            self.archive(upload=fail)
        self.assertFalse((self.root / ".raw-current.tar.zst").exists())
        self.assertEqual(self.archive(), {"monitor": 0, "prometheus": 1, "gaps": 0})
        self.assertEqual(pending, {k: v for k, v in self.files.items() if k != HOUR_KEY})

    def test_grace_period_and_missing_live_source(self):
        self.sample("11:59")
        self.assertEqual(self.archive(now=NOON + 30)["monitor"], 0)
        self.assertEqual(self.archive()["monitor"], 1)
        for block in self.prom.iterdir():
            block.rename(self.backup / "prometheus" / block.name)
        self.prom.rmdir()
        with self.assertRaisesRegex(RuntimeError, "Missing or stale"):
            self.archive()

    def test_interrupted_empty_minute_does_not_block_raw_streams(self):
        empty = self.sample("11:57")
        empty.write_bytes(b"")
        self.sample("11:58")
        errors = io.StringIO()
        with redirect_stderr(errors):
            result = self.archive()
        self.assertEqual(result["prometheus"], 1)
        self.assertEqual(result["monitor"], 1)
        self.assertIn("empty monitor", errors.getvalue())
        self.assertEqual(unpack(self.files[HOUR_KEY])[empty.name], b"")

    def test_does_not_follow_history_symlinks(self):
        (self.history / "2026-12-12T11:59:00.000Z").symlink_to(self.sample("11:58"))
        with self.assertRaises(OSError):
            self.archive()
        self.assertFalse(self.files)


if __name__ == "__main__":
    unittest.main()
