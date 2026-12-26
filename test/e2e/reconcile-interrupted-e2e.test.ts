import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import WebSocket from "ws";
import { loadConfig } from "../../src/config.js";
import { createAdapterServer } from "../../src/server.js";
import { AdapterStore } from "../../src/store/sqlite-store.js";

function makeRpc(ws: WebSocket) {
  let seq = 0;
  return (method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
    const id = `e2e-${++seq}`;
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

test("[E2E] Issue #32: reconciles interrupted, succeeded, failed, and 404 upstream runs across adapter restart", async () => {
  const runs = new Map<string, { status: number; body: Record<string, unknown> }>([
    [
      "run-interrupted",
      {
        status: 200,
        body: { id: "run-interrupted", botId: "bot-reconcile", state: "interrupted", error: "worker_disconnected" },
      },
    ],
    [
      "run-succeeded",
      {
        status: 200,
        body: {
          id: "run-succeeded",
          botId: "bot-reconcile",
          state: "succeeded",
          output: "Recovered final answer",
        },
      },
    ],
    [
      "run-failed",
      {
        status: 200,
        body: { id: "run-failed", botId: "bot-reconcile", state: "failed", error: "model_timeout" },
      },
    ],
  ]);

  const mockHyperbot = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/health/ready") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ready" }));
      return;
    }
    const runMatch = url.pathname.match(/^\/v1\/runs\/([^/]+)$/);
    if (runMatch && req.method === "GET") {
      const entry = runs.get(runMatch[1]!);
      if (!entry) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not_found" }));
        return;
      }
      res.writeHead(entry.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(entry.body));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "unhandled" }));
  });
  await new Promise<void>((resolve) => mockHyperbot.listen(0, "127.0.0.1", () => resolve()));
  const hbPort = (mockHyperbot.address() as { port: number }).port;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dm-e2e-reconcile-"));
  const config = loadConfig({
    HOST: "127.0.0.1",
    PORT: "0",
    DIGITALMATE_WORKSPACE: tmpDir,
    API_BASE: "http://127.0.0.1:4000/v1",
    API_KEY: "sk-dev",
    HYPERBOT_API_URL: `http://127.0.0.1:${hbPort}`,
    HYPERBOT_BOT_ID: "bot-reconcile",
  });

  // Seed persisted SQLite projections as if the adapter crashed/restarted while 4 replies were waiting
  const accountId = "local-dev";
  const opInterrupted = crypto.randomUUID();
  const opSucceeded = crypto.randomUUID();
  const opFailed = crypto.randomUUID();
  const opMissing = crypto.randomUUID();

  fs.mkdirSync(config.adapterStateDir, { recursive: true });
  const seedStore = new AdapterStore(path.join(config.adapterStateDir, "adapter.sqlite"));
  const seedPending = (sendOpId: string, runId: string) => {
    const srcMsgId = `msg-u-${sendOpId}`;
    const taskId = `task-${runId}`;
    seedStore.upsertObject(accountId, "message", srcMsgId, {
      message_id: srcMsgId,
      author: "user",
      text: `prompt for ${runId}`,
      files: [],
      created_at: new Date().toISOString(),
    });
    seedStore.upsertObject(accountId, "reply", sendOpId, {
      send_operation_id: sendOpId,
      source_message_id: srcMsgId,
      status: "waiting",
    });
    seedStore.upsertObject(accountId, "task", taskId, {
      task_id: taskId,
      title: `prompt for ${runId}`,
      status: "queued",
      source_message_id: srcMsgId,
      run_id: runId,
      available_actions: ["stop"],
      created_at: new Date().toISOString(),
    });
  };
  seedPending(opInterrupted, "run-interrupted");
  seedPending(opSucceeded, "run-succeeded");
  seedPending(opFailed, "run-failed");
  seedPending(opMissing, "run-gone-404");
  seedStore.upsertObject(accountId, "context", "home", {
    context_id: "home",
    phase: "busy",
  });
  seedStore.close();

  const started = await createAdapterServer({ config }).start();
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${started.port}/mobile/v1/ws`, { perMessageDeflate: false });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    const rpc = makeRpc(ws);

    const openRes = await rpc("session.open", { device_capabilities: [] });
    assert.equal(openRes.error, undefined);

    // 1. state.sync automatically reconciles all stale waiting replies before returning
    const syncRes = await rpc("state.sync", { limit: 100 });
    assert.equal(syncRes.error, undefined);
    const items = (syncRes.result as { changes: Array<{ kind: string; value: Record<string, unknown> }> }).changes;
    const byKey = new Map(
      items.map((it) => {
        const id =
          it.kind === "reply"
            ? it.value.send_operation_id
            : it.kind === "task"
              ? it.value.task_id
              : it.kind === "message"
                ? it.value.message_id
                : it.value.context_id;
        return [`${it.kind}:${String(id)}`, it.value] as const;
      }),
    );

    // Interrupted -> stopped, NO assistant message persisted (#29)
    assert.equal(byKey.get(`reply:${opInterrupted}`)?.status, "stopped");
    assert.equal(byKey.get(`reply:${opInterrupted}`)?.message_id, undefined);
    assert.equal(byKey.get("task:task-run-interrupted")?.status, "stopped");
    assert.deepEqual(byKey.get("task:task-run-interrupted")?.available_actions, []);
    assert.equal(byKey.has("message:msg-a-run-interrupted"), false);

    // Succeeded -> completed WITH assistant message
    assert.equal(byKey.get(`reply:${opSucceeded}`)?.status, "completed");
    assert.equal(byKey.get(`reply:${opSucceeded}`)?.message_id, "msg-a-run-succeeded");
    assert.equal(byKey.get("task:task-run-succeeded")?.status, "succeeded");
    assert.equal(byKey.get("message:msg-a-run-succeeded")?.text, "Recovered final answer");

    // Failed -> failed
    assert.equal(byKey.get(`reply:${opFailed}`)?.status, "failed");
    assert.equal(byKey.get("task:task-run-failed")?.status, "failed");

    // 404 -> failed
    assert.equal(byKey.get(`reply:${opMissing}`)?.status, "failed");
    assert.equal(byKey.get("task:task-run-gone-404")?.status, "failed");

    // Context returned to ready
    assert.equal(byKey.get("context:home")?.phase, "ready");

    // 2. reply.get and request.get reflect reconciled terminal statuses
    const rInt = await rpc("reply.get", { send_operation_id: opInterrupted });
    assert.equal(rInt.error, undefined);
    assert.equal((rInt.result as { status: string }).status, "stopped");

    const reqFail = await rpc("request.get", { send_operation_id: opFailed });
    assert.equal(reqFail.error, undefined);
    assert.equal((reqFail.result as { status: string }).status, "failed");

    ws.close();
  } finally {
    await started.close();
    await new Promise<void>((resolve) => mockHyperbot.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
