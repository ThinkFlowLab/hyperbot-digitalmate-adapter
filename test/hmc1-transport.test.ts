import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import WebSocket from "ws";
import { loadConfig } from "../src/config.js";
import { createAdapterServer } from "../src/server.js";
import { parseJsonNoDuplicateKeys } from "../src/hmc1/validation.js";

function nextMessage(ws: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout waiting for ws message")), 3000);
    ws.once("message", (data) => {
      clearTimeout(timer);
      resolve(JSON.parse(data.toString("utf8")) as Record<string, unknown>);
    });
  });
}

function waitClose(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout waiting for ws close")), 3000);
    ws.once("close", (code, reason) => {
      clearTimeout(timer);
      resolve({ code, reason: reason.toString("utf8") });
    });
  });
}

async function rpc(
  ws: WebSocket,
  id: string,
  method: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const p = nextMessage(ws);
  ws.send(JSON.stringify({ type: "request", id, method, params }));
  return p;
}

test("parseJsonNoDuplicateKeys rejects duplicate object keys at any nesting level", () => {
  assert.deepEqual(parseJsonNoDuplicateKeys('{"a":1,"b":{"c":2}}'), { a: 1, b: { c: 2 } });
  assert.throws(() => parseJsonNoDuplicateKeys('{"a":1,"a":2}'), /Duplicate JSON key/);
  assert.throws(() => parseJsonNoDuplicateKeys('{"x":[{"k":1,"k":2}]}'), /Duplicate JSON key/);
});

test("HM-C1 WebSocket framing, close codes (1002, 1009, 4401), session.open, state.sync, operation.get, and state.changed", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dm-hmc1-test-"));
  const mockHyperbot = http.createServer((req, res) => {
    if (req.url === "/v1/health/ready") {
      res.writeHead(200).end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => mockHyperbot.listen(0, "127.0.0.1", () => resolve()));
  const hbPort = (mockHyperbot.address() as { port: number }).port;

  const config = loadConfig({
    HOST: "127.0.0.1",
    PORT: "0",
    DIGITALMATE_WORKSPACE: tmpDir,
    API_BASE: "http://127.0.0.1:4000/v1",
    API_KEY: "sk-dev",
    HYPERBOT_API_URL: `http://127.0.0.1:${hbPort}`,
  });

  const adapter = createAdapterServer({ config });
  const running = await adapter.start();

  try {
    const wsUrl = `ws://127.0.0.1:${running.port}/digitalmate/ws`;

    // 1. Illegal JSON / duplicate keys -> close 1002
    const wsBadJson = new WebSocket(wsUrl, { perMessageDeflate: false });
    await new Promise<void>((r) => wsBadJson.once("open", () => r()));
    const closeDup = waitClose(wsBadJson);
    wsBadJson.send('{"type":"request","id":"1","id":"2","method":"session.open","params":{}}');
    assert.equal((await closeDup).code, 1002);

    // 2. Unknown envelope field -> close 1002
    const wsBadEnv = new WebSocket(wsUrl, { perMessageDeflate: false });
    await new Promise<void>((r) => wsBadEnv.once("open", () => r()));
    const closeEnv = waitClose(wsBadEnv);
    wsBadEnv.send(JSON.stringify({ type: "request", id: "1", method: "session.open", params: {}, extra: 1 }));
    assert.equal((await closeEnv).code, 1002);

    // 3. Oversized payload (> 1 MiB) -> close 1009
    const wsBig = new WebSocket(wsUrl, { perMessageDeflate: false });
    await new Promise<void>((r) => wsBig.once("open", () => r()));
    const closeBig = waitClose(wsBig);
    wsBig.send("x".repeat(1024 * 1024 + 64));
    assert.equal((await closeBig).code, 1009);

    // 4. Normal HM-C1 session on /mobile/v1/ws
    const ws = new WebSocket(`ws://127.0.0.1:${running.port}/mobile/v1/ws`, { perMessageDeflate: false });
    await new Promise<void>((r) => ws.once("open", () => r()));

    // Calling state.sync before session.open -> NOT_READY
    const preOpen = await rpc(ws, "r0", "state.sync", {});
    assert.equal((preOpen.error as Record<string, unknown>).code, "NOT_READY");

    // session.open with client_policy
    const openRes = await rpc(ws, "r1", "session.open", {
      device_capabilities: ["city.read"],
      language: "zh-CN",
      time_zone: "Asia/Shanghai",
      client_features: ["client_policy"],
    });
    const openResult = openRes.result as Record<string, unknown>;
    assert.equal(openResult.account_id, "local-dev");
    assert.ok(Array.isArray(openResult.features));
    assert.ok(openResult.client_policy);

    // Second session.open -> CONFLICT
    const secondOpen = await rpc(ws, "r2", "session.open", { device_capabilities: [] });
    assert.equal((secondOpen.error as Record<string, unknown>).code, "CONFLICT");

    // Initial state.sync returns snapshot with home context
    const sync1 = await rpc(ws, "r3", "state.sync", { limit: 100 });
    const sync1Result = sync1.result as { mode: string; changes: Array<{ kind: string }>; cursor: string; has_more: boolean };
    assert.equal(sync1Result.mode, "snapshot");
    assert.equal(sync1Result.has_more, false);
    assert.ok(sync1Result.changes.some((c) => c.kind === "context"));

    // Mutate store + emit coalesced state.changed event
    const eventPromise = nextMessage(ws);
    running.store.upsertObject("local-dev", "message", "msg-1", {
      message_id: "msg-1",
      author: "beebou",
      text: "Hello from Hyperbot",
      files: [],
      created_at: new Date().toISOString(),
    });
    running.gateway.emitStateChanged("local-dev");
    running.gateway.emitStateChanged("local-dev"); // coalesced
    const ev = await eventPromise;
    assert.deepEqual(ev, { type: "event", event: "state.changed", data: {} });

    // Incremental delta sync picks up msg-1
    const sync2 = await rpc(ws, "r4", "state.sync", { cursor: sync1Result.cursor });
    const sync2Result = sync2.result as { mode: string; changes: Array<{ kind: string; value?: { message_id: string } }> };
    assert.equal(sync2Result.mode, "delta");
    assert.equal(sync2Result.changes.length, 1);
    assert.equal(sync2Result.changes[0]?.value?.message_id, "msg-1");

    // operation.get: NOT_FOUND when absent, returns receipt when present
    const missingOp = crypto.randomUUID();
    const opMiss = await rpc(ws, "r5", "operation.get", { operation_id: missingOp });
    assert.equal((opMiss.error as Record<string, unknown>).code, "NOT_FOUND");

    const knownOp = crypto.randomUUID();
    running.store.beginOperation("local-dev", knownOp, "message.send", { operation_id: knownOp, text: "hi" });
    running.store.saveOperationReceipt("local-dev", {
      operation_id: knownOp,
      method: "message.send",
      status: "accepted",
      effect: { kind: "message", message_id: "msg-1" },
    });
    const opHit = await rpc(ws, "r6", "operation.get", { operation_id: knownOp });
    assert.equal((opHit.result as Record<string, unknown>).status, "accepted");

    // Revoking authorization closes active socket with 4401
    const closeRevoked = waitClose(ws);
    running.gateway.revokeAccount("local-dev");
    assert.equal((await closeRevoked).code, 4401);
  } finally {
    await running.close();
    await new Promise<void>((resolve) => mockHyperbot.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
