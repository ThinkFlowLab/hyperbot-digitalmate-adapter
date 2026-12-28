import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fixture} from "../fixture.js";
import type {HyperbotRun} from "../../src/hyperbot/client.js";
import type {Task} from "../../src/hmc1/types.js";

const fresh=()=>({operation_id:crypto.randomUUID()});
function host(a:ReturnType<typeof fixture>) {
  const calls:string[]=[];
  const runs=new Map<string,HyperbotRun>();
  const streams=new Map<string,()=>void>();
  a.client.sendMessage=async(chat,input)=>{
    calls.push(input.text);
    const id=input.idempotencyKey;
    const run=runs.get(id)??{id,state:"running",botId:"worker",conversationId:chat,attempt:1};
    runs.set(id,run);
    return {message:{id:"user-"+id,conversationId:chat},runs:[run]};
  };
  a.client.getRun=async id=>runs.get(id)!;
  a.client.streamRunEvents=async(id,opts)=>{
    streams.set(id,()=>opts.onReconcileRun?.(runs.get(id)!));
  };
  const task=(id:string)=>a.store.getObject<Task>("a","task","task-"+id)!;
  return {runs,calls,streams,task};
}
test("direct retry preserves task and source, replaces run once and rejects stale commands",async t=>{
  const a=fixture();
  t.after(()=>a.close());
  const h=host(a);
  const old=(await a.send({bee_id:"worker",text:"review"})).operation_id;
  const task_id="task-"+old;
  const retry={action:"retry",...fresh(),task_id,expected_revision:h.task(old).revision};
  const control=(p={})=>a.rpc("task.control",{...retry,...p});
  await assert.rejects(control(fresh()),/changed/);
  h.runs.get(old)!.state="failed";
  h.streams.get(old)!();
  const prior=h.task(old);
  assert.deepEqual(prior.value.available_actions,["retry"]);
  await assert.rejects(control(fresh()),/changed/);
  retry.expected_revision=prior.revision;
  await assert.rejects(a.rpc("task.control",retry,"other"),/directly dispatched/);
  const result=await control();
  assert.equal(result.progress.phase,"successor_started");
  assert.deepEqual(await control(),result);
  assert.equal(h.task(old).value.source_message_id,prior.value.source_message_id);
  assert.equal(h.task(old).value.run_id,retry.operation_id);
  assert.equal(h.task(old).value.failure,undefined);
  assert.deepEqual(h.calls,["review","review"]);
  await assert.rejects(a.rpc("task.control",{action:"stop",run_id:old,task_id,...fresh()}),/does not belong/);
  h.streams.get(old)!();
  assert.equal(h.task(old).value.status,"running");
  h.runs.get(retry.operation_id)!.state="succeeded";
  h.streams.get(retry.operation_id)!();
  assert.equal(h.task(old).value.status,"succeeded");
  assert.equal(a.store.listObjects("a","task").length,1);
});

test("preempt persists before cancellation, recovers after natural completion and ignores duplicate polls",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"dm-recover-"));
  const file=join(dir,"adapter.db");
  let a=fixture(file);
  t.after(()=>{a.close();rmSync(dir,{recursive:true,force:true});});
  const h=host(a);
  const old=(await a.send({bee_id:"worker"})).operation_id;
  const task_id="task-"+old;
  const op={...fresh(),action:"preempt",run_id:old,task_id,text:"replacement"};
  const query={operation_id:op.operation_id};
  let stops=0;
  a.client.cancelRun=async(id,attempt)=>{
    stops++;
    assert.equal(a.store.reservations("a")[0]?.op,op.operation_id);
    assert.deepEqual([id,attempt],[old,1]);
    return h.runs.get(id)!;
  };
  const first=await a.rpc("task.control",op);
  assert.equal(first.progress.phase,"awaiting_stop");
  assert.ok(first.progress.queue_seq>0);
  assert.equal(h.calls.length,1);
  await assert.rejects(a.rpc("task.control",{...op,...fresh()}),/changed/);
  assert.equal(stops,1);
  const original=h.runs.get(old)!;
  original.state="succeeded";
  h.streams.get(old)!();
  const cleared=await a.rpc("task.clear",{...fresh(),task_ids:[task_id]});
  assert.deepEqual(cleared.effect.skipped_ids,[task_id]);
  a.close();a=fixture(file);
  const restart=host(a);
  restart.runs.set(old,original);
  const read=()=>a.rpc("operation.get",query);
  const [last]=await Promise.all([read(),read(),read()]);
  assert.equal(last.progress.phase,"successor_started");
  assert.equal(last.progress.successor_task_id,"task-"+op.operation_id);
  assert.deepEqual(last.effect,{kind:"task",task_id});
  assert.equal(restart.runs.get(op.operation_id)!.conversationId,original.conversationId);
  assert.deepEqual(await a.rpc("task.control",op),last);
  assert.deepEqual(restart.calls,["replacement"]);
  assert.equal(a.store.reservations("a").length,0);
  assert.equal(a.store.listObjects("a","task").length,2);
});

