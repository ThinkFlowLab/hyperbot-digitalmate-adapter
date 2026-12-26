import { strict as assert } from "node:assert";
import test from "node:test";
import { fixture } from "../fixture.js";

test("only the correct account and revision can read or dismiss a completed reply", async t => {
  const x = fixture();
  t.after(() => x.close());
  await x.send();
  assert.equal(x.store.listObjects("a","notification").length, 0);
  x.terminal.shift()!();
  await new Promise(resolve => setImmediate(resolve));
  const [notice] = x.store.listObjects("a","notification");
  assert.ok(notice);
  const target = notice.value.target as {kind:string; id:string};
  assert.equal(target.kind,"task");
  assert.equal(x.store.getObject("a","task", target.id)?.value.status,"succeeded");
  const notification_id = notice.objectId;
  assert.equal(notice.value.text,"Done");
  const read = {operation_id:crypto.randomUUID(), notification_id, expected_revision:notice.revision, state:"read"};
  const mark = (p:Record<string,unknown>, account="a") => x.rpc("notification.mark",p,account);
  assert.equal((await mark(read,"b")).error.code,"NOT_FOUND");
  await assert.rejects(mark({...read,state:"new"}));
  const cursor = x.store.syncState("a",undefined,100).cursor;
  const receipt = await mark(read);
  assert.deepEqual(receipt.effect,{kind:"notification",notification_id});
  const rev = x.store.getLatestRevision("a");
  assert.deepEqual(await mark(read),receipt);
  assert.equal(x.store.getLatestRevision("a"),rev);
  await assert.rejects(mark({...read,state:"dismissed"}));
  assert.equal(x.store.syncState("a",cursor,100).changes.length,1);
  const stale = {...read,operation_id:crypto.randomUUID(),state:"dismissed"};
  assert.equal((await mark(stale)).error.code,"STALE_TARGET");
  const dismiss = {...stale,operation_id:crypto.randomUUID(),expected_revision:rev};
  assert.equal((await mark(dismiss)).status,"accepted");
  assert.equal(x.store.getObject("a","notification",notification_id)?.value.state,"dismissed");
  assert.equal((await mark({...read,operation_id:crypto.randomUUID(),expected_revision:x.store.getLatestRevision("a")})).error.code,"CONFLICT");
  assert.equal(x.store.getObject("a","message",notification_id)?.value.text,"Done");
  await x.rpc("task.clear",{operation_id:crypto.randomUUID(),task_ids:[target.id]});
  assert.equal(x.store.getObject("a","notification",notification_id)?.deleted,true);
  assert.equal(x.store.getObject("a","message",notification_id)?.deleted,false);
});

test("clearing history removes its preview while other accounts keep theirs", async t => {
  const x = fixture();
  t.after(() => x.close());
  await x.send();
  x.terminal.shift()!();
  const [notice] = x.store.listObjects("a","notification");
  assert.ok(notice);
  const id = notice.objectId;
  x.store.upsertObject("b","notification",id,notice.value);
  const result = await x.rpc("history.clear",{operation_id:crypto.randomUUID(),expected_generation:1,through:id});
  assert.equal(result.status,"accepted");
  assert.equal(x.store.getObject("a","notification",id)?.deleted,true);
  assert.equal(x.store.getObject("b","notification",id)?.deleted,false);
  const stale = await x.rpc("notification.mark",{operation_id:crypto.randomUUID(),notification_id:id,
    expected_revision:notice.revision,state:"read"});
  assert.equal(stale.error.code,"NOT_FOUND");
});
