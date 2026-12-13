import errno
import gzip
import hashlib
import stat
import tempfile
import unittest
import warnings
import zipfile
from pathlib import Path
from unittest.mock import patch

from archive_format import DAY, encode
from restore_public import restore


DECEMBER = 1796083200  # 2026-12-01 UTC
NOVEMBER = DECEMBER - DAY


def history(day, count=1):
    return {f"history/{day}.json.gz": gzip.compress(encode({"peers/pubsub": [count] * 24}), mtime=0)}


class PublicRestoreTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.target = self.root / "data"
        self.files = history(DECEMBER)

    def archive(self, name="test", meta=None, extra=(), readme=False):
        obj = {"version": 1, "id": "all", "days": 1,
               "start": DECEMBER + 3600, "end": DECEMBER + DAY - 1,
               "files": {k: hashlib.sha256(v).hexdigest() for k, v in self.files.items()}}
        obj.update(meta or {})
        path = self.root / (name + ".zip")
        with zipfile.ZipFile(path, "w") as archive:
            archive.writestr("manifest.json", encode(obj))
            if readme:
                archive.writestr("README.txt", "Instructions")
            for key, contents in self.files.items():
                archive.writestr(key, contents)
            for header, data in extra:
                archive.writestr(header, data)
        return path

    def test_gaps_timestamp_overlap_and_unchanged_reimport(self):
        minute = {"timestamps": [(DECEMBER + DAY) * 1000], "series": {"peers/pubsub": [2]}}
        self.files[f"minutes/{DECEMBER + DAY}.json.gz"] = gzip.compress(encode(minute))
        self.files.update(history(DECEMBER + 2 * DAY))
        full = self.archive(meta={"days": 2, "end": DECEMBER + 2 * DAY}, readme=True)
        self.assertEqual(restore([full], self.target), 2)
        for name, data in self.files.items():
            self.assertEqual((self.target / name).read_bytes(), data)
        self.assertFalse((self.target / "manifest.json").exists())
        self.assertFalse((self.target / "README.txt").exists())
        sample = self.target / next(iter(self.files))
        before = sample.stat().st_ino
        self.assertEqual(restore([full, full], self.target), 2)
        self.assertEqual(before, sample.stat().st_ino)

    def test_drive_without_hard_links_and_concurrent_writer(self):
        path = self.archive()
        name = next(iter(self.files))
        with patch("restore_public.os.link", side_effect=OSError(errno.ENOTSUP, "unsupported")):
            self.assertEqual(restore([path], self.target), 1)
        self.assertEqual((self.target / name).read_bytes(), self.files[name])

        def race(source, dest):
            dest.write_bytes(b"another import")
            raise OSError(errno.EPERM, "unsupported")

        other = self.root / "race"
        with patch("restore_public.os.link", side_effect=race), self.assertRaises(FileExistsError):
            restore([path], other)
        self.assertEqual((other / name).read_bytes(), b"another import")

    def test_merge_months(self):
        dec = self.archive("dec", {"id": "2026-12"})
        self.files = history(NOVEMBER)
        nov = self.archive("nov", {"id": "2026-11", "start": NOVEMBER, "end": DECEMBER - 1})
        self.assertEqual(restore([dec, nov], self.target), 2)
        self.assertEqual(len(list((self.target / "history").iterdir())), 2)

    def test_last_conflict_preserves_existing_files_and_installs_nothing(self):
        first = self.archive("first")
        self.files = history(DECEMBER, 2)
        second = self.archive("second")
        with self.assertRaisesRegex(ValueError, "Conflicting archives"):
            restore([first, second], self.target)
        self.assertFalse(self.target.exists())
        restore([first], self.target)
        self.files = history(DECEMBER + DAY)
        other = self.archive("other", {"start": DECEMBER + DAY, "end": DECEMBER + DAY})
        with self.assertRaisesRegex(ValueError, "Refusing to overwrite"):
            restore([other, second], self.target)
        self.assertFalse((self.target / next(iter(self.files))).exists())
        for name, data in history(DECEMBER).items():
            self.assertEqual((self.target / name).read_bytes(), data)

    def test_opt_in_gap_fill_preserves_local_readings_and_rejects_corrupt_files(self):
        restore([self.archive()], self.target)
        original = self.target / next(iter(self.files))
        self.files = history(DECEMBER, 7)
        self.files.update(history(DECEMBER + DAY, 9))
        new = self.archive("new", {"days": 2, "end": DECEMBER + 2 * DAY - 1})
        with self.assertRaisesRegex(ValueError, "Refusing to overwrite"):
            restore([new], self.target)
        restore([new], self.target, keep_existing=True)
        self.assertEqual(original.read_bytes(), next(iter(history(DECEMBER).values())))
        self.assertEqual((self.target / f"history/{DECEMBER + DAY}.json.gz").read_bytes(),
                         next(iter(history(DECEMBER + DAY, 9).values())))
        original.write_bytes(b"corrupt")
        with self.assertRaises((ValueError, gzip.BadGzipFile)):
            restore([new], self.target, keep_existing=True)

    def test_bad_checksums_metadata_and_coverage_are_rejected(self):
        for meta in ({"files": {next(iter(self.files)): "0" * 64}}, {"files": {}},
                     {"version": True}, {"days": 0}, {"id": "2026-11"},
                     {"start": NOVEMBER}, {"end": DECEMBER + DAY}):
            with self.subTest(meta=meta), self.assertRaises(ValueError):
                restore([self.archive(meta=meta)], self.target)
        with patch("restore_public.MAX_TOTAL", 16), self.assertRaisesRegex(ValueError, "size limit"):
            restore([self.archive()], self.target)
        self.assertFalse(self.target.exists())

    def test_validation_before_writes(self):
        good = self.archive("good")
        for bad in [history(DECEMBER, "secret"), history(DECEMBER + 1)]:
            self.files = bad
            with self.assertRaises(ValueError):
                restore([self.archive()], self.target)
        self.files = history(DECEMBER)
        self.files[f"minutes/{DECEMBER}.json.gz"] = gzip.compress(encode({"timestamps": []}))
        with self.assertRaisesRegex(ValueError, "minute"):
            restore([good, self.archive()], self.target)
        self.assertFalse(self.target.exists())

    def test_traversal_duplicate_symlink_and_excessive_metadata_are_rejected(self):
        link = zipfile.ZipInfo("README.txt")
        link.external_attr = (stat.S_IFLNK | 0o777) << 16
        for extra in [("../file", b"x"), ("/etc/passwd", b"x"), ("history/../file", b"x"),
                      ("manifest.json", b"{}"), (link, b"elsewhere"), ("README.txt", b"x" * 65537)]:
            with self.subTest(name=extra[0]), warnings.catch_warnings(), self.assertRaises(ValueError):
                warnings.simplefilter("ignore", UserWarning)
                restore([self.archive(extra=[extra])], self.target)
        self.assertFalse(self.target.exists())

    def test_destination_symlinks_are_rejected(self):
        path = self.archive()
        outside = self.root / "outside"
        outside.mkdir()
        for name in ("", "history", next(iter(self.files))):
            link = self.target / name
            link.parent.mkdir(exist_ok=True, parents=True)
            link.symlink_to(outside)
            with self.assertRaisesRegex(ValueError, "Unsafe data"):
                restore([path], self.target)
            link.unlink()
        self.assertEqual(list(outside.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