test("retry recovers lost acknowledgement with same dispatch key, never crosses a Bot session",async t=>{
  const a=fixture();
  t.after(()=>a.close());
  const h=host(a);
  const old=(await a.send({bee_id:"worker"})).operation_id;
  const run=h.runs.get(old)!;
  run.state="cancelled";
  h.streams.get(old)!();
  const op={...fresh(),action:"retry",task_id:"task-"+old,expected_revision:h.task(old).revision};
  const chat=run.conversationId;
  run.conversationId="elsewhere";
  await assert.rejects(a.rpc("task.control",{...op,...fresh()}),/changed/);
  run.conversationId=chat;
  const real=a.client.sendMessage;
  a.client.sendMessage=async(...args)=>{await real(...args);throw new Error("transport closed");};
  const pending=await a.rpc("task.control",op);
  assert.equal(pending.progress.phase,"previous_ended");
  assert.equal(h.runs.size,2);
  a.client.sendMessage=real;
  h.runs.get(op.operation_id)!.state="queued";
  a.client.queuedSteering=async()=>false;
  await a.bridge.reconcilePendingReplies("a");
  assert.equal(h.runs.size,2);
  assert.equal(h.task(old).value.status,"queued");
  assert.equal(h.task(old).value.run_id,undefined);
  a.client.cancelRun=async id=>{
    assert.equal(id,op.operation_id);
    return {...run,id};
  };
  assert.equal((await a.rpc("task.control",{...fresh(),action:"cancel_queue",task_id:op.task_id,
    expected_revision:h.task(old).revision})).status,"accepted");
});

test("revoked successor releases the reservation and reports a terminal failure",async t=>{
  const a=fixture();
  t.after(()=>a.close());
  const h=host(a);
  const old=(await a.send({bee_id:"worker"})).operation_id;
  const r=h.runs.get(old)!;
  r.state="failed";
  h.streams.get(old)!();
  a.client.sendMessage=async()=>{throw Object.assign(new Error("name must stay private"),{status:403});};
  const op={...fresh(),action:"retry",task_id:"task-"+old,expected_revision:h.task(old).revision};
  const result=await a.rpc("task.control",op);
  assert.equal(result.progress.phase,"failed");
  assert.ok(!JSON.stringify(result).includes("private"));
  assert.deepEqual(await a.rpc("task.control",op),result);
  assert.equal(a.store.reservations("a").length,0);
  await a.rpc("context.reset",{...fresh(),bee_id:"worker",expected_generation:1});
  await assert.rejects(a.rpc("task.control",{...op,...fresh()}),/changed/);
});

