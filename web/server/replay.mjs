import { busiestCommunities, createDashboard, documentKey, sumKnown } from "./dashboard.mjs";
import { readHistory, statusGroups } from "./history.mjs";

// An hourly uptime share between zero and one says nothing about the final
// state. Keep the share in the chart without inventing a status for the lamp.
const status = (value) => (value === 0 || value === 1 ? value : null);

function restoreFigures(documents, range, latest) {
  const overview = documents.get(documentKey.overview(range));
  const { clients, network } = overview;
  for (const summary of clients) {
    const client = documents.get(documentKey.client(summary.id, range));
    for (const [key, values] of Object.entries(summary.series)) {
      summary[key] = client.totals[key] = values.at(-1);
    }
    for (const row of client.communities) {
      const { series } = documents.get(documentKey.community(summary.id, row.address, range));
      const posts = series.posts.at(-1);
      const replies = series.replies.at(-1);
      row.postsLastDay = posts === null || replies === null ? null : posts + replies;
      row.currentUsers = series.activeWeek.at(-1);
      row.pubsubPeers = series.pubsubPeers.at(-1);
      row.online = status(latest.get(`community/${summary.id}/${row.address}/online`));
    }
    summary.statuses.forEach((item, i) => {
      item.online = client.communities[i].online;
    });
  }
  for (const key of ["communitiesOnline", "totalPosts", "postsLastDay", "currentUsers"]) {
    network[key] = sumKnown(clients.map((client) => client[key]));
  }
  for (const [key, values] of Object.entries(overview.peers.series)) {
    network.peers[key] = values.at(-1);
  }
  for (const group of statusGroups) {
    for (const row of overview[group]) row.up = status(latest.get(`status/${group}/${row.id}`));
  }
  network.servicesUp = sumKnown(overview.services.map((row) => row.up));
  overview.busiest = busiestCommunities(documents, clients, range);
}

export async function createReplayDashboard({ historyDir, monitoring, clients, communityLists }) {
  const views = await readHistory(historyDir);
  if (!views) throw new Error("No recorded measurements in the imported history");
  const { timeline, latest } = views.get("all");
  // Reuse the normal configured dashboard shapes and allowlists. Empty vectors
  // leave unarchived fields (latency, peer geography, etc.) unpopulated.
  const empty = async () => [];
  const dashboard = createDashboard({
    monitoring,
    clients,
    communityLists,
    prometheus: { instant: empty, range: empty },
    history: async () => views,
  });
  const result = await dashboard.documents(timeline.end);
  if (result.errors.length) throw new Error(result.errors.join(", "));
  for (const document of result.documents.values()) document.archived = true;
  for (const range of views.keys()) restoreFigures(result.documents, range, latest);
  return {
    hasClient: dashboard.hasClient,
    hasCommunity: dashboard.hasCommunity,
    documents: async () => result,
  };
}
