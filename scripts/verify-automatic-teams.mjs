import { mobileRpc } from "./mobile-rpc.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import WebSocket from "ws";
import { loadConfig } from "../dist/src/config.js";
import { createAdapterServer } from "../dist/src/server.js";

test("HM-C1 to Hyperbot: automatic teammates survive reset and restart, private chats stay separate", async t => {
  assert.ok(process.env.HYPERBOT_TEST_ROOT, "Set HYPERBOT_TEST_ROOT to a built Hyperbot checkout");
  const packages = resolve(process.env.HYPERBOT_TEST_ROOT, "packages");
  const load = (pkg, file = "index") => import(pathToFileURL(join(packages, pkg, "dist", file + ".js")).href);
  const { KeywordMemories, RecentTurns } = await load("core");
  const { defaultBotInstructions } = await load("contracts");
  const { Store } = await load("persistence", "store");
  const { createApi } = await load("http", "api");
  const { HyperbotClient } = await load("sdk");
  const dir = mkdtempSync(join(tmpdir(), "dm-auto-"));
  const token = randomUUID();
  const store = new Store(join(dir, "server.sqlite"));
  // Only model decisions are scripted. Tool availability, authorization, membership,
  // Run identities, delivery, SDK requests and mobile projections all come from real services.
  let uploadRun;
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const api = createApi({
    store, token, memories: store, logger: false, retriever: new KeywordMemories(), compressor: new RecentTurns(),
    modelCatalog: { async list() { return {defaultModelId:"fixture", models:[{id:"fixture"}]}; } },
    runtime: {
      async resume() { throw Error("Unexpected tool rejection"); },
      async execute({runId, tools, input, history}) {
        if (input === "inspect upload") {
          uploadRun = runId;
          return { protocol:1, runId, output:"received" };
        }
        const fields = tools?.find(t => t.name === "delegate")?.parameters.properties;
        if (fields && ["check", "draft", "switch", "return", "revoke"].includes(input)) {
          assert.ok(fields.role && fields.project);
          const draft = input === "draft";
          const role = draft
            ? {name:"Museum curator", description:"Exhibit design", instructions:"Design exhibitions.", capabilities:["exhibit design"]}
            : {name:"Textile conservator", description:"Fabric care", instructions:"Assess fibers.", capabilities:["fiber analysis"]};
          const bot_id = draft ? "new" : fields.bot_id.enum.find(id => id !== "new") ?? "new";
          const project = input === "switch" ? "Tapestry" : draft ? "Exhibition" : "Silk";
          return { protocol: 1, runId, continuation: "handoff", tools: [{
            name: "delegate", callId: "call", interruptId: "call",
            parameters: { bot_id, ...(bot_id === "new" && {role}), project, instruction:"work:" + input,
              summary:"internal-only", artifact_ids:[] },
          }] };
        }
        if (input === "work:revoke") await blocked;
        const output = input === "private" ? "private reply" : fields ? "simple"
          : input === "work:draft" ? "drafted" : history.length ? "continued " + history.map(h => h.input).join() : "verified";
        return { protocol: 1, runId, output };
      },
    },
  });
  const url = await api.listen({ host: "127.0.0.1", port: 0 });
  const client = new HyperbotClient(url, token);
  const config = loadConfig({
    HOST: "127.0.0.1", PORT: "0", DIGITALMATE_WORKSPACE: dir, API_BASE: url, API_KEY: "fixture",
    HYPERBOT_API_URL: url, HYPERBOT_API_TOKEN: token, HYPERBOT_SDK_PATH: join(packages, "sdk"),
  });
  let app, ws;
  const stop = async () => {
    ws?.close();
    await app?.close();
  };
  t.after(async () => {
    await stop();
    await api.close();
    rmSync(dir, {recursive:true, force:true});
  });
  const rpc = (method, params) => mobileRpc(ws, method, params);
  async function start() {
    app = await createAdapterServer({config}).start();
    ws = new WebSocket("ws://127.0.0.1:" + app.port + "/digitalmate/ws");
    await once(ws,"open");
    await rpc("session.open", {device_capabilities:[]});
    await rpc("state.sync");
  }
  const history = async target => (await rpc("message.list", target)).messages;
  const send = async (text, author, reply, target = {}) => {
    const before = (await history(target)).length;
    await rpc("message.send", { operation_id:randomUUID(), text, ...target });
    for (let i=0; i<100; i++) {
      const messages = await history(target);
      if (messages.length >= before + 2) {
        assert.deepEqual(messages.slice(before).map(m => [m.author, m.text]), [["user",text],[author,reply]]);
        return messages.at(-1);
      }
      await sleep(100);
    }
    assert.fail("Missing public reply to " + text);
  };
  async function checkUpload(target = {}) {
    const operation_id = randomUUID();
    const name = "note.txt", bytes = Buffer.from(randomUUID());
    await rpc("file.transfer.begin", {operation_id,name,media_type:"text/plain",size_bytes:bytes.length,
      sha256:createHash("sha256").update(bytes).digest("hex")});
    await rpc("file.transfer.append", {operation_id,offset:0,data:bytes.toString("base64")});
    const {effect:{file}} = await rpc("file.transfer.commit", {operation_id});
    uploadRun = undefined;
    const message = {operation_id:randomUUID(),text:"inspect upload",files:[{file_id:file.file_id,version:file.version}], ...target};
    const receipt = await rpc("message.send", message);
    assert.equal(receipt.status,"accepted",JSON.stringify(receipt.error));
    assert.deepEqual(await rpc("message.send", message),receipt);
    for (let i=0; i<100 && (!uploadRun || (await history(target)).at(-1)?.text !== "received"); i++) await sleep(50);
    assert.ok(uploadRun);
    const run = await client.waitForRun(uploadRun,undefined,t.signal);
    const inputs = await client.listInputArtifacts(run.id);
    assert.equal(inputs.length,1);
    const [artifact] = inputs;
    if (target.bee_id) assert.ok(!run.groupId && !artifact.groupId);
    else assert.ok(run.groupId && artifact.groupId === run.groupId);
    assert.equal(artifact.name,name);
    assert.deepEqual(Buffer.from(await (await client.downloadArtifact(artifact.id)).arrayBuffer()),bytes);
    return run.groupId;
  }
  await start();
  assert.ok((await client.capabilities()).features.includes("automatic-teams"));
  await send("hello", "beebou", "simple");
  const initial = await client.listBots();
  assert.equal(initial.length, 1);
  assert.ok(defaultBotInstructions);
  assert.equal(initial[0].instructions, defaultBotInstructions);
  assert.equal(app.store.listObjects("local-dev","task").length, 0);
  const first = await send("check", "bee", "verified");
  const specialist = first.author_bee_id;
  assert.ok(specialist);
  const other = {bee_id:specialist};
  assert.deepEqual(await history(other), []);
  const second = await send("switch", "bee", "verified");
  assert.equal(second.author_bee_id, specialist);
  assert.notEqual(first.task_id, second.task_id);
  assert.equal((await client.listGroups()).length, 1);

  await stop();
  await start();
  const resumed = await send("return", "bee", "continued work:check");
  assert.equal(resumed.author_bee_id, specialist);
  const priorHome = await checkUpload();
  await rpc("context.reset", {operation_id:randomUUID(), expected_generation:1});
  const third = await send("check", "bee", "verified");
  assert.equal(third.author_bee_id, specialist);
  assert.equal((await client.listBots()).length, 2);
  assert.notEqual(await checkUpload(),priorHome);
  const groups = await client.listGroups();
  assert.equal(groups.length, 2);
  for (const group of groups) {
    const members = await client.listGroupMembers(group.id);
    assert.ok(members.some(m => m.kind === "bot" && m.id === specialist));
  }
  const {items} = await rpc("activity.list", other);
  assert.equal(items.filter(item => item.kind === "dispatch").length, 4);
  assert.equal(items.filter(item => item.kind === "report").length, 4);
  const home = await history();
  await send("private", "bee", "private reply", other);
  assert.deepEqual(await history(), home);
  assert.equal((await history(other)).length, 2);

  const draft = await send("draft", "bee", "drafted");
  assert.notEqual(draft.author_bee_id, specialist);
  const bots = await client.listBots();
  assert.equal(bots.length, 3);
  assert.equal(bots.find(b => b.id === specialist)?.name, "Textile conservator");
  assert.equal(bots.find(b => b.id === draft.author_bee_id)?.name, "Museum curator");
  assert.equal((await client.listGroups()).length, 2);
  assert.deepEqual((await history(other)).map(m => m.text), ["private", "private reply"]);

  await checkUpload(other);

  // Revoke a live specialist while the mobile projection is offline.
  const op = randomUUID();
  const before = (await history()).length;
  const tasks = () => app.store.listObjects("local-dev","task").map(r => r.value);
  const active = () => tasks().find(t => t.bee_id === specialist && t.status === "running");
  let id;
  try {
    await rpc("message.send",{text:"revoke",operation_id:op});
    for (let i=0; i<100 && !active(); i++) await sleep(50);
    assert.ok(active());
    id = active().task_id;
    const beforeSync = await rpc("state.sync");
    assert.equal(beforeSync.changes.find(c => c.kind === "bee" && c.value.bee_id === specialist)?.value.status, "running");
    const turn = app.store.pendingTurns("local-dev").find(t => t.op === op);
    await stop();
    await client.removeGroupMember(turn.groupId, "bot", specialist);
  } finally { release(); }
  await start();
  for (let i=0; i<100 && app.store.pendingTurns("local-dev").length; i++) await sleep(50);
  assert.equal(app.store.pendingTurns("local-dev").length, 0);
  const final = tasks().find(t => t.task_id === id);
  assert.equal(final.status, "failed");
  const afterSync = await rpc("state.sync");
  assert.equal(afterSync.changes.find(c => c.kind === "bee" && c.value.bee_id === specialist)?.value.status, "failed");
  assert.deepEqual(final.available_actions, []);
  assert.equal((await history()).length, before + 1);
  await send("hello", "beebou", "simple");
});