test("retried clarification survives inbox refresh, rejects old run and serializes answers",async t=>{
  const {InteractionBridge}=await import("../../src/hmc1/interaction-bridge.js");
  const a=fixture();
  t.after(()=>a.close());
  const h=host(a);
  const old=(await a.send({bee_id:"worker"})).operation_id;
  const task_id="task-"+old;
  const first=new InteractionBridge({gateway:a.gateway,hyperbot:a.client});
  const question={id:"old",runId:old,botId:"worker",toolName:"ask_user",kind:"clarification" as const,
    parameters:{question:"Choose",options:["A","B"]},status:"pending" as const};
  a.client.listActionsInbox=async()=>({items:[question]});
  await first.syncInbox("a");
  h.runs.get(old)!.state="cancelled";
  h.streams.get(old)!();
  const op={...fresh(),action:"retry",task_id,expected_revision:h.task(old).revision};
  await a.rpc("task.control",op);
  assert.equal(a.store.getObject("a","interaction","old")?.value.status,"expired");
  const current={...question,id:"current",runId:op.operation_id};
  a.client.listActionsInbox=async()=>({items:[question,current]});
  const cards=await first.syncInbox("a");
  assert.deepEqual(cards.map(x=>[x.interaction_id,x.task_id,x.source_message_id]),
    [["current",task_id,h.task(old).value.source_message_id]]);
  first.close();
  const {Hmc1Gateway}=await import("../../src/hmc1/transport.js");
  const gateway=new Hmc1Gateway({store:a.store});
  const restart=new InteractionBridge({gateway,hyperbot:a.client});
  t.after(()=>restart.close());
  const row=a.store.getObject("a","interaction","current")!;
  const answer=()=>gateway.dispatch("interaction.answer",{...fresh(),interaction_id:"current",expected_revision:row.revision,
    answer:{kind:"choice",option_ids:["opt_2"]}},{accountId:"a"} as import("../../src/hmc1/transport.js").Hmc1Session);
  let count=0;
  a.client.resolveAction=async(id,payload)=>{
    count++;
    assert.deepEqual([id,payload],["current",{decision:"answer",text:"B"}]);
    await new Promise(resolve=>setImmediate(resolve));
    return {...current,status:"answered"};
  };
  const settled=await Promise.allSettled([answer(),answer()]);
  assert.equal(count,1);
  assert.equal(settled.filter(x=>x.status==="fulfilled").length,1);
  assert.equal(a.store.getObject("a","interaction","current")?.value.status,"answered");
});

test("steering honors the selected revision and never replaces an ended run",async t=>{
  const a=fixture();
  t.after(()=>a.close());
  const h=host(a);
  const old=(await a.send({bee_id:"worker",text:"work"})).operation_id;
  const task_id="task-"+old;
  const original=h.task(old);
  const current=a.store.upsertObject("a","task",task_id,{...original.value,title:"updated"});
  let writes=0;
  a.client.steerRun=async(runId,p)=>{
    assert.equal(runId,old);
    writes++;
    return {id:"native",attempt:p.expectedAttempt,status:"received",runId};
  };
  const submit=(revision:number)=>a.rpc("task.control",{...fresh(),task_id,run_id:old,
    expected_revision:revision,action:"steer",text:"change"});
  await assert.rejects(submit(original.revision),/changed/);
  assert.equal(writes,0);
  assert.equal((await submit(current.revision)).progress.phase,"applied");
  h.runs.get(old)!.state="succeeded";
  h.streams.get(old)!();
  await assert.rejects(submit(current.revision),/changed/);
  await assert.rejects(submit(h.task(old).revision),/unavailable/);
  assert.equal(writes,1);
  assert.deepEqual(h.calls,["work"]);
  assert.equal(a.store.reservations("a").length,0);
});

test("steering ignores a receipt for a different attempt even on later polls",async t=>{
  const a=fixture();
  t.after(()=>a.close());
  const h=host(a);
  const id=(await a.send({bee_id:"worker"})).operation_id;
  const wrong={id:"wrong",attempt:2,status:"received",runId:id};
  a.client.steerRun=async()=>wrong;
  a.client.steering=async()=>[wrong];
  const op={...fresh(),task_id:"task-"+id,run_id:id,action:"steer",text:"update"};
  await assert.rejects(a.rpc("task.control",op),/receipt/);
  assert.equal(a.store.steeringLink("a",op.operation_id),undefined);
  assert.equal(h.calls.length,1);
});
