import { documentKey } from "./dashboard.mjs";
import { DEFAULT_RANGE, RANGES } from "./ranges.mjs";

// The script is inert JSON. Escaping HTML-significant characters also protects the closing script
// boundary when a community title includes markup. React escapes the visible HTML separately.
const jsonForHtml = (value) =>
  JSON.stringify(value).replace(
    /[<>&\u2028\u2029]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

export async function renderSnapshotPage({
  dashboard,
  snapshots,
  renderPage,
  template,
  pathname,
  searchParams,
}) {
  const requestedRange = searchParams.get("range");
  const range = Object.hasOwn(RANGES, requestedRange) ? requestedRange : DEFAULT_RANGE;
  const clientId = pathname === "/" ? null : pathname.slice(1);
  const address = clientId ? searchParams.get("community") : null;
  if (address && !dashboard.hasCommunity(clientId, address)) return null;

  const paths = [[`/api/v1/overview?range=${range}`, documentKey.overview(range)]];
  if (clientId)
    paths.push([`/api/v1/clients/${clientId}?range=${range}`, documentKey.client(clientId, range)]);
  if (address)
    paths.push([
      `/api/v1/clients/${encodeURIComponent(clientId)}/communities/${encodeURIComponent(address)}?range=${range}`,
      documentKey.community(clientId, address, range),
    ]);
  const documents = {};
  await Promise.all(
    paths.map(async ([apiPath, key]) => {
      const snapshot = await snapshots.get(key);
      if (snapshot) documents[apiPath] = snapshot.document;
    }),
  );
  const params = new URLSearchParams();
  if (range !== DEFAULT_RANGE) params.set("range", range);
  if (address) params.set("community", address);
  const data = {
    location: `${pathname}${params.size ? `?${params}` : ""}`,
    documents,
    fetchedAt: Date.now(),
  };
  const primaryPath = paths[clientId ? 1 : 0][0];
  const available = Boolean(documents[primaryPath]);
  const title = clientId
    ? `${clientId === "seedit" ? "Seedit" : "5chan"} · Bitsocial Stats`
    : "Bitsocial Stats";
  // Replacement callbacks preserve literal $&, $' and $` in community-authored text.
  const html = template
    .replace("<title>Bitsocial Stats</title>", () => `<title>${title}</title>`)
    .replace("<!--stats-html-->", () => renderPage(data))
    .replace(
      "<!--stats-data-->",
      () => `<script type="application/json" id="stats-bootstrap">${jsonForHtml(data)}</script>`,
    );
  return { body: Buffer.from(html), status: available ? 200 : 503 };
}
