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

test("[E2E] Full reconnect lifecycle: phone backgrounding/disconnect recovers via persisted state.sync cursor and operation.get", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dm-e2e-reconn-"));
  let sseRes: http.ServerResponse | null = null;
  let runState = "running";

  const mockHyperbot = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length > 0 ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>) : {};
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (url.pathname === "/v1/health/ready") {
      res.writeHead(200).end(JSON.stringify({ status: "ready" }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/conversations") {
      res.writeHead(201).end(JSON.stringify({ id: "conv-rc", botId: "default" }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/conversations/conv-rc/messages") {
      res.writeHead(201).end(
        JSON.stringify({
          message: { id: "u-rc-1", conversationId: "conv-rc", text: body.text },
          runs: [{ id: "run-rc-1", conversationId: "conv-rc", state: "running", attempt: 1 }],
        }),
      );
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/runs/run-rc-1") {
      res.writeHead(200).end(JSON.stringify({ id: "run-rc-1", state: runState, attempt: 1, output: "Finished while offline" }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/runs/run-rc-1/events") {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write(": connected\n\n");
      sseRes = res;
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((r) => mockHyperbot.listen(0, "127.0.0.1", () => r()));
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

  const makeRpc = (ws: WebSocket) => {
    let seq = 0;
    return (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const id = `rc-${++seq}`;
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`timeout ${method}`)), 4000);
        const onMsg = (raw: WebSocket.RawData) => {
          const f = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
          if (f.type === "response" && f.id === id) {
            clearTimeout(t);
            ws.off("message", onMsg);
            resolve(f);
          }
        };
        ws.on("message", onMsg);
        ws.send(JSON.stringify({ type: "request", id, method, params }));
      });
    };
  };

  try {
    // 1. Phone connects, sends message, records cursor, then goes offline (WS closes)
    const ws1 = new WebSocket(`ws://127.0.0.1:${running.port}/digitalmate/ws`, { perMessageDeflate: false });
    await new Promise<void>((r) => ws1.once("open", () => r()));
    const rpc1 = makeRpc(ws1);
    await rpc1("session.open", { device_capabilities: [] });

    const opId = crypto.randomUUID();
    await rpc1("message.send", { operation_id: opId, text: "Work while I am offline" });
    const beforeOffline = await rpc1("state.sync", { limit: 100 });
    const cursorBeforeOffline = (beforeOffline.result as { cursor: string }).cursor;
    ws1.close();

    // 2. While phone is disconnected, Hyperbot streams & completes the run
    for (let i = 0; i < 20 && !sseRes; i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(sseRes);
    runState = "completed";
    (sseRes as http.ServerResponse).write(
      `id: 1\ndata: ${JSON.stringify({ id: 1, runId: "run-rc-1", type: "run.output_changed", change: { revision: 1, delta: "Finished while offline" } })}\n\n`,
    );
    (sseRes as http.ServerResponse).write(
      `id: 2\ndata: ${JSON.stringify({ id: 2, runId: "run-rc-1", type: "run.state_changed", state: "completed", attempt: 1 })}\n\n`,
    );
    (sseRes as http.ServerResponse).end();
    await new Promise((r) => setTimeout(r, 80));

    // 3. Phone reconnects -> reconciles via operation.get and state.sync(cursor)
    const ws2 = new WebSocket(`ws://127.0.0.1:${running.port}/mobile/v1/ws`, { perMessageDeflate: false });
    await new Promise<void>((r) => ws2.once("open", () => r()));
    const rpc2 = makeRpc(ws2);
    await rpc2("session.open", { device_capabilities: [] });

    const opCheck = await rpc2("operation.get", { operation_id: opId });
    assert.equal((opCheck.result as Record<string, unknown>).status, "accepted");

    const delta = await rpc2("state.sync", { cursor: cursorBeforeOffline, limit: 100 });
    const deltaResult = delta.result as { mode: string; changes: Array<{ kind: string; value?: Record<string, unknown> }> };
    assert.equal(deltaResult.mode, "delta");
    assert.ok(
      deltaResult.changes.some((c) => c.kind === "message" && c.value?.text === "Finished while offline"),
      "Expected offline assistant message in delta sync",
    );
    assert.ok(
      deltaResult.changes.some((c) => c.kind === "reply" && c.value?.status === "completed"),
      "Expected completed reply in delta sync",
    );

    ws2.close();
  } finally {
    await running.close();
    mockHyperbot.closeAllConnections();
    await new Promise<void>((r) => mockHyperbot.close(() => r()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
