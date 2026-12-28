import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import { HyperbotClient } from "../../src/hyperbot/client.js";
import { loadConfig } from "../../src/config.js";
import { createAdapterServer } from "../../src/server.js";

test("[UT] HyperbotClient auto-provisions a default Hyperbot bot on fresh sandbox", async () => {
  const bots: Array<{ id: string; name: string }> = [];
  let createdConvBotId = "";

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;

    if (req.method === "GET" && req.url === "/v1/bots") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(bots));
      return;
    }
    if (req.method === "POST" && req.url === "/v1/bots") {
      const bot = { id: "bot-home-1", name: body.name };
      bots.push(bot);
      res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify(bot));
      return;
    }
    if (req.method === "POST" && req.url === "/v1/conversations") {
      createdConvBotId = body.botId;
      res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ id: "conv-1", botId: body.botId }));
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const client = new HyperbotClient({ apiUrl: `http://127.0.0.1:${port}` });
    const conv = await client.createConversation();
    assert.equal(conv.id, "conv-1");
    assert.equal(createdConvBotId, "bot-home-1");
    assert.equal(bots.length, 1);
    assert.equal(bots[0]?.name, "Hyperbot");

    // Second call reuses cached bot without creating another
    const conv2 = await client.createConversation();
    assert.equal(conv2.botId, "bot-home-1");
    assert.equal(bots.length, 1);
  } finally {
    server.close();
  }
});

