import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixture } from "../fixture.js";
import { ConnectorBridge } from "../../src/connectors/connector-bridge.js";
import { Hmc1ProtocolError } from "../../src/hmc1/validation.js";

function open(file=":memory:") {
  const x=fixture(file);
  new ConnectorBridge({gateway:x.gateway,enabledProviders:["google"]});
  return x;
}
const code=(expected:string)=>(e:unknown)=>e instanceof Hmc1ProtocolError && e.fault.code===expected;
const start=()=>({operation_id:randomUUID(),provider:"google"});

test("connector consent expires on the clock and cannot be cancelled after expiry",async t=>{
  t.mock.timers.enable({apis:["Date"],now:1700000000000});
  const a=open();
  t.after(a.close);
  const {attempt_id}=(await a.rpc("connection.start",start())).effect;
  const query=()=>a.rpc("connection.getAttempt",{attempt_id});
  const waiting=await query();
  assert.ok(waiting.user_code && waiting.url);
  t.mock.timers.setTime(Date.parse(waiting.expires_at));
  assert.deepEqual(await query(),{attempt_id,provider:"google",status:"expired"});
  await assert.rejects(a.rpc("connection.cancel",{attempt_id,operation_id:randomUUID()}),code("STALE_TARGET"));
});

test("connector start and cancel receipts survive restart without retaining a usable challenge",async t=>{
  const file=join(mkdtempSync(join(tmpdir(),"adapter-consent-")),"state.db");
  const a=open(file);
  const req=start();
  const issued=await a.rpc("connection.start",req);
  const {attempt_id}=issued.effect;
  const challenge=await a.rpc("connection.getAttempt",{attempt_id});
  const second=(await a.rpc("connection.start",start())).effect;
  const cancel={attempt_id:second.attempt_id,operation_id:randomUUID()};
  const ack=await a.rpc("connection.cancel",cancel);
  const cancelled=await a.rpc("connection.getAttempt",{attempt_id:second.attempt_id});
  a.close();
  assert.equal(readFileSync(file).includes(challenge.user_code),false);
  const b=open(file);
  t.after(b.close);
  assert.deepEqual(await b.rpc("connection.start",req),issued);
  assert.equal((await b.rpc("connection.getAttempt",{attempt_id})).status,"expired");
  await assert.rejects(b.rpc("connection.getAttempt",{attempt_id},"b"),code("NOT_FOUND"));
  assert.deepEqual(await b.rpc("connection.cancel",cancel),ack);
  assert.deepEqual(await b.rpc("connection.getAttempt",{attempt_id:second.attempt_id}),cancelled);
  assert.ok(!cancelled.url && !cancelled.user_code);
  assert.notEqual((await b.rpc("connection.start",start())).effect.attempt_id,attempt_id);
});

test("connection projection checks account, revision and idempotent subscription and removal",async t=>{
  const a=open();
  t.after(a.close);
  const connection_id=randomUUID();
  const row={connection_id,status:"active",provider:"google",subscribed:false};
  a.store.upsertObject("a","connection",connection_id,row);
  const check=()=>a.rpc("connection.check",{connection_id});
  const original=await check();
  assert.deepEqual(original.connection,row);
  await assert.rejects(a.rpc("connection.check",{connection_id},"b"),code("NOT_FOUND"));
  const set={operation_id:randomUUID(),connection_id,expected_revision:original.revision,subscribed:true};
  const receipt=await a.rpc("connection.set",set);
  assert.deepEqual(await a.rpc("connection.set",set),receipt);
  const next=await check();
  assert.ok(next.connection.subscribed && next.revision>original.revision);
  await assert.rejects(a.rpc("connection.remove",{operation_id:randomUUID(),connection_id,expected_revision:original.revision}),code("STALE_TARGET"));
  const del={operation_id:randomUUID(),connection_id,expected_revision:next.revision};
  assert.deepEqual(await a.rpc("connection.remove",del),await a.rpc("connection.remove",del));
  await assert.rejects(check(),code("NOT_FOUND"));
});

test("reauthorization binds the selected account and never silently switches providers",async t=>{
  const a=open();
  t.after(a.close);
  const connection_id=randomUUID();
  const connection={connection_id,status:"disconnected",provider:"google",subscribed:false};
  const save=(provider:string)=>a.store.upsertObject("a","connection",connection_id,{...connection,provider});
  const select=()=>({...start(),connection_id});
  const begin=()=>a.rpc("connection.start",select());
  await assert.rejects(begin(),code("NOT_FOUND"));
  save("microsoft");
  await assert.rejects(begin(),code("NOT_FOUND"));
  save("google");
  await assert.rejects(a.rpc("connection.start",select(),"b"),code("NOT_FOUND"));
  const request=select();
  const receipt=await a.rpc("connection.start",request);
  assert.deepEqual(await a.rpc("connection.start",request),receipt);
  const {attempt_id}=receipt.effect;
  const poll=()=>a.rpc("connection.getAttempt",{attempt_id});
  const waiting=await poll();
  assert.equal(waiting.connection_id,connection_id);
  assert.equal(waiting.status,"waiting");
  save("microsoft");
  const expired=await poll();
  assert.equal(expired.status,"expired");
  assert.ok(!expired.user_code && !expired.url);
  save("google");
  assert.equal((await poll()).status,"expired");
  const second=(await begin()).effect.attempt_id;
  assert.notEqual(second,attempt_id);
  await a.rpc("connection.cancel",{attempt_id:second,operation_id:randomUUID()});
  assert.equal((await a.rpc("connection.getAttempt",{attempt_id:second})).status,"cancelled");
  assert.deepEqual((await a.rpc("connection.check",{connection_id})).connection,connection);
});
