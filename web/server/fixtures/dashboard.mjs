import { documentKey } from "../dashboard.mjs";
import { RANGES, getTimeline } from "../ranges.mjs";

// Deterministic sample values for HTML regression and local browser verification. These never run
// in the production server and are deliberately labeled as fixture data by the fixture server.
export function createFixtureDashboard({
  generatedAt,
  unavailable = false,
  title = "Business & Finance",
} = {}) {
  const clients = [
    {
      id: "5chan",
      label: "5chan",
      community: "board",
      communities: "boards",
      postLabel: "Threads",
      replyLabel: "Replies",
      source: "fixture directory",
      appUrl: "https://5chan.app",
      communityUrlPrefix: "https://5chan.app/#/",
      address: "biz.bso",
      title,
    },
    {
      id: "seedit",
      label: "Seedit",
      community: "community",
      communities: "communities",
      postLabel: "Posts",
      replyLabel: "Replies",
      source: "fixture list",
      appUrl: "https://seedit.app",
      communityUrlPrefix: "https://seedit.app/#/",
      address: "askseedit.bso",
      title: "Ask Seedit",
    },
  ];
  const dashboard = {
    passes: 0,
    unavailable,
    hasClient: (id) => clients.some((client) => client.id === id),
    hasCommunity: (id, address) =>
      clients.some((client) => client.id === id && client.address === address),
    async documents(at = Date.now() / 1000) {
      dashboard.passes += 1;
      const documents = new Map();
      if (dashboard.unavailable) return { documents, errors: [] };
      for (const key of Object.keys(RANGES)) {
        const timeline = getTimeline(key, at);
        const range = { key, start: timeline.start, end: timeline.end, step: timeline.step };
        const series = (base) =>
          Array.from({ length: timeline.points }, (_, i) => (i === 2 ? null : base + (i % 5)));
        const online = Array.from({ length: timeline.points }, () => 1);
        const common = {
          generatedAt: generatedAt ?? new Date(timeline.at * 1000).toISOString(),
          range,
          offlineAfterSeconds: 8 * 3600,
        };
        const totals = {
          communitiesTotal: 1,
          communitiesOnline: 1,
          totalPosts: 15000,
          postsLastDay: 120,
          currentUsers: 12,
        };
        const summaries = clients.map((client) => ({
          ...client,
          ...totals,
          statuses: [{ address: client.address, title: client.title, online: 1 }],
          series: {
            communitiesOnline: online,
            totalPosts: series(15000),
            postsLastDay: series(120),
            currentUsers: series(12),
          },
        }));
        const status = {
          id: "fixture-service",
          label: "Fixture service",
          url: "https://example.test",
          up: 1,
          uptime: 1,
          latency: 0.05,
          history: online,
        };
        documents.set(documentKey.overview(key), {
          ...common,
          network: {
            communitiesTotal: 2,
            communitiesOnline: 2,
            totalPosts: 30000,
            postsLastDay: 240,
            currentUsers: 24,
            servicesTotal: 1,
            servicesUp: 1,
            peers: { pubsub: 9, pubsubProviders: 2, ipnsProviders: 4, browserProviders: 1 },
          },
          clients: summaries,
          busiest: {
            reporting: clients.length,
            rows: clients.map(({ id, address, title }) => ({
              clientId: id,
              address,
              title,
              postsLastDay: totals.postsLastDay,
              currentUsers: totals.currentUsers,
            })),
          },
          peers: {
            series: {
              pubsub: series(9),
              pubsubProviders: series(2),
              ipnsProviders: series(4),
              browserProviders: series(1),
            },
            locations: [
              {
                city: "Rome",
                region: null,
                country: "IT",
                latitude: 41.9,
                longitude: 12.5,
                count: 4,
              },
            ],
            countries: [{ country: "IT", count: 4 }],
          },
          services: [status],
          routers: [status],
          nameResolvers: [status],
          gateways: [status],
          pubsubProviders: [status],
        });
        for (const client of clients) {
          documents.set(documentKey.client(client.id, key), {
            ...common,
            client,
            totals,
            series: {
              communitiesOnline: online,
              posts: series(100),
              replies: series(20),
              activeDay: series(5),
              activeWeek: series(12),
              activeMonth: series(30),
              totalPosts: series(10000),
              totalReplies: series(5000),
            },
            communities: [
              {
                address: client.address,
                title: client.title,
                online: 1,
                lastUpdateAge: 60,
                posts: 10000,
                replies: 5000,
                postsLastDay: 120,
                currentUsers: 12,
                uniqueAddresses: 200,
                pubsubPeers: 9,
                lastPubsubMessageAge: 30,
                uptime: 1,
                history: online,
              },
            ],
          });
          documents.set(documentKey.community(client.id, client.address, key), {
            ...common,
            community: { address: client.address, title: client.title },
            series: {
              online,
              posts: series(100),
              replies: series(20),
              activeDay: series(5),
              activeWeek: series(12),
              activeMonth: series(30),
              pubsubPeers: series(9),
            },
          });
        }
      }
      return { documents, errors: [] };
    },
  };
  return dashboard;
}
