import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import monitorConfig from "../../monitor/config.js";
import { statsClients } from "../../shared/stats-queries.mjs";
import { loadCommunityLists } from "./communities.mjs";
import { createDashboard, documentKey } from "./dashboard.mjs";
import {
  FIVE_CHAN_BOARDS_KEY,
  FIVE_CHAN_BOARDS_SECONDS,
  FIVE_CHAN_STATS_KEY,
  createFiveChanBoardsSource,
} from "./five-chan-boards.mjs";
import { serveDownloads, watchCatalog } from "./downloads.mjs";
import { createReplayDashboard } from "./replay.mjs";
import { createHistory } from "./history.mjs";
import { renderSnapshotPage } from "./pages.mjs";
import { createPrometheusClient } from "./prometheus.mjs";
import { DEFAULT_RANGE, RANGES, SNAPSHOT_SECONDS } from "./ranges.mjs";
import {
  SEEDIT_COMMUNITIES_KEY,
  SEEDIT_COMMUNITIES_SECONDS,
  createSeeditCommunitiesSource,
} from "./seedit-communities.mjs";
import { createSnapshots } from "./snapshots.mjs";
import { loadStaticFiles } from "./static-files.mjs";

// Serves stats.bitsocial.net: the built dashboard plus a read-only JSON API. The server builds
// every API document from Prometheus on its own schedule and answers from those snapshots, so the
// number of visitors never changes the load on Prometheus.

// Grafana shared-dashboard links from before this dashboard replaced them.
const legacyDashboardPaths = new Map([
  ["e9277bcc0c421ddcacd29f591466678c", "/"],
  ["fa6f2225e0ea98e116fb6f85d84e0186", "/5chan"],
  ["c770d7565c18df52dd26461c9191e05d", "/seedit"],
]);

const securityHeaders = {
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Content-Type-Options": "nosniff",
};

const pageHeaders = {
  ...securityHeaders,
  "Cache-Control": "no-cache",
  "Content-Security-Policy":
    "default-src 'self'; base-uri 'self'; connect-src 'self'; font-src 'self' https://fonts.gstatic.com; form-action 'none'; frame-ancestors 'none'; img-src 'self' data:; object-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
};

const sendJson = (response, status, body, headers = {}) => {
  response.writeHead(status, {
    ...securityHeaders,
    "Content-Type": "application/json; charset=utf-8",
    ...headers,
  });
  response.end(JSON.stringify(body));
};

const acceptsGzip = (header = "") =>
  header.split(",").some((part) => {
    const [coding, ...params] = part.split(";").map((value) => value.trim());
    const quality = params.find((param) => param.startsWith("q="));
    return coding.toLowerCase() === "gzip" && (!quality || Number(quality.slice(2)) > 0);
  });

// Public, read-only data that the 5chan and Seedit apps read from any origin (web forks, Android,
// Electron).
const publicReadHeaders = { "Access-Control-Allow-Origin": "*" };

// Lets Cloudflare keep serving an expired app document for up to 10 minutes while it refetches in
// the background, so the first visitor after each expiry does not wait for this server. Only
// Cloudflare reads this header and it does not forward it, so browsers still follow Cache-Control.
// 5chan discards snapshots older than an hour.
const appEdgeHeaders = (maxAge) => ({
  "Cloudflare-CDN-Cache-Control": `max-age=${maxAge}, stale-while-revalidate=600`,
});

const sendSnapshot = (
  request,
  response,
  snapshot,
  { maxAge = SNAPSHOT_SECONDS, headers: extraHeaders = {} } = {},
) => {
  const headers = {
    ...securityHeaders,
    ...extraHeaders,
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": `public, max-age=${maxAge}`,
    ETag: snapshot.etag,
    Vary: "Accept-Encoding",
  };
  const cachedTags = request.headers["if-none-match"]?.split(",").map((tag) => tag.trim()) || [];
  if (cachedTags.includes(snapshot.etag)) {
    response.writeHead(304, headers);
    response.end();
    return;
  }
  // Compressed once per snapshot, so Caddy passes it through instead of encoding every response.
  const gzip = acceptsGzip(request.headers["accept-encoding"]);
  const body = gzip ? snapshot.gzip : snapshot.json;
  response.writeHead(200, {
    ...headers,
    ...(gzip && { "Content-Encoding": "gzip" }),
    "Content-Length": body.length,
  });
  response.end(request.method === "HEAD" ? undefined : body);
};

const sendUnavailable = (response, headers = {}) =>
  sendJson(
    response,
    502,
    { error: "Stats data is temporarily unavailable." },
    { ...headers, "Cache-Control": "no-store" },
  );

