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

test("[E2E] Push triggers on pending approval & run completion + reverse device.request/device.result round-trip", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dm-e2e-push-"));
  const receivedPushes: Array<{ auth?: string; body: Record<string, unknown> }> = [];

  const mockCloudGateway = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    if (req.method === "POST" && req.url === "/api/digitalmate/push/v1/send") {
      receivedPushes.push({
        auth: req.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
      });
      res.writeHead(200).end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404).end();
  });

  const mockHyperbot = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length > 0 ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>) : {};
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (url.pathname === "/health/ready") {
      res.writeHead(200).end(JSON.stringify({ status: "ready" }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/conversations") {
      res.writeHead(201).end(JSON.stringify({ id: "conv-p1", botId: "default" }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/conversations/conv-p1/messages") {
      res.writeHead(201).end(
        JSON.stringify({
          message: { id: "u-p1", conversationId: "conv-p1", text: body.input },
          runs: [{ id: "run-p1", conversationId: "conv-p1", state: "running", attempt: 1 }],
        }),
      );
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/runs/run-p1") {
      res.writeHead(200).end(JSON.stringify({ id: "run-p1", state: "completed", attempt: 1, output: "Done!" }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/runs/run-p1/events") {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write(": connected\n\n");
      res.write(
        `id: 1\ndata: ${JSON.stringify({
          id: 1,
          runId: "run-p1",
          type: "action.created",
          action: { id: "act-p1", runId: "run-p1", kind: "approval", status: "pending", prompt: "Approve action?" },
        })}\n\n`,
      );
      res.write(
        `id: 2\ndata: ${JSON.stringify({ id: 2, runId: "run-p1", type: "run.output_changed", change: { revision: 1, delta: "Done!" } })}\n\n`,
      );
      res.write(
        `id: 3\ndata: ${JSON.stringify({ id: 3, runId: "run-p1", type: "run.state_changed", state: "completed", attempt: 1 })}\n\n`,
      );
      res.end();
      return;
    }
    res.writeHead(404).end();
  });

  await Promise.all([
    new Promise<void>((r) => mockCloudGateway.listen(0, "127.0.0.1", () => r())),
    new Promise<void>((r) => mockHyperbot.listen(0, "127.0.0.1", () => r())),
  ]);
  const gwPort = (mockCloudGateway.address() as { port: number }).port;
  const hbPort = (mockHyperbot.address() as { port: number }).port;

  const config = loadConfig({
    HOST: "127.0.0.1",
    PORT: "0",
    DIGITALMATE_WORKSPACE: tmpDir,
    DIGITALMATE_PUSH_ORIGIN: `http://127.0.0.1:${gwPort}`,
    DIGITALMATE_ALLOW_INSECURE_PUSH_LOCALHOST: "1",
    API_BASE: "http://127.0.0.1:4000/v1",
    API_KEY: "sk-dev",
    HYPERBOT_API_URL: `http://127.0.0.1:${hbPort}`,
  });
  const running = await createAdapterServer({ config }).start();

  try {
    const ws = new WebSocket(`ws://127.0.0.1:${running.port}/digitalmate/ws`, { perMessageDeflate: false });
    await new Promise<void>((r) => ws.once("open", () => r()));

    let seq = 0;
    const deviceResultPromises: Array<Promise<Record<string, unknown>>> = [];
    const pending = new Map<string, (f: Record<string, unknown>) => void>();
    const rpc = (method: string, params: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const id = `ep-${++seq}`;
        const t = setTimeout(() => reject(new Error(`timeout ${method}`)), 4000);
        pending.set(id, (f) => {
          clearTimeout(t);
          resolve(f);
        });
        ws.send(JSON.stringify({ type: "request", id, method, params }));
      });

    ws.on("message", (raw) => {
      const f = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      if (f.type === "response" && typeof f.id === "string") {
        pending.get(f.id)?.(f);
        pending.delete(f.id);
      } else if (f.type === "event" && f.event === "device.request") {
        const cmd = f.data as { command_id: string; receipt_token: string; kind: string };
        deviceResultPromises.push(rpc("device.result", {
          command_id: cmd.command_id,
          receipt_token: cmd.receipt_token,
          status: "ok",
          kind: "city.read",
          city: "Shanghai",
        }));
      }
    });

    await rpc("session.open", { device_capabilities: ["city.read"] });
    await rpc("push.register", {
      instance_id: "harmony-phone-1",
      token: "hms-token-fixture-123",
      profile_id: "default-test",
      generation: 1,
    });

    // Trigger run -> emits both interaction_needed push and run_completed push
    await rpc("message.send", { operation_id: crypto.randomUUID(), text: "Run background job" });

    for (let i = 0; i < 30 && receivedPushes.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const kinds = receivedPushes.map((p) => p.body.event_kind).sort();
    assert.deepEqual(kinds, ["interaction_needed", "run_completed"]);

    // Reverse device.request -> client responds with device.result -> resolved!
    const devResult = await running.deviceBridge.dispatchDeviceRequest("local-dev", {
      kind: "city.read",
      source_message_id: "u-p1",
    });
    assert.equal(devResult.status, "ok");
    assert.equal(devResult.city, "Shanghai");
    assert.equal(deviceResultPromises.length, 1);
    const recorded = await deviceResultPromises[0]!;
    assert.equal((recorded.result as Record<string, unknown>).status, "recorded");

    ws.close();
  } finally {
    await running.close();
    mockCloudGateway.closeAllConnections();
    mockHyperbot.closeAllConnections();
    await Promise.all([
      new Promise<void>((r) => mockCloudGateway.close(() => r())),
      new Promise<void>((r) => mockHyperbot.close(() => r())),
    ]);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
