import { mobileProfile } from "../dist/src/hyperbot/mobile-profile.js";
import { mobileRpc } from "./mobile-rpc.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";
import { createAdapterServer } from "../dist/src/server.js";
import { loadConfig } from "../dist/src/config.js";

test("native Home distinguishes public delivery, direct chat and private Bot messages", {timeout: 90000}, async t => {
  assert.ok(process.env.HYPERBOT_TEST_ROOT, "Set HYPERBOT_TEST_ROOT to a built Hyperbot checkout");
  const cwd = resolve(process.env.HYPERBOT_TEST_ROOT);
  const load = path => import(pathToFileURL(join(cwd, path)).href);
  const { spawnApi, spawnWorker, testDirectory } = await load("tests/support/process.mjs");
  const { modelReply, startFakeModel } = await load("tests/support/openai.mjs");
  const { HyperbotClient } = await load("packages/sdk/dist/index.js");
  const role = { name: "Reviewer", instructions: "Review " + randomUUID(),
    description: "Independent check", capabilities: ["verification"] };
  const alpha = randomUUID(), beta = randomUUID();
  const note = randomUUID(), secret = randomUUID(), delivered = randomUUID();
  let action, id, first, corrected = 0, peerCalls = 0;
  const observations = [];
  // Model decisions are deterministic. Only a response from the real read tool can reveal the nonce.
  const model = await startFakeModel(t, (body, res) => {
    const messages = body.messages;
    const system = messages.filter(m => m.role === "system").map(m => m.content).join(" ");
    const respond = (content, extra = {}) => modelReply(res, body, {role:"assistant", content, ...extra},
      {id: randomUUID(), model: "mobile"});
    const call = (name, args) => respond(null, {tool_calls:[{type:"function", id:randomUUID(),
      function:{name, arguments:JSON.stringify(args)}}]});
    if (system.includes("Write a brief opening line")) return respond("");
    if (system.includes('"decision":"ignore|respond|intervene"')) {
      return respond(JSON.stringify({decision:"respond", effort:"quick", reason:"assigned"}));
    }
    const prompt = JSON.stringify(messages);
    if (system.includes(role.instructions)) {
      if (prompt.includes(note)) {
        peerCalls++;
        return respond(secret);
      }
      observations.push(prompt);
      return respond(action === "first" ? delivered : action);
    }
    const result = messages.at(-1);
    const feedback = result.role === "tool" ? result.content : "";
    if (action === "city") {
      if (feedback) return respond(feedback.includes(alpha) && !feedback.includes("receipt_token")?"located":"missing");
      return call("read_device_city",{});
    }
    if (action === "calendar") {
      if (feedback) return respond(feedback.includes("permission_denied")?"denied":"missing");
      return call("read_device_calendar",{start:"2026-04-04T00:00:00Z",end:"2026-04-05T00:00:00Z"});
    }
    if (action === "send") {
      if (feedback) return respond(feedback.includes("receipt") ? "submitted" : "missing");
      return call("send_bot_message", {bot_id:id, project:alpha, message:note, artifact_ids:[]});
    }
    if (action === "read" || action === "old") {
      if (action === "old" && feedback.includes("unavailable") && !feedback.includes(secret)) return respond("isolated");
      if (feedback) return respond(feedback.includes(secret) && feedback.includes("succeeded") ? secret : "missing");
      return call("read_bot_reply", {project:alpha, bot_id:id});
    }
    if (action === "reset") {
      return respond(body.tools?.some(t => t.function.name === "read_bot_reply") || prompt.includes(secret)
        ? "unexpected access" : "fresh");
    }
    if (feedback) {
      if (action !== "switch" || !feedback.includes("No handoff")) return respond("unexpected rejection");
      corrected++;
    }
    return call("delegate", {bot_id: id ?? "new", ...(!id && {role}), artifact_ids:[],
      project: action === "switch" ? beta : alpha, instruction: "Review " + action, summary:"Check",
      ...(["switch", "resume"].includes(action) && !feedback && {resume_from:first})});
  });
  const dir = await testDirectory(t, "native-hmc1-");
  const tokens = {api:randomUUID(), worker:randomUUID()};
  const worker = await spawnWorker(t, tokens.worker, {name:"mobile", url:model.url}, {},
    process.env.HYPERBOT_TEST_PYTHON, {cwd});
  const profile=mobileProfile({HYPERBOT_SDK_PATH:join(cwd,"packages/sdk")});
  t.after(profile.close);
  const api = await spawnApi(t, worker, tokens, join(dir, "server.sqlite"), profile.env, {cwd});
  const client = new HyperbotClient(api.address, tokens.api);
  const config = loadConfig({...profile.env,DIGITALMATE_DIAGNOSTICS:"1", DIGITALMATE_INITIAL_TOOLS:"ask_user,save_text_artifact,get_utc_time,generate_docx,read_device_city,read_device_calendar", HOST:"127.0.0.1", PORT:"0", DIGITALMATE_WORKSPACE:dir,
    HYPERBOT_API_URL:api.address, HYPERBOT_API_TOKEN:tokens.api, HYPERBOT_SDK_PATH:join(cwd,"packages/sdk"),
    API_BASE:model.url, API_KEY:"fixture"});
  let app, ws;
  const stop = async () => {
    ws?.close();
    await app?.close();
  };
  t.after(stop);
  const rpc = (method, params) => mobileRpc(ws, method, params);
  async function start() {
    app = await createAdapterServer({config}).start();
    ws = new WebSocket("ws://127.0.0.1:" + app.port + "/digitalmate/ws");
    await once(ws, "open");
    ws.on("message",async data=>{
      const frame=JSON.parse(data.toString());
      if(frame.event!=="device.request") return;
      const {command_id,receipt_token,kind,source_message_id}=frame.data;
      assert.ok(source_message_id);
      const ack=await rpc("device.result",{command_id,receipt_token,...(kind==="city.read" ?
        {kind,status:"ok",city:alpha}:{status:"permission_denied"})});
      assert.equal(ack.status,"recorded");
    });
    const opened = await rpc("session.open", {device_capabilities:["city.read","calendar.read"]});
    assert.ok(opened.features.includes("skills"));
    assert.ok(opened.features.includes("diagnostics"));
    await rpc("state.sync");
  }
  const history = async target => (await rpc("message.list",target)).messages;
  const send = async (step, author, expected, target = {}) => {
    action = step;
    const before = (await history(target)).length;
    const params = {operation_id:randomUUID(), text:step, ...target};
    const receipt = await rpc("message.send", params);
    assert.equal(receipt.status,"accepted");
    if (step === "send") assert.deepEqual(await rpc("message.send", params),receipt);
    for (let i=0; i<160; i++) {
      const added = (await history(target)).slice(before);
      if (added.length >= 2) {
        assert.deepEqual(added.map(m => [m.author, m.text]), [["user",step],[author,expected]]);
        return added[1];
      }
      await sleep(75);
    }
    assert.fail("Missing reply for " + step);
  };
  await start();
  const published = await send("first","bee",delivered);
  const task = (await rpc("state.sync")).changes.find(x=>x.kind==="task" && x.value?.run_id)?.value;
  assert.ok(task);
  const trace = await rpc("diagnostic.trace",{task_id:task.task_id,run_id:task.run_id});
  assert.equal(trace.status,"partial");
  assert.ok(trace.spans.length);
  assert.ok(!JSON.stringify(trace).includes(delivered));
  const catalog = (await rpc("skill.list", {})).skills;
  const doc = catalog.find(s => s.skill_id === "docx");
  assert.ok(doc?.version);
  assert.deepEqual(Object.keys(doc).sort(), ["capabilities","skill_id","title","version"]);
  assert.ok(!catalog.some(s => s.skill_id === "xlsx"));
  first = published.message_id;
  id = published.author_bee_id;
  assert.ok(first && id);
  const target = {bee_id:id};
  assert.equal((await send("switch","bee","switch")).author_bee_id,id);
  assert.equal(corrected,1);
  assert.equal((await send("resume","bee","resume")).author_bee_id,id);
  assert.equal(observations.length,3);
  assert.ok(!observations[1].includes(delivered));
  assert.ok(observations[2].includes(delivered));
  const activity = async () => (await rpc("activity.list",target)).items;
  const publicEvents = await activity();
  assert.equal(publicEvents.filter(x => x.kind === "dispatch").length,3);
  assert.equal(publicEvents.filter(x => x.kind === "report").length,3);
  await send("send","beebou","submitted");
  const chats = await client.listConversations(id);
  assert.equal(chats.length,1);
  const {runs} = await client.conversationChat(chats[0].id);
  assert.equal(runs.length,1);
  const [{run}] = runs;
  assert.equal((await client.waitForRun(run.id, undefined, t.signal)).output,secret);
  assert.equal(peerCalls,1);
  await stop();
  await start();
  assert.deepEqual(await history(target),[]);
  assert.deepEqual(await activity(),publicEvents);
  assert.ok(!JSON.stringify(await rpc("state.sync")).includes(secret));
  await send("direct","bee","direct",target);
  assert.ok(!observations.at(-1).includes(secret));
  await send("read","beebou",secret);
  assert.equal(peerCalls,1);
  assert.deepEqual(await history(target).then(ms => ms.map(m => m.text)),["direct","direct"]);
  await rpc("context.reset",{operation_id:randomUUID(),expected_generation:1});
  await send("reset","beebou","fresh");
  // Re-admission restores the identity, without granting access to the prior Home.
  assert.equal((await send("rejoin","bee","rejoin")).author_bee_id,id);
  assert.ok(!observations.at(-1).includes(delivered));
  await send("old","beebou","isolated");
  assert.equal((await client.listBots()).length,2);
  await send("city","beebou","located");
  await send("calendar","beebou","denied");
});
