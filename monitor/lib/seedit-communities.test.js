import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createSeeditCommunities,
  getPopularPostCandidates,
  pickPopularPosts,
} from "./seedit-communities.js";

const NOW = 1_800_000_000;
const HOUR = 3600;

let cidCounter = 0;
// A page entry shaped like pkc-js publishes it, with fields the monitor must pass through. Seedit
// posts need a title; a link is optional.
const pageEntry = ({ comment = {}, commentUpdate = {} } = {}) => {
  cidCounter += 1;
  const cid = `QmPost${cidCounter}`;
  return {
    comment: {
      communityPublicKey: "12D3KooWCommunity",
      timestamp: NOW - 10 * HOUR,
      title: `post ${cidCounter}`,
      content: 'ünïcödé   "quoted" <b>',
      author: { address: "author.bso", displayName: null, wallets: {} },
      signature: {
        type: "ed25519",
        publicKey: "authorKey",
        signature: `sig${cidCounter}`,
        signedPropertyNames: ["content", "timestamp", "title"],
      },
      protocolVersion: "1.0.0",
      ...comment,
    },
    commentUpdate: {
      cid,
      upvoteCount: 0,
      downvoteCount: 0,
      replyCount: 0,
      updatedAt: NOW - HOUR,
      replies: { pages: {} },
      signature: { type: "ed25519", publicKey: "communityKey", signature: `upd${cidCounter}` },
      protocolVersion: "1.0.0",
      ...commentUpdate,
    },
  };
};

const communityRecord = (comments, fields = {}) => ({
  address: "askseedit.bso",
  updatedAt: NOW - 120,
  statsCid: "QmStats",
  posts: { pages: { hot: { comments, nextCid: "QmNext" } } },
  ...fields,
});

const community = (address, fields = {}) => ({
  address,
  publicKey: `12D3KooW${address}`,
  directoryCode: address.slice(0, 1),
  clientId: "seedit",
  ...fields,
});

test("skips pinned, locked, removed, deleted and untitled posts, but not link-less ones", () => {
  const textPost = pageEntry();
  const linkPost = pageEntry({ comment: { link: "https://example.com/article" } });
  const excluded = [
    pageEntry({ commentUpdate: { pinned: true } }),
    pageEntry({ commentUpdate: { locked: true } }),
    pageEntry({ commentUpdate: { removed: true } }),
    pageEntry({ commentUpdate: { deleted: true } }),
    pageEntry({ commentUpdate: { edit: { deleted: true } } }),
    pageEntry({ comment: { pinned: true } }),
    pageEntry({ comment: { locked: true } }),
    pageEntry({ comment: { removed: true } }),
    pageEntry({ comment: { deleted: true } }),
    pageEntry({ comment: { title: undefined } }),
    pageEntry({ comment: { title: "" } }),
    pageEntry({ comment: { title: 42 } }),
    pageEntry({ commentUpdate: { cid: undefined } }),
    { comment: null, commentUpdate: {} },
    { comment: { title: "no update" }, commentUpdate: null },
    "not an entry",
  ];
  assert.deepEqual(getPopularPostCandidates(communityRecord([...excluded, textPost, linkPost])), [
    textPost,
    linkPost,
  ]);
});

test("reads the posts of the page the record preloads, whatever its sort", () => {
  const post = pageEntry();
  assert.deepEqual(
    getPopularPostCandidates({ posts: { pages: { active: { comments: [post] } } } }),
    [post],
  );

  // Only the first preloaded page counts, like getPreloadedPostSortType in bitsocial-react-hooks.
  const other = pageEntry();
  const twoPages = { posts: { pages: { hot: { comments: [post] }, new: { comments: [other] } } } };
  assert.deepEqual(getPopularPostCandidates(twoPages), [post]);

  // No preloaded page means no posts, even when sorts are published as page cids.
  assert.deepEqual(getPopularPostCandidates({ posts: { pageCids: { hot: "QmPage" } } }), []);
  assert.deepEqual(getPopularPostCandidates({ posts: { pages: {} } }), []);
  assert.deepEqual(getPopularPostCandidates({ posts: { pages: { hot: { comments: {} } } } }), []);
  assert.deepEqual(getPopularPostCandidates({}), []);
});

