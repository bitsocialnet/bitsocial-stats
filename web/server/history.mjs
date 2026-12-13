import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { gunzip as unzip } from "node:zlib";
import { ARCHIVE_DAYS, RANGES, archiveTimeline } from "./ranges.mjs";

const gunzip = promisify(unzip);
const HOUR = 3600;
export const statusGroups = ["services", "routers", "nameResolvers", "gateways", "pubsubProviders"];

async function readDay(dir, day) {
  const data = JSON.parse(
    await gunzip(await readFile(path.join(dir, day + ".json.gz")), {
      maxOutputLength: 16 * 1024 * 1024,
    }),
  );
  for (const values of Object.values(data)) {
    if (
      !Array.isArray(values) ||
      values.length !== 24 ||
      !values.every((v) => v === null || Number.isFinite(v))
    ) {
      throw new Error("Invalid chart archive day " + day);
    }
  }
  return data;
}

// Read one UTC day at a time. Memory is bounded by the display grids, even for All.
// Gauges and rolling counts are sampled, never added across time. Uptime averages
// only observations, retaining sample counts for partial buckets and gaps.
function accumulate({ timeline, columns }, day, data) {
  const { start, end, step, points } = timeline;
  if (day + 86400 <= start) return;
  for (const [key, values] of Object.entries(data)) {
    if (key.startsWith("hours/")) continue;
    const status = key.startsWith("status/") || key.endsWith("/online");
    if (!columns.has(key)) {
      columns.set(key, {
        values: Array(points).fill(null),
        counts: status ? Array(points).fill(0) : null,
      });
    }
    const column = columns.get(key);
    for (let i = 0; i < values.length; i++) {
      const time = day + i * HOUR;
      const value = values[i];
      if (time < start || time >= end || value === null) continue;
      const index = Math.min(points - 1, Math.ceil((time - start) / step));
      if (status) {
        const hours = data["hours/" + key]?.[i] ?? 1;
        column.counts[index] += hours;
        column.values[index] = (column.values[index] ?? 0) + value * hours;
      } else {
        column.values[index] = value;
      }
    }
  }
}

// A live pass ends with its latest Prometheus readings. An offline replay
// uses the last recorded hour as that endpoint, even years after capture.
export async function readHistory(dir, end) {
  const days = (await readdir(dir))
    .filter((file) => /^\d+\.json\.gz$/.test(file))
    .map((file) => Number(file.split(".")[0]))
    .filter((day) => end === undefined || day < end)
    .sort((a, b) => a - b);
  if (!days.length) return null;
  const oldest = await readDay(dir, days[0]);
  const offset = Object.values(oldest).reduce((first, values) => {
    const i = values.findIndex((v) => v !== null);
    return i < 0 ? first : Math.min(first, i);
  }, 24);
  const first = days[0] + offset * HOUR;
  if (offset === 24) return null;
  let latest;
  if (end === undefined) {
    const day = days.at(-1);
    const newest = days.length === 1 ? oldest : await readDay(dir, day);
    const slot = Object.values(newest).reduce(
      (last, values) =>
        Math.max(
          last,
          values.findLastIndex((v) => v !== null),
        ),
      -1,
    );
    if (slot < 0) return null;
    end = day + slot * HOUR;
    latest = new Map(Object.entries(newest).map(([key, values]) => [key, values[slot]]));
  } else if (first >= end) return null;
  const grids = new Map();
  const views = new Map();
  for (const key of Object.keys(latest ? RANGES : ARCHIVE_DAYS)) {
    const timeline = archiveTimeline(key, end, first);
    if (!grids.has(timeline.start)) grids.set(timeline.start, { timeline, columns: new Map() });
    views.set(key, { timeline, columns: grids.get(timeline.start).columns, latest });
  }
  for (const day of days) {
    const data = day === days[0] ? oldest : await readDay(dir, day);
    for (const grid of grids.values()) accumulate(grid, day, data);
  }
  return views;
}

// Atomic file replacements update the directory mtime. No request can trigger a
// disk read, remote lookup or Prometheus query. Retry incomplete passes on the next tick.
export function createHistory(dir) {
  let last;
  let views;
  return async (at) => {
    const end = Math.floor(at / HOUR) * HOUR;
    let info;
    try {
      info = await stat(dir);
    } catch (error) {
      if (error.code === "ENOENT" && !views) return null;
      throw error;
    }
    const version = end + "/" + info.mtimeMs;
    if (last !== version) {
      views = await readHistory(dir, end);
      last = version;
    }
    return views;
  };
}

function extend(doc, prefix, { timeline, columns, latest: recorded }) {
  const { key, start, end, step, points } = timeline;
  const range = { key, start, end, step };
  const read = (id, recent, status) => {
    const column = columns.get(id);
    const history = column ? column.values.slice() : Array(points).fill(null);
    const latest = recorded ? (recorded.get(id) ?? null) : recent.at(-1);
    if (!status) {
      history[points - 1] = latest;
      return { history };
    }
    const counts = column ? column.counts.slice() : Array(points).fill(0);
    if (latest !== null) {
      const hours = recorded?.get("hours/" + id) ?? 1;
      history[points - 1] = (history.at(-1) ?? 0) + latest * hours;
      counts[points - 1] += hours;
    }
    const total = counts.reduce((a, b) => a + b, 0);
    const sum = history.reduce((a, b) => a + (b ?? 0), 0);
    return {
      history: history.map((v, i) => (counts[i] ? v / counts[i] : null)),
      uptime: total ? sum / total : null,
    };
  };
  const series = (base, input) =>
    Object.fromEntries(
      Object.entries(input).map(([name, values]) => [
        name,
        read(base + "/" + name, values, name === "online").history,
      ]),
    );
  if (doc.clients) {
    const output = {
      ...doc,
      range,
      clients: doc.clients.map((c) => ({ ...c, series: series("overview/" + c.id, c.series) })),
      peers: { ...doc.peers, series: series("peers", doc.peers.series) },
    };
    for (const group of statusGroups) {
      output[group] = doc[group].map((row) => ({
        ...row,
        ...read("status/" + group + "/" + row.id, row.history, true),
      }));
    }
    return output;
  }
  const output = { ...doc, range, series: series(prefix, doc.series) };
  if (doc.communities) {
    output.communities = doc.communities.map((row) => ({
      ...row,
      ...read("community/" + doc.client.id + "/" + row.address + "/online", row.history, true),
    }));
  }
  return output;
}

export function addArchiveViews(documents, views) {
  // The 7d view's final point covers the live hour. A fresh install without
  // any archive can still show the available 14d, with those exact dates.
  const suffix = views ? ":7d" : ":14d";
  for (const [name, doc] of [...documents]) {
    if (!name.endsWith(suffix)) continue;
    const base = name.slice(0, -suffix.length);
    const prefix = base.replaceAll(":", "/");
    for (const key of views?.keys() ?? Object.keys(ARCHIVE_DAYS)) {
      documents.set(
        base + ":" + key,
        views ? extend(doc, prefix, views.get(key)) : { ...doc, range: { ...doc.range, key } },
      );
    }
  }
}
