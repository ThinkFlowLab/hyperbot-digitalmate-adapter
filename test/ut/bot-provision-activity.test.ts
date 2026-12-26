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

test("[UT] HyperbotClient auto-provisions a default Beebou bot on fresh sandbox", async () => {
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
      const bot = { id: "bot-beebou-1", name: body.name };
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
    const client = new HyperbotClient({ apiUrl: `http://127.0.0.1:${port}`, defaultBotId: "default" });
    const conv = await client.createConversation();
    assert.equal(conv.id, "conv-1");
    assert.equal(createdConvBotId, "bot-beebou-1");
    assert.equal(bots.length, 1);
    assert.equal(bots[0]?.name, "Beebou");

    // Second call reuses cached bot without creating another
    const conv2 = await client.createConversation();
    assert.equal(conv2.botId, "bot-beebou-1");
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

test("[UT] Issue #33: HyperbotClient enables disabled bot tools on auto-provisioned and existing default bots", async () => {
  const bots: Array<{ id: string; name: string }> = [];
  const toolState: Record<string, boolean> = {
    get_utc_time: false,
    ask_user: false,
    save_text_artifact: true,
    schedule_follow_up: false,
  };
  const putCalls: Array<{ botId: string; name: string; enabled: boolean }> = [];

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;

    if (req.method === "GET" && req.url === "/v1/bots") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(bots));
      return;
    }
    if (req.method === "POST" && req.url === "/v1/bots") {
      const bot = { id: "bot-beebou-tools", name: body.name };
      bots.push(bot);
      res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify(bot));
      return;
    }
    const listMatch = req.url?.match(/^\/v1\/bots\/([^/]+)\/tools$/);
    if (req.method === "GET" && listMatch) {
      const payload = Object.entries(toolState).map(([name, enabled]) => ({ name, enabled }));
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(payload));
      return;
    }
    const putMatch = req.url?.match(/^\/v1\/bots\/([^/]+)\/tools\/([^/]+)$/);
    if (req.method === "PUT" && putMatch) {
      const [, botId, toolName] = putMatch;
      toolState[toolName!] = Boolean(body.enabled);
      putCalls.push({ botId: botId!, name: toolName!, enabled: Boolean(body.enabled) });
      res.writeHead(204).end();
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    // 1. Fresh sandbox: auto-provisions Beebou and enables all disabled tools (skips already-enabled ones)
    const client1 = new HyperbotClient({ apiUrl: `http://127.0.0.1:${port}`, defaultBotId: "default" });
    const botId = await client1.resolveBotId();
    assert.equal(botId, "bot-beebou-tools");
    assert.deepEqual(
      putCalls.map((c) => c.name).sort(),
      ["ask_user", "get_utc_time", "schedule_follow_up"],
    );
    assert.equal(toolState.get_utc_time, true);
    assert.equal(toolState.ask_user, true);
    assert.equal(toolState.save_text_artifact, true);
    assert.equal(toolState.schedule_follow_up, true);

    // 2. Subsequent resolveBotId is cached and makes no extra PUT calls
    await client1.resolveBotId();
    assert.equal(putCalls.length, 3);

    // 3. New client instance seeing an existing bot with a newly disabled tool re-enables it
    toolState.ask_user = false;
    const client2 = new HyperbotClient({ apiUrl: `http://127.0.0.1:${port}`, defaultBotId: "default" });
    await client2.resolveBotId();
    assert.equal(toolState.ask_user, true);
    assert.equal(putCalls.length, 4);
    assert.equal(putCalls[3]?.name, "ask_user");
  } finally {
    server.close();
  }
});
