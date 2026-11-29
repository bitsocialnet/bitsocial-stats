import fs from "node:fs/promises";
import path from "node:path";

// Keeps what the 5chan home page needs from every 5chan board the monitor fetches (its record's
// updatedAt, its stats and its most popular thread) and writes it to a JSON file that the stats
// web server serves at /api/v1/5chan/boards and /api/v1/5chan/stats, so the home page does not
// have to download every board over P2P before it can show its Popular Threads and Stats boxes.
// The Seedit communities snapshot (seedit-communities.js) reuses its exported page, popularity and
// file helpers.

export const FIVE_CHAN_CLIENT_ID = "5chan";
export const FIVE_CHAN_BOARDS_VERSION = 1;
// The home page's popularity half-life (src/hooks/use-popular-posts.ts in 5chan).
const POPULARITY_HALF_LIFE_SECONDS = 72 * 3600;
// The extensions 5chan classifies as image, video, audio or flash (src/lib/utils/media-utils.ts).
const mediaExtensions = new Set(
  [
    ["jpg", "jpeg", "jpe", "jfif", "jif", "png", "apng", "gif", "webp", "avif", "svg", "bmp"],
    ["ico", "tiff", "mp4", "webm", "mov", "avi", "mkv", "flv", "wmv", "m4v", "mp3", "wav"],
    ["ogg", "flac", "aac", "m4a", "wma", "swf"],
  ].flat(),
);
// The counts a community's stats file holds, e.g. weekActiveUserCount or allPostCount.
const statsFieldPattern = /^(hour|day|week|month|year|all)(ActiveUser|Post|Reply)Count$/;

export const isObject = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);
export const finiteNumber = (value) =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

// A page entry is { comment, commentUpdate }: the CommentIpfs and CommentUpdate as published.
export const isHidden = ({ comment, commentUpdate }) =>
  [comment, commentUpdate].some(
    (fields) => fields.pinned || fields.locked || fields.removed || fields.deleted,
  ) || Boolean(commentUpdate.edit?.deleted);

export const isPopularThreadCandidate = (entry) =>
  isObject(entry) &&
  isObject(entry.comment) &&
  isObject(entry.commentUpdate) &&
  typeof entry.commentUpdate.cid === "string" &&
  typeof entry.comment.link === "string" &&
  entry.comment.link.length > 0 &&
  !isHidden(entry);

// 5chan's time-decayed popularity: replies divided by the age of the latest activity.
export const popularityScore = ({ comment, commentUpdate }, nowSeconds) => {
  const replyCount = finiteNumber(commentUpdate.replyCount) ?? 0;
  const lastActivity =
    finiteNumber(commentUpdate.lastReplyTimestamp) ?? finiteNumber(comment.timestamp) ?? 0;
  const ageSeconds = Math.max(0, nowSeconds - lastActivity);
  return Math.max(replyCount, 0.1) / (1 + ageSeconds / POPULARITY_HALF_LIFE_SECONDS);
};

// The entries of the page a community record preloads. A community may preload any sort (5chan
// boards preload `active`, not `hot`), so this reads the first page under `posts.pages`, as
// bitsocial-react-hooks' getPreloadedPostSortType does. A sort published only as a page cid holds
// no entries in the record.
export const getPreloadedPageEntries = (communityUpdate) => {
  const pages = communityUpdate?.posts?.pages;
  const preloadedSortType = isObject(pages) ? Object.keys(pages).find(Boolean) : undefined;
  const comments = preloadedSortType && pages[preloadedSortType]?.comments;
  return Array.isArray(comments) ? comments : [];
};

// The threads of the preloaded page that may become popular threads.
export const getPopularThreadCandidates = (communityUpdate) =>
  getPreloadedPageEntries(communityUpdate).filter(isPopularThreadCandidate);

// A thread the home page can show with a picture: one with a thumbnail, or a link to a media file
// (by its path's extension, or a `format` query like pbs.twimg.com's, as 5chan reads them).
export const isMediaThread = ({ comment }) => {
  if (typeof comment.thumbnailUrl === "string" && comment.thumbnailUrl.length > 0) {
    return true;
  }
  let url;
  try {
    url = new URL(comment.link);
  } catch {
    return false;
  }
  const pathParts = url.pathname.toLowerCase().split(".");
  const extension = pathParts.length > 1 ? pathParts.at(-1) : "";
  const format = url.searchParams.get("format")?.toLowerCase();
  return mediaExtensions.has(extension) || mediaExtensions.has(format);
};

// Page entries from the most to the least popular; equal scores keep their page order.
export const rankByPopularity = (entries, nowSeconds) =>
  entries
    .map((entry) => ({ entry, score: popularityScore(entry, nowSeconds) }))
    .sort((left, right) => right.score - left.score)
    .map(({ entry }) => entry);

// A page entry as a snapshot sends it. The objects go out untouched: clients verify the author and
// community signatures and hash `comment` to check `cid`, so any change would make the post fail
// verification.
export const toSnapshotPost = ({ comment, commentUpdate }) => ({
  cid: commentUpdate.cid,
  raw: { comment, commentUpdate },
});

