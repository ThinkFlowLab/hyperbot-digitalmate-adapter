import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "../fixture.js";
import { BackgroundFeed } from "../../src/hmc1/background.js";
import { InteractionBridge } from "../../src/hmc1/interaction-bridge.js";
import type { RuntimeSdk } from "../../src/hyperbot/sdk.js";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const signal = new AbortController().signal;
test("scheduled work replays once after restart, across delivery, account and generation boundaries", async (t) => {
  const db = join(mkdtempSync(join(tmpdir(), "feed-")), "state.db");
  let pushes = 0,
    reads = 0;
  const build = () => {
    const a = fixture(db);
    const actions = new InteractionBridge({
      gateway: a.gateway,
      hyperbot: a.client,
    });
    const feed = new BackgroundFeed(
      a.gateway,
      a.client,
      actions,
      a.bridge.directory,
      async () => [],
      () => pushes++,
    );
    a.client.getRun = async (id) => {
      reads++;
      return {
        id,
        state: "succeeded",
        botId: "default",
        conversationId: "c",
        triggerSource: id === "chat" ? undefined : "schedule",
        parentRunId: id === "child" ? "r" : undefined,
        output: "never project",
      };
    };
    a.client.sdk = {
      conversationChat: async () => ({
        runs: [{ run: { id: "r", botId: "default" }, sourceMessageId: "s" }],
        messages: [
          {
            id: "answer",
            runId: "r",
            authorKind: "bot",
            authorId: "default",
            at: "now",
            text: "public",
          },
        ],
      }),
    } as unknown as RuntimeSdk;
    const send = (id: number, runId = "r", account = "a") =>
      feed.consume(
        account,
        "runs",
        { id, runId, type: "run.state_changed", state: "succeeded" },
        signal,
      );
    return { ...a, send };
  };
  const first = build();
  first.store.bindHomeBot("default");
  const binding = first.store.conversationBinding("a", "home", "default", 1);
  first.store.bindConversation(binding.creation_key, "c");
  first.store.upsertObject("a", "context", "home", { generation: 1 });
  await first.send(1, "child");
  await first.send(2, "chat");
  await first.send(3, "r", "other");
  assert.equal(pushes, 0);
  await first.send(4);
  assert.equal(pushes, 1);
  first.close();
  const second = build();
  t.after(() => second.close());
  await second.send(4);
  assert.equal(reads, 4);
  assert.equal(
    second.store.getObject("a", "message", "answer")?.value.text,
    "public",
  );
  assert.equal(second.store.listObjects("other", "message").length, 0);
  second.store.upsertObject("a", "context", "home", { generation: 2 });
  assert.equal(second.store.currentTarget("a", "c", "default"), undefined);
  await second.send(5, "new");
  assert.equal(second.store.feedPosition("a", "runs"), 5);
  assert.equal(second.store.listObjects("a", "task").length, 1);
  assert.equal(pushes, 1);
});

test("approval inbox filters unrelated runs, retains revisions and closes on a separate event cursor", async (t) => {
  const a = fixture();
  t.after(() => a.close());
  await a.send();
  const runId = String(a.store.listObjects("a", "task")[0]!.value.run_id);
  let opened = 0;
  const bridge = new InteractionBridge({
    gateway: a.gateway,
    hyperbot: a.client,
    onActionOpened: () => opened++,
  });
  a.client.listActionsInbox = async () => ({
    items: [runId, "foreign"].map((id) => ({
      runId: id,
      id,
      kind: "approval",
      status: "pending",
    })),
  });
  const feed = new BackgroundFeed(
    a.gateway,
    a.client,
    bridge,
    a.bridge.directory,
    async () => [],
    () => {},
  );
  await feed.consume(
    "a",
    "actions",
    { type: "action.required", id: 2, runId, actionId: runId },
    signal,
  );
  const revision = a.store.getLatestRevision("a");
  await bridge.syncInbox("a");
  assert.equal(a.store.getLatestRevision("a"), revision);
  assert.equal(opened, 1);
  assert.equal(a.store.listObjects("a", "interaction").length, 1);
  await feed.consume(
    "a",
    "actions",
    { type: "action.resolved", id: 3, runId, actionId: runId },
    signal,
  );
  await bridge.syncInbox("a");
  assert.equal(
    a.store.getObject("a", "interaction", runId)?.value.status,
    "answered",
  );
  assert.equal(a.store.feedPosition("a", "actions"), 3);
  assert.equal(a.store.feedPosition("a", "runs"), 0);
  assert.equal(opened, 1);
});

