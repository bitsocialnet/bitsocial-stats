import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { createFixtureDashboard } from "./fixtures/dashboard.mjs";
import { addArchiveViews, createHistory } from "./history.mjs";
import { archiveTimeline } from "./ranges.mjs";

const day = 1800000000 - (1800000000 % 86400);
const values = (...items) => [...items, ...Array(24 - items.length).fill(null)];
async function temp(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "stats-history-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
test("long ranges include the first measurement but have no fixed lifespan", () => {
  const end = day + 30 * 365 * 86400;
  for (const [key, days] of Object.entries({
    "30d": 30,
    "90d": 90,
    "1y": 365,
    "5y": 1825,
    all: 30 * 365,
  })) {
    const g = archiveTimeline(key, end, day);
    assert.equal(g.start, end - days * 86400);
    assert.equal(g.start + (g.points - 1) * g.step, end);
    assert.ok(g.points <= 361);
  }
});
test("archive joins client, community, network and service history, without changing recent data", async (t) => {
  const dir = await temp(t);
  const data = {
    "overview/5chan/totalPosts": values(null, 0, null, 3),
    "client/5chan/totalReplies": values(null, 12, 14, 15),
    "community/5chan/biz.bso/activeDay": values(null, 5, 7, 11),
    "community/5chan/biz.bso/online": values(null, null, 0, 0.5),
    "status/services/fixture-service": values(null, 0, 0.5, null),
    "peers/pubsub": values(null, 1, 2, 3),
  };
  await writeFile(path.join(dir, day + ".json.gz"), gzipSync(JSON.stringify(data)));
  const now = day + 4 * 3600;
  const source = createHistory(dir);
  const grids = await source(now);
  assert.equal(await source(now + 15), grids);
  const { documents } = await createFixtureDashboard().documents(now);
  const recent = documents.get("overview:7d");
  const before = structuredClone(recent);
  addArchiveViews(documents, grids);
  const overview = documents.get("overview:all");
  assert.equal(overview.range.start, day + 3600);
  assert.deepEqual(overview.clients[0].series.totalPosts, [
    0,
    null,
    3,
    recent.clients[0].series.totalPosts.at(-1),
  ]);
  assert.deepEqual(overview.peers.series.pubsub.slice(0, 3), [1, 2, 3]);
  assert.equal(overview.services[0].uptime, 0.5);
  assert.deepEqual(overview.services[0].history, [0, 0.5, null, 1]);
  assert.deepEqual(documents.get("client:5chan:90d").series.totalReplies.slice(0, 3), [12, 14, 15]);
  const c = documents.get("community:5chan:biz.bso:1y");
  assert.deepEqual(c.series.activeDay.slice(0, 3), [5, 7, 11]);
  assert.deepEqual(c.series.online, documents.get("client:5chan:1y").communities[0].history);
  assert.deepEqual(recent, before);
  addArchiveViews(documents, grids);
  assert.deepEqual(documents.get("overview:all").services[0].history, [0, 0.5, null, 1]);
});
test("blank installs fall back to actual short history and corrupt files fail closed", async (t) => {
  const dir = await temp(t);
  const { documents } = await createFixtureDashboard().documents(day);
  const read = createHistory(dir);
  addArchiveViews(documents, await read(day));
  assert.deepEqual(documents.get("overview:all").range, {
    ...documents.get("overview:14d").range,
    key: "all",
  });
  await writeFile(path.join(dir, day - 86400 + ".json.gz"), gzipSync('{"peers/pubsub":[1]}'));
  await assert.rejects(read(day), /Invalid chart archive/);
});

test("a two-hour outage has the same weight as two healthy hourly intervals", async (t) => {
  const dir = await temp(t);
  const data = {
    "status/services/fixture-service": values(0, 1, 1),
    "hours/status/services/fixture-service": values(2),
  };
  await writeFile(path.join(dir, day + ".json.gz"), gzipSync(JSON.stringify(data)));
  const now = day + 3 * 3600;
  const { documents } = await createFixtureDashboard().documents(now);
  documents.get("overview:7d").services[0].history.fill(null);
  addArchiveViews(documents, await createHistory(dir)(now));
  const service = documents.get("overview:all").services[0];
  assert.deepEqual(service.history, [0, 1, 1, null]);
  assert.equal(service.uptime, 0.5);
});

test("two-hour bootstrap samples stay connected before a full month of history exists", async (t) => {
  const dir = await temp(t);
  const data = { "peers/pubsub": Array.from({ length: 24 }, (_, i) => (i % 2 === 0 ? 7 : null)) };
  await writeFile(path.join(dir, day + ".json.gz"), gzipSync(JSON.stringify(data)));
  const grid = (await createHistory(dir)(day + 14 * 86400)).get("all");
  assert.deepEqual(grid.columns.get("peers/pubsub").values.slice(0, 12), Array(12).fill(7));
});
