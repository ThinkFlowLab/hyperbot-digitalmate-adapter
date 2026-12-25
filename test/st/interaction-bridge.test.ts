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
    const id = `st-int-${++seq}`;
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

test("[ST] interaction.answer enforces expected_revision (STALE_TARGET), operation_id idempotency/CONFLICT, INTERACTION_CLOSED, and takeover UNSUPPORTED", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dm-st-int-"));
  let resolveCount = 0;
  const resolvedPayloads: Array<Record<string, unknown>> = [];

  const mockHyperbot = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length > 0 ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>) : {};
    if (req.url === "/v1/health/ready") {
      res.writeHead(200).end(JSON.stringify({ status: "ready" }));
      return;
    }
    if (req.method === "POST" && req.url?.startsWith("/v1/actions/") && req.url.endsWith("/resolve")) {
      resolveCount++;
      resolvedPayloads.push(body);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "act-1", status: "approved" }));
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
  const running = await createAdapterServer({ config }).start();

  try {
    const ws = new WebSocket(`ws://127.0.0.1:${running.port}/digitalmate/ws`, { perMessageDeflate: false });
    await new Promise<void>((r) => ws.once("open", () => r()));
    const rpc = makeRpc(ws);
    await rpc("session.open", { device_capabilities: [] });

    const { revision } = running.interactionBridge.ingestAction("local-dev", {
      id: "act-approve-1",
      runId: "run-9",
      kind: "approval",
      status: "pending",
      prompt: "Approve deploy?",
    });

    // Wrong expected_revision -> STALE_TARGET
    const stale = await rpc("interaction.answer", {
      operation_id: crypto.randomUUID(),
      interaction_id: "act-approve-1",
      expected_revision: revision + 5,
      answer: { kind: "approval", approved: true },
    });
    assert.equal((stale.error as Record<string, unknown>).code, "STALE_TARGET");

    // Valid answer -> accepted + resolves Hyperbot once
    const opId = crypto.randomUUID();
    const ok = await rpc("interaction.answer", {
      operation_id: opId,
      interaction_id: "act-approve-1",
      expected_revision: revision,
      answer: { kind: "approval", approved: true },
    });
    assert.equal((ok.result as Record<string, unknown>).status, "accepted");
    assert.equal(resolveCount, 1);
    assert.deepEqual(resolvedPayloads[0], { decision: "approve" });

    // Idempotent replay with same operation_id -> returns cached receipt without second resolve call
    const replay = await rpc("interaction.answer", {
      operation_id: opId,
      interaction_id: "act-approve-1",
      expected_revision: revision,
      answer: { kind: "approval", approved: true },
    });
    assert.deepEqual(replay.result, ok.result);
    assert.equal(resolveCount, 1);

    // Same operation_id with mutated answer -> CONFLICT
    const conflict = await rpc("interaction.answer", {
      operation_id: opId,
      interaction_id: "act-approve-1",
      expected_revision: revision,
      answer: { kind: "approval", approved: false },
    });
    assert.equal((conflict.error as Record<string, unknown>).code, "CONFLICT");

    // New operation_id against already answered card -> INTERACTION_CLOSED
    const closed = await rpc("interaction.answer", {
      operation_id: crypto.randomUUID(),
      interaction_id: "act-approve-1",
      expected_revision: revision,
      answer: { kind: "approval", approved: false },
    });
    assert.equal((closed.error as Record<string, unknown>).code, "INTERACTION_CLOSED");

    // Takeover card -> UNSUPPORTED
    const takeover = running.interactionBridge.ingestAction("local-dev", {
      id: "act-takeover-1",
      runId: "run-9",
      kind: "takeover",
      status: "pending",
    });
    const takeoverRes = await rpc("interaction.answer", {
      operation_id: crypto.randomUUID(),
      interaction_id: "act-takeover-1",
      expected_revision: takeover.revision,
      answer: { kind: "text", text: "done" },
    });
    assert.equal((takeoverRes.error as Record<string, unknown>).code, "UNSUPPORTED");

    ws.close();
  } finally {
    await running.close();
    mockHyperbot.closeAllConnections();
    await new Promise<void>((resolve) => mockHyperbot.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