test("keeps the single most popular post, with or without media", () => {
  const entries = [
    pageEntry({
      comment: { link: "https://example.com/a.png" },
      commentUpdate: { replyCount: 5, lastReplyTimestamp: NOW - HOUR },
    }),
    pageEntry({ commentUpdate: { replyCount: 40, lastReplyTimestamp: NOW - 30 * 24 * HOUR } }),
    pageEntry({ commentUpdate: { replyCount: 9, lastReplyTimestamp: NOW } }),
    pageEntry({ commentUpdate: { replyCount: 0 } }),
  ];
  // The text post scores highest and wins over the media post; a month-old reply count of 40
  // decays below both.
  assert.deepEqual(pickPopularPosts(entries, NOW), [
    { cid: entries[2].commentUpdate.cid, raw: entries[2] },
  ]);

  // Equal scores keep the page's order.
  const tied = [pageEntry(), pageEntry()];
  assert.deepEqual(
    pickPopularPosts(tied, NOW).map(({ cid }) => cid),
    [tied[0].commentUpdate.cid],
  );
  assert.deepEqual(pickPopularPosts([], NOW), []);
});

test("passes each post's comment and update through exactly as published", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "seedit-communities-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, "exports", "seedit-communities.json");
  const seeditCommunities = createSeeditCommunities({ filePath, now: () => NOW });

  const published = JSON.stringify(
    communityRecord([pageEntry({ commentUpdate: { replyCount: 2, flairs: [{ text: "x" }] } })]),
  );
  // The monitor parses the record it read from kubo, as pkc-js does.
  seeditCommunities.recordCommunityUpdate(community("askseedit.bso"), JSON.parse(published));
  await seeditCommunities.write([community("askseedit.bso")]);

  const written = await fs.readFile(filePath, "utf8");
  const [{ posts }] = JSON.parse(written).communities;
  const [{ comment, commentUpdate }] = JSON.parse(published).posts.pages.hot.comments;
  assert.equal(posts[0].cid, commentUpdate.cid);
  assert.deepEqual(posts[0].raw, { comment, commentUpdate });
  for (const object of [comment, commentUpdate]) {
    const text = JSON.stringify(object);
    assert.ok(published.includes(text));
    assert.ok(written.includes(text));
  }
  assert.deepEqual(
    (await fs.readdir(path.dirname(filePath))).sort(),
    ["seedit-communities.json"],
    "leaves no temporary file behind",
  );
});

test("lists every Seedit community, including communities never fetched", () => {
  const seeditCommunities = createSeeditCommunities({ filePath: "unused", now: () => NOW });
  const fetched = community("askseedit.bso");
  const popular = pageEntry({ commentUpdate: { replyCount: 9 } });
  seeditCommunities.recordCommunityUpdate(fetched, communityRecord([popular]));
  // A community whose page holds no candidate is listed with no post.
  const quiet = community("memes-posting.bso");
  seeditCommunities.recordCommunityUpdate(
    quiet,
    communityRecord([pageEntry({ commentUpdate: { pinned: true } })]),
  );
  // A 5chan board is neither recorded nor listed.
  const board = community("biz.bso", { clientId: "5chan" });
  seeditCommunities.recordCommunityUpdate(board, communityRecord([pageEntry()]));

  assert.deepEqual(
    seeditCommunities.document([
      fetched,
      quiet,
      community("news-posting.bso", { publicKey: undefined }),
      board,
    ]),
    {
      version: 1,
      generatedAt: NOW,
      communities: [
        {
          address: "askseedit.bso",
          publicKey: "12D3KooWaskseedit.bso",
          updatedAt: NOW - 120,
          posts: [{ cid: popular.commentUpdate.cid, raw: popular }],
        },
        {
          address: "memes-posting.bso",
          publicKey: "12D3KooWmemes-posting.bso",
          updatedAt: NOW - 120,
          posts: [],
        },
        { address: "news-posting.bso", publicKey: null, updatedAt: null, posts: [] },
      ],
    },
  );
});

test("an older record does not replace a newer one", () => {
  const seeditCommunities = createSeeditCommunities({ filePath: "unused", now: () => NOW });
  const fetched = community("askseedit.bso");
  const newer = pageEntry();
  seeditCommunities.recordCommunityUpdate(fetched, communityRecord([newer], { updatedAt: NOW }));
  seeditCommunities.recordCommunityUpdate(
    fetched,
    communityRecord([pageEntry()], { updatedAt: NOW - 600 }),
  );

  let [entry] = seeditCommunities.document([fetched]).communities;
  assert.equal(entry.updatedAt, NOW);
  assert.deepEqual(entry.posts, [{ cid: newer.commentUpdate.cid, raw: newer }]);

  // A record as new as the one kept replaces it.
  const same = pageEntry();
  seeditCommunities.recordCommunityUpdate(fetched, communityRecord([same], { updatedAt: NOW }));
  [entry] = seeditCommunities.document([fetched]).communities;
  assert.deepEqual(entry.posts, [{ cid: same.commentUpdate.cid, raw: same }]);
});