// The board's single most popular thread: the best one with media, else the best with any link,
// so a board of plain links still has one. Each record's `replies` preview is signed, so a thread
// weighs its whole preview; one per board keeps the payload small.
export const pickPopularThreads = (candidates, nowSeconds) => {
  const ranked = rankByPopularity(candidates, nowSeconds);
  const best = ranked.find(isMediaThread) ?? ranked[0];
  return best ? [toSnapshotPost(best)] : [];
};

export const pickCommunityStats = (statsCid, communityStats) => {
  if (typeof statsCid !== "string" || !isObject(communityStats)) {
    return null;
  }
  const stats = { statsCid };
  for (const [name, value] of Object.entries(communityStats)) {
    if (statsFieldPattern.test(name) && finiteNumber(value) !== undefined) {
      stats[name] = value;
    }
  }
  return stats;
};

// filePath -> the last write queued for it.
const queuedWrites = new Map();

// Written to a temporary file and renamed into place, so the web server never reads a partial
// file. Writes to one file wait for each other: a write still running when the next tick starts
// would otherwise share its temporary file and rename a partial one into place.
export const writeJsonFileAtomically = async (filePath, document) => {
  const body = JSON.stringify(document);
  const write = (queuedWrites.get(filePath) ?? Promise.resolve())
    // a failed write is reported to its own caller; the next one still runs
    .catch(() => {})
    .then(async () => {
      const temporaryPath = `${filePath}.${process.pid}.tmp`;
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(temporaryPath, body);
      await fs.rename(temporaryPath, filePath);
    });
  queuedWrites.set(filePath, write);
  write
    .finally(() => {
      if (queuedWrites.get(filePath) === write) {
        queuedWrites.delete(filePath);
      }
    })
    .catch(() => {});
  return write;
};

export const createFiveChanBoards = ({
  filePath,
  now = () => Math.floor(Date.now() / 1000),
  log = () => {},
}) => {
  // address -> { updatedAt, statsCid, stats, candidates }, only for boards fetched at least once.
  // `stats` is always the stats file of the record's own `statsCid`: a record pointing to other
  // stats clears them until those are read, right after the record in the same IPNS pass.
  const boards = new Map();

  const document = (communities) => {
    const nowSeconds = now();
    return {
      version: FIVE_CHAN_BOARDS_VERSION,
      generatedAt: nowSeconds,
      boards: communities
        .filter(({ clientId }) => clientId === FIVE_CHAN_CLIENT_ID)
        .map(({ address, publicKey, directoryCode, safeForWork }) => {
          const board = boards.get(address);
          return {
            address,
            publicKey: publicKey ?? null,
            directoryCode: directoryCode ?? null,
            safeForWork: safeForWork ?? null,
            updatedAt: board?.updatedAt ?? null,
            stats: board?.stats ?? null,
            threads: board ? pickPopularThreads(board.candidates, nowSeconds) : [],
          };
        }),
    };
  };

  return {
    recordCommunityUpdate(community, communityUpdate) {
      if (community?.clientId !== FIVE_CHAN_CLIENT_ID) {
        return;
      }
      const previous = boards.get(community.address);
      const updatedAt = finiteNumber(communityUpdate?.updatedAt);
      // IPNS can still answer with an older record; keep the newest, as clients do.
      if (updatedAt === undefined || updatedAt < previous?.updatedAt) {
        return;
      }
      boards.set(community.address, {
        updatedAt,
        statsCid: communityUpdate.statsCid,
        stats: previous?.statsCid === communityUpdate.statsCid ? (previous?.stats ?? null) : null,
        candidates: getPopularThreadCandidates(communityUpdate),
      });
    },

    recordCommunityStats(community, statsCid, communityStats) {
      const board = boards.get(community?.address);
      const stats = pickCommunityStats(statsCid, communityStats);
      if (community?.clientId === FIVE_CHAN_CLIENT_ID && stats && board?.statsCid === statsCid) {
        board.stats = stats;
      }
    },

    document,

    // Picks up the boards from the last file written, so a monitor restart keeps serving them
    // until its own fetches replace them, instead of serving empty boards for the first pass.
    async load() {
      let previous;
      try {
        previous = JSON.parse(await fs.readFile(filePath, "utf8"));
      } catch (error) {
        if (error.code !== "ENOENT") {
          log(`failed to load 5chan boards from '${filePath}': ${error.message}`);
        }
        return;
      }
      if (previous?.version !== FIVE_CHAN_BOARDS_VERSION || !Array.isArray(previous.boards)) {
        return;
      }
      for (const board of previous.boards) {
        const updatedAt = finiteNumber(board?.updatedAt);
        if (
          typeof board?.address !== "string" ||
          updatedAt === undefined ||
          boards.has(board.address)
        ) {
          continue;
        }
        const stats = pickCommunityStats(board.stats?.statsCid, board.stats);
        boards.set(board.address, {
          updatedAt,
          statsCid: stats?.statsCid,
          stats,
          candidates: Array.isArray(board.threads)
            ? board.threads.map((thread) => thread?.raw).filter(isPopularThreadCandidate)
            : [],
        });
      }
    },

    write(communities) {
      return writeJsonFileAtomically(filePath, document(communities));
    },
  };
};
