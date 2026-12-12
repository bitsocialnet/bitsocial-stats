"""Upload closed monitor hours and compacted Prometheus blocks under the caller's lock."""

import json
import os
import re
import sqlite3
import stat
import subprocess
import sys
import tarfile
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path


VOLUMES = Path("/var/lib/docker/volumes")
MONITOR = VOLUMES / "deploy_bitsocial-stats-monitor-history/_data"
PROMETHEUS = VOLUMES / "deploy_bitsocial-stats-prometheus-data/_data"
HOUR = 3600


def _pack(root, upload, key, files):
    # One private scratch object, reused even after an interrupted service run.
    # Normalize tar headers so identical files produce identical retry payloads.
    scratch = root / ".raw-current.tar.zst"
    try:
        with scratch.open("wb") as output, subprocess.Popen(
            ["zstd", "-q", "-T1", "-3", "-c"], stdin=subprocess.PIPE, stdout=output
        ) as compressor:
            with compressor.stdin, tarfile.open(fileobj=compressor.stdin, mode="w|") as archive:
                for name, path in files:
                    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
                    with os.fdopen(fd, "rb") as source:
                        info = os.fstat(fd)
                        if not stat.S_ISREG(info.st_mode):
                            raise ValueError(f"Invalid archive input {path}")
                        if info.st_size == 0:
                            if not key.startswith("raw/v1/monitor/"):
                                raise ValueError(f"Empty Prometheus input {path}")
                            # Preserve a torn write exactly as found, without blocking later hours.
                            print(f"Archiving empty monitor sample {name}", file=sys.stderr)
                        entry = tarfile.TarInfo(name)
                        entry.size = info.st_size
                        archive.addfile(entry, source)
            if compressor.wait():
                raise RuntimeError(f"zstd failed for {key}")
        upload(key, scratch)
    finally:
        scratch.unlink(missing_ok=True)


def _utc(seconds):
    return datetime.fromtimestamp(seconds, timezone.utc)


def _sample_time(name):
    return int(datetime.fromisoformat(name[:-1] + "+00:00").timestamp())


def _monitor(live, bootstrap, now, save, report_gap):
    # The host prune timer can remove live paths during the initial backfill.
    # Prefer the protected hard links for all names in both directories.
    complete_before = _utc(now - 120).strftime("%Y-%m-%dT%H")
    hours = {}
    newest = None
    for folder in (live, bootstrap):
        if not folder.is_dir():
            continue
        for name in os.listdir(folder):
            if not re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z", name):
                continue
            if folder == live and (newest is None or name > newest):
                newest = name
            if name[:13] < complete_before:
                hours.setdefault(name[:13], {})[name] = folder

    for hour in sorted(hours):
        entries = hours[hour]
        names = sorted(entries)
        first, last = _sample_time(names[0]), _sample_time(names[-1])
        key = f"raw/v1/monitor/{_utc(first):%Y/%m/%d/%H}.tar.zst"
        if save("monitor", key, first, last, ((n, entries[n] / n) for n in names)):
            times = [_sample_time(name) for name in names]
            for start, end in zip(times, times[1:]):
                report_gap("monitor", start, end)
    return _sample_time(newest) if newest else 0


def _block_files(block):
    chunks = block / "chunks"
    if chunks.is_symlink() or not chunks.is_dir():
        raise ValueError(f"Missing Prometheus chunks in {block}")
    names = ["meta.json", "index"]
    if (block / "tombstones").exists():
        names.append("tombstones")
    segments = sorted(p.name for p in chunks.iterdir() if p.name.isdigit())
    if not segments:
        raise ValueError(f"Empty Prometheus chunks in {block}")
    names.extend(f"chunks/{n}" for n in segments)
    for name in names:
        yield f"{block.name}/{name}", block / name


def _prometheus(live, bootstrap, now, save):
    blocks = {}
    newest = 0
    for folder in (live, bootstrap):
        if not folder.is_dir():
            continue
        for block in folder.iterdir():
            if not re.fullmatch(r"[0-9A-HJKMNP-TV-Z]{26}", block.name):
                continue
            meta = block / "meta.json"
            if block.is_symlink() or meta.is_symlink():
                raise ValueError(f"Invalid Prometheus block {block}")
            try:
                data = json.loads(meta.read_bytes())
            except FileNotFoundError:
                if folder == live and not block.exists():
                    continue  # Prometheus just compacted or expired the block.
                raise
            start = data["minTime"] // 1000
            end = data["maxTime"] // 1000
            if data["ulid"] != block.name or not 0 < start < end:
                raise ValueError(f"Invalid Prometheus block metadata {meta}")
            if folder == live:
                newest = max(newest, end)
            # At 15d retention Prometheus normally compacts 2h -> 6h -> 18h.
            # Allow for the first scrape offset. Keep older outliers after a
            # grace period, such as an initial partial block or an outage.
            if end - start >= 17 * HOUR or end <= now - 24 * HOUR:
                blocks[block.name] = (start, end, block)

    # Process a compacted block before its children, including any hard-linked
    # bootstrap children that Prometheus has since removed from the live volume.
    for start, end, block in sorted(blocks.values(), key=lambda b: (b[0], -b[1])):
        key = f"raw/v1/prometheus/{_utc(start):%Y/%m/%d}/{block.name}.tar.zst"
        save("prometheus", key, start, end, _block_files(block))
    return newest


def run_raw(root: Path, upload, now: int, *, monitor_dir=MONITOR, prometheus_dir=PROMETHEUS):
    """The caller's upload(key, path) must verify the remote bytes before returning."""
    summary = {"monitor": 0, "prometheus": 0, "gaps": 0}

    def report_gap(stream, start, end):
        if start and end - start > 180:
            summary["gaps"] += 1
            print(f"Raw {stream} gap from {_utc(start)} to {_utc(end)}", file=sys.stderr)

    with closing(sqlite3.connect(root / "raw-receipts.sqlite3")) as db:
        db.execute(
            "CREATE TABLE IF NOT EXISTS verified (key TEXT PRIMARY KEY, stream TEXT, "
            "start INTEGER, end INTEGER)"
        )
        db.execute("CREATE INDEX IF NOT EXISTS coverage ON verified(stream, end)")

        def save(stream, key, start, end, files):
            if db.execute("SELECT 1 FROM verified WHERE key=?", (key,)).fetchone():
                return False
            if stream == "prometheus" and db.execute(
                "SELECT 1 FROM verified WHERE stream=? AND end>=? AND start<=?",
                (stream, end, start),
            ).fetchone():
                return False
            previous = db.execute(
                "SELECT MAX(end) FROM verified WHERE stream=?", (stream,)
            ).fetchone()[0]
            _pack(root, upload, key, files)
            with db:
                db.execute("INSERT INTO verified VALUES (?, ?, ?, ?)", (key, stream, start, end))
            report_gap(stream, previous, start)
            summary[stream] += 1
            return True

        bootstrap = root / "bootstrap"
        latest = _monitor(monitor_dir, bootstrap / "monitor", now, save, report_gap)
        block_end = _prometheus(prometheus_dir, bootstrap / "prometheus", now, save)
        # Never report a successful run based solely on protected historical files.
        if latest < now - 15 * 60 or block_end < now - 6 * HOUR:
            raise RuntimeError(
                f"Missing or stale raw input: last monitor sample {_utc(latest)}, "
                f"latest closed Prometheus block ends {_utc(block_end)}"
            )
    return summary
