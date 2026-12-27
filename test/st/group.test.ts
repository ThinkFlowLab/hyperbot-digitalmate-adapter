import type { Task } from "../../src/hmc1/types.js";
import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "../fixture.js";
import { BackgroundFeed } from "../../src/hmc1/background.js";
import { InteractionBridge } from "../../src/hmc1/interaction-bridge.js";

test("Home uses a private conversation on a group capable host, with idempotent sends", async t => {
  const paths:string[]=[];
  const a=fixture(":memory:",async (url,init)=>{
    const path=new URL(String(url)).pathname;
    paths.push(path);
    if(path==="/v1/capabilities") return Response.json({features:["automatic-teams"]});
    if(path==="/v1/bots") return Response.json([{id:"default",name:"Hyperbot"}]);
    if(path==="/v1/conversations") return Response.json({id:"homechat"});
    if(path==="/v1/conversations/homechat/messages") {
      assert.ok(!JSON.parse(String(init?.body)).mentionedBotIds);
      return Response.json({message:{id:"msg"},runs:[{id:"r",botId:"default",conversationId:"homechat",state:"running"}]});
    }
    throw Error(path);
  });
  t.after(()=>a.close());
  const params={text:"hello",operation_id:crypto.randomUUID()};
  const first=await a.rpc("message.send",params);
  assert.equal(first.status,"accepted");
  assert.deepEqual(await a.rpc("message.send",params),first);
  assert.equal(paths.filter(x=>x.endsWith("/messages")).length,1);
  assert.ok(!paths.some(x=>x.includes("/groups")));
});

test("only verified personal peer status is projected, never private content or stale activity", async t => {
  const a=fixture();
  t.after(()=>a.close());
  a.store.bindHomeBot("default");
  await a.send();
  const root=a.store.listObjects<Task>("a","task")[0]!.value;
  const actions=new InteractionBridge({gateway:a.gateway,hyperbot:a.client});
  const feed=new BackgroundFeed(a.gateway,a.client,actions,a.bridge.directory,async()=>[],()=>assert.fail());
  let state="running";
  a.client.getRun=async id=>id===root.run_id
    ? {id,botId:"default",conversationId:a.targets[0],state:"waiting_child"}
    : {id,botId:"worker",conversationId:"peer",state,parentRunId:root.run_id,
      ...(id==="group"?{groupId:"room"}:{}),output:"confidential reply"};
  const consume=(id:number,runId="peer",account="a")=>feed.consume(account,"runs",
    {id,type:"run.state_changed",runId,state},new AbortController().signal);
  await consume(1,"group");
  await consume(2,"peer","b");
  assert.equal(a.store.listObjects("b","task").length,0);
  assert.equal(a.store.listObjects("a","task").length,1);
  await consume(3);
  const peer=()=>a.store.getObject<Task>("a","task","task-peer");
  assert.equal(peer()?.value.status,"running");
  for(const action of ["steer","stop"]) {
    await assert.rejects(a.rpc("task.control",{operation_id:crypto.randomUUID(),action,
      task_id:"task-peer",run_id:"peer",...(action==="steer"?{text:"interrupt"}:{})}),/Action unavailable/);
  }
  state="succeeded";
  await consume(4);
  await consume(5);
  assert.equal(peer()?.value.status,"succeeded");
  const items=(await a.rpc("activity.list",{bee_id:"worker"})).items;
  assert.deepEqual(items.map((x:any)=>x.kind).sort(),["dispatch","report"]);
  assert.ok(!JSON.stringify(items).includes("confidential reply"));
  assert.equal(a.store.listObjects("a","message").length,1);
  await a.rpc("task.clear",{operation_id:crypto.randomUUID(),task_ids:["task-peer"]});
  await consume(6);
  assert.ok(peer()?.deleted);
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

test("restart discards old group and peer replies without publishing their content", async t => {
  const a=fixture();
  t.after(()=>a.close());
  for(const legacy of [{groupId:"room"},{parentRunId:"root"}]) {
    const op=crypto.randomUUID();
    const id=crypto.randomUUID();
    a.store.upsertObject("a","reply",op,{send_operation_id:op,source_message_id:"src",message_id:"msg-a-"+id,status:"waiting"});
    a.client.getRun=async run=>({id:run,state:"succeeded",...legacy,output:"private"});
    await a.bridge.reconcileReply("a",op);
    assert.equal(a.store.getObject("a","reply",op)?.value.status,"stopped");
    assert.equal(a.store.listObjects("a","message").length,0);
  }
});
