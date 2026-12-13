import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { statsClients } from "../../shared/stats-queries.mjs";
import { RANGES } from "./ranges.mjs";
import { createReplayDashboard } from "./replay.mjs";

const day = Date.UTC(2021, 2, 4) / 1000;
const hour = 3600;
const values = (...samples) => [...samples, ...Array(24 - samples.length).fill(null)];
const save = (dir, stamp, data) =>
  writeFile(path.join(dir, stamp + ".json.gz"), gzipSync(JSON.stringify(data)));

async function options(t) {
  const historyDir = await mkdtemp(path.join(tmpdir(), "stats-replay-"));
  t.after(() => rm(historyDir, { recursive: true, force: true }));
  return {
    historyDir,
    monitoring: {
      serviceProbes: [{ id: "probe", url: "https://example.org/" }],
      chainProviders: { eth: { urls: ["viem"] } },
    },
    clients: statsClients,
    communityLists: {
      "5chan": [{ address: "biz.bso", title: "Finance" }],
      seedit: [{ address: "memes.bso" }],
    },
  };
}

test("replays every range at the final observation and never needs a running monitor", async (t) => {
  const config = await options(t);
  await save(config.historyDir, day, { "overview/5chan/totalPosts": values(null, 12) });
  const lastDay = day + 50 * 86400;
  await save(config.historyDir, lastDay, {
    "overview/5chan/totalPosts": values(13, null, 17),
    "overview/seedit/totalPosts": values(2, null, 3),
    "overview/5chan/postsLastDay": values(0, 0, 4),
    "overview/5chan/currentUsers": values(3, 3, 5),
    "client/5chan/posts": values(1, 0, 3),
    "community/5chan/biz.bso/posts": values(1, 0, 3),
    "community/5chan/biz.bso/replies": values(1, null, 1),
    "community/5chan/biz.bso/activeWeek": values(3, 3, 5),
    "community/5chan/biz.bso/online": values(0, null, 1),
    "community/seedit/memes.bso/online": values(null, 0, 0.5),
    "peers/pubsub": values(10, 10, 0),
    "status/services/probe": values(0, 1, 1),
    "hours/status/services/probe": values(null, null, 2),
    "status/nameResolvers/viem": values(1, 1, 0),
  });
  const dashboard = await createReplayDashboard(config);
  assert.equal(dashboard.hasClient("5chan"), true);
  assert.equal(dashboard.hasCommunity("5chan", "biz.bso"), true);
  assert.equal(dashboard.hasCommunity("seedit", "biz.bso"), false);
  const { documents, errors } = await dashboard.documents(Date.now() / 1000);
  assert.deepEqual(errors, []);
  assert.equal(documents.size, 5 * Object.keys(RANGES).length);
  const end = lastDay + 2 * hour;
  for (const doc of documents.values()) {
    assert.equal(doc.archived, true);
    assert.equal(doc.generatedAt, new Date(end * 1000).toISOString());
    assert.equal(doc.range.end, end);
  }
  for (const key of Object.keys(RANGES)) {
    const overview = documents.get("overview:" + key);
    const client = documents.get("client:5chan:" + key);
    const detail = documents.get("community:5chan:biz.bso:" + key);
    assert.deepEqual(client.range, overview.range);
    assert.deepEqual(detail.range, client.range);
    assert.equal(overview.range.key, key);
    assert.equal(overview.network.totalPosts, 20);
    assert.equal(overview.network.peers.pubsub, 0);
    assert.equal(overview.network.servicesUp, 1);
    assert.equal(overview.services[0].uptime, 0.75);
    assert.equal(overview.services[0].latency, null);
    assert.equal(overview.nameResolvers[0].up, 0);
    assert.equal(overview.clients[1].statuses[0].online, null);
    assert.equal(overview.busiest.reporting, 1);
    assert.equal(overview.busiest.rows[0].postsLastDay, 4);
    assert.equal(client.totals.totalPosts, 17);
    assert.equal(client.communities[0].currentUsers, 5);
    assert.equal(client.communities[0].posts, null);
    assert.equal(client.communities[0].online, 1);
    assert.equal(client.communities[0].uptime, 0.5);
    assert.deepEqual(client.communities[0].history, detail.series.online);
    assert.equal(detail.series.posts.at(-1), 3);
  }
  assert.equal(documents.get("overview:all").range.start, day + hour);
  assert.equal(documents.get("overview:30d").range.start, end - 30 * 86400);
  assert.equal(documents.get("overview:6h").range.start, end - 6 * hour);
  assert.deepEqual(documents.get("overview:6h").clients[0].series.totalPosts, [
    null,
    null,
    null,
    null,
    13,
    null,
    17,
  ]);
});

test("supports a single recorded hour and rejects an empty archive", async (t) => {
  const config = await options(t);
  await assert.rejects(createReplayDashboard(config), /No recorded measurements/);
  await save(config.historyDir, day, { "peers/pubsub": values(null, 0) });
  const { documents } = await (await createReplayDashboard(config)).documents();
  const overview = documents.get("overview:24h");
  assert.equal(overview.range.start, day + hour);
  assert.equal(overview.range.end, day + hour);
  assert.ok(overview.range.step > 0);
  assert.deepEqual(overview.peers.series.pubsub, [0]);
  assert.equal(overview.network.totalPosts, null);
  assert.equal(overview.services[0].up, null);
});
