"""Portable v1 public metrics. No R2, credentials or external dependencies needed."""

import gzip
import hashlib
import io
import json
import math
import re
from datetime import datetime, timezone

DAY = 86400
MAX_MEMBER = 16 * 1024 * 1024
SHA256 = re.compile(r"[a-f0-9]{64}")
FILE_ID = re.compile(r"all|[0-9]{4}-(?:0[1-9]|1[0-2])")
MEMBER = re.compile(r"(history|minutes)/([1-9][0-9]{8,10})\.json\.gz")
ADDRESS = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,199}")
METRICS = {
    "peers": {"pubsub", "pubsubProviders", "ipnsProviders", "browserProviders"},
    "overview": {"communitiesOnline", "currentUsers", "postsLastDay", "totalPosts"},
    "client": {"activeDay", "activeWeek", "activeMonth", "posts", "replies",
               "communitiesOnline", "totalPosts", "totalReplies"},
    "community": {"activeDay", "activeWeek", "activeMonth", "online", "posts", "replies", "pubsubPeers"},
}
GROUPS = ("services", "routers", "nameResolvers", "gateways", "pubsubProviders")


def month(day):
    return datetime.fromtimestamp(day, timezone.utc).strftime("%Y-%m")


def checksum(stream):
    h = hashlib.sha256()
    for chunk in iter(lambda: stream.read(1024 * 1024), b""):
        h.update(chunk)
    return h.hexdigest()


def encode(value):
    return json.dumps(value, separators=(",", ":"), sort_keys=True, allow_nan=False).encode()


def public_keys(api):
    """Only numeric series for names and endpoints already listed on the public site."""
    overview = api("overview", "7d")
    keys = {"peers/" + k for k in METRICS["peers"]}
    for client in overview["clients"]:
        slug = client["id"]
        if not ADDRESS.fullmatch(slug):
            raise ValueError("Invalid client ID")
        for group in ["client", "overview"]:
            keys.update(f"{group}/{slug}/{k}" for k in METRICS[group])
        for row in api("clients/" + slug, "7d")["communities"]:
            address = row["address"]
            if not ADDRESS.fullmatch(address):
                raise ValueError("Invalid community address")
            keys.update(f"community/{slug}/{address}/{k}" for k in METRICS["community"])
    for group in GROUPS:
        for row in overview[group]:
            name = row["id"]
            if not re.fullmatch(r"(?:https?://)?[A-Za-z0-9._-]+(?::[0-9]+)?(?:/[A-Za-z0-9_.-]*)*", name):
                raise ValueError("Unsafe public service identifier")
            keys.add(f"status/{group}/{name}")
    return keys | {"hours/" + key for key in keys if key.startswith("status/") or key.endswith("/online")}


def read_day(data, day, kind, allowed=None):
    """Reject nonnumeric fields, oversized payloads and malformed time grids."""
    if day % DAY or not 946684800 <= day <= 32503680000:
        raise ValueError("Invalid UTC day")
    with gzip.GzipFile(fileobj=io.BytesIO(data)) as g:
        content = g.read(MAX_MEMBER + 1)
    if len(content) > MAX_MEMBER:
        raise ValueError("Oversized day")
    doc = json.loads(content)
    size = 24
    columns = doc
    if kind == "minutes":
        if not isinstance(doc, dict) or set(doc) != {"timestamps", "series"}:
            raise ValueError("Invalid minute sample")
        columns, times = doc["series"], doc["timestamps"]
        if not isinstance(times, list) or not 1 <= len(times) <= 5000:
            raise ValueError("Invalid sample count")
        for i, stamp in enumerate(times):
            if (type(stamp) is not int or not day * 1000 <= stamp < (day + DAY) * 1000
                    or (i and stamp <= times[i-1])):
                raise ValueError("Invalid observation time")
        size = len(times)
    if not isinstance(columns, dict) or not columns:
        raise ValueError("Missing metrics")
    for key, values in columns.items():
        if (allowed is not None and key not in allowed) or not re.fullmatch(r"[a-zA-Z0-9_:/.-]{1,512}", key):
            raise ValueError("Unexpected metric")
        if (not isinstance(values, list) or len(values) != size or
                any(v is not None and (type(v) not in (int, float) or not math.isfinite(v)) for v in values)):
            raise ValueError("Invalid numeric observations")
    return doc
