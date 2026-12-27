import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hmc1ProtocolError } from "../../src/hmc1/validation.js";
import { fixture } from "../fixture.js";
import { PushService } from "../../src/push/push-service.js";

const registration = () => ({ instance_id:randomUUID(), profile_id:randomUUID(), token:randomUUID(), generation:7 });
const open = (workspaceDir=mkdtempSync(join(tmpdir(),"dm-push-order-")), enabled=true) => {
  const x = fixture();
  const service = new PushService({ gateway:x.gateway, workspaceDir, getWorkloadToken:()=>null,
    pushOrigin:enabled?"https://push.invalid":undefined });
  return { ...x, service, workspaceDir, stop:()=>{ service.close(); x.close(); } };
};

test("push: revoke is durable, older writes fail, active duplicate and tombstone are idempotent", async t => {
  const a=open();
  const reg=registration(), revoke={ instance_id:reg.instance_id, generation:reg.generation };
  try {
    assert.equal((await a.rpc("push.register",reg)).status,"registered");
    const rows=a.service.listActiveRegistrations("a");
    await a.rpc("push.register",reg);
    assert.deepEqual(a.service.listActiveRegistrations("a"),rows);
    for(const override of [{token:randomUUID()},{profile_id:randomUUID()}])
      await assert.rejects(a.rpc("push.register",{...reg,...override}),e=>e instanceof Hmc1ProtocolError && e.fault.code==="CONFLICT");
    for(const method of ["push.register","push.revoke"])
      await assert.rejects(a.rpc(method,{...(method==="push.register"?reg:revoke),generation:6}),e=>e instanceof Hmc1ProtocolError && e.fault.code==="STALE_TARGET");
    await a.rpc("push.register",reg,"b");
    await a.rpc("push.revoke",revoke);
    await a.rpc("push.revoke",revoke);
    assert.equal(a.service.listActiveRegistrations("a").length,0);
    assert.equal(a.service.listActiveRegistrations("b").length,1);
  } finally { a.stop(); }
  const b=open(a.workspaceDir);
  t.after(b.stop);
  await assert.rejects(b.rpc("push.register",reg),e=>e instanceof Hmc1ProtocolError && e.fault.code==="STALE_TARGET");
  await b.rpc("push.register",{...reg,generation:8});
  assert.equal(b.service.listActiveRegistrations("a").length,1);
});

test("push: a revoke can arrive before registration and invalid generations are rejected", async t => {
  const a=open();
  t.after(a.stop);
  const reg=registration();
  await a.rpc("push.revoke",{instance_id:reg.instance_id,generation:reg.generation});
  for(const generation of [6,7])
    await assert.rejects(a.rpc("push.register",{...reg,generation}),e=>e instanceof Hmc1ProtocolError && e.fault.code==="STALE_TARGET");
  for(const generation of [0,-1,false,0.5,Number.MAX_SAFE_INTEGER+1])
    await assert.rejects(a.rpc("push.register",{...reg,generation}),e=>e instanceof Hmc1ProtocolError && e.fault.code==="INVALID_ARGUMENT");
  for(const override of [{instance_id:"short"},{profile_id:"short"},{token:"short"},{token:"x".repeat(4097)}])
    await assert.rejects(a.rpc("push.register",{...reg,...override}),e=>e instanceof Hmc1ProtocolError && e.fault.code==="INVALID_ARGUMENT");
  assert.equal(a.service.listActiveRegistrations("a").length,0);
});

test("push: an unconfigured gateway cannot claim a registration", async t => {
  const a=open(undefined,false);
  t.after(a.stop);
  assert.ok(!(await a.rpc("session.open",{device_capabilities:[]})).features.includes("harmony_push"));
  await assert.rejects(a.rpc("push.register",registration()),e=>e instanceof Hmc1ProtocolError && e.fault.code==="UNSUPPORTED");
});

test("revoking a target during a transient delivery failure stops retries", async t => {
  const x = fixture();
  const reg=registration();
  let requests=0;
  const service = new PushService({
    gateway:x.gateway, workspaceDir:mkdtempSync(join(tmpdir(),"dm-push-retry-")),
    pushOrigin:"https://push.invalid", getWorkloadToken:()=>null, retryDelayMs:1,
    fetchImpl:async ()=>{
      requests++;
      await x.rpc("push.revoke",{instance_id:reg.instance_id,generation:reg.generation});
      return new Response(null,{status:503});
    },
  });
  t.after(()=>{service.close();x.close();});
  assert.ok((await x.rpc("session.open",{device_capabilities:[]})).features.includes("harmony_push"));
  await x.rpc("push.register",reg);
  const result=await service.sendPush("a",{kind:"run_completed",dedupKey:randomUUID(),
    target:{kind:"home"},title:"Completed",body:"Test"});
  assert.equal(result.sent,0);
  assert.equal(requests,1);
});
