import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "../fixture.js";

test("Home, direct Bot chat and cursor isolation", async (t) => {
  const a = fixture();
  t.after(() => a.close());
  assert.deepEqual(
    (await a.bridge.directory.refresh("a")).map((b) => b.bee_id),
    ["worker"],
  );
  const home = await a.send();
  a.terminal[0]!();
  await a.send({ bee_id: "worker" });
  assert.notEqual(a.targets[0], a.targets[1]);
  a.terminal[1]!();
  await a.send({ bee_id: "worker" });
  a.terminal[2]!();
  assert.equal(a.targets[2], a.targets[1]);
  const bee = { bee_id: "worker" };
  const log = (await a.rpc("message.list", bee)).messages;
  assert.deepEqual(
    log.map((m: any) => m.author),
    ["user", "bee", "user", "bee"],
  );
  assert.ok(log[0].operation_id);
  const items = (await a.rpc("activity.list", bee)).items;
  assert.deepEqual(items.map((item:any) => "bee-conversation:" + item.activity_id).reverse(),
    log.map((m:any)=>m.message_id));
  const main = (await a.rpc("message.list", {})).messages;
  assert.deepEqual(
    main.map((m: any) => m.author),
    ["user", "beebou"],
  );
  assert.equal(main[0].message_id, home.effect.message_id);
  const page = await a.rpc("activity.list", { ...bee, limit: 2 });
  assert.equal(page.items.length, 2);
  const next = await a.rpc("activity.list", {
    ...bee,
    cursor: page.next_cursor,
  });
  assert.equal(next.items.at(-1).kind, "input");
  await assert.rejects(
    a.rpc("activity.list", { cursor: page.next_cursor }),
    /cursor/,
  );
  await assert.rejects(
    a.rpc("message.send", {
      ...bee,
      operation_id: crypto.randomUUID(),
      text: "x",
      reply_to: main[0].message_id,
    }),
    /quote/,
  );
});

test("invisible, shared, and Home IDs cannot be targeted as Bees", async (t) => {
  const a = fixture();
  t.after(() => a.close());
  a.client.listBots = async () => [
    { id: "default" },
    { id: "shared", shared: true },
  ];
  for (const bee_id of ["absent", "shared", "default"]) {
    assert.equal((await a.send({ bee_id })).error.code, "FORBIDDEN");
  }
  assert.equal(a.targets.length, 0);
});

test("direct quotes resolve the intended bot run and preserve mobile IDs on replay", async t => {
  const a = fixture();
  t.after(() => a.close());
  const bee = {bee_id:"worker"};
  await a.send(bee);
  a.terminal[0]!();
  const [user, reply] = (await a.rpc("message.list",bee)).messages;
  const quotes: Array<string | undefined> = [];
  const send = a.client.sendMessage.bind(a.client);
  a.client.sendMessage = (id,input) => {
    quotes.push(input.replyToMessageId);
    return send(id,input);
  };
  let lookups = 0;
  a.client.findBotMessageId = async (id,bot,run) => {
    lookups++;
    assert.equal(id,a.targets[0]);
    assert.equal(bot,"worker");
    assert.equal(reply.message_id,"bee-conversation:msg-a-" + run);
    return "canonical";
  };
  const params = {...bee,operation_id:crypto.randomUUID(),text:"follow up",reply_to:reply.message_id};
  const receipt = await a.send(params);
  assert.equal(receipt.status,"accepted");
  assert.deepEqual(await a.send(params),receipt);
  assert.equal((await a.rpc("message.list",bee)).messages.at(-1).reply_to,reply.message_id);
  a.terminal[1]!();
  await a.send({...bee,reply_to:user.message_id});
  assert.deepEqual(quotes,["canonical",user.message_id.slice("bee-conversation:".length)]);
  assert.equal(lookups,1);
});

test("a missing bot quote in a new context cannot fall back to plain text", async t => {
  const a = fixture();
  t.after(() => a.close());
  await a.send();
  a.terminal[0]!();
  const reply_to = (await a.rpc("message.list",{})).messages.at(-1).message_id;
  await a.rpc("context.reset",{operation_id:crypto.randomUUID(),expected_generation:1});
  let lookup: string | undefined;
  a.client.findBotMessageId = async id => { lookup=id; return undefined; };
  const result = await a.send({reply_to});
  assert.equal(result.error.code,"NOT_FOUND");
  assert.ok(lookup && lookup !== a.targets[0]);
  assert.equal(a.targets.length,1);
});

test("chat lookup pages by cursor, requires bot and run, and bounds cyclic history", async t => {
  const output = {runId:"right",authorKind:"bot",authorId:"worker",text:"Done"};
  const a = fixture(":memory:",async input => {
    const url = new URL(String(input));
    assert.equal(url.pathname,"/v1/conversations/a%2Fb/chat");
    if (url.searchParams.get("before")==="b+&") {
      return Response.json({messages:[{...output,id:"expected"}],before:"b+&"});
    }
    return Response.json({messages:[
      {...output,id:"other",authorId:"other"},
      {...output,id:"user",authorKind:"user"},
      {...output,id:"later",runId:"later"},
    ],before:"b+&"});
  });
  t.after(() => a.close());
  assert.equal(await a.client.findBotMessageId("a/b","worker","right"),"expected");
  await assert.rejects(a.client.findBotMessageId("a/b","worker","missing"),/lookup/);
});
