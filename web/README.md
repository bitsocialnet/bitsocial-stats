## Bitsocial Stats dashboard

The public dashboard at `https://stats.bitsocial.net/`: a Network overview at `/` and one view per client at `/5chan` and `/seedit`, each with a 6 hour to all-time range (`?range=`). It replaced the Grafana shared dashboards as the public surface; Grafana still runs on the VPS for operators.

### How it fits together

- `src/` is a Vite + React + Tailwind dashboard shared by the HTML renderer and the live client. Initial HTML includes the selected snapshot, SVG charts, native range and community links (`?community=address`), UTC data tables and timestamps. It works without JavaScript; reload to update it. JavaScript adds live refresh, chart readouts, sorting and filtering, starting from the same embedded snapshots. The regular Vite build also writes the private renderer to `dist/server/`, which is never served as a static asset.
- `server/server.mjs` serves the built app and a read-only JSON API whose responses are snapshots the server builds itself. Every 30 seconds [`server/snapshots.mjs`](./server/snapshots.mjs) rebuilds every view for every range, client and listed community from a fixed set of PromQL queries, and requests are answered from memory with a pre-compressed body and an ETag. Each pass reads current values, including every chart's last point, at the pass time. Earlier chart points sit on a grid of the range's step, so each range's history is queried once per step (2 minutes for 6h, 10 minutes for 24h, an hour for 7d, 2 hours for 14d) and reused by the passes in between. Visitors only choose a view, a range from an allowlist and a community the monitor already lists, and never cause a Prometheus query, so traffic does not change the load on Prometheus. A view whose queries all fail in a pass keeps its previous snapshot, and the dashboard shows each response's age from its `generatedAt`, turning amber once it is over 5 minutes old.
- The PromQL lives in [`../shared/stats-queries.mjs`](../shared/stats-queries.mjs), shared with the Grafana dashboard generator so both report the same "online", "total posts" and "current users" numbers.
- Community names and order come from the monitor's snapshots in [`../monitor/data`](../monitor/data), refreshed by `yarn build:stats-dashboards`.

| Endpoint                                                  | Contents                                                                                                     |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `GET /api/v1/overview?range=`                             | Network totals, per-client summaries and community statuses, peers and locations, every service and provider |
| `GET /api/v1/clients/:client?range=`                      | One client's totals, activity series and every community with its availability history                       |
| `GET /api/v1/clients/:client/communities/:address?range=` | One community's activity, peer and availability series                                                       |
| `GET /api/v1/5chan/boards`                                | Every 5chan board's record time, stats and most popular threads, for the 5chan home page (see below)         |
| `GET /api/v1/5chan/stats`                                 | The same boards without their threads, for the 5chan home page's Stats box                                   |
| `GET /api/v1/seedit/communities`                          | Every Seedit default community's record time and most popular post, for Seedit's home page (see below)       |

