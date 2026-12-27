import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fixture} from "../fixture.js";

const task={task_id:"task-run",source_message_id:"src",bee_id:"worker",status:"queued",title:"work",files:[],available_actions:["cancel_queue"]};

test("cancel_queue uses an upstream conditional cancel, checking the visible revision and actual Bot",async t=>{
  const a=fixture();
  t.after(()=>a.close());
  const {revision}=a.store.upsertObject("a","task",task.task_id,task);
  const op={operation_id:crypto.randomUUID(),task_id:task.task_id,expected_revision:revision,action:"cancel_queue"};
  const cancel=(p={},account="a")=>a.rpc("task.control",{...op,...p},account);
  let count=0,owner="worker",picked=true;
  const fresh=()=>({operation_id:crypto.randomUUID()});
  a.client.getRun=async id=>({id,state:"queued",attempt:0,botId:owner});
  a.client.cancelRun=async(id,attempt,onlyIfQueued)=>{
    count++;
    assert.deepEqual([id,attempt,onlyIfQueued],["run",0,true]);
    return {id,state:picked?"running":"cancelled",botId:owner};
  };
  await assert.rejects(cancel({},"other"),/not found/);
  await assert.rejects(cancel({...fresh(),expected_revision:revision+1}),/no longer/);
  owner="different";
  await assert.rejects(cancel(fresh()),/started/);
  assert.equal(count,0);
  owner="worker";
  await assert.rejects(cancel(fresh()),/started/);
  picked=false;
  const receipt=await cancel();
  assert.equal(receipt.status,"accepted");
  assert.deepEqual(await cancel(),receipt);
  assert.equal(count,2);
});

test("steering only becomes applied on an exact native receipt after restart",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"dm-control-"));
  const file=join(dir,"adapter.db");
  let a=fixture(file);
  t.after(()=>{a.close();rmSync(dir,{recursive:true,force:true});});
  a.store.upsertObject("a","task",task.task_id,{...task,run_id:"run",status:"running",available_actions:["steer"]});
  const native={runId:"run",id:"native",attempt:1,status:"pending"};
  a.client.steerRun=async()=>native;
  const query={operation_id:crypto.randomUUID()};
  const op={...query,task_id:task.task_id,run_id:"run",text:"adjust",action:"steer"};
  assert.equal((await a.rpc("task.control",op)).progress.phase,"pending_apply");
  a.close();a=fixture(file);
  const phase=async()=>(await a.rpc("operation.get",query)).progress.phase;
  a.client.steering=async()=>[{...native,id:"other",status:"received"},{...native,attempt:2,status:"received"}];
  assert.equal(await phase(),"pending_apply");
  a.client.steering=async()=>[{...native,status:"received"}];
  assert.equal(await phase(),"applied");
  assert.equal((await a.rpc("task.control",op)).progress.phase,"applied");
});

test("append_queue negotiates queue-only admission and refuses to steer a picked-up run",async t=>{
  let supported=false,picked=false,calls=0;
  const a=fixture(":memory:",async (input,init)=>{
    const url=new URL(String(input));
    if(url.pathname==="/v1/capabilities") return Response.json({features:supported?["queue-only-steering"]:["run-steering"]});
    if(url.pathname==="/v1/runs/run")return Response.json({id:"run",botId:"worker",state:"queued",attempt:0});
    assert.equal(url.pathname,"/v1/runs/run/steering");
    const receipt={runId:"run",attempt:0,id:"native"};
    if (init?.method==="GET") return Response.json([{...receipt,status:"not_received"}]);
    assert.deepEqual(JSON.parse(String(init?.body)),{text:"Update",onlyIfQueued:true,expectedAttempt:0});
    calls++;
    return picked ? new Response("",{status:409}) : Response.json({...receipt,status:"pending"});
  });
  t.after(()=>a.close());
  const {revision}=a.store.upsertObject("a","task",task.task_id,{...task,available_actions:["append_queue","cancel_queue"]});
  const op={operation_id:crypto.randomUUID(),action:"append_queue",task_id:task.task_id,text:"Update",expected_revision:revision};
  const fresh=()=>a.rpc("task.control",{...op,operation_id:crypto.randomUUID()});
  await assert.rejects(fresh(),/unavailable/);
  assert.equal(calls,0);
  supported=true;
  picked=true;
  await assert.rejects(fresh(),/Queue changed/);
  picked=false;
  const result=await a.rpc("task.control",op);
  assert.equal(result.progress.phase,"pending_apply");
  assert.deepEqual(await a.rpc("task.control",op),result);
  assert.equal(calls,2);
  assert.equal((await a.rpc("operation.get",{operation_id:op.operation_id})).progress.phase,"unapplied");
});
