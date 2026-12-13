"""Keep a self-hosted dashboard's imported chart history growing, without R2."""
import time
from pathlib import Path

from chart_archive import HOUR, capture, read_api

HISTORY = Path("/data/history")


def collect():
    def api(route, interval):
        return read_api(route, interval, origin="http://web:3000")

    # A fresh Prometheus can return zeros for hours before it started.
    # Never use these to rewrite the imported archive.
    since = int(time.time()) // HOUR * HOUR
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
