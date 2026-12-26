import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fixture } from "../fixture.js";

function team() {
  let seq = 0,
    groups = 0,
    extra = false;
  let stage = "succeeded";
  const submissions: string[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    const response = Response.json;
    if (path === "/v1/bots")
      return response([{ id: "default" }, { id: "reviewer" }]);
    if (path === "/v1/groups") return response({ id: "g" + ++groups });
    if (init?.method === "PUT") return new Response(null, { status: 204 });
    if (path.endsWith("/members"))
      return response([
        { kind: "user", id: "a" },
        { kind: "bot", id: "default" },
        { kind: "bot", id: "reviewer" },
        ...(extra ? [{ kind: "user", id: "other" }] : []),
      ]);
    const groupId = path.split("/")[3]!;
    if (init?.method === "POST") {
      assert.deepEqual(JSON.parse(String(init.body)).mentionedBotIds, [
        "default",
      ]);
      submissions.push(groupId);
      seq++;
      return response({
        message: { id: "u" + seq },
        runs: [{ id: "r" + seq, state: "queued", groupId, botId: "default" }],
      });
    }
    const delegated = stage !== "succeeded";
    const done = stage === "completed";
    const root = {
      id: "r" + seq,
      groupId,
      botId: "default",
      state: delegated && !done ? "waiting_child" : "succeeded",
      output: "private notes",
      childRunId: delegated ? "child" : null,
    };
    if (path.endsWith("/context"))
      return response({
        source: { id: "u" + seq },
        runs: [
          root,
          ...(delegated
            ? [
                {
                  id: "child",
                  groupId,
                  parentRunId: root.id,
                  botId: "reviewer",
                  state: done ? "succeeded" : "running",
                },
              ]
            : []),
        ],
      });
    if (path.endsWith("/messages")) {
      const m = {
        id: "answer" + seq,
        groupId,
        runId: delegated ? "child" : root.id,
        authorKind: "bot",
        authorId: delegated ? "reviewer" : "default",
        at: new Date().toISOString(),
        text: "public",
      };
      return response([
        { ...m, id: "outsider", runId: "unrelated" },
        ...(!delegated || done ? [m] : []),
      ]);
    }
    throw Error(path);
  };
  return {
    fetchImpl,
    submissions,
    delegate() {
      stage = "running";
    },
    finish() {
      stage = "completed";
    },
    extra() {
      extra = true;
    },
  };
}
test("native team keeps simple answers task-free, rotates on reset and rejects membership drift", async (t) => {
  const mock = team();
  const a = fixture(":memory:", mock.fetchImpl, ["reviewer"]);
  t.after(() => a.close());
  for (let i = 1; i <= 2; i++) {
    const operation_id = crypto.randomUUID();
    await a.send({ operation_id });
    const reply = await a.rpc("reply.get", { send_operation_id: operation_id });
    assert.equal(reply.message_id, "answer" + i);
    assert.equal(a.store.listObjects("a", "task").length, 0);
    assert.equal(
      a.store.getObject("a", "message", reply.message_id)?.value.author,
      "beebou",
    );
    if (i === 1)
      await a.rpc("context.reset", {
        operation_id: crypto.randomUUID(),
        expected_generation: a.store.getObject("a", "context", "home")!.value
          .generation,
      });
  }
  assert.deepEqual(mock.submissions, ["g1", "g2"]);
  mock.extra();
  assert.equal((await a.send()).error.code, "FORBIDDEN");
  assert.equal(mock.submissions.length, 2);
});
test("native handoff survives restart without another send or importing private run output", async (t) => {
  const mock = team();
  mock.delegate();
  const file = join(mkdtempSync(join(tmpdir(), "team-")), "state.db");
  const a = fixture(file, mock.fetchImpl, ["reviewer"]);
  const op = crypto.randomUUID();
  await a.send({ operation_id: op });
  const r = await a.rpc("reply.get", { send_operation_id: op });
  assert.equal(r.status, "completed");
  assert.equal(r.message_id, undefined);
  assert.equal(
    a.store.getObject("a", "task", "task-child")!.value.status,
    "running",
  );
  assert.equal(a.store.listObjects("a", "message").length, 1);
  a.close();
  mock.finish();
  const b = fixture(file, mock.fetchImpl, ["reviewer"]);
  t.after(() => b.close());
  await b.bridge.reconcilePendingReplies("a");
  await new Promise((resolve) => setImmediate(resolve));
  await b.bridge.reconcilePendingReplies("a");
  assert.equal(b.store.pendingTurns("a").length, 0);
  const {items}=await b.rpc("activity.list",{bee_id:"reviewer"});
  assert.deepEqual(items.map((item:any)=>[item.role,item.kind]),[["bee","report"],["beebou","dispatch"]]);
  assert.equal(
    b.store.getObject("a", "task", "task-child")!.value.status,
    "succeeded",
  );
  assert.deepEqual(
    (await b.rpc("message.list", {})).messages.map((m: any) => [
      m.author,
      m.text,
    ]),
    [
      ["user", "test 1"],
      ["bee", "public"],
    ],
  );
  assert.equal(
    (await b.rpc("message.list", { bee_id: "reviewer" })).messages.length,
    0,
  );
  assert.equal(b.store.listObjects("other", "message").length, 0);
  assert.deepEqual(mock.submissions, ["g1"]);
});
