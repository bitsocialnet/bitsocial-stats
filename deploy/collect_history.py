"""Keep a self-hosted dashboard's imported chart history growing, without R2."""
import time
from pathlib import Path

from chart_archive import HOUR, atomic, capture, read_api

HISTORY = Path("/data/history")


def first_hour(folder, now):
    # The first Prometheus response can contain zeros for earlier hours.
    # Keep the boundary on restart so an interrupted writer can catch up.
    marker = folder / ".collection-start"
    if not marker.exists():
        atomic(marker, str(int(now) // HOUR * HOUR).encode())
    return int(marker.read_text())


def collect():
    def api(route, interval):
        return read_api(route, interval, origin="http://web:3000")

    since = first_hour(HISTORY, time.time())
    wait = since + HOUR + 360 - time.time()
    if wait > 0:
        print("Waiting for the first local hour to close")
        time.sleep(wait)
    while True:
        try:
            newest = capture(HISTORY, time.time(), charts=HISTORY, api=api, since=since)
            print("Recorded through UTC hour", newest)
            delay = 3600 - (time.time() - 360) % 3600
        except Exception as error:
            print("Waiting for local dashboard snapshots:", error)
            delay = 60
        time.sleep(delay)


if __name__ == "__main__":
    collect()
