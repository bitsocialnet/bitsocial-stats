"""Download or import Bitsocial public metrics and start the dashboard."""
import argparse
import json
import os
import secrets
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from pathlib import Path

from archive_format import FILE_ID, SHA256, checksum
from restore_public import MAX_TOTAL, restore

BASE = "https://stats.bitsocial.net"
REPO = Path(__file__).resolve().parent.parent


def fetch(path):
    request = urllib.request.Request(BASE + path, headers={
        "User-Agent": "Bitsocial-Stats-Archive/1.0 (+https://github.com/bitsocialnet/bitsocial-stats)",
    })
    return urllib.request.urlopen(request, timeout=90)


def verify(path, digest):
    with path.open("rb") as f:
        actual = checksum(f)
    if digest is not None and actual != digest.lower():
        raise ValueError(f"SHA-256 mismatch for {path.name}. Check the saved digest or download again.")
    print(path.name, actual, flush=True)


def download(directory, ids):
    with fetch("/api/v1/archives") as response:
        index = json.load(response)
    if index["version"] != 1:
        raise ValueError("Unsupported public archive version")
    paths = []
    for label in ids:
        entry = next((x for x in index["files"] if x["id"] == label), None)
        if not FILE_ID.fullmatch(label) or not entry:
            raise ValueError(f"No published archive for {label}")
        expected = entry["sha256"]
        if not SHA256.fullmatch(expected) or not 0 < entry["bytes"] <= MAX_TOTAL:
            raise ValueError("Invalid archive metadata")
        name = f"/downloads/{label}.zip"
        print(f"Downloading {BASE}{name} ({entry['bytes']} bytes)", flush=True)
        path = directory / f"bitsocial-stats-{label}.zip"
        with fetch(name) as src, path.open("wb") as out:
            for chunk in iter(lambda: src.read(1024 * 1024), b""):
                out.write(chunk)
                if out.tell() > entry["bytes"]:
                    raise ValueError("Too much data in download")
            if out.tell() != entry["bytes"]:
                raise ValueError("Incomplete download")
        verify(path, expected)
        paths.append(path)
    return paths


def start(data, live, stop):
    env = dict(os.environ, STATS_ARCHIVE_DATA=str(data.absolute()))
    if live:
        files = ["-f", "compose.yaml", "-f", "compose.collect.yaml"]
        # The base Compose file validates Grafana variables even for non-Grafana
        # services. Only start the collector, its dependencies and web.
        env.setdefault("BITSOCIAL_STATS_GRAFANA_ADMIN_USER", "admin")
        env.setdefault("BITSOCIAL_STATS_GRAFANA_ADMIN_PASSWORD", secrets.token_hex(32))
        services = ["history"]
        port = "3302"
    else:
        files = ["-f", "compose.archive.yaml"]
        services = ["web"]
        port = env.get("STATS_ARCHIVE_PORT", "3302")
    command = ["docker", "compose", "-p", "stats-archive", *files]
    if stop:
        subprocess.run([*command, "down"], cwd=REPO, env=env, check=True)
        return
    print("Starting", "live collection" if live else "the archive viewer", flush=True)
    subprocess.run([*command, "up", "--build", "--detach", "--force-recreate", "--wait",
                    "--wait-timeout", "240", *services], cwd=REPO, env=env, check=True)
    print(f"Open http://127.0.0.1:{port}/?range=all")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archives", type=Path, nargs="*", help="saved ZIPs, in any order")
    parser.add_argument("--sha256", action="append", help="one saved checksum per ZIP, in order")
    parser.add_argument("--month", action="append", help="download a month (YYYY-MM), repeatable")
    parser.add_argument("--data", type=Path, default=REPO / ".stats-archive")
    parser.add_argument("--no-start", action="store_true", help="only import the data")
    parser.add_argument("--keep-existing", action="store_true",
                        help="fill missing days while retaining valid local measurements")
    parser.add_argument("--existing", action="store_true", help="use previously imported files")
    parser.add_argument("--live", action="store_true", help="start local monitoring and hourly capture")
    parser.add_argument("--stop", action="store_true", help="stop the viewer or --live stack, keeping data")
    args = parser.parse_args()
    if args.keep_existing and (args.stop or args.existing):
        parser.error("--keep-existing requires importing an archive")
    if args.stop:
        if args.archives or args.month or args.sha256 or args.existing or args.no_start:
            parser.error("use --stop alone or with --live")
        return start(args.data, args.live, True)
    if (args.archives and args.month) or (args.existing and (args.archives or args.month or args.no_start)):
        parser.error("choose saved ZIPs, --month or --existing")
    if args.sha256 and len(args.sha256) != len(args.archives):
        parser.error("pass one --sha256 per local ZIP")
    if args.no_start and args.live:
        parser.error("--live requires starting Docker")
    if args.existing:
        if not any((args.data / "history").glob("*.json.gz")):
            parser.error("no imported history found")
    else:
        with tempfile.TemporaryDirectory() as tmp:
            if args.archives:
                if not args.sha256:
                    print("No external SHA-256 supplied. Checking internal file integrity only.", file=sys.stderr)
                for i, path in enumerate(args.archives):
                    verify(path, args.sha256[i] if args.sha256 else None)
                paths = args.archives
            else:
                paths = download(Path(tmp), args.month or ["all"])
            days = restore(paths, args.data, keep_existing=args.keep_existing)
        print(f"Verified {days} chart days in {args.data}", flush=True)
    if not args.no_start:
        start(args.data, args.live, False)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError) as error:
        sys.exit(f"Import failed: {error}")
