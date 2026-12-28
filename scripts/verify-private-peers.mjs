import { privatePair } from "./private-evidence.mjs";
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

test("HM-C1 to Hyperbot: private peers survive reset and restart, private chats stay separate", async t => {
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
  const { FeatureSwitches } = await load("persistence","features");
  const store = new Store(join(dir, "server.sqlite"), new FeatureSwitches("group-chat",true));
  // Only model decisions are scripted. Tool availability, authorization, project sessions,
  // Run identities, delivery, SDK requests and mobile projections all come from real services.
  let uploadRun;
  const hold = Promise.withResolvers();
  const assignments = new Map();
  const receipts = new Map();
  const parallelRole = {name:"Archivist",description:"Index records",instructions:"Index the archive",capabilities:["indexing"]};
  const api = createApi({
    store, token, memories: store, logger: false, retriever: new KeywordMemories(), compressor: new RecentTurns(),
    modelCatalog: { async list() { return {defaultModelId:"fixture", models:[{id:"fixture"}]}; } },
    runtime: {
      async resume(runId, step, [response]) {
        const receipt=JSON.parse(response.content);
        assert.equal(receipt.state,"succeeded");
        receipts.set(runId,receipt);
        return { protocol:1, runId, output:receipt.reply };
      },
      async execute({runId, tools, input, history, bot}) {
        if (input === "inspect upload") {
          uploadRun = runId;
          return { protocol:1, runId, output:"received" };
        }
        const fields = tools?.find(t => t.name === "send_bot_message")?.parameters.properties;
        if (fields && ["slow", "fast"].includes(input)) {
          assert.ok(fields.independent);
          return {protocol:1,runId,continuation:"handoff",tools:[{
            name:"send_bot_message",callId:"call",interruptId:"call",parameters:{
              bot_id:"new",role:parallelRole,independent:true,project:"archive",message:input,artifact_ids:[],
            },
          }]};
        }
        if (!fields && bot.name === parallelRole.name) {
          const {message} = JSON.parse(input);
          const interval={id:runId,start:performance.now()};
          assignments.set(message,{runId,botId:bot.id,interval});
          if (message === "slow") await hold.promise;
          interval.end=performance.now();
          return {protocol:1,runId,output:"indexed "+message};
        }
        if (fields && ["check", "draft", "switch", "return"].includes(input)) {
          assert.ok(fields.role && fields.project);
          const draft = input === "draft";
          const role = draft
            ? {name:"Museum curator", description:"Exhibit design", instructions:"Design exhibitions.", capabilities:["exhibit design"]}
            : {name:"Textile conservator", description:"Fabric care", instructions:"Assess fibers.", capabilities:["fiber analysis"]};
          const bot_id = draft ? "new" : fields.bot_id.enum.find(id => id !== "new") ?? "new";
          const project = input === "switch" ? "Tapestry" : draft ? "Exhibition" : "Silk";
          return { protocol: 1, runId, continuation: "handoff", tools: [{
            name: "send_bot_message", callId: "call", interruptId: "call",
            parameters: { bot_id, ...(bot_id === "new" ? {role} : {independent:false}), project, message:"work:" + input,
              artifact_ids:[] },
          }] };
        }
        const output = input === "private" ? "private reply" : fields ? "simple"
          : JSON.parse(input).message === "work:draft" ? "drafted" : history.length ? "continued " + history[0].output : "verified";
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
    assert.ok(!run.groupId && !artifact.groupId && run.conversationId);
    assert.equal(artifact.name,name);
    assert.deepEqual(Buffer.from(await (await client.downloadArtifact(artifact.id)).arrayBuffer()),bytes);
    return run.conversationId;
  }
  await start();
  assert.ok(!(await client.capabilities()).features.includes("group-chat"));
  await send("hello", "beebou", "simple");
  const initial = await client.listBots();
  assert.equal(initial.length, 1);
  assert.ok(defaultBotInstructions);
  assert.equal(initial[0].instructions, defaultBotInstructions);
  await send("check","beebou","verified");
  const peer=(await client.listBots()).find(b=>b.id!==initial[0].id);
  assert.ok(peer);
  const target={bee_id:peer.id};
  assert.deepEqual(await history(target),[]);
  await send("switch","beebou","verified");
  assert.equal((await client.listConversations(peer.id)).length,2);
  await stop();
  await start();
  await send("return","beebou","continued verified");
  assert.equal((await client.listConversations(peer.id)).length,2);
  const first=await checkUpload();
  await rpc("context.reset",{operation_id:randomUUID(),expected_generation:1});
  await send("check","beebou","verified");
  assert.equal((await client.listBots()).length,2);
  assert.equal((await client.listConversations(peer.id)).length,3);
  const currentHome=await checkUpload();
  assert.notEqual(currentHome,first);
  await send("draft","beebou","drafted");
  assert.equal((await client.listBots()).length,3);
  assert.deepEqual(await history(target),[]);
  await send("private","bee","private reply",target);
  assert.equal((await client.listConversations(peer.id)).length,4);
  const direct=await checkUpload(target);
  assert.notEqual(direct,first);
  assert.ok(!(await history({})).some(m=>m.text==="private reply"));

  await t.test("concurrent Home assignments retain their own receipt and activity after reconnect",async()=>{
    async function until(check, label) {
      for (let i=0;i<120;i++) {
        if (await check()) return;
        await sleep(50);
      }
      assert.fail(label);
    }
    const tasks = async () => {
      const rows = new Map();
      let page = await rpc("state.sync");
      for (;;) {
        for (const c of page.changes) if (c.kind==="task" && c.value) rows.set(c.value.task_id,c.value);
        if (!page.has_more) return [...rows.values()];
        page = await rpc("state.sync",{cursor:page.cursor});
      }
    };
    const status = async (key,state) => {
      const a=assignments.get(key);
      return a && (await tasks()).some(t=>t.run_id===a.runId && t.bee_id===a.botId && t.status===state);
    };
    try {
      await rpc("message.send",{operation_id:randomUUID(),text:"slow"});
      await until(()=>status("slow","running"),"missing active slow task");
      const msg={operation_id:randomUUID(),text:"fast"};
      const receipt=await rpc("message.send",msg);
      await until(()=>status("fast","succeeded"),"missing completed fast task");
      assert.deepEqual(await rpc("message.send",msg),receipt);
      assert.ok(await status("slow","running"));
      assert.notEqual(assignments.get("fast").botId,assignments.get("slow").botId);
      await until(async()=>(await history({})).some(m=>m.text==="indexed fast"),"missing fast output");
      assert.ok(!(await history({})).some(m=>m.text==="indexed slow"));
    } finally { hold.resolve(); }
    await until(()=>status("slow","succeeded"),"missing completed slow task");
    await until(async()=>(await history({})).some(m=>m.text==="indexed slow"),"missing slow output");
    await stop();
    await start();
    const records=[];
    for (const [key,a] of assignments) {
      assert.ok(await status(key,"succeeded"));
      const task=(await tasks()).find(row=>row.run_id===a.runId);
      assert.equal(task.source_message_id,(await history({})).find(m=>m.author==="user" && m.text===key).message_id);
      const items=(await rpc("activity.list",{bee_id:a.botId})).items;
      assert.deepEqual(items.map(item=>item.kind).sort(),["dispatch","report"]);
      assert.ok(items.every(item=>item.task_id==="task-"+a.runId));
      assert.equal((await history({})).filter(m=>m.text==="indexed "+key).length,1);
      assert.deepEqual(await history({bee_id:a.botId}),[]);
      const child=await client.getRun(a.runId);
      const parent=await client.getRun(child.parentRunId);
      const source=(await client.conversationChat(parent.conversationId)).runs.find(r=>r.run.id===parent.id).sourceMessageId;
      const reply=(await history({})).find(m=>m.reply_to===source && m.author==="beebou");
      records.push({parent,source,child,receipt:receipts.get(parent.id),task,reply,interval:a.interval});
    }
    const evidence={home:initial[0].id,conversation:currentHome,authorized:new Set((await client.listBots()).filter(b=>!b.shared).map(b=>b.id)),records};
    const verified=privatePair(evidence);
    assert.ok(verified.confirmed && verified.overlapMs>0,JSON.stringify(verified));
    t.diagnostic("Observed concurrent execution in ms " + verified.overlapMs.toFixed(2));
    const change=fn=>{
      const copy=structuredClone(evidence);
      fn(copy.records[1],copy.records[0],copy);
      return privatePair(copy);
    };
    for(const mutate of [
      (b,a)=>{b.child.botId=b.task.bee_id=b.receipt.bot_id=a.child.botId;},
      (b,a)=>{b.reply=a.reply;},
      (b,a)=>{b.receipt=a.receipt;},
      b=>{b.parent.conversationId=randomUUID();},
      b=>{b.reply=undefined;},
      b=>{b.child.state="running";},
      (b,a,e)=>{e.authorized.delete(b.child.botId);},
    ]) assert.deepEqual(change(mutate),{confirmed:false,overlapMs:null});
    assert.deepEqual(change(b=>{b.interval=undefined;}),{confirmed:true,overlapMs:null});
    assert.deepEqual(change((b,a)=>{b.interval.start=a.interval.end;b.interval.end=a.interval.end+1;}),
      {confirmed:true,overlapMs:0});
  });
});
