import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "../fixture.js";

test("task.clear preflights every target and replays rejected batches without clearing a visible task", async (t) => {
  const a = fixture();
  t.after(() => a.close());
  a.store.upsertObject("a", "task", "done", {
    task_id: "done",
    bee_id: "worker",
    status: "succeeded",
  });
  a.store.upsertObject("b", "task", "foreign", {
    task_id: "foreign",
    bee_id: "worker",
    status: "failed",
  });
  const before = a.store.getLatestRevision("a");
  for (const id of ["foreign", "missing", "done"]) {
    const params = {
      operation_id: crypto.randomUUID(),
      task_ids: ["done", id],
    };
    await assert.rejects(a.rpc("task.clear", params), /Unknown task|distinct/);
    const replay = await a.rpc("task.clear", params);
    assert.equal(replay.status, "rejected");
    assert.equal(
      replay.error.code,
      id === "done" ? "INVALID_ARGUMENT" : "NOT_FOUND",
    );
    assert.equal(a.store.getLatestRevision("a"), before);
  }
  assert.equal(a.store.getObject("b", "task", "foreign")?.deleted, false);
});

test("clearing a finished handoff preserves live siblings, publishes tombstones and replays exactly once", async (t) => {
  const a = fixture();
  t.after(() => a.close());
  await a.bridge.directory.refresh("a");
  for (const id of ["done", "live"]) {
    a.bridge.directory.saveTask("a", {
      task_id: id,
      bee_id: "worker",
      source_message_id: "same",
      title: id,
      status: id === "done" ? "failed" : "running",
      available_actions: [],
      files: [],
    });
    for (const kind of ["activity", "notification", "interaction"] as const) {
      a.store.upsertObject("a", kind, id, { task_id: id, bee_id: "worker" });
      a.store.upsertObject("b", kind, id, { task_id: id, bee_id: "worker" });
    }
  }
  const cursor = a.store.syncState("a", undefined, 100).cursor;
  const params = {
    operation_id: crypto.randomUUID(),
    task_ids: ["live", "done"],
  };
  const receipt = await a.rpc("task.clear", params);
  assert.deepEqual(receipt.effect.cleared_ids, ["done"]);
  assert.deepEqual(receipt.effect.skipped_ids, ["live"]);
  const delta = a.store.syncState("a", cursor, 100);
  assert.equal(delta.changes.length, 4);
  for (const kind of [
    "activity",
    "notification",
    "interaction",
    "task",
  ] as const) {
    assert.ok(
      delta.changes.some(
        (c) => c.kind === kind && "deleted_id" in c && c.deleted_id === "done",
      ),
    );
    assert.equal(a.store.getObject("a", kind, "live")?.deleted, false);
    if (kind !== "task")
      assert.equal(a.store.getObject("b", kind, "done")?.deleted, false);
  }
  assert.equal(
    a.store.getObject("a", "bee", "worker")?.value.status,
    "running",
  );
  assert.deepEqual(await a.rpc("task.clear", params), receipt);
  assert.deepEqual(a.store.syncState("a", delta.cursor, 100).changes, []);
});