Ranges are `6h`, `24h` (default), `7d`, `14d`, `30d`, `90d`, `1y`, `5y` and `all`. The last five use [archived hourly charts](../deploy/README.md#long-term-history) clipped to available history, with the live value at the end. The server samples rolling counts and averages observed availability in at most 361 points. An installation without a local archive shows the available 14-day grid for longer requests. Series share the response's `range.start` and `range.step`; availability values are the share of each step a check passed.

The old Grafana shared-dashboard URLs (`/public-dashboards/<token>`) redirect to the matching view.

### 5chan boards provider

`GET /api/v1/5chan/boards` lets the 5chan home page render its Popular Threads and Stats boxes at once instead of first downloading every board over P2P. It lists every board in every active 5chan directory, including the boards competing with each directory's default, and takes no parameters (any query string is ignored). `GET /api/v1/5chan/stats` is the same document with every board's `threads` left out, so the Stats box waits for about 8 KB instead of the whole boards document.

```json
{
  "version": 1,
  "generatedAt": 1792500000,
  "boards": [
    {
      "address": "anime-and-manga.bso",
      "publicKey": "12D3KooW...",
      "directoryCode": "a",
      "safeForWork": true,
      "updatedAt": 1792499000,
      "stats": { "statsCid": "Qm...", "allPostCount": 123, "allReplyCount": 456, "weekActiveUserCount": 7 },
      "threads": [{ "cid": "Qm...", "raw": { "comment": {}, "commentUpdate": {} } }]
    }
  ]
}
```

- `generatedAt` (when the monitor last picked the threads) and `updatedAt` (the board record's own `updatedAt`) are unix seconds. A board the monitor has not fetched yet has `updatedAt: null`, `stats: null` and `threads: []`.
- `stats` holds the count fields of the stats file the record's `statsCid` points to (`allPostCount`, `allReplyCount`, `weekActiveUserCount` and the other hour to all-time `ActiveUser`/`Post`/`Reply` counts) plus that `statsCid`.
- `safeForWork` is the directory's `features.safeForWork` for the board, or `null` when it does not say; 5chan treats only `false` as NSFW.
- `threads` holds at most one thread: the board's most popular one from the page its record preloads (the first key of `posts.pages`, which for 5chan boards is `active`, not `hot`; a record with no preloaded page has none). Pinned, locked, removed and deleted threads and threads without a link are skipped, the rest are ranked by the 5chan home page's score, `max(replyCount, 0.1) / (1 + age / 72h)` with the age counted from `lastReplyTimestamp`, else the thread's `timestamp`, and the best thread with media (a `thumbnailUrl`, or a link to an image, video or audio file) wins over a better-scored plain link. A board with only plain links still gets its best one. Only the 20 worksafe boards and the 20 NSFW boards with the best-scoring threads keep theirs; every other board has `threads: []`. The home page picks from the threads of the 16 most popular boards it shows, and its visitors show worksafe boards, NSFW boards or both, so each group's top 20 covers every choice with room for boards it skips.
- `raw.comment` and `raw.commentUpdate` are the objects exactly as the board published them. That includes `commentUpdate.replies`, the signed preview of the thread's replies, which makes up most of the payload and cannot be left out without breaking the signature. With the real 68 boards in October 2026 the response was about 0.8 MB, 0.17 MB gzipped, before it kept only the most popular boards' threads; with them it was 0.12 MB gzipped.
- Clients must treat the threads like any other page from a peer: verify the author signature on `raw.comment`, the community signature on `raw.commentUpdate`, and that `raw.comment` hashes to `cid`. The stats numbers cannot be verified that way; they are what this provider read from each board's `statsCid`.

How it updates: on each IPNS pass (every 10 minutes) the monitor keeps every 5chan board's record and stats, and once a minute writes the boards to `stats/monitor/exports/5chan-boards.json` (`BITSOCIAL_STATS_5CHAN_BOARDS_PATH` overrides the path), replacing it atomically. Compose shares that directory between the monitor and this server through a volume (`stats-monitor-exports` locally, `bitsocial-stats-monitor-exports` in [`../deploy/compose.yaml`](../deploy/compose.yaml)). This server reads the file on its own 60 second schedule, never per request, and answers both endpoints from memory with an ETag, `Cache-Control: public, max-age=60` and `Access-Control-Allow-Origin: *`, since the data is public and read from 5chan's web, Android and Electron origins. It also sends `Cloudflare-CDN-Cache-Control: max-age=60, stale-while-revalidate=600`, which only Cloudflare reads and does not forward: once its copy expires, Cloudflare keeps serving it for up to 10 minutes while it refetches in the background, so visitors do not wait for this server. Like the other API documents, the body is gzipped once per snapshot and sent compressed to clients that accept gzip; Caddy's `encode gzip` passes an already-encoded response through, so the Caddy block needs no change. A restarted monitor starts from its last file, and a file that fails to parse keeps the previous snapshot. Until the first file exists the endpoint answers `502`.

### Seedit communities provider

`GET /api/v1/seedit/communities` lets Seedit's home page fill its Recent posts card from one request instead of first downloading every default community over P2P. It lists every community in the monitor's Seedit list ([`../monitor/data/seedit-communities.snapshot.json`](../monitor/data/seedit-communities.snapshot.json)), including communities the monitor has not fetched yet, and takes no parameters (any query string is ignored).

```json
{
  "version": 1,
  "generatedAt": 1800000000,
  "communities": [
    {
      "address": "askseedit.bso",
      "publicKey": "12D3KooW...",
      "updatedAt": 1799999990,
      "posts": [{ "cid": "Qm...", "raw": { "comment": {}, "commentUpdate": {} } }]
    }
  ]
}
```

- `generatedAt` (when the monitor last picked the posts) and `updatedAt` (the community record's own `updatedAt`) are unix seconds. `publicKey` is `null` when the list gives none and the address does not resolve, and a community the monitor has not fetched yet has `updatedAt: null` and `posts: []`.
- `posts` holds at most one post: the community's most popular one from the page its record preloads (the first key of `posts.pages`; a record with no preloaded page has none). Posts without a title, pinned, locked, removed and deleted posts are skipped; a post needs no link or media. The rest are ranked by the same score as 5chan's popular threads, `max(replyCount, 0.1) / (1 + age / 72h)`, with no preference for media.
- `raw.comment` and `raw.commentUpdate` are the objects exactly as the community published them, signed `replies` preview included, and clients must verify them as they would any page from a peer (see the [5chan boards provider](#5chan-boards-provider)).

It updates like the 5chan boards: on each IPNS pass the monitor keeps every Seedit community's newest record, and once a minute writes the communities to `stats/monitor/exports/seedit-communities.json` (`BITSOCIAL_STATS_SEEDIT_COMMUNITIES_PATH` overrides the path) in the same shared exports volume. This server reads that file on its own 60 second schedule, in a store separate from the 5chan one so either file can be missing without affecting the other, and answers with the same ETag, caching, CORS and `Cloudflare-CDN-Cache-Control` headers, the same restart and broken-file behavior, and `502` until the first file exists.

### Development

Run the whole stack (monitor, Prometheus, Grafana and this dashboard) with Docker:

```bash
yarn start:stats
```

For hot reload while editing the UI, keep the stack running and start Vite, which proxies `/api` to the dashboard container on `127.0.0.1:3302` (set `STATS_API_URL` to use another server):

```bash
yarn start:stats-web
```

The API server also runs outside Docker against any Prometheus: `BITSOCIAL_STATS_PROMETHEUS_URL=http://127.0.0.1:9091 PORT=3302 yarn workspace @bitsocial/stats-web start`. It serves `dist/` when a build exists and the API alone otherwise.

For no-JavaScript browser checks without Prometheus, build once and run the fixture server:

```bash
yarn build:stats-web
PORT=3312 node web/server/fixtures/serve.mjs
```

This uses labeled sample data with the real built server and dashboard. Set `STATS_FIXTURE_MODE=stale` or `STATS_FIXTURE_MODE=unavailable` to check error states. Open `/5chan?range=7d&community=biz.bso` or `/seedit?community=askseedit.bso` for direct community drilldowns. Use the built server for HTML checks; the Vite hot-reload server remains client-only.

Checks:

```bash
yarn build:stats-web
yarn workspace @bitsocial/stats-web test
```

The peer map's dot-matrix basemap in `src/lib/world-dots.ts` is generated from Natural Earth land polygons; rerun `yarn workspace @bitsocial/stats-web generate:world-dots` only when its grid settings change.
