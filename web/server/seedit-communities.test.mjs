import assert from "node:assert/strict";
import test from "node:test";
import { SEEDIT_COMMUNITIES_KEY, createSeeditCommunitiesSource } from "./seedit-communities.mjs";

const fileReader = (files) => async (filePath) => {
  if (!Object.hasOwn(files, filePath)) {
    throw Object.assign(new Error(`ENOENT: no such file, open '${filePath}'`), {
      code: "ENOENT",
    });
  }
  return files[filePath];
};

test("builds the communities document from the monitor's file, keeping only its known fields", async () => {
  const communities = [
    { address: "askseedit.bso", publicKey: "12D3KooWAsk", updatedAt: 1, posts: [] },
    { address: "memes-posting.bso", publicKey: null, updatedAt: null, posts: [] },
  ];
  const source = createSeeditCommunitiesSource({
    filePath: "/exports/seedit-communities.json",
    readFile: fileReader({
      "/exports/seedit-communities.json": JSON.stringify({
        version: 1,
        generatedAt: 1800000000,
        communities,
        debug: "not part of the API",
      }),
    }),
  });

  const { documents, errors } = await source.documents();
  assert.deepEqual(errors, []);
  assert.deepEqual([...documents.keys()], [SEEDIT_COMMUNITIES_KEY]);
  assert.deepEqual(documents.get(SEEDIT_COMMUNITIES_KEY), {
    version: 1,
    generatedAt: 1800000000,
    communities,
  });
});

test("reports an unreadable file once and builds nothing from it", async () => {
  const files = {};
  const source = createSeeditCommunitiesSource({
    filePath: "/exports/seedit-communities.json",
    readFile: fileReader(files),
  });

  const first = await source.documents();
  assert.equal(first.documents.size, 0);
  assert.match(first.errors[0], /cannot read \/exports\/seedit-communities\.json: ENOENT/);
  assert.deepEqual((await source.documents()).errors, []);

  for (const body of [
    "{",
    JSON.stringify({ version: 2, generatedAt: 1, communities: [] }),
    JSON.stringify({ version: 1, generatedAt: 1, boards: [] }),
    JSON.stringify({ version: 1, generatedAt: null, communities: [] }),
  ]) {
    const { documents, errors } = await createSeeditCommunitiesSource({
      filePath: "/exports/seedit-communities.json",
      readFile: fileReader({ "/exports/seedit-communities.json": body }),
    }).documents();
    assert.equal(documents.size, 0, body);
    assert.equal(errors.length, 1, body);
  }
});
