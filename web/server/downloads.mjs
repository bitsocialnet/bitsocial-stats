import fs from "node:fs";
import { renderDownloadsPage } from "./downloads-page.mjs";

// The scheduled exporter signs only completed, public ZIPs. No bucket credentials,
// arbitrary keys, or user-supplied redirect targets are accepted by the server.
export function readCatalog(source) {
  const {
    version,
    generatedAt,
    expires,
    files,
    signed,
    slot,
    bucket = "bitsocial-stats",
  } = JSON.parse(source);
  if (
    version !== 1 ||
    typeof bucket !== "string" ||
    !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) ||
    ![0, 1].includes(slot) ||
    !Number.isSafeInteger(expires) ||
    !Array.isArray(files) ||
    typeof generatedAt !== "string"
  )
    throw Error("Bad export catalog");
  const redirects = new Map();
  const manifest = {
    version,
    generatedAt,
    files: files.map(({ id, bytes, days, start, end, sha256, closed }) => {
      if (
        typeof id !== "string" ||
        !/^(all|\d{4}-(0[1-9]|1[0-2]))$/.test(id) ||
        typeof closed !== "boolean" ||
        (id === "all" && closed)
      )
        throw Error("Bad archive ID");
      const url = "/downloads/" + id + ".zip";
      const target = new URL(signed[id]);
      const key = closed
        ? "months/bitsocial-stats-" + id + ".zip"
        : "slots/" + slot + "/" + (id === "all" ? "all" : "current") + ".zip";
      if (
        redirects.has(url) ||
        target.protocol !== "https:" ||
        target.username ||
        target.password ||
        !/^[a-f0-9]{32}(?:\.(?:eu|us|fedramp))?\.r2\.cloudflarestorage\.com$/.test(target.host) ||
        target.pathname !== "/" + bucket + "/public/v1/" + key ||
        !target.searchParams.has("X-Amz-Signature")
      )
        throw Error("Bad archive destination");
      redirects.set(url, target.href);
      return { id, bytes, days, start, end, sha256, closed, url };
    }),
  };
  if (!redirects.has("/downloads/all.zip")) throw Error("Missing full archive");
  const page = Buffer.from(renderDownloadsPage(manifest));
  const sums = manifest.files
    .map((f) => f.sha256 + "  bitsocial-stats-" + f.id + ".zip\n")
    .join("");
  return { manifest, redirects, expires, page, sums };
}

export function watchCatalog(file) {
  let latest;
  function refresh() {
    try {
      latest = readCatalog(fs.readFileSync(file, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") latest = undefined;
      else console.error("Archive catalog could not be loaded");
    }
  }
  refresh();
  const timer = setInterval(refresh, 30000);
  timer.unref();
  return {
    get: () => (latest?.expires > Date.now() / 1000 + 60 ? latest : undefined),
    stop: () => clearInterval(timer),
  };
}

export function serveDownloads(request, response, pathname, catalog, headers) {
  const send = (status, type, data, extra = {}) => {
    response.writeHead(status, {
      ...headers,
      "Cache-Control": "no-store",
      "Content-Type": type,
      ...extra,
    });
    response.end(request.method === "HEAD" ? undefined : data);
  };
  if (pathname === "/downloads" || pathname === "/downloads/") {
    send(200, "text/html; charset=utf-8", catalog?.page ?? renderDownloadsPage(null));
    return;
  }
  if (!catalog) {
    send(503, "application/json", JSON.stringify({ error: "No public archive available" }), {
      "Retry-After": "3600",
    });
    return;
  }
  if (pathname === "/api/v1/archives") {
    send(200, "application/json; charset=utf-8", JSON.stringify(catalog.manifest), {
      "Access-Control-Allow-Origin": "*",
    });
    return;
  }
  if (pathname === "/downloads/SHA256SUMS") {
    send(200, "text/plain; charset=utf-8", catalog.sums);
    return;
  }
  const target = catalog.redirects.get(pathname);
  if (!target) {
    send(404, "text/plain", "Not found\n");
    return;
  }
  // R2 signatures are method-specific. Answer HEAD locally using verified metadata.
  if (request.method === "HEAD") {
    const file = catalog.manifest.files.find((f) => f.url === pathname);
    send(200, "application/zip", null, {
      "Content-Length": file.bytes,
      "Content-Disposition": 'attachment; filename="bitsocial-stats-' + file.id + '.zip"',
    });
    return;
  }
  send(302, "text/plain", "", { Location: target, "Referrer-Policy": "no-referrer" });
}
