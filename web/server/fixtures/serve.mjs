import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createStatsServer } from "../server.mjs";
import { createSnapshots } from "../snapshots.mjs";
import { loadStaticFiles } from "../static-files.mjs";
import { createFixtureDashboard } from "./dashboard.mjs";

const distDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../dist");
const mode = process.env.STATS_FIXTURE_MODE ?? "fresh";
if (!["fresh", "stale", "unavailable"].includes(mode))
  throw new Error("Invalid STATS_FIXTURE_MODE");
const dashboard = createFixtureDashboard({
  unavailable: mode === "unavailable",
  ...(mode === "stale" && { generatedAt: new Date(Date.now() - 3600_000).toISOString() }),
});
const snapshots = createSnapshots({ dashboard, firstPassWaitSeconds: 0 });
await snapshots.start();
const { renderPage } = await import(
  pathToFileURL(path.join(distDir, "server/entry-server.js")).href
);
const server = createStatsServer({
  dashboard,
  snapshots,
  renderPage,
  staticFiles: loadStaticFiles(distDir),
  pageRoutes: new Set(["/", "/5chan", "/seedit"]),
});
const port = Number(process.env.PORT ?? 3312);
server.listen(port, "127.0.0.1", () =>
  console.log(`Stats ${mode} fixture data: http://127.0.0.1:${port}`),
);
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => {
    snapshots.stop();
    server.close(() => process.exit(0));
    server.closeAllConnections();
  });