test("[ST] Adapter handles HM-C1 activity.list over WebSocket", async () => {
  const hbServer = http.createServer((req, res) => {
    if (req.url === "/health/ready") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ status: "ready" }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => hbServer.listen(0, "127.0.0.1", resolve));
  const hbPort = (hbServer.address() as AddressInfo).port;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "adapter-act-test-"));
  const config = loadConfig({
    HOST: "127.0.0.1",
    PORT: "0",
    DIGITALMATE_WORKSPACE: tmpDir,
    HYPERBOT_API_URL: `http://127.0.0.1:${hbPort}`,
    API_BASE: "http://127.0.0.1:4000/v1",
    API_KEY: "sk-test",
  });
  const running = await createAdapterServer({ config }).start();

  try {
    const ws = new WebSocket(`ws://127.0.0.1:${running.port}/mobile/v1/ws`);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });

    const rpc = (id: string, method: string, params: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const onMsg = (raw: Buffer) => {
          const frame = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
          if (frame.type === "response" && frame.id === id) {
            ws.off("message", onMsg);
            resolve(frame);
          }
        };
        ws.on("message", onMsg);
        ws.send(JSON.stringify({ type: "request", id, method, params }));
      });

    await rpc("1", "session.open", { device_capabilities: [] });
    const res = await rpc("2", "activity.list", {});
    assert.deepEqual(res.result, { items: [], next_cursor: null });

    const bad = await rpc("3", "activity.list", { bogus: 1 });
    assert.equal((bad.error as { code: string }).code, "INVALID_ARGUMENT");

    ws.close();
  } finally {
    await running.close();
    hbServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("provision Hyperbot once without changing existing Bee or owner tool grants", async () => {
  const bots = [{id:"other",name:"Research"},{id:"foreign",name:"Hyperbot",shared:true}];
  const writes: string[] = [];
  let bound: string | undefined;
  const options = {
    apiUrl:"http://local",
    homeBinding: {homeBot:()=>bound,bindHomeBot:(id:string)=>{bound=id;}},
    fetchImpl: (async (url, init) => {
      if (init?.method === "GET") return Response.json(bots);
      writes.push(String(url));
      assert.equal(init?.method,"POST");
      assert.ok(new Headers(init.headers).get("idempotency-key"));
      const body=JSON.parse(String(init.body));
      assert.equal(body.instructions, undefined);
      assert.deepEqual(body.enabledTools,["get_utc_time","ask_user","save_text_artifact"]);
      const created={id:"owned",name:body.name};
      bots.push(created);
      return Response.json(created);
    }) as typeof fetch,
  };
  const client=new HyperbotClient(options);
  assert.deepEqual(await Promise.all([client.resolveBotId(),client.resolveBotId()]),["owned","owned"]);
  bots.at(-1)!.name="My renamed bot";
  assert.equal(await new HyperbotClient(options).resolveBotId(),"owned");
  assert.deepEqual(writes,["http://local/v1/bots"]);
  bots.pop();
  await assert.rejects(new HyperbotClient(options).resolveBotId(),/unavailable/);
  await assert.rejects(new HyperbotClient({...options,homeBinding:{...options.homeBinding,homeBot:()=>"foreign"}}).resolveBotId(),/unavailable/);
});

test("upgrade untouched factory profile once and preserve edited profiles", async () => {
  for (const version of [1,2]) {
    const bot = {id:"old",name:"Beebou",profileVersion:version,
      instructions:"You are Beebou, the user's helpful personal assistant."};
    let writes = 0;
    const client = () => new HyperbotClient({apiUrl:"http://local", homeBinding:{homeBot:()=>"old",bindHomeBot:()=>{}}, fetchImpl:async (url,init) => {
      if (init?.method === "GET") return Response.json([bot]);
      assert.equal(String(url),"http://local/v1/bots/old");
      assert.equal(init?.method,"PATCH");
      const body=JSON.parse(String(init.body));
      assert.equal(body.expectedVersion,1);
      assert.equal(body.name,"Hyperbot");
      assert.equal(body.enabledTools,undefined);
      assert.doesNotMatch(body.instructions,/beebou/i);
      writes++;
      Object.assign(bot,body);
      return Response.json(bot);
    }});
    assert.equal(await client().resolveBotId(),"old");
    assert.equal(await client().resolveBotId(),"old");
    assert.equal(writes,version === 1 ? 1 : 0);
  }
});

test("automatic Home creation uses the server profile without a routing policy", async () => {
  const keys: string[] = [];
  const client = new HyperbotClient({apiUrl:"http://local", initialTools:[], fetchImpl:async (url, init) => {
    if (String(url).endsWith("/capabilities")) return Response.json({features:["automatic-teams"]});
    if (init?.method === "GET") return Response.json([]);
    assert.equal(init?.method,"POST");
    assert.deepEqual(JSON.parse(String(init.body)),{name:"Hyperbot",enabledTools:[]});
    keys.push(new Headers(init.headers).get("idempotency-key")!);
    return Response.json({id:"owned"});
  }});
  assert.deepEqual(await Promise.all([client.resolveBotId(),client.resolveBotId()]),["owned","owned"]);
  assert.deepEqual(keys,["digitalmate-home-v2"]);
});

test("an uncertain Home create replays the same request across server profile changes", async () => {
  const created = new Map<string,string>();
  let automatic = true;
  let probes = 0;
  let first = true;
  const connect = () => new HyperbotClient({apiUrl:"http://local", fetchImpl:async (url, init) => {
    if (String(url).endsWith("/capabilities")) {
      probes++;
      return Response.json({features:automatic ? ["automatic-teams"] : []});
    }
    if (init?.method === "GET") return Response.json([]); // stale catalog
    const key = new Headers(init?.headers).get("idempotency-key")!;
    assert.ok(key);
    if (!created.has(key)) created.set(key, "home-" + created.size);
    if (first) { first=false; throw new Error("response lost"); }
    return Response.json({id:created.get(key)});
  }});
  await assert.rejects(connect().resolveBotId(),/response lost/);
  automatic = false;
  assert.equal(await connect().resolveBotId(),"home-0");
  assert.equal(created.size,1);
  assert.equal(probes,0);
});

test("retire only unedited automatic factory policies once, preserving permissions", async () => {
  const prior = "Answer simple requests directly. For complex multi-step work or independent review, use delegate once with the best matching specialist. Use an auto- capability if no current teammate fits. Never expose internal IDs or claim to have delegated without calling the tool.";
  const recent = "Answer simple requests directly. For complex multi-step work or independent review, use native delegate once. Compare eligible roles by purpose, reuse a suitable specialist or define one for the work. Continue the matching project for follow-ups. Keep unrelated projects separate. Never expose internal IDs or claim to have delegated without calling the tool.";
  for (const [version, instructions, name, automatic, changed] of [
    [1, prior, "Hyperbot", true, true], [1, recent, "Hyperbot", true, true],
    [2, prior, "Hyperbot", true, false], [2, recent, "Hyperbot", true, false],
    [1, recent + " Custom", "Hyperbot", true, false], [1, recent, "Mine", true, false],
    [1, recent, "Hyperbot", false, true],
  ] as const) {
    const home = {name, id:"home", profileVersion:version, instructions};
    let writes = 0;
    const client = () => new HyperbotClient({apiUrl:"http://local",
      homeBinding:{homeBot:()=>"home",bindHomeBot:()=>{}},
      fetchImpl:async (url, init) => {
        if (String(url).endsWith("/capabilities")) return Response.json({features:automatic ? ["automatic-teams"] : []});
        if (init?.method === "GET") return Response.json([home]);
        assert.equal(init?.method,"PATCH");
        const body = JSON.parse(String(init.body));
        assert.deepEqual(body, {expectedVersion:1, instructions: "Help the user with their requests. Ask a short question when an important detail is missing."});
        assert.doesNotMatch(body.instructions,/delegate|auto-|project/);
        writes++;
        Object.assign(home, body);
        return Response.json(home);
      }});
    assert.equal(await client().resolveBotId(), "home");
    assert.equal(await client().resolveBotId(), "home");
    assert.equal(writes, Number(changed));
  }
});

test("private learning requires explicit opt-in and never changes an existing Home", async () => {
  for (const value of [undefined, "0", "true", "1"]) {
    const {hyperbot} = loadConfig({DIGITALMATE_INITIAL_PERSONAL_CAPTURE:value});
    const bots: {id:string; name:string}[] = [];
    let writes = 0;
    const client = () => new HyperbotClient({...hyperbot, fetchImpl:async (_url, init) => {
      if (init?.method === "GET") return Response.json(bots);
      assert.equal(init?.method,"POST");
      const body = JSON.parse(String(init.body));
      assert.equal(body.personalCapture, value === "1" ? true : undefined);
      writes++;
      bots.push({id:"owned",name:body.name});
      return Response.json(bots[0]);
    }});
    assert.equal(await client().resolveBotId(),"owned");
    assert.equal(await client().resolveBotId(),"owned");
    assert.equal(writes,1);
  }
});

test("mobile Home can use its deployment's display label without changing owned profiles",async()=>{
  const home=loadConfig({DIGITALMATE_INITIAL_HOME_LABEL:"  Harbor  "}).hyperbot;
  const bots:Record<string,unknown>[]=[];
  const writes:string[]=[];
  const options={...home,fetchImpl:async(url:Parameters<typeof fetch>[0],init?:RequestInit)=>{
    if(init?.method==="GET")return Response.json(bots);
    writes.push(String(init?.method));
    const body=JSON.parse(String(init?.body));
    assert.equal(body.name,"Hyperbot");
    assert.ok(body.instructions.includes("Harbor"));
    assert.ok(body.instructions.includes("DigitalMate"));
    assert.ok(body.instructions.includes("model provider"));
    assert.ok(body.instructions.includes("workspace is on the service side"));
    assert.ok(body.instructions.includes("separate from phone storage"));
    assert.ok(!body.instructions.includes("/data/"));
    assert.ok(!body.instructions.includes("Beebou"));
    const bot={id:"owned",...body,profileVersion:1};
    bots.push(bot);
    return Response.json(bot);
  }};
  assert.equal(await new HyperbotClient(options).resolveBotId(),"owned");
  const changed=loadConfig({DIGITALMATE_INITIAL_HOME_LABEL:"Other"}).hyperbot;
  assert.equal(await new HyperbotClient({...changed,fetchImpl:options.fetchImpl}).resolveBotId(),"owned");
  assert.deepEqual(writes,["POST"]);
});

test("mobile Home labels are bounded single-line deployment values",()=>{
  for(const initialHomeLabel of ["a".repeat(65),"Brand\nSecond line","Name\u2028Line"]) {
    assert.throws(()=>new HyperbotClient({apiUrl:"http://local",initialHomeLabel}),/display label/);
  }
  assert.equal(loadConfig({DIGITALMATE_INITIAL_HOME_LABEL:"   "}).hyperbot.initialHomeLabel,undefined);
});
