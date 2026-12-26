import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "../fixture.js";

test("Home, directed Bee chat, delegation, reports and cursor isolation", async (t) => {
  const a = fixture();
  t.after(() => a.close());
  assert.deepEqual(
    (await a.bridge.bees.refresh("a")).map((b) => b.bee_id),
    ["worker"],
  );
  const home = await a.send();
  const task = a.store.listObjects("a", "task")[0]!.value;
  const input = {
    parent: String(task.run_id),
    bot: "default",
    call: "call1",
    bee: "worker",
    text: "check facts",
  };
  const first = await a.bridge.beeTool("a", input);
  assert.deepEqual(await a.bridge.beeTool("a", input), first);
  await assert.rejects(a.bridge.beeTool("b", input));
  await assert.rejects(a.bridge.beeTool("a", { ...input, bot: "worker" }));
  assert.equal(a.targets.length, 2);
  assert.notEqual(a.targets[0], a.targets[1]);
  a.terminal[1]!();
  a.terminal[0]!();
  await a.send({ bee_id: "worker" });
  a.terminal[2]!();
  assert.equal(a.targets[2], a.targets[1]);
  const bee = { bee_id: "worker" };
  const log = (await a.rpc("message.list", bee)).messages;
  assert.deepEqual(
    log.map((m: any) => m.author),
    ["beebou", "bee", "user", "bee"],
  );
  assert.equal(log[0].operation_id, undefined);
  const main = (await a.rpc("message.list", {})).messages;
  assert.deepEqual(
    main.map((m: any) => m.author),
    ["user", "bee", "beebou"],
  );
  assert.equal(main[0].message_id, home.effect.message_id);
  const page = await a.rpc("activity.list", { ...bee, limit: 2 });
  assert.equal(page.items.length, 2);
  const next = await a.rpc("activity.list", {
    ...bee,
    cursor: page.next_cursor,
  });
  assert.equal(next.items.at(-1).kind, "dispatch");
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
