"""One hourly stats archive cycle, or restore its chart cache on a replacement VPS."""

import argparse
import fcntl
import gzip
import hashlib
import json
import os
import re
import sqlite3
import time
from contextlib import closing
from pathlib import Path

from chart_archive import CHARTS, atomic, capture
from raw_archive import HOUR, MONITOR, run_raw

ROOT = Path("/var/lib/bitsocial-stats-archive")


def digest(stream):
    checksum = hashlib.sha256()
    for chunk in iter(lambda: stream.read(1024 * 1024), b""):
        checksum.update(chunk)
    return checksum.hexdigest()


def object_client():
    import boto3
    from botocore.config import Config
    endpoint = os.environ["R2_ENDPOINT"].rstrip("/")
    if not re.fullmatch(r"https://[0-9a-f]{32}(?:\.(?:eu|us|fedramp))?\.r2\.cloudflarestorage\.com", endpoint):
        raise ValueError("Expected the R2 S3 endpoint without the bucket path")
    return boto3.client(
        "s3", endpoint_url=endpoint, region_name="auto",
        aws_access_key_id=os.environ["R2_ACCESS_KEY_ID"],
        aws_secret_access_key=os.environ["R2_SECRET_ACCESS_KEY"],
        config=Config(signature_version="s3v4", s3={"addressing_style": "path"},
                      connect_timeout=10, read_timeout=90, retries={"max_attempts": 4}),
    )


class Bucket:
    def __init__(self):
        self.name = os.environ["R2_BUCKET"]
        self.client = object_client()
        # Ubuntu's boto3 predates the IfNoneMatch parameter on put_object.
        self.client.meta.events.register("before-sign.s3.PutObject",
            lambda request, **_: request.headers.__setitem__("If-None-Match", "*"))

    def read(self, key):
        return closing(self.client.get_object(Bucket=self.name, Key=key)["Body"])

    def upload(self, key, path):
        from botocore.exceptions import ClientError

        with path.open("rb") as source:
            expected = digest(source)
            source.seek(0)
            try:
                self.client.put_object(Bucket=self.name, Key=key, Body=source,
                                       Metadata={"sha256": expected})
            except ClientError as err:
                if err.response["ResponseMetadata"]["HTTPStatusCode"] != 412:
                    raise
        with self.read(key) as remote:
            if digest(remote) != expected:
                raise ValueError(f"Archive checksum mismatch for {key}")

    def restore(self, charts):
        latest = {}
        for page in self.client.get_paginator("list_objects_v2").paginate(
                Bucket=self.name, Prefix="charts/v1/"):
            for row in page.get("Contents", []):
                key = row["Key"]
                match = re.fullmatch(r"charts/v1/(\d+)/(\d+)-([a-f0-9]{64})\.json\.gz", key)
                if match:
                    day = match[1]
                    latest[day] = max(key, latest.get(day, ""))
        if not latest:
            raise ValueError("No chart archive found")
        charts.mkdir(parents=True, exist_ok=True)
        for day, key in latest.items():
            out = charts / f"{day}.json.gz"
            with self.read(key) as remote:
                packed = remote.read()
            if hashlib.sha256(packed).hexdigest() != key.split("-")[-1].split(".")[0]:
                raise ValueError(f"Archive checksum mismatch for {key}")
            json.loads(gzip.decompress(packed))
            if out.exists() and out.read_bytes() != packed:
                raise ValueError(f"Refusing to overwrite {out}")
            atomic(out, packed)
        return len(latest)


def sync_charts(root, charts, upload, now):
    receipts = root / "chart-receipts.json"
    known = json.loads(receipts.read_bytes()) if receipts.exists() else {}
    changed = 0
    for path in sorted(charts.glob("[0-9]*.json.gz")):
        day = path.name.split(".")[0]
        checksum = hashlib.sha256(path.read_bytes()).hexdigest()
        if known.get(day) == checksum:
            continue
        upload(f"charts/v1/{day}/{now}-{checksum}.json.gz", path)
        known[day] = checksum
        atomic(receipts, json.dumps(known).encode())
        changed += 1
    return changed


def check_retention(root, monitor, now, days):
    """Fail closed before the host's existing daily find -mtime +N cleanup."""
    verified = int((root / "r2-ok").read_text())
    if days < 6 or not 0 <= now - verified <= 3 * HOUR:
        raise RuntimeError("Retention paused: invalid window or stale archive")
    with closing(sqlite3.connect(f"file:{root}/raw-receipts.sqlite3?mode=ro", uri=True)) as db:
        hours = {row[0] for row in db.execute("SELECT key FROM verified WHERE stream='monitor'")}
    # Check an extra day so the set remains covered while the prune command starts.
    for path in monitor.iterdir():
        if path.stat().st_mtime > now - days * 86400:
            continue
        if not re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z", path.name):
            raise RuntimeError("Retention paused: unexpected input")
        hour = path.name[:13].replace("-", "/").replace("T", "/")
        if f"raw/v1/monitor/{hour}.tar.zst" not in hours:
            raise RuntimeError(f"Retention paused: no receipt for {hour}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--check-retention", action="store_true", help="guard the host prune job")
    modes.add_argument("--restore", type=Path, help="recover chart files into an empty directory")
    modes.add_argument("--bootstrap", action="store_true", help="include older monitor samples")
    modes.add_argument("--charts-only", action="store_true", help="local chart refresh without R2")
    args = parser.parse_args()
    os.umask(0o077)
    ROOT.mkdir(exist_ok=True)
    with (ROOT / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if args.check_retention:
            check_retention(ROOT, MONITOR, int(time.time()), int(os.environ["RETENTION_DAYS"]))
            return
        if args.restore:
            print("Restored chart days:", Bucket().restore(args.restore))
            return
        now = int(time.time())
        if args.charts_only:
            capture(ROOT, now)
            return
        # Chart capture must still work without a reachable bucket. Conversely
        # a web outage must not prevent offsite protection of the raw streams.
        bucket = None
        try:
            newest = capture(ROOT, now, bootstrap=args.bootstrap)
            bucket = Bucket()
            changes = sync_charts(ROOT, CHARTS, bucket.upload, now)
            print("Verified chart revisions:", changes, flush=True)
            atomic(ROOT / "charts-ok", f"{newest}\n".encode())
        finally:
            bucket = bucket or Bucket()
            summary = run_raw(ROOT, bucket.upload, now)
            print("Verified raw archives:", summary, flush=True)
            atomic(ROOT / "r2-ok", f"{now}\n".encode())


if __name__ == "__main__":
    main()
