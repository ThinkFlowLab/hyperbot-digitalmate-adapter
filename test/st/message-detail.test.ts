import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { Change } from "../../src/hmc1/types.js";
import { fixture } from "../fixture.js";
import { textBytes } from "../../src/hmc1/message-detail.js";

const original = "X".repeat(32767) + "📜中文".repeat(8000);
const id = "answer-id";
const query = {message_id:id, text_ref:createHash("sha256").update(original).digest("hex")};
const item = {message_id:id, author:"bee", text:original, reply_to:"question", files:[{file_id:"abc",version:"1"}]};
test("Home long answers have the same bounded preview in snapshot, delta and list, with exact byte pages",async t=>{
  const a=fixture();
  t.after(()=>a.close());
  const before = await a.rpc("state.sync",{});
  a.store.upsertObject("a","message",id,item);
  const snapshot = await a.rpc("state.sync",{});
  const delta = await a.rpc("state.sync",{cursor:before.cursor});
  const preview = (await a.rpc("message.list",{})).messages[0];
  for (const result of [snapshot,delta]) {
    const changes = result.changes.filter((c:Change)=>c.kind==="message");
    assert.equal(changes.length,1);
    assert.deepEqual(changes[0].value,preview);
  }
  assert.equal(snapshot.mode,"snapshot");
  assert.equal(delta.mode,"delta");
  assert.equal(preview.text_ref,query.text_ref);
  assert.equal(Buffer.byteLength(preview.text),32768);
  assert.match(preview.text,/Reply truncated/);
  assert.deepEqual(preview.files,item.files);
  assert.equal(preview.reply_to,item.reply_to);
  assert.deepEqual(a.store.getObject("a","message",id)?.value,item);
  let cursor:string|undefined, full="", count=0;
  do {
    const page=await a.rpc("message.detail",{...query,...(cursor && {cursor})});
    assert.equal(page.message_id,id);
    assert.equal(page.text_ref,query.text_ref);
    assert.ok(Buffer.byteLength(page.text)<=textBytes);
    assert.ok(!page.text.includes("\uFFFD"));
    full+=page.text;
    cursor=page.next_cursor;
    if (cursor) assert.equal(cursor,String(Buffer.byteLength(full)));
    if (!count++) assert.equal(cursor,"32767");
  } while(cursor && count<8);
  assert.equal(cursor,null);
  assert.equal(full,original);
  assert.ok(count>2);
});

test("message detail rejects stale, invisible, user, malformed and misaligned reads",async t=>{
  const a=fixture();
  t.after(()=>a.close());
  const read=(extra={},account="a")=>a.rpc("message.detail",{...query,...extra},account);
  a.store.upsertObject("a","message",id,item);
  await assert.rejects(read({},"other"),/unavailable/);
  for (const cursor of ["","0","01","-1",1,"32768","9999999999999999",String(Buffer.byteLength(original))])
    await assert.rejects(read({cursor}),/Invalid/);
  await assert.rejects(read({text_ref:"BAD"}),/Invalid/);
  await assert.rejects(read({bee_id:"b"}),/message.detail/);
  const first=await read();
  for (const patch of [{text:original+"!"},{author:"user"},{text:"z".repeat(textBytes)}]){
    a.store.upsertObject("a","message",id,{...item,...patch});
    await assert.rejects(read({cursor:first.next_cursor}),/unavailable/);
    if (!patch.text || patch.text.length===textBytes)
      assert.deepEqual((await a.rpc("message.list",{})).messages,[{...item,...patch}]);
  }
  a.store.upsertObject("a","message",id,item);
  a.store.deleteObject("a","message",id);
  await assert.rejects(read({cursor:first.next_cursor}),/unavailable/);
});

test("direct live frames stay within the UTF-8 limit and preserve a larger final answer", async t => {
  const x = fixture();
  t.after(() => x.close());
  const frames: unknown[][] = [];
  x.gateway.emitEvent = (_, event, data) => {
    if (event === "message.delta") frames.push([data.seq, Buffer.byteLength(String(data.text))]);
  };
  const limit = "📚".repeat(8192);
  const full = limit + "文";
  x.client.getRun = async id => ({id, state:"succeeded", output:full});
  x.client.streamRunEvents = async (runId, {onEvent}) => {
    let next = 0;
    for (const delta of [limit, "文", "尾", null, "ok", null, full, null]) {
      onEvent({runId, id:++next, type:"run.output_changed", change:{revision:next, delta}});
    }
    onEvent({runId, id:++next, type:"run.state_changed", state:"succeeded"});
  };
  const operation_id = crypto.randomUUID();
  await x.send({operation_id});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(frames, [[1,textBytes],[2,2]]);
  const message = (await x.rpc("message.list", {})).messages.find((m: {text_ref?:string}) => m.text_ref);
  assert.ok(message);
  const args = {message_id:message.message_id, text_ref:message.text_ref};
  const first = await x.rpc("message.detail", args);
  const tail = await x.rpc("message.detail", {...args,cursor:first.next_cursor});
  assert.equal(first.text + tail.text, full);
});

test("a completed stream publishes the committed answer once, even after a cleared partial preview", async t => {
  const x = fixture();
  t.after(() => x.close());
  let unavailable = true;
  x.client.getRun = async id => {
    if (unavailable) throw new Error("temporary read failure");
    return {id, state:"succeeded", output:"Complete answer with corrected values."};
  };
  x.client.streamRunEvents = async (runId, {onEvent}) => {
    onEvent({runId, id:1, type:"run.output_changed", change:{revision:1, delta:"Partial draft"}});
    onEvent({runId, id:2, type:"run.output_changed", change:{revision:2, delta:null}});
    onEvent({runId, id:3, type:"run.state_changed", state:"succeeded"});
  };
  const operation_id = crypto.randomUUID();
  await x.send({operation_id});
  await new Promise(resolve => setImmediate(resolve));
  const delivered = async () => (await x.rpc("message.list", {})).messages
    .filter((m: {author:string}) => m.author === "beebou").map((m: {text:string}) => m.text);
  assert.deepEqual(await delivered(), []);
  unavailable = false;
  await Promise.all([x.bridge.reconcilePendingReplies(), x.bridge.reconcilePendingReplies()]);
  assert.deepEqual(await delivered(), ["Complete answer with corrected values."]);
});

test("terminal delivery uses saved text even when the preview never cleared", async t => {
  const x = fixture();
  t.after(() => x.close());
  x.client.getRun = async id => ({id, state:"completed", output:"Final answer."});
  x.client.streamRunEvents = async (runId, {onEvent}) => {
    onEvent({runId, id:1, type:"run.output_changed", change:{revision:1, delta:"Draft"}});
    onEvent({runId, id:2, type:"run.state_changed", state:"completed"});
  };
  await x.send();
  await new Promise(resolve => setImmediate(resolve));
  const {messages} = await x.rpc("message.list", {});
  assert.deepEqual(messages.filter((m: {author:string}) => m.author === "beebou")
    .map((m: {text:string}) => m.text), ["Final answer."]);
});
