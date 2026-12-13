"""Build small, UTC-day columns from the public server's cached chart documents."""

import bisect
import gzip
import json
import os
import re
import tempfile
import urllib.parse
import urllib.request
from datetime import datetime

from raw_archive import HOUR, MONITOR, VOLUMES

CHARTS = VOLUMES / "deploy_bitsocial-stats-monitor-exports/_data/history"
DAY = 24 * HOUR


def atomic(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        f.write(data)
    os.replace(f.name, path)


def read_api(route, interval, origin="http://127.0.0.1:3302"):
    url = f"{origin}/api/v1/{route}?range={interval}"
    with urllib.request.urlopen(url, timeout=10) as response:
        return json.load(response)


def series(api, interval):
    overview = api("overview", interval)

    def columns(doc, prefix, items):
        grid = doc["range"]
        if grid != overview["range"] or grid["step"] != (HOUR if interval == "7d" else 2 * HOUR):
            raise ValueError("Inconsistent chart grid, retry after the snapshot pass")
        for metric, values in items.items():
            if grid["start"] + (len(values) - 1) * grid["step"] != grid["end"]:
                raise ValueError(f"Invalid series {prefix}/{metric}")
            # The very last point represents pass time, not a completed interval.
            for i, value in enumerate(values[:-1]):
                if value is not None:
                    yield grid["start"] + i * grid["step"], f"{prefix}/{metric}", value

    yield from columns(overview, "peers", overview["peers"]["series"])
    for group in ("services", "routers", "nameResolvers", "gateways", "pubsubProviders"):
        for row in overview[group]:
            yield from columns(overview, f"status/{group}", {row["id"]: row["history"]})
    for summary in overview["clients"]:
        client = summary["id"]
        yield from columns(overview, f"overview/{client}", summary["series"])
        route = "clients/" + urllib.parse.quote(client, safe="")
        view = api(route, interval)
        yield from columns(view, f"client/{client}", view["series"])
        for row in view["communities"]:
            address = row["address"]
            detail = api(route + "/communities/" + urllib.parse.quote(address, safe=""), interval)
            yield from columns(detail, f"community/{client}/{address}", detail["series"])


def monitor_values(doc):
    # The old monitor has counts but no authoritative fetch-success signal.
    # Never infer availability, or fill missing observations with zero.
    for label, field in {
        "pubsub": "pubsubPeerCount",
        "pubsubProviders": "pubsubHttpRoutersPeerCount",
        "ipnsProviders": "ipnsHttpRoutersPeerCount",
        "browserProviders": "ipnsCidHttpRoutersBrowserPeerCount",
    }.items():
        yield f"peers/{label}", doc["network"].get(field)

    def metrics(stats):
        for key, field in [
            ("posts", "dayPostCount"), ("replies", "dayReplyCount"),
            ("activeDay", "dayActiveUserCount"), ("activeWeek", "weekActiveUserCount"),
            ("activeMonth", "monthActiveUserCount"),
        ]:
            yield key, stats.get(field)

    for client, entry in doc["clients"].items():
        stats = entry.get("communityStats") or {}
        for key, count in metrics(stats):
            yield f"client/{client}/{key}", count
        yield f"client/{client}/totalPosts", stats.get("allPostCount")
        yield f"client/{client}/totalReplies", stats.get("allReplyCount")
        yield f"overview/{client}/currentUsers", stats.get("weekActiveUserCount")
        for key, window in (("totalPosts", "all"), ("postsLastDay", "day")):
            posts, replies = stats.get(window + "PostCount"), stats.get(window + "ReplyCount")
            if posts is not None and replies is not None:
                yield f"overview/{client}/{key}", posts + replies
    for address, entry in doc["communities"].items():
        prefix = f"community/{entry['clientId']}/{address}"
        yield f"{prefix}/pubsubPeers", entry.get("pubsubPeerCount")
        for key, count in metrics(entry.get("communityStats") or {}):
            yield f"{prefix}/{key}", count


def backfill(folders, until):
    files = {}
    for folder in folders:
        if folder.is_dir():
            for name in os.listdir(folder):
                if re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z", name):
                    files[name] = folder
    names = sorted(files)
    if not names:
        return
    times = [datetime.fromisoformat(n.replace("Z", "+00:00")).timestamp() for n in names]
    for stamp in range((int(times[0]) // HOUR + 1) * HOUR, until, HOUR):
        i = bisect.bisect_right(times, stamp) - 1
        if i >= 0 and stamp - times[i] <= 180:
            for key, value in monitor_values(json.loads((files[names[i]] / names[i]).read_bytes())):
                if value is not None:
                    yield stamp, key, value


def capture(root, now, *, charts=CHARTS, api=read_api, monitor=MONITOR, bootstrap=False, since=0):
    charts.mkdir(parents=True, exist_ok=True)
    days = {}

    def record(samples, hours=1):
        newest = 0
        for stamp, key, value in samples:
            if stamp < since:
                continue
            day = stamp // DAY * DAY
            if day not in days:
                path = charts / f"{day}.json.gz"
                days[day] = json.loads(gzip.decompress(path.read_bytes())) if path.exists() else {}
            slot = (stamp - day) // HOUR
            columns = days[day]
            columns.setdefault(key, [None] * 24)[slot] = value
            # Older availability averages span two hours. A finer observation
            # supersedes only the matching sample, including its weight.
            if key.startswith("status/") or key.endswith("/online"):
                weights = "hours/" + key
                if hours != 1:
                    columns.setdefault(weights, [None] * 24)[slot] = hours
                elif weights in columns:
                    columns[weights][slot] = None
                    if not any(columns[weights]):
                        del columns[weights]
            newest = max(newest, stamp)
        return newest

    if bootstrap:
        record(backfill((monitor, root / "bootstrap/monitor"), now // HOUR * HOUR))
        record(series(api, "14d"), hours=2)
    newest = record(series(api, "7d"))
    if newest < now - 3 * HOUR:
        raise RuntimeError("Missing or stale chart source")
    for day, data in sorted(days.items()):
        out = charts / f"{day}.json.gz"
        raw = json.dumps(data, separators=(",", ":"), sort_keys=True, allow_nan=False).encode()
        packed = gzip.compress(raw, compresslevel=5, mtime=0)
        if not out.exists() or out.read_bytes() != packed:
            atomic(out, packed)
    return newest
