"""Build and publish portable public metrics without exposing private archives."""

import argparse
import fcntl
import gzip
import hashlib
import json
import os
import tempfile
import time
from collections import defaultdict
from contextlib import closing
from datetime import datetime, timezone
from itertools import chain
from pathlib import Path
from zipfile import ZipFile, ZipInfo

from archive import ROOT, Bucket, object_client
from archive_format import DAY, FILE_ID, checksum, encode, month, public_keys, read_day
from chart_archive import CHARTS, atomic, read_api
from public_minutes import export_minutes

CATALOG = CHARTS.parent / "downloads-v1.json"
LIFETIME = 6 * DAY
README = b"""Bitsocial Stats public metrics, format v1 (UTC)
Keep this ZIP and its SHA-256 checksum together. Get the viewer and importer:
https://github.com/bitsocialnet/bitsocial-stats

From the repository, with Python 3.10+ and Docker Compose v2:
python3 deploy/import_history.py /path/to/archive.zip --sha256 YOUR_CHECKSUM
Open http://127.0.0.1:3302/?range=all

history/<UTC midnight in seconds>.json.gz holds 24 hourly values per metric.
minutes/<same day>.json.gz has timestamps in milliseconds and matching series.
Missing observations are null or absent. Counts are gauges, not increments.
The viewer uses hourly charts. The minute series are available for analysis.
manifest.json indexes all compressed days by SHA-256. No private logs are included.
"""


def add_part(z, name, data):
    # Fixed entry headers keep repeated exports of the same data byte-identical.
    z.writestr(ZipInfo(name), data)


def build_zip(path, file_id, parts):
    hashes = {}
    start, end = None, None
    days = 0
    with ZipFile(path, "w", allowZip64=True) as z:
        for name, data, first, last in parts:
            if name in hashes:
                raise ValueError("Duplicate archive day")
            hashes[name] = hashlib.sha256(data).hexdigest()
            days += name.startswith("history/")
            start = first if start is None else min(first, start)
            end = last if end is None else max(last, end)
            add_part(z, name, data)
        if not days:
            raise ValueError("No history to export")
        item = dict(version=1, id=file_id, start=start, end=end, days=days)
        add_part(z, "manifest.json", encode(dict(item, files=hashes)))
        add_part(z, "README.txt", README)
    return item