export const createStatsServer = ({
  dashboard,
  snapshots,
  fiveChanBoards,
  seeditCommunities,
  staticFiles,
  pageRoutes,
  downloads,
  renderPage,
}) => {
  // The documents the apps' home pages read, each from its own snapshot store: 5chan's Popular
  // Threads box reads the boards, its Stats box the much smaller stats, and Seedit's Recent posts
  // card the communities.
  const appDocuments = new Map([
    [
      "/api/v1/5chan/boards",
      { store: fiveChanBoards, key: FIVE_CHAN_BOARDS_KEY, maxAge: FIVE_CHAN_BOARDS_SECONDS },
    ],
    [
      "/api/v1/5chan/stats",
      { store: fiveChanBoards, key: FIVE_CHAN_STATS_KEY, maxAge: FIVE_CHAN_BOARDS_SECONDS },
    ],
    [
      "/api/v1/seedit/communities",
      { store: seeditCommunities, key: SEEDIT_COMMUNITIES_KEY, maxAge: SEEDIT_COMMUNITIES_SECONDS },
    ],
  ]);

  // Takes no parameters: any query string is ignored.
  const handleAppDocument = async (request, response, { store, key, maxAge }) => {
    const snapshot = await store.get(key);
    if (!snapshot) {
      sendUnavailable(response, publicReadHeaders);
      return;
    }
    sendSnapshot(request, response, snapshot, {
      maxAge,
      headers: { ...publicReadHeaders, ...appEdgeHeaders(maxAge) },
    });
  };

  const handleApi = async (request, pathname, searchParams, response) => {
    const appDocument = appDocuments.get(pathname);
    if (appDocument?.store) {
      await handleAppDocument(request, response, appDocument);
      return;
    }

    const rangeKey = searchParams.get("range") || DEFAULT_RANGE;
    if (!Object.hasOwn(RANGES, rangeKey)) {
      sendJson(response, 400, {
        error: `range must be one of ${Object.keys(RANGES).join(", ")}`,
      });
      return;
    }

    const [, , , view, clientId, child, encodedAddress, ...rest] = pathname.split("/");
    let key;
    if (view === "overview" && clientId === undefined) {
      key = documentKey.overview(rangeKey);
    } else if (view === "clients" && dashboard.hasClient(clientId) && child === undefined) {
      key = documentKey.client(clientId, rangeKey);
    } else if (
      view === "clients" &&
      dashboard.hasClient(clientId) &&
      child === "communities" &&
      encodedAddress &&
      rest.length === 0
    ) {
      let address;
      try {
        address = decodeURIComponent(encodedAddress);
      } catch {
        address = undefined;
      }
      if (!address || !dashboard.hasCommunity(clientId, address)) {
        sendJson(response, 404, { error: "unknown community" });
        return;
      }
      key = documentKey.community(clientId, address, rangeKey);
    } else {
      sendJson(response, 404, { error: "not found" });
      return;
    }

    const snapshot = await snapshots.get(key);
    if (!snapshot) {
      sendUnavailable(response);
      return;
    }
    sendSnapshot(request, response, snapshot);
  };

  const handleRequest = async (request, response) => {
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { ...securityHeaders, Allow: "GET, HEAD" });
      response.end();
      return;
    }

    let url;
    try {
      url = new URL(request.url, "http://localhost");
    } catch {
      response.writeHead(400, securityHeaders);
      response.end();
      return;
    }
    const { pathname, searchParams } = url;

    if (pathname === "/healthz") {
      response.writeHead(200, { ...securityHeaders, "Content-Type": "text/plain" });
      response.end("ok\n");
      return;
    }

    if (
      pathname === "/downloads" ||
      pathname.startsWith("/downloads/") ||
      pathname === "/api/v1/archives"
    ) {
      serveDownloads(request, response, pathname, downloads?.get(), pageHeaders);
      return;
    }

    if (pathname.startsWith("/api/v1/")) {
      await handleApi(request, pathname, searchParams, response);
      return;
    }

    const legacyMatch = pathname.match(/^\/public-dashboards\/([0-9a-f]+)\/?$/);
    if (legacyMatch && legacyDashboardPaths.has(legacyMatch[1])) {
      response.writeHead(301, {
        ...securityHeaders,
        Location: legacyDashboardPaths.get(legacyMatch[1]),
      });
      response.end();
      return;
    }

    const routePath = pathname.length > 1 ? pathname.replace(/\/$/, "") : pathname;
    const file = pageRoutes.has(routePath)
      ? staticFiles.get("/index.html")
      : staticFiles.get(pathname);
    if (!file) {
      response.writeHead(404, { ...securityHeaders, "Content-Type": "text/plain; charset=utf-8" });
      response.end("Not found\n");
      return;
    }

    const isPage = file.contentType.startsWith("text/html");
    let body = file.body;
    let status = 200;
    // /index.html is another route to the network overview, rather than an empty app shell.
    if (isPage && renderPage && (pageRoutes.has(routePath) || routePath === "/index.html")) {
      const rendered = await renderSnapshotPage({
        dashboard,
        snapshots,
        renderPage,
        template: body.toString(),
        pathname: routePath === "/index.html" ? "/" : routePath,
        searchParams,
      });
      if (!rendered) {
        response.writeHead(404, {
          ...securityHeaders,
          "Content-Type": "text/plain; charset=utf-8",
        });
        response.end(request.method === "HEAD" ? undefined : "Unknown community\n");
        return;
      }
      ({ body, status } = rendered);
    }
    response.writeHead(status, {
      ...(isPage ? pageHeaders : { ...securityHeaders, "Cache-Control": file.cacheControl }),
      "Content-Type": file.contentType,
      "Content-Length": body.length,
      ...(status === 503 && {
        "Cache-Control": "no-store",
        "Retry-After": String(SNAPSHOT_SECONDS),
      }),
    });
    response.end(request.method === "HEAD" ? undefined : body);
  };

  return http.createServer((request, response) => {
    handleRequest(request, response).catch((error) => {
      console.error(error);
      if (!response.headersSent) {
        response.writeHead(500, securityHeaders);
      }
      response.end();
    });
  });
};

