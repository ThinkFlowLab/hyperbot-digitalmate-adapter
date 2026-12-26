import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fixture} from "../fixture.js";

test("Home and Bee keep separate bindings across restart and rotate on reset or clear", async t => {
  const dir = mkdtempSync(join(tmpdir(),"dm-restart-"));
  const file = join(dir,"adapter.sqlite");
  let a = fixture(file);
  t.after(() => {a.close();rmSync(dir,{recursive:true,force:true});});
  await a.send();
  await a.send({bee_id:"worker"});
  const [home, bee] = a.targets;
  assert.ok(home && bee && home !== bee);
  const reset = () => a.rpc("context.reset",{operation_id:crypto.randomUUID(),expected_generation:1});
  await assert.rejects(reset(),/Reply still pending/);
  a.terminal.forEach(done=>done());
  a.close();
  a = fixture(file);
  await a.send();
  await a.send({bee_id:"worker"});
  assert.deepEqual(a.targets,[home,bee]);
  assert.equal(a.keys.length,0);
  a.terminal.forEach(done=>done());
  await reset();
  await a.send();
  a.terminal.at(-1)!();
  assert.notEqual(a.targets[2],home);
  const messages = (await a.rpc("message.list",{})).messages;
  const clear = (through:string) => a.rpc("history.clear",{operation_id:crypto.randomUUID(),expected_generation:2,through});
  await assert.rejects(clear(messages[0].message_id),/Newer messages exist/);
  await clear(messages.at(-1).message_id);
  assert.equal((await a.rpc("message.list",{})).messages.length,0);
  assert.equal((await a.rpc("message.list",{bee_id:"worker"})).messages.length,4);
  await a.send();
  assert.equal(new Set([home,a.targets[2],a.targets[3]]).size,3);
});

test("concurrent first dispatch shares a single durable creation key",async t=>{
  const a=fixture();
  t.after(()=>a.close());
  await Promise.all([a.send(),a.send()]);
  assert.equal(a.keys.length,1);
  assert.equal(a.targets.length,2);
  assert.equal(a.targets[0],a.targets[1]);
});
