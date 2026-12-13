// Time ranges the dashboard offers. `step` sets the chart resolution (about 150 to 180 points);
// `resolution` is how finely each step is sampled when a status is averaged into uptime.
// Only these ranges are sent to Prometheus (15 days of local retention).
export const RECENT_RANGES = {
  "6h": { seconds: 6 * 3600, step: 120, resolution: 30 },
  "24h": { seconds: 24 * 3600, step: 600, resolution: 60 },
  "7d": { seconds: 7 * 86400, step: 3600, resolution: 300 },
  "14d": { seconds: 14 * 86400, step: 7200, resolution: 600 },
};

export const ARCHIVE_DAYS = { "30d": 30, "90d": 90, "1y": 365, "5y": 1825, all: Infinity };
export const RANGES = { ...RECENT_RANGES, ...ARCHIVE_DAYS };

export const DEFAULT_RANGE = "24h";

// The server rebuilds its snapshots once per window. Every pass reads current values at the
// window's boundary (`at`), shared by all ranges. Each range's chart points sit on a grid of its
// step that ends on the last step boundary, so a range's history only changes once per step.
export const SNAPSHOT_SECONDS = 30;

export const getTimeline = (rangeKey, nowSeconds = Date.now() / 1000) => {
  const range = RECENT_RANGES[rangeKey];
  if (!range) {
    // Standalone sample dashboards have one year of fixture history.
    const end = Math.floor(nowSeconds / 3600) * 3600;
    return archiveTimeline(rangeKey, end, end - 365 * 86400);
  }
  const at = Math.floor(nowSeconds / SNAPSHOT_SECONDS) * SNAPSHOT_SECONDS;
  const end = Math.floor(at / range.step) * range.step;
  return {
    key: rangeKey,
    at,
    start: end - range.seconds,
    end,
    step: range.step,
    resolution: range.resolution,
    points: range.seconds / range.step + 1,
  };
};

// Cover both endpoints, even for an odd number of hours, with bounded work per chart.
// A long range starts when observations actually began. All has no time limit.
export function archiveTimeline(key, end, first) {
  const window = RECENT_RANGES[key]?.seconds ?? ARCHIVE_DAYS[key] * 86400;
  const start = Math.max(first, end - window);
  const span = end - start;
  if (!span) return { key, start, end, step: 3600, points: 1, at: end };
  // A new installation can have only the 14d grid beyond its first week.
  // Avoid inserting an empty hour between each pair of those two-hour readings.
  const minStep = span > 7 * 86400 ? 7200 : 3600;
  const intervals = Math.min(360, Math.max(1, Math.floor(span / minStep)));
  const step = span / intervals;
  return { key, start, end, step, points: intervals + 1, at: end };
}