const main = async () => {
  const serverDir = path.dirname(fileURLToPath(import.meta.url));
  const distDir = path.resolve(
    process.env.BITSOCIAL_STATS_WEB_DIST || path.join(serverDir, "..", "dist"),
  );
  const prometheusUrl = process.env.BITSOCIAL_STATS_PROMETHEUS_URL || "http://127.0.0.1:9091";
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || "127.0.0.1";

  const { monitoring } = monitorConfig;
  const clientIds = new Set(monitoring.clients.map(({ id }) => id));
  const clients = statsClients.filter(({ id }) => clientIds.has(id));
  const replay = process.env.BITSOCIAL_STATS_REPLAY === "1";
  const exportsDir = path.resolve(serverDir, "../../monitor/exports");
  const historyDir = process.env.BITSOCIAL_STATS_HISTORY_DIR ?? path.join(exportsDir, "history");
  const sources = { monitoring, clients, communityLists: loadCommunityLists(monitoring.clients) };
  const dashboard = replay
    ? await createReplayDashboard({ ...sources, historyDir })
    : createDashboard({
        ...sources,
        prometheus: createPrometheusClient({ baseUrl: prometheusUrl }),
        history: createHistory(historyDir),
      });
  const downloads = replay ? undefined : watchCatalog(path.join(exportsDir, "downloads-v1.json"));

  // The API also runs without a built UI, behind the Vite dev server.
  const staticFiles = fs.existsSync(path.join(distDir, "index.html"))
    ? loadStaticFiles(distDir)
    : new Map();
  const index = staticFiles.get("/index.html");
  if (replay && index) {
    index.body = Buffer.from(
      index.body.toString().replace(/<link\b[^>]*href="https:\/\/fonts\.[^"]+"[^>]*>/g, ""),
    );
  }
  if (staticFiles.size === 0) {
    console.warn(`no built dashboard in ${distDir}; serving the API only`);
  }

  const rendererPath = path.join(distDir, "server", "entry-server.js");
  const renderer =
    staticFiles.size && fs.existsSync(rendererPath)
      ? await import(pathToFileURL(rendererPath).href)
      : null;
  if (staticFiles.size && !renderer) {
    console.warn(`no server renderer in ${distDir}; rebuild the dashboard to serve HTML snapshots`);
  }
  const snapshots = createSnapshots({ dashboard });
  const startedAt = Date.now();
  if (replay) {
    await snapshots.refresh();
    console.log("Serving imported archive with", snapshots.size, "documents");
  } else {
    snapshots
      .start()
      .then(() =>
        console.log(
          `stats snapshots: first pass built ${snapshots.size} documents in ${Date.now() - startedAt}ms`,
        ),
      );
  }
  // Separate stores, so a missing boards or communities file never delays or masks the Prometheus
  // views or the other file. Reading a local file takes milliseconds, so while there is none a
  // request answers 502 within a second rather than waiting out the store's retry interval.
  const fiveChanBoards = createSnapshots({
    dashboard: createFiveChanBoardsSource({ filePath: monitorConfig.fiveChanBoardsPath }),
    windowSeconds: FIVE_CHAN_BOARDS_SECONDS,
    firstPassWaitSeconds: 1,
  });
  if (!replay) fiveChanBoards.start();
  const seeditCommunities = createSnapshots({
    dashboard: createSeeditCommunitiesSource({ filePath: monitorConfig.seeditCommunitiesPath }),
    windowSeconds: SEEDIT_COMMUNITIES_SECONDS,
    firstPassWaitSeconds: 1,
  });
  if (!replay) seeditCommunities.start();

  const server = createStatsServer({
    dashboard,
    snapshots,
    fiveChanBoards: replay ? undefined : fiveChanBoards,
    seeditCommunities: replay ? undefined : seeditCommunities,
    downloads,
    staticFiles,
    pageRoutes: new Set(["/", ...clients.map(({ id }) => `/${id}`)]),
    renderPage: renderer?.renderPage,
  });
  server.listen(port, host, () => {
    console.log(`stats web listening on http://${host}:${port} (Prometheus: ${prometheusUrl})`);
  });
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      downloads?.stop();
      snapshots.stop();
      fiveChanBoards.stop();
      seeditCommunities.stop();
      server.close(() => process.exit(0));
      server.closeAllConnections();
    });
  }
};

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
