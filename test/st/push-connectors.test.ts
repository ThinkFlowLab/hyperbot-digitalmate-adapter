import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import WebSocket from "ws";
import { loadConfig } from "../../src/config.js";
import { createAdapterServer } from "../../src/server.js";

function makeRpc(ws: WebSocket) {
  let seq = 0;
  return (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const id = `st8-${++seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`RPC timeout ${method}`)), 4000);
      const onMsg = (raw: WebSocket.RawData) => {
        const frame = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
        if (frame.type === "response" && frame.id === id) {
          clearTimeout(timer);
          ws.off("message", onMsg);
          resolve(frame);
        }
      };
      ws.on("message", onMsg);
      ws.send(JSON.stringify({ type: "request", id, method, params }));
    });
  };
}

test("[ST] Push registration persistence, retry/dedup across restarts, and connector lifecycle/UNSUPPORTED", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dm-st-push-"));
  let pushCalls = 0;
  const mockGateway = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    if (req.method === "POST" && req.url === "/api/digitalmate/push/v1/send") {
      pushCalls++;
      // Fail first attempt with 503 to verify retry
      if (pushCalls === 1) {
        res.writeHead(503).end("retry");
        return;
      }
      res.writeHead(200).end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404).end();
  });
  const mockHyperbot = http.createServer((req, res) => {
    res.writeHead(req.url === "/health/ready" ? 200 : 404).end(JSON.stringify({ status: "ready" }));
  });
  await Promise.all([
    new Promise<void>((r) => mockGateway.listen(0, "127.0.0.1", () => r())),
    new Promise<void>((r) => mockHyperbot.listen(0, "127.0.0.1", () => r())),
  ]);
  const gwPort = (mockGateway.address() as { port: number }).port;
  const hbPort = (mockHyperbot.address() as { port: number }).port;

  const makeCfg = () =>
    loadConfig({
      HOST: "127.0.0.1",
      PORT: "0",
      DIGITALMATE_WORKSPACE: tmpDir,
      DIGITALMATE_PUSH_ORIGIN: `http://127.0.0.1:${gwPort}`,
      DIGITALMATE_ALLOW_INSECURE_PUSH_LOCALHOST: "1",
      DIGITALMATE_ENABLED_CONNECTORS: "google",
      API_BASE: "http://127.0.0.1:4000/v1",
      API_KEY: "sk-dev",
      HYPERBOT_API_URL: `http://127.0.0.1:${hbPort}`,
    });

  // Boot 1: register push + send with retry + test connectors
  const run1 = await createAdapterServer({ config: makeCfg() }).start();
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${run1.port}/digitalmate/ws`, { perMessageDeflate: false });
    await new Promise<void>((r) => ws.once("open", () => r()));
    const rpc = makeRpc(ws);
    await rpc("session.open", { device_capabilities: [] });

    const reg = await rpc("push.register", {
      instance_id: "phone-001",
      token: "hms-push-token-xyz",
      profile_id: "profile-1",
      generation: 1,
    });
    assert.equal((reg.result as Record<string, unknown>).status, "registered");

    const sendRes = await run1.pushService.sendPush("local-dev", {
      dedupKey: "dedup-key-1",
      kind: "schedule_fired",
      title: "Reminder",
      body: "Standup in 5m",
      target: { kind: "home" },
    });
    assert.equal(sendRes.sent, 1);
    assert.equal(pushCalls, 2); // 1 failed 503 + 1 retry succeeded

    // Connectors: enabled provider (google) starts attempt with deep-link + user_code; unconfigured (feishu) -> UNSUPPORTED
    const startGoogle = await rpc("connection.start", {
      operation_id: crypto.randomUUID(),
      provider: "google",
    });
    const attemptId = ((startGoogle.result as { effect: { attempt_id: string } }).effect).attempt_id;
    const att = await rpc("connection.getAttempt", { attempt_id: attemptId });
    assert.equal((att.result as { status: string }).status, "waiting");
    assert.match((att.result as { url: string }).url, /^digitalmate:\/\/oauth\/callback/);

    const cancelAtt = await rpc("connection.cancel", {
      operation_id: crypto.randomUUID(),
      attempt_id: attemptId,
    });
    assert.equal((cancelAtt.result as { status: string }).status, "accepted");

    const startFeishu = await rpc("connection.start", {
      operation_id: crypto.randomUUID(),
      provider: "feishu",
    });
    assert.equal((startFeishu.error as Record<string, unknown>).code, "UNSUPPORTED");

    ws.close();
  } finally {
    await run1.close();
  }

  // Boot 2: verify push registration survived restart AND dedup key prevents duplicate send
  const run2 = await createAdapterServer({ config: makeCfg() }).start();
  try {
    assert.equal(run2.pushService.listActiveRegistrations("local-dev").length, 1);
    const dup = await run2.pushService.sendPush("local-dev", {
      dedupKey: "dedup-key-1",
      kind: "schedule_fired",
      title: "Reminder",
      body: "Standup in 5m",
      target: { kind: "home" },
    });
    assert.equal(dup.deduplicated, true);
    assert.equal(dup.sent, 0);
  } finally {
    await run2.close();
    mockGateway.closeAllConnections();
    mockHyperbot.closeAllConnections();
    await Promise.all([
      new Promise<void>((r) => mockGateway.close(() => r())),
      new Promise<void>((r) => mockHyperbot.close(() => r())),
    ]);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
