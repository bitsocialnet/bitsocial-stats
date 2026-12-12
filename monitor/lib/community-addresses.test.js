import test from "node:test";
import assert from "node:assert/strict";
import { resolveCommunityTargetAddress } from "./community-addresses.js";

test("passes a PKC logger when resolving BSO registry records, including on fallback", async () => {
  const logs = [];
  const resolvers = [
    {
      provider: "first",
      resolve: async ({ log }) => {
        logs.push(log);
        throw Error("unavailable");
      },
    },
    {
      provider: "second",
      resolve: async ({ name, log }) => {
        logs.push(log);
        assert.equal(name, "animals-and-nature.bso");
        return { publicKey: "12D3KooWSpKszPM2c17KBgbnoRrkWPCHJosGGFg3bKnzarYhHeSc" };
      },
    },
  ];

  assert.equal(
    await resolveCommunityTargetAddress("animals-and-nature.bso", resolvers),
    "12D3KooWSpKszPM2c17KBgbnoRrkWPCHJosGGFg3bKnzarYhHeSc",
  );
  assert.equal(logs.length, 2);
  for (const log of logs) {
    assert.equal(typeof log, "function");
    assert.equal(typeof log.trace, "function");
    assert.equal(typeof log.error, "function");
  }
});

test("leaves IPNS public keys unchanged", async () => {
  assert.equal(
    await resolveCommunityTargetAddress("12D3KooWSpKszPM2c17KBgbnoRrkWPCHJosGGFg3bKnzarYhHeSc", []),
    "12D3KooWSpKszPM2c17KBgbnoRrkWPCHJosGGFg3bKnzarYhHeSc",
  );
});
