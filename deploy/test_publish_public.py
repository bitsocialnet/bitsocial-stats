import gzip
import hashlib
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from zipfile import ZipFile

from archive_format import DAY, encode, public_keys
from import_history import download
from publish_public import build_zip, prepare, publish, recover_months
from restore_public import restore

JAN = 1767225600


class Store:
    name = "bitsocial-stats"
    class exceptions:
        NoSuchKey = KeyError

    def __init__(self):
        self.objects = {}
        self.corrupt = False

    def upload(self, key, path):
        assert key.startswith("public/v1/months/")
        assert key not in self.objects
        self.objects[key] = path.read_bytes()

    def put_object(self, Bucket, Key, Body, **kwargs):
        assert Key.startswith("public/v1/slots/")
        self.objects[Key] = Body.read()

    def generate_presigned_url(self, operation, Params, ExpiresIn):
        assert operation == "get_object"
        return Params["Key"]

    def read(self, key):
        return io.BytesIO(b"bad" if self.corrupt else self.objects[key])

    def get_object(self, Bucket, Key):
        return {"Body": self.read(Key), "Metadata": {"sha256": hashlib.sha256(self.objects[Key]).hexdigest()}}


class PublishTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.catalog = self.root / "catalog"
        self.key = "client/5chan/posts"
        self.charts, self.minutes = {}, {}
        for day in [JAN - DAY, JAN]:
            path = self.root / f"{day}.gz"
            path.write_bytes(gzip.compress(encode({self.key: [3] * 24, "private/metric": [42] * 24})))
            self.charts[day] = path
            minute = self.root / f"{day}.minutes.gz"
            minute.write_bytes(gzip.compress(encode({
                "timestamps": [day * 1000 + 123], "series": {self.key: [2]}})))
            self.minutes[day] = minute
        self.files = prepare(self.root, JAN, self.charts, self.minutes, {self.key})
        self.store = Store()

    def test_complete_months_and_anonymous_import(self):
        publish(self.files, self.store, self.store, self.catalog, JAN + DAY)
        index = json.loads(self.catalog.read_bytes())
        self.assertEqual([item["id"] for item in index["files"]], ["all", "2026-01", "2025-12"])
        self.assertEqual([item["closed"] for item in index["files"]], [False, False, True])
        with ZipFile(self.files[0][0]) as z:
            self.assertEqual(set(z.namelist()), {"manifest.json", "README.txt"} |
                             {f"{kind}/{day}.json.gz" for day in self.charts for kind in ["minutes", "history"]})
            for k in z.namelist():
                if k.endswith(".gz"):
                    self.assertNotIn(b"private", gzip.decompress(z.read(k)))

        def fetch(path):
            if path == "/api/v1/archives":
                return io.BytesIO(encode(index))
            return self.store.read(index["signed"][Path(path).stem])

        with patch("import_history.fetch", fetch):
            self.assertEqual(restore(download(self.root, ["all"]), self.root / "copy"), 2)
            self.assertEqual(restore(download(self.root, ["2025-12", "2026-01"]), self.root / "copy"), 2)
            self.store.corrupt = True
            with self.assertRaises(ValueError):
                download(self.root, ["all"])

    def test_recover_lost_cache_from_exact_r2_bytes(self):
        cache = self.root / "replacement"
        cache.mkdir()
        def recover():
            recover_months(cache, JAN, self.charts, self.store, self.store.name, self.catalog)
        recover()
        self.assertEqual(list(cache.iterdir()), [])
        publish(self.files, self.store, self.store, self.catalog, JAN + DAY)
        self.store.corrupt = True
        with self.assertRaisesRegex(ValueError, "Cannot verify"):
            recover()
        self.assertEqual(list(cache.iterdir()), [])
        self.store.corrupt = False
        recover()
        for path, item in self.files[1:]:
            self.assertEqual((cache / path.name).read_bytes(), path.read_bytes())
        self.catalog.unlink()
        (cache / "2025-12.zip").unlink()
        recover()
        self.assertEqual((cache / "2025-12.zip").read_bytes(), self.files[-1][0].read_bytes())

    def test_final_month_acquires_last_day_and_preserves_prior_imports(self):
        start = JAN - 2 * DAY
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            packed = gzip.compress(encode({self.key: [1] * 24}))
            build_zip(directory / "2025-12.zip", "2025-12", [
                (f"history/{start}.json.gz", packed, start, start + 23 * 3600)])
            files = prepare(directory, JAN, {**self.charts, start: self.charts[JAN]},
                            self.minutes, {self.key})
            path, december = files[-1]
            self.assertTrue(december["closed"])
            self.assertEqual(december["days"], 2)
            with ZipFile(path) as z:
                self.assertEqual(z.read(f"history/{start}.json.gz"), packed)

    def test_interrupted_upload_preserves_previous_catalog_and_objects(self):
        publish(self.files, self.store, self.store, self.catalog, JAN + DAY)
        original = self.catalog.read_bytes()
        old_objects = dict(self.store.objects)
        self.store.corrupt = True
        with self.assertRaises(ValueError):
            publish(self.files, self.store, self.store, self.catalog, JAN + DAY)
        self.assertEqual(self.catalog.read_bytes(), original)
        for key, data in old_objects.items():
            self.assertEqual(self.store.objects[key], data)
        self.store.corrupt = False
        publish(self.files, self.store, self.store, self.catalog, JAN + DAY)
        self.assertNotEqual(original, self.catalog.read_bytes())

    def test_verified_empty_minutes_keep_chart_day_without_inventing_samples(self):
        with tempfile.TemporaryDirectory() as tmp:
            files = prepare(Path(tmp), JAN, self.charts, {JAN: None}, {self.key})
            with ZipFile(files[0][0]) as z:
                self.assertIn(f"history/{JAN}.json.gz", z.namelist())
                self.assertNotIn(f"minutes/{JAN}.json.gz", z.namelist())
            self.assertEqual(restore([files[0][0]], self.root / "gaps"), 2)

    def test_unlisted_private_service_and_unverified_days_cannot_ship(self):
        def api(route, interval):
            return {"clients": [], "services": [{"id": "https://secret@private.example"}]}
        with self.assertRaises(ValueError):
            public_keys(api)
        with self.assertRaises(ValueError):
            prepare(self.root, JAN, self.charts, {}, {self.key})
