import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fixture} from "../fixture.js";

test("stop before send survives restart and never starts a Run", async t => {
  const dir=mkdtempSync(join(tmpdir(),"dm-stop-"));
  const file=join(dir,"adapter.sqlite");
  let a=fixture(file);
  t.after(()=>{a.close();rmSync(dir,{recursive:true,force:true});});
  const stop={operation_id:crypto.randomUUID(),send_operation_id:crypto.randomUUID()};
  assert.equal((await a.rpc("reply.stop",stop)).status,"pending");
  a.close();
  a=fixture(file);
  const input={operation_id:stop.send_operation_id,text:"late"};
  const result=await a.rpc("message.send",input);
  assert.equal(result.status,"accepted");
  assert.deepEqual(await a.rpc("message.send",input),result);
  assert.equal((await a.rpc("reply.stop",stop)).status,"accepted");
  assert.equal((await a.rpc("reply.get",{send_operation_id:stop.send_operation_id})).status,"stopped");
  assert.equal(a.targets.length,0);
});

test("stale generation and cross-task controls cannot become pending after retry",async t=>{
  const a=fixture();
  t.after(()=>a.close());
  const reset={operation_id:crypto.randomUUID(),expected_generation:8};
  await assert.rejects(a.rpc("context.reset",reset),/Expected generation/);
  const rejected=await a.rpc("context.reset",reset);
  assert.equal(rejected.status,"rejected");
  assert.equal(rejected.error.code,"STALE_TARGET");
  await a.send();
  const task=a.store.listObjects("a","task")[0]!;
  const stop={operation_id:crypto.randomUUID(),task_id:task.objectId,run_id:"other",action:"stop"};
  await assert.rejects(a.rpc("task.control",stop),/does not belong/);
  assert.equal((await a.rpc("task.control",stop)).status,"rejected");
});

test("stop during dispatch cancels the returned Run exactly once",async t=>{
  const a=fixture();
  t.after(()=>a.close());
  function gate(){
    let resolve!:()=>void;
    const promise=new Promise<void>(done=>{resolve=done;});
    return {resolve,promise};
  }
  const start=gate();
  const resume=gate();
  const send=a.client.sendMessage.bind(a.client);
  a.client.sendMessage=async (...args)=>{start.resolve();await resume.promise;return send(...args);};
  const calls:string[]=[];
  a.client.cancelRun=async id=>{calls.push(id);return {id,state:"cancelled"};};
  const id=crypto.randomUUID();
  const dispatch=a.send({operation_id:id});
  await start.promise;
  const stop={operation_id:crypto.randomUUID(),send_operation_id:id};
  assert.equal((await a.rpc("reply.stop",stop)).status,"pending");
  resume.resolve();
  await dispatch;
  assert.equal((await a.rpc("reply.stop",stop)).status,"accepted");
  assert.equal(calls.length,1);
});
