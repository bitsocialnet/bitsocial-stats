import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { format } from "node:util";
import createPkcClient from "@pkcprotocol/pkc-js";
import { enableMonitorLogging, probeLogger, publishWithProbeLogs } from "./probe-logs.js";

const address = "5chan-feedback.bso";

test("the bundled PKC client captures only the failed probe's recent lines", async (t) => {
  const pkc = await createPkcClient({ noData: true, logger: { instance: probeLogger } });
  t.after(() => pkc.destroy());
  enableMonitorLogging();
  const comment = await pkc.createComment({
    signer: await pkc.createSigner(),
    communityAddress: "12D3KooWNmuwmBDAgxBNrPRvzvCLYD9U3etN9idguXZLTpRRgqVf",
    title: "offline test",
  });
  // Exercise the installed client's signature tags and namespace without sending anything.
  comment.publish = async () => {
    for (let i = 0; i < 6; i++) comment._log("step " + i);
    pkc.logger.child({ namespace: "pkc-js:comment", tags: { signature: "other" } })("unrelated");
    comment.emit("publishingstatechange", "failed");
    comment.emit("error", new Error("same failure"));
  };
  const lines = [];
  await publishWithProbeLogs(pkc, comment, address, (...args) => lines.push(format(...args)));
  await setImmediate();
  assert.equal(lines.length, 1);
  assert.ok(lines[0].includes(address));
  assert.match(lines[0], /step 1.*step 5/);
  assert.doesNotMatch(lines[0], /step 0|unrelated/);
});

test("an early error includes sequence zero using the signature assigned during publish", async () => {
  const comment = new EventEmitter();
  comment.publish = async () => {
    comment.signature = { signature: "signed" };
    comment.emit("error", new Error("probe error"));
  };
  const queries = [];
  const pkc = {
    async getLogs(query) {
      queries.push(query);
      return {
        entries: [{ seq: 0, namespace: "pkc-js:comment", level: "error", msg: "first line" }],
      };
    },
  };
  const lines = [];
  await publishWithProbeLogs(pkc, comment, address, (...args) => lines.push(format(...args)));
  assert.deepEqual(queries, [{ tags: { signature: "signed" }, order: "desc", limit: 5 }]);
  assert.match(lines[0], /first line/);
});

test("successful and unsigned probes never read the client buffer", async () => {
  let reads = 0;
  const pkc = { getLogs: () => reads++ };
  const comment = new EventEmitter();
  comment.publish = async () => {
    comment.emit("error", new Error("unsigned"));
    comment.signature = { signature: "signed" };
    comment.emit("publishingstatechange", "succeeded");
  };
  await publishWithProbeLogs(pkc, comment, address, () => {});
  assert.equal(reads, 0);
});

test("a log lookup failure preserves the original publish rejection", async () => {
  const original = new Error("publish rejected");
  const comment = new EventEmitter();
  comment.signature = { signature: "signed" };
  comment.publish = async () => {
    throw original;
  };
  const pkc = {
    getLogs: async () => {
      throw new Error("buffer unavailable");
    },
  };
  const lines = [];
  await assert.rejects(
    publishWithProbeLogs(pkc, comment, address, (...args) => lines.push(format(...args))),
    (error) => error === original,
  );
  assert.match(lines[0], /buffer unavailable/);
});
