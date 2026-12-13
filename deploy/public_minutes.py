"""Project verified monitor hours onto the public chart metrics, one UTC day at a time."""

import gzip
import hashlib
import json
import math
import re
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime, timezone

from chart_archive import DAY, atomic, monitor_values
from raw_archive import HOUR


def _samples(stream, hour, allowed):
    prefix = datetime.fromtimestamp(hour, timezone.utc).strftime("%Y-%m-%dT%H:")
    previous = -1
    with tarfile.open(fileobj=stream, mode="r|", bufsize=128 * 1024) as archive:
        for member in archive:
            if (member.type not in (tarfile.REGTYPE, tarfile.AREGTYPE)
                    or not re.fullmatch(prefix + r"[0-5]\d:[0-5]\d\.\d{3}Z", member.name)
                    or not 0 <= member.size <= 16 * 1024 * 1024):
                raise ValueError(f"Invalid monitor member in UTC hour {hour}")
            stamp = datetime.fromisoformat(member.name[:-1] + "+00:00")
            millis = int(stamp.timestamp()) * 1000 + stamp.microsecond // 1000
            if millis <= previous:
                raise ValueError(f"Unordered monitor samples in UTC hour {hour}")
            previous = millis
            try:
                doc = json.loads(archive.extractfile(member).read())
            except (json.JSONDecodeError, UnicodeDecodeError):
                # Raw backups intentionally retain empty and interrupted writes.
                print(f"Skipping torn monitor sample {member.name}", file=sys.stderr)
                continue
            values = {}
            for key, value in monitor_values(doc):
                if key in allowed and type(value) in (int, float) and math.isfinite(value):
                    values[key] = value
            if values:
                yield millis, values


def _hour(bucket, item, allowed):
    hour, key = item
    # GET carries the digest recorded by archive.Bucket.upload. Verify the
    # compressed bytes before decoding, without ever extracting tar paths.
    with tempfile.TemporaryFile() as packed:
        result = bucket.client.get_object(Bucket=bucket.name, Key=key)
        digest = hashlib.sha256()
        with closing(result["Body"]) as remote:
            for chunk in iter(lambda: remote.read(128 * 1024), b""):
                digest.update(chunk)
                packed.write(chunk)
        if digest.hexdigest() != result["Metadata"].get("sha256"):
            raise ValueError(f"Archive checksum mismatch for {key}")
        packed.seek(0)
        with subprocess.Popen(["zstd", "-dq", "-c"], stdin=packed, stdout=subprocess.PIPE) as decoder:
            samples = list(_samples(decoder.stdout, hour, allowed))
            # tarfile stops at the end markers. Consume the trailing padding
            # before waiting so zstd can complete its frame integrity check.
            while decoder.stdout.read(128 * 1024):
                pass
            if decoder.wait():
                raise ValueError(f"Cannot decompress {key}")
    return samples


def _day(pool, bucket, hours, allowed):
    timestamps, series = [], {}
    # Limit queued results as well as concurrent requests. map preserves order.
    for i in range(0, len(hours), 3):
        for samples in pool.map(lambda item: _hour(bucket, item, allowed), hours[i:i + 3]):
            for stamp, values in samples:
                for key in values.keys() - series.keys():
                    series[key] = [None] * len(timestamps)
                timestamps.append(stamp)
                for key, column in series.items():
                    column.append(values.get(key))
    if not timestamps:
        return None
    raw = json.dumps({"timestamps": timestamps, "series": series},
                     sort_keys=True, separators=(",", ":"), allow_nan=False).encode()
    return gzip.compress(raw, compresslevel=5, mtime=0)


def export_minutes(root, bucket, through_day, allowed):
    """Map verified UTC days to files, or None when no public readings survived."""
    folder = root / "public-minutes"
    folder.mkdir(mode=0o700, exist_ok=True)
    days = {}
    with closing(sqlite3.connect(f"file:{root}/raw-receipts.sqlite3?mode=ro", uri=True)) as db:
        for key, start in db.execute(
                "SELECT key, start FROM verified WHERE stream='monitor' AND start<? ORDER BY start",
                (through_day + DAY,)):
            hour = start // HOUR * HOUR
            time = datetime.fromtimestamp(hour, timezone.utc)
            if key != f"raw/v1/monitor/{time:%Y/%m/%d/%H}.tar.zst":
                raise ValueError(f"Unexpected monitor receipt for hour {hour}")
            days.setdefault(hour // DAY * DAY, []).append((hour, key))

    files = {}
    schema = hashlib.sha256(json.dumps(sorted(allowed)).encode()).hexdigest()
    with ThreadPoolExecutor(max_workers=3) as pool:
        for day, hours in days.items():
            path = folder / f"{day}.json.gz"
            receipt = folder / f"{day}.sha256"
            # Rebuild on late-arriving hours, allowlist changes or interrupted writes.
            source = hashlib.sha256(json.dumps([schema, hours]).encode()).hexdigest()
            saved = receipt.read_text() if receipt.is_file() else ""
            if saved == source + ":empty":
                files[day] = None
                continue
            if (not path.is_file() or
                    saved != source + ":" + hashlib.sha256(path.read_bytes()).hexdigest()):
                packed = _day(pool, bucket, hours, allowed)
                if packed is None:
                    # Only after every R2 object and zstd frame verified. A new
                    # hour or changed allowlist invalidates this receipt.
                    atomic(receipt, (source + ":empty").encode())
                    files[day] = None
                    continue
                atomic(path, packed)
                atomic(receipt, (source + ":" + hashlib.sha256(packed).hexdigest()).encode())
            files[day] = path
    return files