test("a community whose name moves to another key starts over with that key's records", async (t) => {
  const seeditCommunities = createSeeditCommunities({ filePath: "unused", now: () => NOW });
  const before = community("askseedit.bso");
  seeditCommunities.recordCommunityUpdate(
    before,
    communityRecord([pageEntry()], { updatedAt: NOW }),
  );

  // The new key's record is older than the old key's, and still replaces it.
  const after = community("askseedit.bso", { publicKey: "12D3KooWnewKey" });
  assert.deepEqual(seeditCommunities.document([after]).communities[0].posts, []);
  const moved = pageEntry();
  seeditCommunities.recordCommunityUpdate(
    after,
    communityRecord([moved], { updatedAt: NOW - 600 }),
  );
  let [entry] = seeditCommunities.document([after]).communities;
  assert.equal(entry.publicKey, "12D3KooWnewKey");
  assert.equal(entry.updatedAt, NOW - 600);
  assert.deepEqual(entry.posts, [{ cid: moved.commentUpdate.cid, raw: moved }]);

  // So does a restart that reads the old key's records from the file.
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "seedit-communities-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, "seedit-communities.json");
  const written = createSeeditCommunities({ filePath, now: () => NOW });
  written.recordCommunityUpdate(before, communityRecord([pageEntry()], { updatedAt: NOW }));
  await written.write([before]);
  const restarted = createSeeditCommunities({ filePath, now: () => NOW });
  await restarted.load();
  [entry] = restarted.document([after]).communities;
  assert.equal(entry.updatedAt, null);
  assert.deepEqual(entry.posts, []);
});

test("ignores a record without an updatedAt", () => {
  const seeditCommunities = createSeeditCommunities({ filePath: "unused", now: () => NOW });
  const fetched = community("askseedit.bso");
  seeditCommunities.recordCommunityUpdate(fetched, communityRecord([], { updatedAt: undefined }));
  assert.equal(seeditCommunities.document([fetched]).communities[0].updatedAt, null);
  seeditCommunities.recordCommunityUpdate(fetched, communityRecord([], { updatedAt: NOW }));
  assert.equal(seeditCommunities.document([fetched]).communities[0].updatedAt, NOW);
});

test("a restarted monitor serves the communities it last wrote until it fetches them again", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "seedit-communities-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, "seedit-communities.json");
  const communities = [community("askseedit.bso"), community("memes-posting.bso")];

  const before = createSeeditCommunities({ filePath, now: () => NOW });
  const posts = [1, 2, 3].map((replyCount) => pageEntry({ commentUpdate: { replyCount } }));
  before.recordCommunityUpdate(communities[0], communityRecord(posts));
  await before.write(communities);

  const after = createSeeditCommunities({ filePath, now: () => NOW + 60 });
  await after.load();
  const document = after.document(communities);
  assert.equal(document.generatedAt, NOW + 60);
  assert.deepEqual(document.communities, before.document(communities).communities);

  // A fetch after the restart replaces what the file held.
  const fresh = pageEntry();
  after.recordCommunityUpdate(communities[0], communityRecord([fresh], { updatedAt: NOW }));
  assert.deepEqual(after.document(communities).communities[0].posts, [
    { cid: fresh.commentUpdate.cid, raw: fresh },
  ]);

  // A missing, unreadable or other-version file just starts empty.
  const logs = [];
  const brokenPath = path.join(directory, "broken.json");
  const otherVersionPath = path.join(directory, "other-version.json");
  await fs.writeFile(brokenPath, "{");
  await fs.writeFile(otherVersionPath, JSON.stringify({ ...document, version: 2 }));
  for (const filePath of [path.join(directory, "missing.json"), brokenPath, otherVersionPath]) {
    const empty = createSeeditCommunities({ filePath, log: (message) => logs.push(message) });
    await empty.load();
    assert.equal(empty.document(communities).communities[0].updatedAt, null, filePath);
  }
  assert.equal(logs.length, 1);
  assert.match(logs[0], /failed to load Seedit communities from '.*broken\.json'/);
});
