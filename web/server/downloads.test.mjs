import test from "node:test";
import assert from "node:assert/strict";
import { createStatsServer } from "./server.mjs";
import { readCatalog } from "./downloads.mjs";

const signed =
  "https://" +
  "a".repeat(32) +
  ".r2.cloudflarestorage.com/bitsocial-stats/public/v1/slots/0/all.zip?X-Amz-Signature=test";
const input = (target = signed) =>
  JSON.stringify({
    version: 1,
    generatedAt: "2026-12-14T00:30:00Z",
    expires: 1800000000,
    slot: 0,
    signed: { all: target },
    files: [
      {
        id: "all",
        start: 1794358800,
        end: 1797138000,
        days: 33,
        bytes: 110000,
        sha256: "9".repeat(64),
        closed: false,
        private: "filtered",
      },
    ],
  });

test("accept the configured R2 bucket and reject bucket or key substitutions", () => {
  const source = JSON.parse(input(signed.replace("bitsocial-stats", "another-store")));
  assert.throws(() => readCatalog(JSON.stringify(source)));
  source.bucket = "another-store";
  const catalog = readCatalog(JSON.stringify(source));
  assert.equal(catalog.redirects.size, 1);
  assert.equal(catalog.manifest.bucket, undefined);
  source.bucket = "another-store/../private";
  assert.throws(() => readCatalog(JSON.stringify(source)));
});

test("only allow signed ZIPs under the public export prefix", () => {
  for (const path of [
    "https://example.com/",
    signed.replace("public/v1", "raw/v1"),
    signed.replace("slots/0", "slots/1"),
    signed.replace("https:", "http:"),
    signed.split("?")[0],
  ]) {
    assert.throws(() => readCatalog(input(path)));
  }
});

test("downloads support HEAD, stable links and offline checksums without exposing the internal catalog", async (t) => {
  const catalog = readCatalog(input());
  let current = catalog;
  const server = createStatsServer({ downloads: { get: () => current } });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const get = (path, method = "GET") =>
    fetch("http://127.0.0.1:" + server.address().port + path, { method, redirect: "manual" });
  for (const url of ["/downloads", "/api/v1/archives", "/downloads/SHA256SUMS"]) {
    const r = await get(url);
    assert.equal(r.status, 200);
    const body = await r.text();
    assert.ok(body.includes("9".repeat(64)));
    assert.doesNotMatch(body, /X-Amz-|filtered/);
  }
  const r = await get("/downloads/all.zip");
  assert.equal(r.status, 302);
  assert.equal(r.headers.get("Location"), signed);
  assert.equal(r.headers.get("Cache-Control"), "no-store");
  const head = await get("/downloads/all.zip", "HEAD");
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), "110000");
  assert.equal((await get("/downloads/all.zip", "POST")).status, 405);
  assert.equal((await get("/downloads/private.zip")).status, 404);
  current = null;
  assert.equal((await get("/downloads/all.zip")).status, 503);
  assert.match(await (await get("/downloads")).text(), /Downloads unavailable/);
});
