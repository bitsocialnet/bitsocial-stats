import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer } from "vite";
import { renderDownloadsPage } from "./downloads-page.mjs";
import { createFixtureDashboard } from "./fixtures/dashboard.mjs";

const generatedAt = "2026-12-13T00:20:00.000Z";
const full = {
  id: "all",
  bytes: 1048576,
  days: 32,
  start: Date.parse("2026-11-11T01:00Z") / 1000,
  end: Date.parse("2026-12-12T23:00Z") / 1000,
  sha256: "a".repeat(64),
  closed: false,
};

test("public ZIPs have permanent local links, UTC dates, checksums and offline instructions", () => {
  const december = Date.parse("2026-12-01T00:00Z") / 1000;
  const html = renderDownloadsPage({
    generatedAt,
    files: [
      { ...full, url: "https://example.test/private" },
      { ...full, id: "2026-11", end: december - 3600, days: 20, closed: true },
      { ...full, id: "2026-12", start: december, days: 12, sha256: "f".repeat(64) },
    ],
  });
  assert.doesNotMatch(html, /<script|example\.test/);
  assert.match(html, /href="\/downloads\/all.zip" download="bitsocial-stats-all.zip"/);
  assert.match(html, /Nov 11, 2026 – Dec 12, 2026 · 32 days/);
  assert.match(html, /December 2026 .*In progress/);
  assert.match(html, /November 2026<\/h3>/);
  assert.match(html, /href="\/downloads\/2026-12.zip"/);
  assert.match(html, /href="\/downloads\/SHA256SUMS"/);
  assert.match(html, /href="\/api\/v1\/archives"/);
  assert.match(html, /1,048,576 bytes/);
  assert.match(html, /<code>f{64}<\/code>/);
  assert.match(html, /python3 deploy\/import_history.py bitsocial-stats-all.zip --sha256 a{64}/);
});

test("an unpublished instance offers the public copy and instructions without broken ZIPs", () => {
  const html = renderDownloadsPage(null);
  assert.match(html, /https:\/\/stats.bitsocial.net\/downloads/);
  assert.match(html, /git clone https:\/\/github.com\/bitsocialnet\/bitsocial-stats.git/);
  assert.doesNotMatch(html, /href="\/downloads\//);
});

test("rejects malformed archive names or checksums before HTML interpolation", () => {
  for (const malformed of [{ id: "../raw" }, { sha256: "</code><script>" }]) {
    assert.throws(
      () =>
        renderDownloadsPage({
          generatedAt,
          files: [full, { ...full, id: "2026-11", ...malformed }],
        }),
      /Invalid public download/,
    );
  }
});

test("server-rendered dashboards distinguish offline archives from live monitoring", async (t) => {
  const vite = await createViteServer({
    configFile: fileURLToPath(new URL("../vite.config.ts", import.meta.url)),
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
  });
  t.after(() => vite.close());
  const { renderPage } = await vite.ssrLoadModule("/src/entry-server.tsx");
  const { documents } = await createFixtureDashboard({ generatedAt }).documents();
  const overview = documents.get("overview:all");
  const client = documents.get("client:5chan:all");
  const render = (location) =>
    renderPage({
      location,
      documents: {
        "/api/v1/overview?range=all": overview,
        "/api/v1/clients/5chan?range=all": client,
      },
      fetchedAt: Date.parse(generatedAt) + 86400000,
    });
  const live = render("/?range=all");
  assert.match(live, /href="\/downloads"/);
  assert.match(live, /All responding/);
  overview.services.push({ ...overview.services[0], id: "unknown", up: null });
  overview.network.servicesTotal = 2;
  assert.match(render("/?range=all"), /Some checks have no data/);
  overview.archived = client.archived = true;
  for (const path of ["/?range=all", "/5chan?range=all"]) {
    const html = render(path);
    assert.match(html, /Offline archive/);
    assert.match(html, /2026-12-13 UTC/);
    assert.match(html, /2026-12-13 00:20/);
    assert.doesNotMatch(
      html,
      /href="\/downloads"|Not updating|Totals are current|All respond|Peers now|0 peers in 0 countries/,
    );
  }
});
