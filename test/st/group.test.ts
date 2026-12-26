import type { Task } from "../../src/hmc1/types.js";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fixture } from "../fixture.js";

function team() {
  let seq = 0,
    groups = 0,
    extra = false, removed = false;
  let stage = "succeeded";
  const submissions: string[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    const response = Response.json;
    if (path === "/v1/capabilities") return response({features:["automatic-teams"]});
    if (path === "/v1/bots")
      return response([{ id: "default" }, ...(seq && stage !== "succeeded" ? [{ id: "reviewer" }] : [])]);
    if (path === "/v1/groups/automatic") {
      const key = new Headers(init?.headers).get("idempotency-key")!;
      assert.ok(key);
      assert.deepEqual(JSON.parse(String(init?.body)), {name:"Home " + key.slice(0,8),homeBotId:"default"});
      return response({ id: "g" + ++groups });
    }
    assert.notEqual(init?.method, "PUT");
    if (path.endsWith("/members"))
      return response([
        { kind: "user", id: "a" },
        { kind: "bot", id: "default" },
        ...(seq && !removed && stage !== "succeeded" ? [{ kind: "bot", id: "reviewer" }] : []),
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
    remove() { removed = true; stage = "completed"; },
    extra() {
      extra = true;
    },
  };
}
test("native team keeps simple answers task-free, rotates on reset and rejects membership drift", async (t) => {
  const mock = team();
  const a = fixture(":memory:", mock.fetchImpl);
  t.after(() => a.close());
  for (let i = 1; i <= 2; i++) {
    const operation_id = crypto.randomUUID();
    await a.send({ operation_id });
    const reply = await a.rpc("reply.get", { send_operation_id: operation_id });
    assert.equal(reply.message_id, "answer" + i);
    const notice = a.store.getObject("a","notification",reply.message_id);
    assert.deepEqual(notice?.value.target, {kind:"home"});
    assert.equal(notice?.value.state,"new");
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
  const a = fixture(file, mock.fetchImpl);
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
  const b = fixture(file, mock.fetchImpl);
  t.after(() => b.close());
  await b.bridge.reconcilePendingReplies("a");
  await new Promise((resolve) => setImmediate(resolve));
  await b.bridge.reconcilePendingReplies("a");
  assert.equal(b.store.pendingTurns("a").length, 0);
  const notices = b.store.listObjects("a", "notification");
  assert.equal(notices.length, 1);
  assert.deepEqual(notices[0]?.value.target, {kind:"task", id:"task-child"});
  assert.equal(notices[0]?.value.text, "public");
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

test("automatic capabilities share a request, retry errors and never silently downgrade on server failure", async () => {
  let calls = 0;
  const a = fixture(":memory:", async (url) => {
    assert.equal(new URL(String(url)).pathname, "/v1/capabilities");
    if (++calls === 1) return new Response(null, {status:503});
    return Response.json({features:["automatic-teams"]});
  });
  try {
    await assert.rejects(a.client.automaticTeams(), /503/);
    const results = await Promise.all([a.client.automaticTeams(), a.client.automaticTeams()]);
    assert.deepEqual(results, [true, true]);
    assert.equal(calls, 2);
  } finally { a.close(); }
});

test("Home never submits to a group containing an unknown or shared specialist", async () => {
  for (const foreign of [[], [{id:"other",shared:true}]]) {
    const a = fixture(":memory:", async (url, init) => {
      const path = new URL(String(url)).pathname;
      assert.equal(init?.method, "GET");
      if (path === "/v1/bots") return Response.json([{id:"default"}, ...foreign]);
      assert.equal(path, "/v1/groups/g/members");
      return Response.json([{kind:"user",id:"a"},{kind:"bot",id:"default"},{kind:"bot",id:"other"}]);
    });
    try {
      await assert.rejects(a.client.sendTeamMessage("g",{text:"private",idempotencyKey:"k"}), /Invalid team member/);
    } finally { a.close(); }
  }
});

test("a removed teammate cannot publish a late answer or leave a pending turn after restart", async t => {
  const mock = team();
  mock.delegate();
  const file = join(mkdtempSync(join(tmpdir(), "removed-")), "state.db");
  const a = fixture(file, mock.fetchImpl);
  const op = crypto.randomUUID();
  await a.send({operation_id:op});
  await a.rpc("reply.get", {send_operation_id:op});
  assert.equal(a.store.getObject("a","task","task-child")?.value.status,"running");
  a.close();
  mock.remove();
  const b = fixture(file, mock.fetchImpl);
  t.after(() => b.close());
  await b.bridge.reconcilePendingReplies("a");
  for (let i=0; i<10 && b.store.pendingTurns("a").length; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(b.store.pendingTurns("a").length, 0);
  const task = b.store.getObject("a","task","task-child")?.value;
  assert.equal(task?.status,"stopped");
  assert.deepEqual(task?.available_actions, []);
  assert.equal(b.store.listObjects("a","message").length, 1);
  assert.equal(b.store.listObjects("a","activity").length, 1);
});

test("native handoff publishes roster transitions to incremental sync across restart", async t => {
  const mock = team();
  mock.delegate();
  const file = join(mkdtempSync(join(tmpdir(), "roster-")), "state.db");
  const a = fixture(file, mock.fetchImpl);
  let cursor: string;
  try {
    const op = crypto.randomUUID();
    await a.send({operation_id:op});
    await a.rpc("reply.get", {send_operation_id:op});
    const sync = a.store.syncState("a", undefined, 100);
    cursor = sync.cursor;
    assert.equal(a.store.getObject("a","bee","reviewer")?.value.status,"running");
  } finally { a.close(); }
  mock.finish();
  const b = fixture(file, mock.fetchImpl);
  t.after(() => b.close());
  await b.bridge.reconcilePendingReplies("a");
  for (let i=0; i<10 && b.store.pendingTurns("a").length; i++) await new Promise(resolve => setImmediate(resolve));
  const delta = b.store.syncState("a", cursor, 100);
  assert.equal(delta.mode, "delta");
  for (const [kind, status] of [["task","succeeded"],["bee","idle"]]) {
    const change = delta.changes.find(c => c.kind === kind);
    assert.ok(change && "value" in change);
    assert.equal(change.value.status, status);
  }
  await b.bridge.directory.refresh("a");
  assert.deepEqual(b.store.syncState("a", delta.cursor, 100).changes, []);
});

test("roster status uses all live work and dispatch order, respects account, clear and rollback", async t => {
  const a = fixture();
  t.after(() => a.close());
  const directory = a.bridge.directory;
  const status = (account="a") => a.store.getObject(account,"bee","worker")?.value.status;
  const save = (id: string, state: Task["status"]) =>
    a.store.transaction(() => directory.saveTask("a", {
      task_id:id, bee_id:"worker", source_message_id:id, title:id,
      status:state, available_actions:[], files:[],
    }));
  await directory.refresh("a");
  await directory.refresh("b");
  assert.equal(status(), "idle");
  save("first","running");
  const rev = a.store.getObject("a","bee","worker")!.revision;
  save("second","waiting");
  save("third","queued");
  assert.equal(a.store.getObject("a","bee","worker")!.revision, rev);
  assert.equal(status(), "running");
  assert.equal(status("b"), "idle");
  save("first","failed");
  assert.equal(status(), "waiting");
  save("second","failed");
  assert.equal(status(), "queued");
  save("third","succeeded");
  save("first","failed");
  assert.equal(status(), "idle");
  await a.rpc("task.clear",{operation_id:crypto.randomUUID(),task_ids:["third"]});
  assert.equal(status(), "failed");
  assert.throws(() => a.store.transaction(() => {
    directory.saveTask("a", {task_id:"x",bee_id:"worker",title:"test",source_message_id:"x",status:"running",available_actions:[],files:[]});
    assert.equal(status(), "running");
    throw Error("rollback");
  }), /rollback/);
  assert.equal(status(), "failed");
  assert.equal(a.store.getObject("a","task","x"), null);
  save("new","stopped");
  assert.equal(status(), "idle");
});
