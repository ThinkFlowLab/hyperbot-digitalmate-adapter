import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { AdapterStore } from "../src/store/sqlite-store.js";

test("AdapterStore persists operation_id receipts and detects CONFLICT across restarts", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dm-adapter-store-"));
  const dbPath = path.join(tmpDir, "adapter.sqlite");
  const opId = crypto.randomUUID();

  try {
    const store1 = new AdapterStore(dbPath);
    const first = store1.beginOperation("acc-1", opId, "message.send", {
      operation_id: opId,
      text: "hello",
    });
    assert.equal(first.kind, "new");
    assert.equal(first.receipt.status, "pending");

    store1.saveOperationReceipt("acc-1", {
      operation_id: opId,
      method: "message.send",
      status: "accepted",
      effect: { kind: "message", message_id: "m-1" },
    });

    // Same key + same method + same canonical params (different key order) -> replay
    const replay = store1.beginOperation("acc-1", opId, "message.send", {
      text: "hello",
      operation_id: opId,
    });
    assert.equal(replay.kind, "replay");
    assert.equal(replay.receipt.status, "accepted");

    // Same key + mutated content -> conflict
    const conflictContent = store1.beginOperation("acc-1", opId, "message.send", {
      operation_id: opId,
      text: "different",
    });
    assert.equal(conflictContent.kind, "conflict");

    // Same key + different method -> conflict
    const conflictMethod = store1.beginOperation("acc-1", opId, "reply.stop", {
      operation_id: opId,
      text: "hello",
    });
    assert.equal(conflictMethod.kind, "conflict");

    store1.close();

    // Reopen after restart: receipt still persisted
    const store2 = new AdapterStore(dbPath);
    const loaded = store2.getOperation("acc-1", opId);
    assert.deepEqual(loaded, {
      operation_id: opId,
      method: "message.send",
      status: "accepted",
      effect: { kind: "message", message_id: "m-1" },
    });
    assert.equal(store2.getOperation("acc-1", crypto.randomUUID()), null);
    store2.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("AdapterStore supports snapshot + incremental delta state.sync with deletions and restarts", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dm-adapter-sync-"));
  const dbPath = path.join(tmpDir, "adapter.sqlite");

  try {
    const store1 = new AdapterStore(dbPath);
    store1.upsertObject("acc-1", "context", "home", { context_id: "home", generation: 1, phase: "ready" });
    store1.upsertObject("acc-1", "message", "m-1", { message_id: "m-1", author: "user", text: "hi", files: [], created_at: "2026-12-25T00:00:00Z" });
    store1.upsertObject("acc-1", "message", "m-2", { message_id: "m-2", author: "beebou", text: "hello", files: [], created_at: "2026-12-25T00:00:01Z" });

    // Paginated snapshot (limit 2)
    const snap1 = store1.syncState("acc-1", undefined, 2);
    assert.equal(snap1.mode, "snapshot");
    assert.equal(snap1.changes.length, 2);
    assert.equal(snap1.has_more, true);

    const snap2 = store1.syncState("acc-1", snap1.cursor, 2);
    assert.equal(snap2.mode, "snapshot");
    assert.equal(snap2.changes.length, 1);
    assert.equal(snap2.has_more, false);

    // Mutate + delete after snapshot
    store1.upsertObject("acc-1", "reply", "op-1", { send_operation_id: "op-1", status: "completed", message_id: "m-2" });
    store1.deleteObject("acc-1", "message", "m-1");
    store1.close();

    // Reopen and pull delta using persisted cursor
    const store2 = new AdapterStore(dbPath);
    const delta = store2.syncState("acc-1", snap2.cursor, 100);
    assert.equal(delta.mode, "delta");
    assert.equal(delta.has_more, false);
    assert.equal(delta.changes.length, 2);
    assert.equal(delta.changes[0]?.kind, "reply");
    assert.equal("deleted_id" in (delta.changes[1] ?? {}), true);
    if (delta.changes[1] && "deleted_id" in delta.changes[1]) {
      assert.equal(delta.changes[1].deleted_id, "m-1");
    }

    // Subsequent delta with no new changes is empty
    const emptyDelta = store2.syncState("acc-1", delta.cursor, 100);
    assert.equal(emptyDelta.mode, "delta");
    assert.equal(emptyDelta.changes.length, 0);
    store2.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("AdapterStore returns CURSOR_EXPIRED for opaque foreign state.sync cursors", () => {
  const store = new AdapterStore(":memory:");
  try {
    assert.throws(
      () => store.syncState("acc-1", "6UelDLFjG4XL87BLXLYy3mjDip7DVDGzPS-R3sItEFg", 50),
      (err: unknown) => err instanceof Error && "fault" in err && (err as { fault: { code: string } }).fault.code === "CURSOR_EXPIRED",
    );
    const snap = store.syncState("acc-1", undefined, 50);
    assert.equal(snap.mode, "snapshot");
    assert.equal(snap.has_more, false);
  } finally {
    store.close();
  }
});

test("equal revisions cannot reuse cursors across stores or accounts",t=>{
  const one=new AdapterStore(":memory:");
  const two=new AdapterStore(":memory:");
  t.after(()=>{one.close();two.close()});
  for(const db of [one,two]) for(const account of ["a","b"])
    db.upsertObject(account,"context","home",{generation:1});
  const cursor=one.syncState("a",undefined,50).cursor;
  assert.throws(()=>two.syncState("a",cursor,50),/different account or store/);
  assert.throws(()=>one.syncState("b",cursor,50),/different account or store/);
  const old=Buffer.from(JSON.stringify({v:1,rev:1,mode:"delta"})).toString("base64url");
  assert.throws(()=>one.syncState("a",old,50),/expired/);
  assert.equal(one.syncState("a",cursor,50).changes.length,0);
});
