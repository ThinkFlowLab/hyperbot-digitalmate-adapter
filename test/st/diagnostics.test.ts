import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixture } from "../fixture.js";
import { registerDiagnostics } from "../../src/hmc1/diagnostics.js";
import type { RuntimeSdk } from "../../src/hyperbot/sdk.js";

const turn = {trace_id:"private-trace",request_id:"private-request",action:"message.send",outcome:"ok",
  network_type:"private-network",app_version:"1",region:"private-region",timezone:"UTC",message_chars:3,
  started_at_ms:11,client_sent_at_ms:12,ended_at_ms:102,attempts:1,request_bytes:245,response_bytes:600,
  timings:{tap_ms:0,ack_ms:10},model_calls:[{model:"private-model",status:"ok",duration_ms:52,ttft_ms:3,
    tpot_ms:0.22,input_tokens:124,output_tokens:46,total_tokens:170,stream:true}]};
const batch = {batch_id:"b",turns:[turn]};
const target = {task_id:"t",run_id:"r"};

test("submission requires opt-in, persists numbers only, deduplicates per account and rolls back conflicts",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"dm-metrics-"));
  const file=join(dir,"adapter.db");
  let a=fixture(file);
  t.after(()=>{ a.close();rmSync(dir,{recursive:true,force:true}); });
  const send=(turns:unknown[],account="a")=>a.rpc("diagnostic.submit",{...batch,turns},account);
  await assert.rejects(send(batch.turns),(e:any)=>e.fault?.code==="UNSUPPORTED");
  registerDiagnostics(a.gateway,a.client);
  for(const turns of [[],Array(21).fill(turn),[{...turn,timings:{text:"oops"}}],[{...turn,attempts:-1}],
    [{...turn,model_calls:[{...turn.model_calls[0],input:"private"}]}],[{...turn,model_calls:Array(33).fill(turn.model_calls[0])}],
    Array(20).fill({...turn,model_calls:Array(32).fill(turn.model_calls[0])})])
    await assert.rejects(send(turns),(e:any)=>e.fault?.code==="INVALID_ARGUMENT");
  assert.deepEqual(await send([turn,turn]),{batch_id:"b",accepted:1,duplicates:1});
  const other={...turn,trace_id:"second"};
  await assert.rejects(send([other,{...turn,attempts:2}]),(e:any)=>e.fault?.code==="CONFLICT");
  a.close(); a=fixture(file);
  registerDiagnostics(a.gateway,a.client);
  assert.equal((await send([other])).accepted,1);
  assert.equal((await send([turn])).duplicates,1);
  assert.equal((await send([turn],"b")).accepted,1);
  const db=new DatabaseSync(file,{readOnly:true});
  try {
    const rows=db.prepare("SELECT * FROM mobile_metrics").all();
    assert.equal(rows.length,3);
    assert.doesNotMatch(JSON.stringify(rows),/private/);
    assert.equal(JSON.parse(String(rows[0]!.measurements)).model_calls[0].tpot_ms,0.22);
    for(let i=0;i<50;i++) await send(Array.from({length:20},(_,j)=>({...turn,trace_id:String(i*20+j)})));
    assert.equal(db.prepare("SELECT count(*) n FROM mobile_metrics").get()?.n,1001);
  } finally {db.close();}
});

test("trace requires the same visible run throughout, pages real event pairs and excludes model data",async t=>{
  const a=fixture();
  t.after(()=>a.close());
  registerDiagnostics(a.gateway,a.client);
  const read=(cursor?:string)=>a.rpc("diagnostic.trace",{...target,...(cursor?{cursor}:{})});
  a.store.upsertObject("a","task","t",target);
  assert.equal((await read()).status,"unavailable");
  let calls=0,stale=false;
  a.client.sdk={async *executionEvents(){
    calls++;
    for(let i=0;i<101;i++) {
      const base={runId:"r",attempt:1,executionId:"private",callId:String(i),prompt:"private"};
      yield {...base,id:i*2,type:"model.call_started",at:new Date(i*1000).toISOString()};
      yield {...base,id:i*2+1,type:"model.usage_reported",at:new Date(i*1000+120).toISOString()};
    }
    if (stale) a.store.upsertObject("a","task","t",{...target,run_id:"new"});
  }} as unknown as RuntimeSdk;
  assert.equal((await a.rpc("diagnostic.trace",target,"b")).status,"unavailable");
  assert.equal((await a.rpc("diagnostic.trace",{...target,run_id:"unknown"})).status,"unavailable");
  assert.equal(calls,0);
  const first=await read();
  assert.equal(first.status,"partial");
  assert.equal(first.spans.length,100);
  assert.equal(first.spans[0].duration_ms,120);
  assert.doesNotMatch(JSON.stringify(first),/private/);
  const last=await read(first.next_cursor);
  assert.equal(last.spans.length,1);
  assert.equal(last.next_cursor,null);
  await assert.rejects(read("bad"),(e:any)=>e.fault?.code==="CURSOR_EXPIRED");
  stale=true;
  assert.equal((await read()).status,"unavailable");
});
