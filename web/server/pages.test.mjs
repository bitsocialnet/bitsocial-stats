import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadStaticFiles } from "./static-files.mjs";
import { after, before, test } from "node:test";
import { createServer as createViteServer } from "vite";
import { createStatsServer } from "./server.mjs";
import { createSnapshots } from "./snapshots.mjs";
import { createFixtureDashboard } from "./fixtures/dashboard.mjs";

let vite;
let renderPage;
before(async () => {
  vite = await createViteServer({
    configFile: fileURLToPath(new URL("../vite.config.ts", import.meta.url)),
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
  });
  ({ renderPage } = await vite.ssrLoadModule("/src/entry-server.tsx"));
});
after(async () => vite?.close());

const startServer = async (t, options = {}) => {
  const dashboard = createFixtureDashboard(options);
  const snapshots = createSnapshots({ dashboard });
  await snapshots.refresh();
  const template =
    '<!doctype html><html><head><title>Bitsocial Stats</title></head><body><div id="root"><!--stats-html--></div><!--stats-data--><script type="module" src="/assets/live.js"></script></body></html>';
  const server = createStatsServer({
    dashboard,
    snapshots,
    renderPage,
    staticFiles: new Map([
      ["/index.html", { body: Buffer.from(template), contentType: "text/html; charset=utf-8" }],
    ]),
    pageRoutes: new Set(["/", "/5chan", "/seedit"]),
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return {
    dashboard,
    snapshots,
    get: (path, options) => fetch(`http://127.0.0.1:${server.address().port}${path}`, options),
  };
};
const bootstrap = (html) =>
  JSON.parse(
    html.match(/<script type="application\/json" id="stats-bootstrap">([\s\S]*?)<\/script>/)[1],
  );

test("serves useful network and client HTML with native range links and readable chart data", async (t) => {
  const server = await startServer(t);
  for (const route of ["/", "/index.html", "/5chan", "/seedit/"]) {
    for (const range of ["6h", "24h", "7d", "14d", "30d", "90d", "1y", "5y", "all"]) {
      const response = await server.get(`${route}?range=${range}`);
      assert.equal(response.status, 200, `${route} ${range}`);
      const html = await response.text();
      assert.match(html, /<h1[^>]*>/);
      assert.match(html, /Total posts/);
      assert.match(html, /<svg/);
      assert.match(html, /View .* data<\/summary>/);
      assert.match(html, /Time \(UTC\)/);
      assert.match(html, /No data/); // missing samples stay missing in chart tables
      assert.match(html, /aria-label="Time range"/);
      assert.match(html, /href="[^"]*range=14d"/);
      assert.match(html, /href="[^"]*range=all" aria-label="All time"/);
      assert.match(html, /<time dateTime="/i);
      assert.doesNotMatch(html, /role="slider"|<button|<input/);
      assert.doesNotMatch(html, /needs JavaScript|Loading charts|Loading network stats/);
      assert.match(html, /src="\/assets\/live.js"/);
      assert.equal(bootstrap(html).documents[`/api/v1/overview?range=${range}`].range.key, range);
    }
  }
  assert.equal(server.dashboard.passes, 1, "visits must only read scheduled snapshots");
});

test("long charts use available dates, distinguish gaps and allow growth beyond 100%", async () => {
  const dashboard = createFixtureDashboard();
  const { documents } = await dashboard.documents();
  const overview = documents.get("overview:14d");
  const start = Date.UTC(2020, 0, 1) / 1000;
  const step = 14 * 86_400;
  const span = step * (overview.clients[0].series.postsLastDay.length - 1);
  overview.range = { key: "all", start, end: start + span, step };
  for (const { series } of overview.clients) {
    series.postsLastDay[0] = 30;
    series.postsLastDay[series.postsLastDay.length - 1] = 120;
    series.currentUsers[0] = null;
  }
  overview.services[0].history.fill(null);
  overview.services[0].uptime = null;
  const html = renderPage({
    location: "/?range=all",
    documents: { "/api/v1/overview?range=all": overview },
    fetchedAt: Date.now(),
  });
  const text = html.replace(/<[^>]+>/g, "");
  assert.match(text, /Charts from Jan 1, 2020 to .* UTC/);
  assert.match(text, /300% since Jan 1, 2020/);
  assert.match(text, /No comparison available/);
  assert.match(html, /Fixture service availability: No data in this range/);
  assert.match(html, />2023<\/span>/);
  assert.doesNotMatch(text, /all time ago|in the last all time/i);
});

test("network activity has linked community rankings and dated highs only for complete samples", async (t) => {
  const server = await startServer(t);
  const html = await (await server.get("/?range=7d")).text();
  assert.match(html, /Busiest communities/);
  assert.match(html, /All-time posts/);
  assert.match(html, /href="\/5chan\?range=7d&amp;community=biz.bso#communities"/);
  assert.match(html, /href="\/seedit\?range=7d&amp;community=askseedit.bso#communities"/);
  const initial = bootstrap(html);
  const summary = initial.documents["/api/v1/overview?range=7d"];
  summary.busiest = { reporting: 0, rows: [] };
  const [first, second] = summary.clients;
  first.series.totalPosts = [10, 10, 10];
  second.series.totalPosts = [20, 20, 20];
  first.series.postsLastDay = [2, 9, 7];
  second.series.postsLastDay = [2, null, 8];
  first.series.currentUsers = [1, 1, 1];
  second.series.currentUsers = [null, 1, 1];
  const changed = renderPage(initial);
  const when = new Date((summary.range.start + 2 * summary.range.step) * 1000).toISOString();
  assert.doesNotMatch(changed, /Busiest communities/);
  assert.equal((changed.match(/Chart high/g) ?? []).length, 1);
  assert.match(changed, /Chart high <span[^>]*>15<\/span>/);
  assert.ok(changed.includes(`dateTime="${when}"`));
  second.series.postsLastDay[2] = null;
  assert.doesNotMatch(renderPage(initial), /Chart high/);
});

test("community links and range links preserve drilldowns, including direct requests", async (t) => {
  const server = await startServer(t);
  const html = await (await server.get("/5chan?range=7d&community=biz.bso")).text();
  assert.match(html, /href="\/5chan\?range=14d&amp;community=biz.bso"/);
  assert.match(html, /href="\/5chan\?range=all&amp;community=biz.bso"/);
  const history = await (await server.get("/5chan?range=all&community=biz.bso")).text();
  assert.match(history, /href="\/seedit\?range=all"/);
  assert.match(history, /Charts from /);
  assert.ok(bootstrap(history).documents["/api/v1/clients/5chan/communities/biz.bso?range=all"]);
  assert.match(html, /Unique addresses, all time/);
  assert.match(html, /View .*pubsub peers data/);
  assert.ok(bootstrap(html).documents["/api/v1/clients/5chan/communities/biz.bso?range=7d"]);
  const seedit = await (await server.get("/seedit?community=askseedit.bso")).text();
  assert.match(seedit, /Unique addresses, all time/);
  assert.ok(
    bootstrap(seedit).documents["/api/v1/clients/seedit/communities/askseedit.bso?range=24h"],
  );
  for (const invalid of ["unknown.bso", "%E0%A4%A", "biz.bso%2Fextra"]) {
    assert.equal((await server.get(`/5chan?community=${invalid}`)).status, 404);
  }
  const normalized = await (await server.get("/5chan?range=invalid")).text();
  assert.equal(bootstrap(normalized).documents["/api/v1/clients/5chan?range=24h"].range.key, "24h");
  assert.equal(server.dashboard.passes, 1);
});

test("renders stale snapshots and a usable unavailable state without guessing values", async (t) => {
  const stale = await startServer(t, { generatedAt: "2000-01-01T00:00:00.000Z" });
  const oldHtml = await (await stale.get("/")).text();
  assert.match(oldHtml, /Not updating/);
  assert.match(oldHtml, /2000-01-01 00:00/);
  stale.dashboard.unavailable = true;
  await stale.snapshots.refresh();
  assert.match(await (await stale.get("/")).text(), /30K/);

  const empty = await startServer(t, { unavailable: true });
  for (const route of ["/", "/5chan", "/seedit"]) {
    const response = await empty.get(route);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("retry-after"), "30");
    const html = await response.text();
    assert.match(html, /Stats are unavailable/);
    assert.match(html, /Reload to retry/);
    assert.match(html, /aria-label="Views"/);
    assert.doesNotMatch(html, /Loading…|Loading network stats/);
  }
});

test("escapes community text in HTML and bootstrap JSON without corrupting literal replacements", async (t) => {
  const title = "</script><img src=x onerror=alert(1)> & \u2028 $& $` $'";
  const server = await startServer(t, { title });
  const html = await (await server.get("/5chan?community=biz.bso")).text();
  assert.doesNotMatch(html, /<img src=x|<script>alert/);
  assert.match(html, /&lt;\/script&gt;/);
  assert.equal(
    bootstrap(html).documents["/api/v1/clients/5chan?range=24h"].communities[0].title,
    title,
  );
  assert.equal((html.match(/id="stats-bootstrap"/g) ?? []).length, 1);
});

test("HEAD serves page headers without a body, and request render contexts stay separate", async (t) => {
  const server = await startServer(t);
  const head = await server.get("/5chan?range=7d", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.ok(Number(head.headers.get("content-length")) > 1000);
  assert.equal(await head.text(), "");
  const routes = ["/5chan?range=6h", "/seedit?range=14d&community=askseedit.bso", "/?range=7d"];
  const pages = await Promise.all(
    routes.map(async (route) => bootstrap(await (await server.get(route)).text())),
  );
  assert.deepEqual(
    pages.map(({ location }) => location),
    routes,
  );
  assert.equal(server.dashboard.passes, 1);
});

test("the live router and HTML render agree on the index.html overview alias", async (t) => {
  const server = await startServer(t);
  const initial = bootstrap(await (await server.get("/index.html")).text());
  const html = renderPage({ ...initial, location: "/index.html" });
  assert.match(html, /Bitsocial network<\/h1>/);
  assert.doesNotMatch(html, /Page not found/);
});

test("the private server-rendering bundle is never indexed as a public static file", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "stats-static-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.mkdir(path.join(directory, "server"));
  await fs.writeFile(path.join(directory, "server", "entry-server.js"), "private renderer");
  await fs.writeFile(path.join(directory, "index.html"), "dashboard");
  const files = loadStaticFiles(directory);
  assert.ok(files.has("/index.html"));
  assert.equal(files.has("/server/entry-server.js"), false);
});
