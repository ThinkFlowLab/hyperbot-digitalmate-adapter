import { mobileProfile } from "../dist/src/hyperbot/mobile-profile.js";
import { mobileRpc } from "./mobile-rpc.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";
import { createAdapterServer } from "../dist/src/server.js";
import { loadConfig } from "../dist/src/config.js";

test("native Home uses a private coordinator, isolated project consultations and independent direct chat", {timeout: 90000}, async t => {
  assert.ok(process.env.HYPERBOT_TEST_ROOT, "Set HYPERBOT_TEST_ROOT to a built Hyperbot checkout");
  const cwd = resolve(process.env.HYPERBOT_TEST_ROOT);
  const load = path => import(pathToFileURL(join(cwd, path)).href);
  const { spawnApi, spawnWorker, testDirectory } = await load("tests/support/process.mjs");
  const { modelReply, startFakeModel } = await load("tests/support/openai.mjs");
  const { HyperbotClient } = await load("packages/sdk/dist/index.js");
  const role = { name: "Reviewer", instructions: "Review " + randomUUID(),
    description: "Independent check", capabilities: ["verification"], required_tools:["ask_user"] };
  const alpha = randomUUID(), beta = randomUUID();
  const note = randomUUID(), secret = randomUUID(), delivered = randomUUID();
  const decision = "Our weekly review will always be on Tuesday.";
  let action, id, peerCalls = 0;
  const observations = [];
  // Model decisions are deterministic. Only a response from the real read tool can reveal the nonce.
  const model = await startFakeModel(t, (body, res) => {
    const messages = body.messages;
    const system = messages.filter(m => m.role === "system").map(m => m.content).join(" ");
    const respond = (content, extra = {}) => modelReply(res, body, {role:"assistant", content, ...extra},
      {id: randomUUID(), model: "mobile"});
    const call = (name, args) => respond(null, {tool_calls:[{type:"function", id:randomUUID(),
      function:{name, arguments:JSON.stringify(args)}}]});
    if (!body.tools?.length && messages.at(-1)?.content?.startsWith("# Role")) return respond("[]");
    if (system.includes("Determine whether the owner")) return respond("{}");
    if (system.includes("long-term personal memory")) {
      const statements = JSON.parse(messages.findLast(m => m.role === "user").content);
      return respond(JSON.stringify({labels:statements.map(() => "SKIP")}));
    }
    if (system.includes("Write a brief opening line")) return respond("");
    if (action === decision) return respond("acknowledged");
    const prompt = JSON.stringify(messages);
    if (system.includes(role.instructions)) {
      assert.ok(!system.includes("Your display name is"));
      if (messages.at(-1).content.includes(note)) {
        peerCalls++;
        return respond(secret);
      }
      if (action === "hold") return; // Hold the real Worker until cancellation.
      if (action==="retried" && messages.at(-1).role!=="tool")
        return call("ask_user",{question:"Which revision?",options:["Blue","Green"],allowOther:false});
      if (action==="retried" && !messages.at(-1).content.includes("Green")) return respond("wrong answer");
      observations.push(prompt);
      return respond(action === "first" ? delivered : action);
    }
    const result = messages.at(-1);
    const feedback = result.role === "tool" ? result.content : "";
    if (action === "quote-history") {
      const quote = JSON.parse(result.content).quoted_message;
      return respond(quote?.text === delivered ? "quoted" : "missing");
    }
    if (action === "weather-check") {
      assert.ok(system.includes('Your display name is "Mobile Home"'));
      assert.ok(system.includes("workspace is on the service side"));
      assert.ok(system.includes("distinguish read from write permissions"));
      assert.ok(!system.includes(dir));
      if (!feedback) {
        const tool=body.tools.find(t=>t.function.name==="weather");
        assert.ok(tool);
        assert.equal(tool.function.parameters.additionalProperties,false);
        assert.ok(tool.function.parameters.required.includes("place_origin"));
        return call("weather",{place:" ",place_origin:"user"});
      }
      return respond(JSON.parse(feedback).status);
    }
    if (action === "pause-memory") {
      if (!feedback) return call("pause_memory_use",{});
      return respond(JSON.parse(feedback).enabled === false ? "paused" : "not paused");
    }
    if (action === "Open 工作.pdf") {
      if (feedback) return respond(feedback.includes(alpha)?"read original":"missing content");
      const refs = JSON.parse(messages.at(-1).content).conversation_uploads?.filter(f=>f.name==="工作.pdf");
      if (refs?.length!==1 || refs[0].name!=="工作.pdf") return respond("missing reference");
      return call("read_artifact",{artifact_id:refs[0].id});
    }
    if (action === "report" || action === "pdf" || action === "csv" || action === "docx") {
      if (feedback) return respond("done");
      if (action === "report") return call("save_text_artifact",{name:"audit.draft.report.md",format:"markdown",text:"# Summary\n"+alpha});
      if (action === "pdf") return call("generate_pdf",{filename:"工作.pdf",text:"内容 "+alpha});
      if (action === "docx") return call("generate_docx",{filename:"work.docx",blocks:[{type:"paragraph",text:beta}]});
      return call("save_text_artifact",{name:"table.csv",format:"text",text:"标题,金额\n"+beta+",10.20"});
    }
    if (action === "missing-city") {
      if (!feedback) return call("read_device_city",{});
      const result = JSON.parse(feedback);
      return respond(result.status === "permission_denied" && result.location_resolved === false &&
        result.required_input === "city" && !feedback.includes(alpha) && !feedback.includes("receipt_token")
        ? "needs city" : "missing");
    }
    if (action === "city") {
      if (!system.includes("before any handoff") || !system.includes("read_device_city")) return respond("missing ownership");
      if (!system.includes("without reading phone location")) return respond("missing scope");
      if (feedback) return respond(feedback.includes(alpha) && !feedback.includes("receipt_token")?"located":"missing");
      return call("read_device_city",{});
    }
    if (action === "calendar") {
      if (feedback) return respond(feedback.includes("permission_denied")?"denied":"missing");
      return call("read_device_calendar",{start:"2026-04-04T00:00:00+08:00",end:"2026-04-05T00:00:00+08:00"});
    }
    if (action === "send") {
      if (feedback) return respond(feedback.includes("receipt") ? "submitted" : "missing");
      return call("send_bot_message", {bot_id:id, independent:false, project:alpha, message:note, artifact_ids:[]});
    }
    if (action === "read" || action === "old") {
      if (action === "old" && feedback.includes("unavailable") && !feedback.includes(secret)) return respond("isolated");
      if (feedback) return respond(feedback.includes(secret) && feedback.includes("succeeded") ? secret : "missing");
      return call("read_bot_reply", {project:alpha, bot_id:id});
    }
    if (action === "reset") {
      return respond(prompt.includes(secret) || prompt.includes(decision)
        ? "unexpected access" : "fresh");
    }
    if (feedback) return respond(JSON.parse(feedback).reply ?? "missing");
    assert.ok(!body.tools?.some(t => t.function.name === "delegate"));
    return call("send_bot_message", {bot_id: id ?? "new", ...(!id ? {role} : {independent:false}), artifact_ids:[],
      project: action === "switch" ? beta : alpha, message: "Review " + action});
  });
  const dir = await testDirectory(t, "native-hmc1-");
  const tokens = {api:randomUUID(), worker:randomUUID()};
  const worker = await spawnWorker(t, tokens.worker, {name:"mobile", url:model.url}, {},
    process.env.HYPERBOT_TEST_PYTHON, {cwd});
  const profile=mobileProfile({HYPERBOT_SDK_PATH:join(cwd,"packages/sdk")});
  t.after(profile.close);
  const api = await spawnApi(t, worker, tokens, join(dir, "server.sqlite"), { ...profile.env,
    HYPERBOT_PRIVATE_SPECIALISTS:"1", DEEPSEEK_API_KEY:"", DIGITALMATE_DEEPSEEK_SEARCH_API_KEY:randomUUID() }, {cwd});
  const client = new HyperbotClient(api.address, tokens.api);
  const config = loadConfig({...profile.env,DIGITALMATE_INITIAL_HOME_LABEL:"Mobile Home",DIGITALMATE_DIAGNOSTICS:"1", DIGITALMATE_INITIAL_PERSONAL_CAPTURE:"1",
    DIGITALMATE_INITIAL_TOOLS:"web_search,fetch_webpage,generate_pptx,ask_user,save_text_artifact,get_utc_time,generate_docx,generate_pdf,generate_xlsx,read_device_city,read_device_calendar,weather", HOST:"127.0.0.1", PORT:"0", DIGITALMATE_WORKSPACE:dir,
    HYPERBOT_API_URL:api.address, HYPERBOT_API_TOKEN:tokens.api, HYPERBOT_SDK_PATH:join(cwd,"packages/sdk"),
    API_BASE:model.url, API_KEY:"fixture"});
  let app, ws;
  const stop = async () => {
    ws?.close();
    await app?.close();
  };
  t.after(stop);
  const rpc = (method, params) => mobileRpc(ws, method, params);
  async function snapshot() {
    const changes = [];
    let cursor;
    for (;;) {
      const page = await rpc("state.sync", {cursor});
      changes.push(...page.changes);
      if (!page.has_more) return changes;
      assert.ok(page.cursor && page.cursor !== cursor);
      cursor = page.cursor;
    }
  }
  async function start() {
    app = await createAdapterServer({config}).start();
    ws = new WebSocket("ws://127.0.0.1:" + app.port + "/digitalmate/ws");
    await once(ws, "open");
    ws.on("message",async data=>{
      const frame=JSON.parse(data.toString());
      if(frame.event!=="device.request") return;
      const {command_id,receipt_token,kind,source_message_id}=frame.data;
      assert.ok(source_message_id);
      if (kind === "calendar.read") {
        assert.equal(frame.data.start, "2026-04-03T16:00:00.000Z");
        assert.equal(frame.data.end, "2026-04-04T16:00:00.000Z");
      }
      const ack=await rpc("device.result",{command_id,receipt_token,...(kind==="city.read" && action !== "missing-city" ?
        {kind,status:"ok",city:alpha}:{status:"permission_denied"})});
      assert.equal(ack.status,"recorded");
    });
    const opened = await rpc("session.open", {device_capabilities:["city.read","calendar.read"]});
    assert.ok(opened.features.includes("skills"));
    assert.ok(opened.features.includes("diagnostics"));
    await rpc("state.sync");
  }
  // This scenario spans more than the default 30-message page.
  const history = async target => (await rpc("message.list",{limit:100,...target})).messages;
  const send = async (step, author, expected, target = {}, replyTo) => {
    action = step;
    const before = (await history(target)).length;
    const params = {operation_id:randomUUID(), text:step, ...target, reply_to:replyTo};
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
  const firstReply = await send("first","beebou",delivered);
  const task = (await snapshot()).find(x=>x.kind==="task" && x.value?.run_id)?.value;
  assert.ok(task);
  const trace = await rpc("diagnostic.trace",{task_id:task.task_id,run_id:task.run_id});
  assert.equal(trace.status,"partial");
  assert.ok(trace.spans.length);
  assert.ok(!JSON.stringify(trace).includes(delivered));
  const home = (await client.listBots()).find(bot => bot.name === "Hyperbot");
  assert.ok(home);
  await send("weather-check","beebou","invalid_input");
  await send("quote-history","beebou","quoted",{},firstReply.message_id);
  assert.ok((await client.memoryCapture(home.id)).enabled);
  assert.ok(!(await client.capabilities()).features.includes("group-chat"));
  const granted = (await client.listBotTools(home.id)).filter(t => t.enabled).map(t => t.name);
  for (const name of ["weather", "web_search", "fetch_webpage", "generate_pptx", "generate_xlsx", "generate_docx", "generate_pdf"])
    assert.ok(granted.includes(name), name);
  const catalog = (await rpc("skill.list", {})).skills;
  const doc = catalog.find(s => s.skill_id === "docx");
  assert.ok(doc?.version);
  assert.deepEqual(Object.keys(doc).sort(), ["capabilities","skill_id","title","version"]);
  assert.ok(catalog.some(s => s.skill_id === "xlsx"));
  await client.setBotTool(home.id,"generate_xlsx",false);
  assert.ok(!(await rpc("skill.list", {})).skills.some(s => s.skill_id === "xlsx"));
  await client.setBotTool(home.id,"generate_xlsx",true);
  assert.ok((await rpc("skill.list", {})).skills.some(s => s.skill_id === "xlsx"));
  id = (await client.listBots()).find(b=>b.id!==home.id)?.id;
  assert.ok(id);
  const target = {bee_id:id};
  await send("switch","beebou","switch");
  await send("resume","beebou","resume");
  assert.equal(observations.length,3);
  assert.ok(!observations[1].includes(delivered));
  assert.ok(observations[2].includes(delivered));
  const activity = async () => (await rpc("activity.list",target)).items;
  const events = async count => {
    for(let i=0;i<80;i++) {
      const rows=await activity();
      if(rows.length===count) return rows;
      await sleep(75);
    }
    assert.fail(JSON.stringify(await activity()));
  };
  const initial = await events(6);
  assert.equal(initial.filter(x => x.kind === "dispatch").length,3);
  assert.equal(initial.filter(x => x.kind === "report").length,3);
  await send("send","beebou","submitted");
  const publicEvents = await events(8);
  const chats = await client.listConversations(id);
  assert.equal(chats.length,2);
  const runs = (await Promise.all(chats.map(c=>client.conversationChat(c.id)))).flatMap(c=>c.runs);
  assert.equal(runs.length,4);
  assert.ok(runs.every(x=>!x.run.groupId));
  assert.ok(runs.some(x=>x.run.output===secret));
  assert.equal(peerCalls,1);
  await stop();
  await start();
  assert.deepEqual(await history(target),[]);
  assert.deepEqual(await activity(),publicEvents);
  assert.ok(!JSON.stringify(await snapshot()).includes(secret));
  await send("direct","bee","direct",target);
  assert.ok(!observations.at(-1).includes(secret));
  await send("read","beebou",secret);
  assert.equal(peerCalls,1);
  assert.deepEqual(await history(target).then(ms => ms.map(m => m.text)),["direct","direct"]);
  await send(decision,"beebou","acknowledged");
  await rpc("context.reset",{operation_id:randomUUID(),expected_generation:1});
  await send("reset","beebou","fresh");
  await send("old","beebou","isolated");
  await send("rejoin","beebou","rejoin");
  assert.ok(!observations.at(-1).includes(delivered));
  await client.setBotTool(id,"ask_user",true);
  assert.equal((await client.listBots()).length,2);
  await send("city","beebou","located");
  await send("missing-city","beebou","needs city");
  await send("calendar","beebou","denied");
  for (const [kind, mime] of [["report","text/markdown"],["pdf","application/pdf"],["csv","text/csv"],
    ["docx","application/vnd.openxmlformats-officedocument.wordprocessingml.document"]]) {
    action = kind;
    const before = (await history({})).length;
    await rpc("message.send",{text:"create "+kind,operation_id:randomUUID()});
    let answered = false, file;
    for (let i=0; i<160; i++) {
      const changes = (await snapshot());
      const ask = changes.find(c=>c.kind==="interaction" && c.value?.status==="open");
      if (ask && !answered) {
        const answer = {interaction_id:ask.value.interaction_id,expected_revision:ask.revision,
          answer:{kind:"approval",approved:true},operation_id:randomUUID()};
        const receipt = await rpc("interaction.answer",answer);
        assert.equal(receipt.status,"accepted");
        assert.deepEqual(await rpc("interaction.answer",answer),receipt);
        answered = true;
      }
      file = (await history({})).slice(before).find(m=>m.files?.length)?.files[0];
      if (file) break;
      await sleep(100);
    }
    assert.ok(answered && file,"approved "+kind+" was not delivered");
    const info = await rpc("file.transfer.info",file);
    assert.equal(info.media_type,mime);
    const chunks = [];
    let offset = 0, hash;
    while (offset < info.size_bytes) {
      const page = await rpc("file.transfer.read",{...file,offset});
      assert.equal(page.media_type,mime);
      const bytes = Buffer.from(page.data,"base64");
      assert.ok(bytes.length);
      chunks.push(bytes);
      offset += bytes.length;
      hash ??= page.sha256;
      assert.equal(page.sha256,hash);
    }
    const raw = Buffer.concat(chunks);
    assert.equal(raw.length,info.size_bytes);
    assert.equal(createHash("sha256").update(raw).digest("hex"),hash);
    if (kind==="report") {
      const row=(await snapshot()).find(x=>x.kind==="report");
      assert.equal(row.value.status,"awaiting_confirmation");
      const query={report_id:row.value.report_id};
      const draft=await rpc("report.get",query);
      const ack=await rpc("report.change",{...query,operation_id:randomUUID(),action:"confirm",expected_version:1,
        values:draft.plan.values,feedback:"Approved"});
      const published=await rpc("report.get",{...query,plan_version:ack.effect.plan_version});
      assert.equal(published.report.status,"ready");
      const part=await rpc("file.transfer.read",{...published.report.files[0],offset:0});
      assert.equal(Buffer.from(part.data,"base64").toString(),"# Summary\n\n"+alpha+"\n\n> Approved");
    }
    if (kind==="pdf") execFileSync(process.env.HYPERBOT_TEST_PYTHON, ["-c",
      "from pypdfium2 import PdfDocument;import sys; assert sys.argv[1] in PdfDocument(sys.stdin.buffer.read())[0].get_textpage().get_text_range()",alpha], {input:raw});
    if (kind==="csv") assert.equal(raw.toString(),"标题,金额\n"+beta+",10.20");
    if (kind==="docx") execFileSync(process.env.HYPERBOT_TEST_PYTHON, ["-c",
      "from zipfile import ZipFile;from io import BytesIO;import sys;assert sys.argv[1].encode() in ZipFile(BytesIO(sys.stdin.buffer.read())).read('word/document.xml')",beta],{input:raw});
  }

  await stop();
  await start();
  await send("Open 工作.pdf","beebou","read original");

  // The target is an independently authorized conversation with the same Bot.
  // Reserve before cancellation and retry the stopped task on a distinct run.
  action="hold";
  const original=await rpc("message.send",{...target,operation_id:randomUUID(),text:"initial review"});
  async function waitTask(predicate) {
    for(let i=0;i<100;i++) {
      const tasks=(await snapshot()).filter(x=>x.kind==="task" && x.value);
      const row=tasks.find(x=>predicate(x.value));
      if(row) return row;
      await sleep(90);
    }
    assert.fail("Timed out waiting for direct task");
  }
  const active=(await waitTask(x=>x.source_message_id===original.effect.message_id && x.status==="running")).value;
  assert.ok(active.available_actions.includes("preempt"));
  const preempt={operation_id:randomUUID(),action:"preempt",task_id:active.task_id,run_id:active.run_id,text:"alternate review"};
  action="alternate";
  let result=await rpc("task.control",preempt);
  for(let i=0;i<80 && result.progress.phase!=="successor_started";i++) {
    await sleep(100);
    result=await rpc("operation.get",{operation_id:preempt.operation_id});
  }
  assert.equal(result.progress.phase,"successor_started");
  assert.notEqual(result.progress.successor_task_id,active.task_id);
  await waitTask(x=>x.task_id===result.progress.successor_task_id && x.status==="succeeded");
  const stopped=await waitTask(x=>x.task_id===active.task_id && x.status==="stopped");
  action="retried";
  const retry={operation_id:randomUUID(),action:"retry",task_id:active.task_id,expected_revision:stopped.revision};
  const ack=await rpc("task.control",retry);
  assert.equal(ack.progress.phase,"successor_started");
  assert.deepEqual(await rpc("task.control",retry),ack);
  assert.notEqual(ack.progress.successor_run_id,active.run_id);
  let choice;
  for(let i=0;i<80 && !choice;i++) {
    choice=(await snapshot()).find(x=>x.kind==="interaction" &&
      x.value?.task_id===active.task_id && x.value.status==="open" && x.value.kind==="choice");
    if(!choice) await sleep(100);
  }
  assert.ok(choice,"No choice on retried task");
  assert.equal(choice.value.source_message_id,original.effect.message_id);
  const answer={operation_id:randomUUID(),interaction_id:choice.value.interaction_id,expected_revision:choice.revision,
    answer:{kind:"choice",option_ids:[choice.value.options.find(x=>x.label==="Green").id]}};
  assert.equal((await rpc("interaction.answer",answer)).status,"accepted");
  assert.equal((await rpc("interaction.answer",answer)).status,"accepted");
  const completed=await waitTask(x=>x.task_id===active.task_id && x.status==="succeeded");
  assert.equal(completed.value.run_id,ack.progress.successor_run_id);
  assert.deepEqual((await history(target)).slice(-4).map(m=>m.text),["initial review","alternate review","alternate","retried"]);
  action="pause-memory";
  await rpc("message.send",{text:"Pause memory on this Bot",operation_id:randomUUID()});
  let pause;
  for(let i=0;i<120 && !pause;i++) {
    pause=(await snapshot()).find(x=>x.kind==="interaction" && x.value.status==="open" &&
      x.value.kind==="approval" && x.value.text.includes("已保存的记忆"));
    if(!pause) await sleep(100);
  }
  assert.ok(pause,"owner approval missing");
  assert.deepEqual(await client.memoryUse(home.id),{enabled:true});
  const confirmation={interaction_id:pause.value.interaction_id,expected_revision:pause.revision,
    answer:{kind:"approval",approved:true},operation_id:randomUUID()};
  assert.equal((await rpc("interaction.answer",confirmation)).status,"accepted");
  assert.equal((await rpc("interaction.answer",confirmation)).status,"accepted");
  for(let i=0;i<120 && (await history({})).at(-1)?.text!=="paused";i++) await sleep(100);
  assert.deepEqual(await client.memoryUse(home.id),{enabled:false});
  assert.equal((await history({})).at(-1)?.text,"paused");
});
