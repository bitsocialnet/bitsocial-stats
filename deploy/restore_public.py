"""Validate public archives before installing any data into a self-hosted instance."""

import errno
import gzip
import hashlib
import json
import os
import shutil
import stat
import tempfile
import zipfile
import zlib
from pathlib import Path

from archive_format import DAY, FILE_ID, MAX_MEMBER, MEMBER, SHA256, checksum, month, read_day


METADATA = {"manifest.json": 8 * 1024 * 1024, "README.txt": 64 * 1024}
MAX_TOTAL = 8 * 1024**3


def _unique_fields(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("Duplicate field in archive manifest")
    return obj


def _manifest(archive, remaining):
    names = set()
    for item in archive.infolist():
        name = item.filename
        if (name != item.orig_filename or name in names or
                (name not in METADATA and not MEMBER.fullmatch(name)) or
                stat.S_IFMT(item.external_attr >> 16) not in (0, stat.S_IFREG) or
                item.external_attr & 0x10 or item.flag_bits & 1 or
                item.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)):
            raise ValueError("Unexpected archive entry")
        remaining -= item.file_size
        limit = METADATA.get(name, MAX_MEMBER)
        if item.file_size > limit or item.compress_size > limit + 65536 or remaining < 0:
            raise ValueError("Archive exceeds size limit")
        names.add(name)
    if "manifest.json" not in names:
        raise ValueError("Missing archive manifest")
    if "README.txt" in names:
        archive.read("README.txt")  # Verify its CRC, but never install it.
    meta = json.loads(archive.read("manifest.json"), object_pairs_hook=_unique_fields)
    if (not isinstance(meta, dict) or
            any(type(meta.get(k)) is not int for k in ("version", "start", "end", "days")) or
            meta["version"] != 1 or meta["start"] > meta["end"] or
            not isinstance(meta.get("id"), str) or not FILE_ID.fullmatch(meta["id"]) or
            not isinstance(meta.get("files"), dict) or set(meta["files"]) != names - METADATA.keys()):
        raise ValueError("Invalid archive manifest")
    return meta, remaining


def _stage(archive, staging, checksums, remaining):
    meta, remaining = _manifest(archive, remaining)
    first = meta["start"] // DAY * DAY
    last = meta["end"] // DAY * DAY
    history = []
    for name, expected in meta["files"].items():
        kind, stamp = MEMBER.fullmatch(name).groups()
        day = int(stamp)
        if not first <= day <= last or (meta["id"] != "all" and month(day) != meta["id"]):
            raise ValueError("Archive member outside declared date range")
        if kind == "history":
            history.append(day)
        data = archive.read(name)
        if (not isinstance(expected, str) or not SHA256.fullmatch(expected) or
                hashlib.sha256(data).hexdigest() != expected):
            raise ValueError(f"Checksum mismatch for {name}")
        if name in checksums:
            if checksums[name] != expected:
                raise ValueError(f"Conflicting archives for {name}")
            continue
        read_day(data, day, kind)
        checksums[name] = expected
        (staging / name).write_bytes(data)
    if (not history or len(history) != meta["days"] or
            min(history) != first or max(history) != last):
        raise ValueError("History coverage differs from manifest")
    return remaining


def restore(paths, target, *, keep_existing=False):
    """Merge verified ZIPs without replacing existing files. Return unique chart days."""
    checksums = {}
    remaining = MAX_TOTAL
    with tempfile.TemporaryDirectory() as temp:
        staging = Path(temp)
        folders = ("history", "minutes")
        for kind in folders:
            (staging / kind).mkdir()
        for path in paths:
            try:
                with zipfile.ZipFile(path) as archive:
                    remaining = _stage(archive, staging, checksums, remaining)
            except (zipfile.BadZipFile, gzip.BadGzipFile, EOFError, zlib.error, RecursionError) as error:
                raise ValueError(f"Damaged ZIP or compressed data in {path}") from error
        if not checksums:
            raise ValueError("No archives to import")

        # Check every conflict, including broken symlinks, before changing the target.
        for folder in (target, *(target / kind for kind in folders)):
            if folder.is_symlink() or (folder.exists() and not folder.is_dir()):
                raise ValueError(f"Unsafe data directory {folder}")
        pending = []
        for name, expected in checksums.items():
            out = target / name
            if out.is_symlink() or (out.exists() and not out.is_file()):
                raise ValueError(f"Unsafe data file {out}")
            if not out.exists():
                pending.append(name)
                continue
            with out.open("rb") as current:
                if checksum(current) != expected:
                    if not keep_existing:
                        raise ValueError(f"Refusing to overwrite {out}")
                    kind, stamp = MEMBER.fullmatch(name).groups()
                    if out.stat().st_size > MAX_MEMBER:
                        raise ValueError(f"Oversized local data file {out}")
                    try:
                        read_day(out.read_bytes(), int(stamp), kind)
                    except (OSError, EOFError, ValueError, zlib.error) as error:
                        raise ValueError(f"Invalid local data file {out}") from error
                    print(f"Keeping different local measurements for {name}")

        for name in pending:
            out = target / name
            out.parent.mkdir(parents=True, exist_ok=True)
            # Publish a complete file without overwriting a concurrent import.
            with tempfile.NamedTemporaryFile(dir=out.parent) as tmp:
                with (staging / name).open("rb") as data:
                    shutil.copyfileobj(data, tmp)
                tmp.flush()
                try:
                    os.link(tmp.name, out)
                except OSError as error:
                    if error.errno not in {errno.ENOTSUP, errno.EOPNOTSUPP, errno.EPERM,
                                           errno.EACCES, errno.ENOSYS, errno.EXDEV, errno.EINVAL}:
                        raise
                    # exFAT and some network drives do not support hard links.
                    # Exclusive creation still protects a concurrent import.
                    tmp.seek(0)
                    with out.open("xb") as dest:
                        try:
                            shutil.copyfileobj(tmp, dest)
                            dest.flush()
                            os.fsync(dest.fileno())
                        except BaseException:
                            dest.close()
                            out.unlink(missing_ok=True)
                            raise
    return sum(name.startswith("history/") for name in checksums)
