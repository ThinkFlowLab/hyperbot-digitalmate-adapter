import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "../fixture.js";
import { connectSdk } from "../../src/hyperbot/sdk.js";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("reject an incompatible configured SDK before dispatch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sdk-"));
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "@hyperbot/sdk", version: "0.0.2" }),
  );
  await assert.rejects(connectSdk(dir, "http://local", "", fetch), /0.0.3/);
});

test("overlapping sync shares one refresh and streaming drafts keep a stable revision", async (t) => {
  const a = fixture();
  t.after(() => a.close());
  await a.client.resolveBotId();
  let reads = 0;
  a.client.listBots = async () => {
    reads++;
    return [{ id: "default" }];
  };
  await Promise.all([a.rpc("state.sync", {}), a.rpc("state.sync", {})]);
  assert.equal(reads, 1);
  let delta: () => void = () => {};
  let i = 0;
  a.client.streamRunEvents = async (runId, opts) => {
    delta = () =>
      opts.onEvent({
        type: "run.output_changed",
        runId,
        id: ++i,
        change: { revision: i, delta: "a" },
      });
  };
  await a.send();
  delta();
  const rev = a.store.getLatestRevision("a");
  for (let j = 0; j < 20; j++) delta();
  assert.equal(a.store.getLatestRevision("a"), rev);
  assert.equal(a.store.pendingReplies("a").length, 1);
});
