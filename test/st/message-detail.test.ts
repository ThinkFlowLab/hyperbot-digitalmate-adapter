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