def day_parts(days, charts, minutes, allowed):
    for day in days:
        chart = read_day(charts[day].read_bytes(), day, "history")
        # Build fresh JSON and gzip streams. Never copy raw or unknown columns,
        # embedded filenames or original gzip headers into a public object.
        chart = {k: v for k, v in chart.items() if k in allowed}
        slots = [i for i in range(24) if any(v[i] is not None for v in chart.values())]
        if not slots:
            raise ValueError(f"No public readings in day {day}")
        yield (f"history/{day}.json.gz", gzip.compress(encode(chart), compresslevel=5, mtime=0),
               day + slots[0] * 3600, day + slots[-1] * 3600)
        if minutes.get(day) is not None:
            series = read_day(minutes[day].read_bytes(), day, "minutes", allowed)
            stamps = series["timestamps"]
            yield (f"minutes/{day}.json.gz", gzip.compress(encode(series), compresslevel=5, mtime=0),
                   stamps[0] // 1000, stamps[-1] // 1000)


def combine(months):
    for path, item in months:
        with ZipFile(path) as z:
            for name, digest in json.loads(z.read("manifest.json"))["files"].items():
                data = z.read(name)
                if hashlib.sha256(data).hexdigest() != digest:
                    raise ValueError("Monthly file checksum mismatch")
                yield name, data, item["start"], item["end"]


def recover_months(directory, through, charts, client, bucket, destination):
    # A closed month is immutable. Rebuilding from current inputs can change its
    # checksum (including ZIP order, compression, filters or README revisions).
    previous = json.loads(destination.read_bytes()) if destination.exists() else {}
    known = {item["id"]: item for item in previous.get("files", [])}
    for label in sorted({month(day) for day in charts if day <= through}):
        path = directory / (label + ".zip")
        if path.exists():
            continue
        item = known.get(label)
        if item and not item["closed"]:
            key = f"public/v1/slots/{previous['slot']}/current.zip"
        elif label < month(through + DAY):
            key = f"public/v1/months/bitsocial-stats-{label}.zip"
        else:
            continue
        try:
            result = client.get_object(Bucket=bucket, Key=key)
        except client.exceptions.NoSuchKey:
            if item:
                raise
            continue  # First publication for that month.
        with closing(result["Body"]) as data, tempfile.TemporaryDirectory(dir=directory) as tmp:
            temp = Path(tmp) / path.name
            digest = hashlib.sha256()
            with temp.open("wb") as out:
                for chunk in iter(lambda: data.read(1024 * 1024), b""):
                    digest.update(chunk)
                    out.write(chunk)
            if (digest.hexdigest() != result["Metadata"].get("sha256") or
                    (item and digest.hexdigest() != item["sha256"])):
                raise ValueError(f"Cannot verify recovered month {label}")
            with ZipFile(temp) as z:
                if json.loads(z.read("manifest.json"))["id"] != label:
                    raise ValueError("Wrong month in recovered ZIP")
            os.replace(temp, path)


def prepare(directory, through, charts, minutes, allowed):
    grouped = defaultdict(list)
    for day in sorted(charts):
        if day <= through:
            grouped[month(day)].append(day)
    if through not in charts or through not in minutes:
        raise ValueError("Last completed UTC day is unavailable")
    months = []
    for label, days in grouped.items():
        path = directory / (label + ".zip")
        closed = label < month(through + DAY)
        prior = []
        if path.exists():
            with ZipFile(path) as z:
                item = json.loads(z.read("manifest.json"))
                members = item.pop("files")
            if item["id"] != label:
                raise ValueError("Unexpected month in local archive")
            # The active month is already on disk when its last day arrives.
            # Append missing days, keeping every previous import byte-identical.
            days = [d for d in days if f"history/{d}.json.gz" not in members]
            prior.append((path, item))
        if days:
            parts = chain(combine(prior), day_parts(days, charts, minutes, allowed))
            with tempfile.TemporaryDirectory(dir=directory) as tmp:
                temp = Path(tmp) / path.name
                item = build_zip(temp, label, parts)
                os.replace(temp, path)
        months.append((path, dict(item, closed=closed)))
    full = directory / "all.zip"
    item = build_zip(full, "all", combine(months))
    files = [(full, dict(item, closed=False)), *reversed(months)]
    for path, item in files:
        with path.open("rb") as f:
            item.update(bytes=path.stat().st_size, sha256=checksum(f),
                        url=f"/downloads/{item['id']}.zip")
    return files


def publish(files, bucket, client, destination, now):
    # Alternate slots so a failed upload cannot corrupt the visible release.
    # Closed months use the same create-only policy as the private backup.
    previous = json.loads(destination.read_bytes()) if destination.exists() else {}
    slot = 1 - previous.get("slot", 1)
    by_id = {f["id"]: f for f in previous.get("files", [])}
    signed = {}
    for path, item in files:
        name = item["id"]
        if not FILE_ID.fullmatch(name):
            raise ValueError("Bad public archive ID")
        filename = f"bitsocial-stats-{name}.zip"
        if item["closed"]:
            key = f"public/v1/months/{filename}"
            if by_id.get(name, {}).get("sha256") != item["sha256"] or not by_id[name]["closed"]:
                bucket.upload(key, path)
        else:
            suffix = "all" if name == "all" else "current"
            key = f"public/v1/slots/{slot}/{suffix}.zip"
            with path.open("rb") as data:
                client.put_object(Bucket=bucket.name, Key=key, Body=data, ContentType="application/zip",
                                  Metadata={"sha256": item["sha256"]})
            with bucket.read(key) as remote:
                if checksum(remote) != item["sha256"]:
                    raise ValueError(f"Upload verification failed for {name}")
        signed[name] = client.generate_presigned_url("get_object", Params={
            "Bucket": bucket.name, "Key": key, "ResponseContentType": "application/zip",
            "ResponseContentDisposition": f'attachment; filename="{filename}"',
        }, ExpiresIn=LIFETIME)
    if not by_id.keys() <= signed.keys() or files[0][1]["end"] < by_id.get("all", {}).get("end", 0):
        raise ValueError("Refusing to shrink public history")
    catalog = dict(version=1, bucket=bucket.name, generatedAt=datetime.fromtimestamp(now, timezone.utc).isoformat(),
                   files=[item for _, item in files], signed=signed, expires=now+LIFETIME, slot=slot)
    atomic(destination, encode(catalog))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--prepare", action="store_true", help="build privately without uploading")
    parser.add_argument("--force", action="store_true", help="refresh an already published catalog")
    args = parser.parse_args()
    os.umask(0o077)
    now = int(time.time())
    through = now // DAY * DAY - DAY
    directory = ROOT / "public-zips"
    directory.mkdir(mode=0o700, exist_ok=True)
    with (directory / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if CATALOG.exists() and not args.prepare and not args.force:
            current = json.loads(CATALOG.read_bytes())
            if current["files"][0]["end"] >= through and current["expires"] > now + DAY:
                print("Today's public export is already verified")
                return
        if (int((ROOT / "r2-ok").read_text()) < now - 3 * 3600
                or int((ROOT / "charts-ok").read_text()) < through + 23 * 3600):
            raise RuntimeError("Wait for verified hourly capture before publishing")
        if int((ROOT / "r2-ok").read_text()) < through + DAY:
            raise RuntimeError("Wait for the last monitor hour")
        allowed = public_keys(read_api)
        bucket = Bucket()
        minutes = export_minutes(ROOT, bucket, through, allowed)
        charts = {int(p.name.split(".")[0]): p for p in CHARTS.glob("[0-9]*.json.gz")}
        receipts = json.loads((ROOT / "chart-receipts.json").read_bytes())
        for day, path in charts.items():
            if day <= through and hashlib.sha256(path.read_bytes()).hexdigest() != receipts.get(str(day)):
                raise ValueError(f"Unverified chart day {day}")
        recover_months(directory, through, charts, bucket.client, bucket.name, CATALOG)
        files = prepare(directory, through, charts, minutes, allowed)
        for path, item in files:
            print(path.name, item["days"], "days", item["bytes"], "bytes", item["sha256"], flush=True)
        if not args.prepare:
            publish(files, bucket, object_client(), CATALOG, now)
            print("Published and verified", len(files), "public files")


if __name__ == "__main__":
    main()