test("the generic run and action streams resume at separate account cursors and abort on stop", async t => {
  const a = fixture();
  const positions: Array<[string, number]> = [];
  const signals: AbortSignal[] = [];
  a.store.advanceFeed("a", "runs", 31);
  a.store.advanceFeed("a", "actions", 9);
  a.store.advanceFeed("other", "runs", 99);
  a.client.listActionsInbox = async () => ({items:[]});
  const actions = new InteractionBridge({gateway:a.gateway,hyperbot:a.client});
  const feed = new BackgroundFeed(a.gateway,a.client,actions,a.bridge.directory,async()=>[],()=>{});
  t.after(() => {feed.stop(); actions.close(); a.close();});
  a.client.getRun = async id => ({id,state:"succeeded",triggerSource:"chat"});
  a.client.sdk = {
    async *runEvents(_filter:object,cursor:number,signal:AbortSignal) {
      positions.push(["runs",cursor]);
      signals.push(signal);
      yield {id:32,runId:"unrelated",type:"run.state_changed",state:"succeeded"};
    },
    async *actionEvents(cursor:number,signal:AbortSignal) {
      positions.push(["actions",cursor]);
      signals.push(signal);
      yield {id:10,runId:"unrelated",type:"action.resolved",actionId:"closed"};
    },
  } as unknown as RuntimeSdk;
  feed.start("a");
  feed.start("a");
  await new Promise(resolve=>setImmediate(resolve));
  feed.stop();
  assert.deepEqual(positions.sort(),[["actions",9],["runs",31]]);
  assert.ok(signals.every(s=>s.aborted));
  assert.equal(a.store.feedPosition("a","runs"),32);
  assert.equal(a.store.feedPosition("a","actions"),10);
  assert.equal(a.store.feedPosition("other","runs"),99);
  assert.equal(a.store.listObjects("a","message").length,0);
});

test("direct scheduled output resumes on its own binding and never appears in Home", async t => {
  const a=fixture();
  const actions=new InteractionBridge({gateway:a.gateway,hyperbot:a.client});
  t.after(()=>{actions.close();a.close();});
  const bee={bee_id:"worker"};
  await a.send(bee);
  a.terminal[0]!();
  const conversationId=a.targets[0]!;
  const run={id:"due",state:"succeeded",triggerSource:"schedule",botId:"worker",conversationId};
  a.client.getRun=async()=>run;
  a.client.sdk={
    conversationChat:async()=>({
      runs:[{run,sourceMessageId:"due-input"}],
      messages:[{id:"delivery",runId:run.id,authorKind:"bot",authorId:"worker",at:new Date().toISOString(),text:"due"}],
    }),
  } as unknown as RuntimeSdk;
  const pushes:string[]=[];
  const feed=new BackgroundFeed(a.gateway,a.client,actions,a.bridge.directory,async()=>[],(_,id)=>pushes.push(id));
  const event={id:99,runId:run.id,type:"run.state_changed",state:run.state};
  const paused=new AbortController();
  paused.abort();
  await feed.consume("a","runs",event,paused.signal);
  assert.equal(a.store.feedPosition("a","runs"),0);
  await feed.consume("a","runs",event,signal);
  await feed.consume("a","runs",event,signal);
  assert.deepEqual(pushes,["due"]);
  assert.equal((await a.rpc("message.list",bee)).messages.at(-1).text,"due");
  assert.equal((await a.rpc("message.list",{})).messages.length,0);
});
