import fs from "node:fs/promises";
import {
  finiteNumber,
  getPreloadedPageEntries,
  isHidden,
  isObject,
  rankByPopularity,
  toSnapshotPost,
  writeJsonFileAtomically,
} from "./five-chan-boards.js";

// Keeps what the Seedit home page's Recent posts card needs from every Seedit default community
// the monitor fetches (its record's updatedAt and its most popular post) and writes it to a JSON
// file that the stats web server serves at /api/v1/seedit/communities, so the home page does not
// have to download every community over P2P first.

export const SEEDIT_CLIENT_ID = "seedit";
export const SEEDIT_COMMUNITIES_VERSION = 1;

// Seedit lists posts by their title, which may come with or without a link or media.
export const isPopularPostCandidate = (entry) =>
  isObject(entry) &&
  isObject(entry.comment) &&
  isObject(entry.commentUpdate) &&
  typeof entry.commentUpdate.cid === "string" &&
  typeof entry.comment.title === "string" &&
  entry.comment.title.length > 0 &&
  !isHidden(entry);

// The posts of the page the community record preloads that may become its popular post.
export const getPopularPostCandidates = (communityUpdate) =>
  getPreloadedPageEntries(communityUpdate).filter(isPopularPostCandidate);

// The community's single most popular post, by the same score as 5chan's popular threads. A post
// weighs its whole signed `replies` preview, so one per community keeps the payload small.
export const pickPopularPosts = (candidates, nowSeconds) => {
  const [best] = rankByPopularity(candidates, nowSeconds);
  return best ? [toSnapshotPost(best)] : [];
};

export const createSeeditCommunities = ({
  filePath,
  now = () => Math.floor(Date.now() / 1000),
  log = () => {},
}) => {
  // address -> { publicKey, updatedAt, candidates }, only for communities fetched at least once.
  // A record belongs to the key it was fetched under: a name that moves to another key starts over.
  const fetched = new Map();
  const getRecord = (address, publicKey) => {
    const record = fetched.get(address);
    return record?.publicKey === (publicKey ?? null) ? record : undefined;
  };

  const document = (communities) => {
    const nowSeconds = now();
    return {
      version: SEEDIT_COMMUNITIES_VERSION,
      generatedAt: nowSeconds,
      communities: communities
        .filter(({ clientId }) => clientId === SEEDIT_CLIENT_ID)
        .map(({ address, publicKey }) => {
          const community = getRecord(address, publicKey);
          return {
            address,
            publicKey: publicKey ?? null,
            updatedAt: community?.updatedAt ?? null,
            posts: community ? pickPopularPosts(community.candidates, nowSeconds) : [],
          };
        }),
    };
  };

  return {
    recordCommunityUpdate(community, communityUpdate) {
      if (community?.clientId !== SEEDIT_CLIENT_ID) {
        return;
      }
      const updatedAt = finiteNumber(communityUpdate?.updatedAt);
      // IPNS can still answer with an older record; keep the newest, as clients do.
      if (
        updatedAt === undefined ||
        updatedAt < getRecord(community.address, community.publicKey)?.updatedAt
      ) {
        return;
      }
      fetched.set(community.address, {
        publicKey: community.publicKey ?? null,
        updatedAt,
        candidates: getPopularPostCandidates(communityUpdate),
      });
    },

    document,

    // Picks up the communities from the last file written, so a monitor restart keeps serving
    // them until its own fetches replace them, instead of serving empty ones for the first pass.
    async load() {
      let previous;
      try {
        previous = JSON.parse(await fs.readFile(filePath, "utf8"));
      } catch (error) {
        if (error.code !== "ENOENT") {
          log(`failed to load Seedit communities from '${filePath}': ${error.message}`);
        }
        return;
      }
      if (
        previous?.version !== SEEDIT_COMMUNITIES_VERSION ||
        !Array.isArray(previous.communities)
      ) {
        return;
      }
      for (const community of previous.communities) {
        const updatedAt = finiteNumber(community?.updatedAt);
        if (
          typeof community?.address !== "string" ||
          updatedAt === undefined ||
          fetched.has(community.address)
        ) {
          continue;
        }
        fetched.set(community.address, {
          publicKey: typeof community.publicKey === "string" ? community.publicKey : null,
          updatedAt,
          candidates: Array.isArray(community.posts)
            ? community.posts.map((post) => post?.raw).filter(isPopularPostCandidate)
            : [],
        });
      }
    },

    write(communities) {
      return writeJsonFileAtomically(filePath, document(communities));
    },
  };
};
