import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "../fixture.js";

test("skill discovery is read-only, scoped, deterministic and live", async t => {
  const a = fixture();
  t.after(() => a.close());
  const read = () => a.rpc("skill.list",{});
  await assert.rejects(a.rpc("skill.list",{bot_id:"other"}), /skill.list/);
  await assert.rejects(read(), /unavailable/);
  assert.deepEqual(a.keys,[]);
  await a.send();
  a.terminal[0]!();
  const names = ["zeta","alpha"];
  a.client.listSkills = async (bot,chat,team) => {
    assert.equal(bot,"default");
    assert.equal(chat,a.targets[0]);
    assert.equal(team,false);
    return names.map(name => ({name,revision:"rev",description:"private",path:"hidden"}));
  };
  assert.deepEqual(await read(),{skills:["alpha","zeta"].map(name => ({
    skill_id:name,version:"rev",title:name,capabilities:[]
  }))});
  await assert.rejects(a.rpc("skill.list",{},"b"), /unavailable/);
  names.length=0;
  assert.deepEqual(await read(),{skills:[]});
  names.push("same","same");
  await assert.rejects(read(),/unavailable/);
  a.client.listSkills = async () => {
    a.store.upsertObject("a","context","home",{context_id:"home",generation:2,phase:"ready"});
    return [];
  };
  await assert.rejects(read(),/unavailable/);
});
