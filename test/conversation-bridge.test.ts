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

interface WsCollector {
  frames: Array<Record<string, unknown>>;
  rpc: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
  waitForEvent: (
    eventName: string,
    predicate?: (data: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown>>;
}

function createWsCollector(ws: WebSocket): WsCollector {
  const frames: Array<Record<string, unknown>> = [];
  const pendingRpc = new Map<string, (frame: Record<string, unknown>) => void>();
  const eventWaiters: Array<{
    eventName: string;
    predicate?: (data: Record<string, unknown>) => boolean;
    resolve: (frame: Record<string, unknown>) => void;
  }> = [];

  ws.on("message", (raw) => {
    const frame = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
    frames.push(frame);
    if (frame.type === "response" && typeof frame.id === "string") {
      const cb = pendingRpc.get(frame.id);
      if (cb) {
        pendingRpc.delete(frame.id);
        cb(frame);
      }
    } else if (frame.type === "event" && typeof frame.event === "string") {
      const data = (frame.data ?? {}) as Record<string, unknown>;
      for (let i = eventWaiters.length - 1; i >= 0; i--) {
        const w = eventWaiters[i]!;
        if (w.eventName === frame.event && (!w.predicate || w.predicate(data))) {
          eventWaiters.splice(i, 1);
          w.resolve(frame);
        }
      }
    }
  });

  let reqSeq = 0;
  return {
    frames,
    rpc(method, params) {
      const id = `req-${++reqSeq}`;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingRpc.delete(id);
          reject(new Error(`RPC timeout for ${method}`));
        }, 4000);
        pendingRpc.set(id, (frame) => {
          clearTimeout(timer);
          resolve(frame);
        });
        ws.send(JSON.stringify({ type: "request", id, method, params }));
      });
    },
    waitForEvent(eventName, predicate, timeoutMs = 4000) {
      const existing = frames.find(
        (f) =>
          f.type === "event" &&
          f.event === eventName &&
          (!predicate || predicate((f.data ?? {}) as Record<string, unknown>)),
      );
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timeout waiting for event ${eventName}`)), timeoutMs);
        eventWaiters.push({
          eventName,
          predicate,
          resolve: (frame) => {
            clearTimeout(timer);
            resolve(frame);
          },
        });
      });
    },
  };
}

test("End-to-end HM-C1 messaging, Last-Event-ID SSE resume, message.delta full drafts, reply.terminal, and idempotency", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dm-bridge-e2e-"));
  let dispatchCount = 0;
  let sseConnections = 0;
  let lastEventIdSeen: string | undefined;
  let runState = "running";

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
      res.writeHead(201, { "content-type": "application/json" }).end(
        JSON.stringify({ id: "conv-1", botId: body.botId ?? "default" }),
      );
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/conversations/conv-1/messages") {
      dispatchCount++;
      res.writeHead(201, { "content-type": "application/json" }).end(
        JSON.stringify({
          message: { id: "hb-msg-1", conversationId: "conv-1", text: body.input, createdAt: "2026-12-25T10:00:00Z" },
          runs: [{ id: "run-1", conversationId: "conv-1", state: "running", attempt: 1 }],
        }),
      );
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/runs/run-1") {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ id: "run-1", state: runState, attempt: 1, output: "Hello, HarmonyOS!" }),
      );
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/runs/run-1/events") {
      sseConnections++;
      const lastId = req.headers["last-event-id"] as string | undefined;
      if (lastId) lastEventIdSeen = lastId;

      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
      });
      res.write(": connected\n\n");

      if (!lastId) {
        // First SSE connection: emit 2 deltas, then abruptly close to simulate Hyperbot 25s SSE window!
        res.write(
          `id: 1\ndata: ${JSON.stringify({ id: 1, runId: "run-1", type: "run.output_changed", change: { revision: 1, delta: "Hel" } })}\n\n`,
        );
        res.write(
          `id: 2\ndata: ${JSON.stringify({ id: 2, runId: "run-1", type: "run.output_changed", change: { revision: 2, delta: "Hello, " } })}\n\n`,
        );
        // Note: event 2 had replace=false -> wait, let's test replace: true on event 2!
        res.end();
        return;
      }

      // Second SSE connection with Last-Event-ID: 2 -> emit event 3 and terminal completed
      res.write(
        `id: 3\ndata: ${JSON.stringify({ id: 3, runId: "run-1", type: "run.output_changed", change: { revision: 3, delta: "Hello, HarmonyOS!", replace: true } })}\n\n`,
      );
      runState = "completed";
      res.write(
        `id: 4\ndata: ${JSON.stringify({ id: 4, runId: "run-1", type: "run.state_changed", state: "completed", attempt: 1 })}\n\n`,
      );
      res.end();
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
    const ws = new WebSocket(`ws://127.0.0.1:${running.port}/digitalmate/ws`, { perMessageDeflate: false });
    await new Promise<void>((r) => ws.once("open", () => r()));
    const client = createWsCollector(ws);

    const openRes = await client.rpc("session.open", { device_capabilities: [] });
    assert.ok(((openRes.result as Record<string, unknown>).features as string[]).includes("reply_terminal"));

    const sendOpId = crypto.randomUUID();
    const sendRes = await client.rpc("message.send", {
      operation_id: sendOpId,
      text: "Say hi to HarmonyOS",
    });
    const receipt = sendRes.result as Record<string, unknown>;
    assert.equal(receipt.status, "accepted");
    assert.deepEqual(receipt.effect, { kind: "message", message_id: "hb-msg-1" });

    // Idempotent replay with same operation_id + params returns original receipt without second Hyperbot dispatch
    const replayRes = await client.rpc("message.send", {
      operation_id: sendOpId,
      text: "Say hi to HarmonyOS",
    });
    assert.deepEqual(replayRes.result, receipt);
    assert.equal(dispatchCount, 1);

    // Mutated params with same operation_id -> CONFLICT
    const conflictRes = await client.rpc("message.send", {
      operation_id: sendOpId,
      text: "Different text",
    });
    assert.equal((conflictRes.error as Record<string, unknown>).code, "CONFLICT");

    // Wait for reply.terminal after SSE reconnect with Last-Event-ID
    const terminalEv = await client.waitForEvent(
      "reply.terminal",
      (d) => d.send_operation_id === sendOpId,
    );
    assert.equal((terminalEv.data as Record<string, unknown>).outcome_kind, "completed");
    assert.equal((terminalEv.data as Record<string, unknown>).message_id, "msg-a-run-1");
    assert.equal(sseConnections, 2);
    assert.equal(lastEventIdSeen, "2");

    // Verify full-draft message.delta frames with monotonic seq 1, 2, 3
    const deltas = client.frames
      .filter((f) => f.type === "event" && f.event === "message.delta")
      .map((f) => f.data as { seq: number; text: string; message_id: string });
    assert.equal(deltas.length, 3);
    assert.deepEqual(
      deltas.map((d) => ({ seq: d.seq, text: d.text })),
      [
        { seq: 1, text: "Hel" },
        { seq: 2, text: "HelHello, " },
        { seq: 3, text: "Hello, HarmonyOS!" },
      ],
    );

    // Verify message.list, request.get, reply.get, and state.sync
    const listRes = await client.rpc("message.list", { limit: 10 });
    const listResult = listRes.result as { messages: Array<{ message_id: string; text: string; author: string }>; next_before: string | null };
    assert.equal(listResult.messages.length, 2);
    assert.equal(listResult.messages[0]?.author, "user");
    assert.equal(listResult.messages[1]?.text, "Hello, HarmonyOS!");

    const reqGet = await client.rpc("request.get", { send_operation_id: sendOpId });
    assert.equal((reqGet.result as Record<string, unknown>).status, "completed");

    const replyGet = await client.rpc("reply.get", { send_operation_id: sendOpId });
    assert.equal((replyGet.result as Record<string, unknown>).status, "completed");

    ws.close();
  } finally {
    await running.close();
    mockHyperbot.closeAllConnections();
    await new Promise<void>((resolve) => mockHyperbot.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("reply.stop, task.control (steer, stop, UNSUPPORTED), context.reset, history.clear, and task.clear", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dm-bridge-ctrl-"));
  let cancelCalls = 0;
  let steerCalls = 0;
  let sseRes: http.ServerResponse | null = null;
  let runState = "running";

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
      res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ id: "conv-2", botId: "default" }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/conversations/conv-2/messages") {
      res.writeHead(201, { "content-type": "application/json" }).end(
        JSON.stringify({
          message: { id: "u-msg-2", conversationId: "conv-2", text: body.input },
          runs: [{ id: "run-2", conversationId: "conv-2", state: "running", attempt: 1 }],
        }),
      );
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/runs/run-2") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "run-2", state: runState, attempt: 1 }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/runs/run-2/events") {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write(": connected\n\n");
      if (runState === "cancelled") {
        res.write(
          `id: 9\ndata: ${JSON.stringify({ id: 9, runId: "run-2", type: "run.state_changed", state: "cancelled", attempt: 1 })}\n\n`,
        );
        res.end();
        return;
      }
      sseRes = res;
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/runs/run-2/steering") {
      steerCalls++;
      res.writeHead(202, { "content-type": "application/json" }).end(JSON.stringify({ status: "accepted" }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/runs/run-2/cancel") {
      cancelCalls++;
      runState = "cancelled";
      if (sseRes && !sseRes.writableEnded) {
        sseRes.write(
          `id: 9\ndata: ${JSON.stringify({ id: 9, runId: "run-2", type: "run.state_changed", state: "cancelled", attempt: 1 })}\n\n`,
        );
        sseRes.end();
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "run-2", state: "cancelled", attempt: 1 }));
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
    const ws = new WebSocket(`ws://127.0.0.1:${running.port}/digitalmate/ws`, { perMessageDeflate: false });
    await new Promise<void>((r) => ws.once("open", () => r()));
    const client = createWsCollector(ws);

    await client.rpc("session.open", { device_capabilities: [] });

    const sendOpId = crypto.randomUUID();
    await client.rpc("message.send", { operation_id: sendOpId, text: "Long running task" });

    // task.control steer -> accepted
    const steerRes = await client.rpc("task.control", {
      operation_id: crypto.randomUUID(),
      task_id: "task-run-2",
      action: "steer",
      run_id: "run-2",
      text: "Focus on summary",
    });
    assert.equal((steerRes.result as Record<string, unknown>).status, "accepted");
    assert.equal(((steerRes.result as Record<string, unknown>).progress as {phase:string}).phase, "pending_apply");
    assert.equal(steerCalls, 1);

    // task.control unsupported action -> UNSUPPORTED
    const unsupportedRes = await client.rpc("task.control", {
      operation_id: crypto.randomUUID(),
      task_id: "task-run-2",
      action: "preempt",
      run_id: "run-2",
      text: "preempt me",
    });
    assert.equal((unsupportedRes.error as Record<string, unknown>).code, "UNSUPPORTED");

    // reply.stop cancels the run and emits reply.terminal (cancelled)
    const stopRes = await client.rpc("reply.stop", {
      operation_id: crypto.randomUUID(),
      send_operation_id: sendOpId,
    });
    assert.equal((stopRes.result as Record<string, unknown>).status, "accepted");
    assert.equal(cancelCalls, 1);

    const terminalEv = await client.waitForEvent("reply.terminal", (d) => d.send_operation_id === sendOpId);
    assert.equal((terminalEv.data as Record<string, unknown>).outcome_kind, "cancelled");

    // An invisible target rejects the entire batch. A valid retry still finds the terminal task.
    const invalid = await client.rpc("task.clear", {
      operation_id: crypto.randomUUID(),
      task_ids: ["task-run-2", "task-missing"],
    });
    assert.equal((invalid.error as Record<string, unknown>).code, "NOT_FOUND");
    const clearTasksRes = await client.rpc("task.clear", {
      operation_id: crypto.randomUUID(),
      task_ids: ["task-run-2"],
    });
    const clearEffect = (clearTasksRes.result as { effect: { cleared_ids: string[]; skipped_ids: string[] } }).effect;
    assert.deepEqual(clearEffect.cleared_ids, ["task-run-2"]);
    assert.deepEqual(clearEffect.skipped_ids, []);

    // context.reset rejects stale generation and succeeds with current generation (1 -> 2)
    const staleReset = await client.rpc("context.reset", {
      operation_id: crypto.randomUUID(),
      expected_generation: 99,
    });
    assert.equal((staleReset.error as Record<string, unknown>).code, "STALE_TARGET");

    const okReset = await client.rpc("context.reset", {
      operation_id: crypto.randomUUID(),
      expected_generation: 1,
    });
    assert.deepEqual((okReset.result as Record<string, unknown>).effect, { kind: "context", generation: 2 });

    // history.clear clears up through u-msg-2 at generation 2 -> 3
    const clearHist = await client.rpc("history.clear", {
      operation_id: crypto.randomUUID(),
      through: "u-msg-2",
      expected_generation: 2,
    });
    assert.deepEqual((clearHist.result as Record<string, unknown>).effect, {
      kind: "history",
      through: "u-msg-2",
      generation: 3,
    });

    const listAfterClear = await client.rpc("message.list", {});
    assert.equal(((listAfterClear.result as { messages: unknown[] }).messages).length, 0);

    ws.close();
  } finally {
    await running.close();
    mockHyperbot.closeAllConnections();
    await new Promise<void>((resolve) => mockHyperbot.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Real Hyperbot SSE: delta: null preview-clear + state 'succeeded' and 'interrupted' finalize cleanly without blanking text (#26)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dm-bridge-succeeded-"));
  let runCounter = 0;

  const mockHyperbot = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    let raw = "";
    for await (const chunk of req) raw += chunk.toString("utf8");
    const body = raw ? JSON.parse(raw) : {};

    if (req.method === "GET" && url.pathname === "/health/ready") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ status: "ready" }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/conversations") {
      res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ id: "conv-s1", botId: body.botId }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/conversations/conv-s1/messages") {
      runCounter++;
      const runId = `run-s-${runCounter}`;
      res.writeHead(201, { "content-type": "application/json" }).end(
        JSON.stringify({
          message: { id: `u-msg-${runCounter}`, conversationId: "conv-s1", text: body.input },
          runs: [{ id: runId, conversationId: "conv-s1", state: "queued", attempt: 0 }],
        }),
      );
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/runs/run-s-1") {
      res.writeHead(200).end(JSON.stringify({ id: "run-s-1", state: "succeeded", output: "17 × 23 = 391." }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/runs/run-s-1/events") {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write(": connected\n\n");
      res.write(`id: 1\ndata: ${JSON.stringify({ id: 1, runId: "run-s-1", type: "run.state_changed", state: "queued" })}\n\n`);
      res.write(`id: 2\ndata: ${JSON.stringify({ id: 2, runId: "run-s-1", type: "run.state_changed", state: "running" })}\n\n`);
      res.write(`id: 3\ndata: ${JSON.stringify({ id: 3, runId: "run-s-1", type: "run.output_changed", change: { revision: 1, delta: "17" } })}\n\n`);
      res.write(`id: 4\ndata: ${JSON.stringify({ id: 4, runId: "run-s-1", type: "run.output_changed", change: { revision: 2, delta: " × 23 = 391." } })}\n\n`);
      res.write(`id: 5\ndata: ${JSON.stringify({ id: 5, runId: "run-s-1", type: "run.output_changed", change: { revision: 3, delta: null } })}\n\n`);
      res.write(`id: 6\ndata: ${JSON.stringify({ id: 6, runId: "run-s-1", type: "run.state_changed", state: "succeeded" })}\n\n`);
      res.end();
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/runs/run-s-2/events") {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write(": connected\n\n");
      res.write(`id: 1\ndata: ${JSON.stringify({ id: 1, runId: "run-s-2", type: "run.state_changed", state: "running" })}\n\n`);
      res.write(`id: 2\ndata: ${JSON.stringify({ id: 2, runId: "run-s-2", type: "run.output_changed", change: { revision: 1, delta: "Partial..." } })}\n\n`);
      res.write(`id: 3\ndata: ${JSON.stringify({ id: 3, runId: "run-s-2", type: "run.state_changed", state: "interrupted" })}\n\n`);
      res.end();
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
    HYPERBOT_API_URL: `http://127.0.0.1:${hbPort}`,
    API_BASE: "https://example.invalid/v1",
    API_KEY: "test-key",
    HYPERBOT_MODEL: "test-model",
  });

  const adapter = createAdapterServer({ config });
  const running = await adapter.start();
  const { port } = running;
  try {

  const ws = new WebSocket(`ws://127.0.0.1:${port}/mobile/v1/ws`);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  const col = createWsCollector(ws);

  await col.rpc("session.open", { device_capabilities: [] });

  // 1. Test delta: null + state: "succeeded"
  const op1 = crypto.randomUUID();
  const term1P = col.waitForEvent("reply.terminal", (d) => d.send_operation_id === op1);
  await col.rpc("message.send", { operation_id: op1, text: "What is 17 * 23?" });
  const term1Frame = await term1P;
  const term1 = term1Frame.data as { send_operation_id: string; outcome_kind: string; message_id: string };
  assert.equal(term1.outcome_kind, "completed");

  const deltas1 = col.frames
    .filter((f) => f.type === "event" && f.event === "message.delta" && (f.data as Record<string, unknown>).send_operation_id === op1)
    .map((f) => (f.data as { text: string }).text);
  assert.deepEqual(deltas1, ["17", "17 × 23 = 391."]);

  const reply1Res = await col.rpc("reply.get", { send_operation_id: op1 });
  const reply1 = reply1Res.result as { status: string; message_id: string };
  assert.equal(reply1.status, "completed");

  const list1Res = await col.rpc("message.list", {});
  const list1 = list1Res.result as { messages: Array<{ message_id: string; text: string }> };
  const assistant1 = list1.messages.find((m) => m.message_id === reply1.message_id);
  assert.ok(assistant1);
  assert.equal(assistant1.text, "17 × 23 = 391.");

  // 2. Test state: "interrupted" maps to cancelled/stopped
  const op2 = crypto.randomUUID();
  const term2P = col.waitForEvent("reply.terminal", (d) => d.send_operation_id === op2);
  await col.rpc("message.send", { operation_id: op2, text: "Interrupt me" });
  const term2Frame = await term2P;
  const term2 = term2Frame.data as { send_operation_id: string; outcome_kind: string };
  assert.equal(term2.outcome_kind, "cancelled");

  const reply2Res = await col.rpc("reply.get", { send_operation_id: op2 });
  const reply2 = reply2Res.result as { status: string };
  assert.equal(reply2.status, "stopped");

  ws.close();
  } finally {
    await running.close();
    mockHyperbot.closeAllConnections();
    await new Promise<void>((resolve) => mockHyperbot.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("reply.stop and failed runs after partial stream do not persist assistant message projection (#29)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hb-dm-stop-no-dup-"));
  let runCounter = 0;
  let stopSseRes: http.ServerResponse | undefined;
  let stopRunState = "running";

  const mockHyperbot = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    let raw = "";
    for await (const chunk of req) raw += chunk.toString("utf8");
    const body = raw ? JSON.parse(raw) : {};

    if (req.method === "GET" && url.pathname === "/health/ready") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ status: "ready" }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/bots") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([{ id: "bot-1", name: "Hyperbot" }]));
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/conversations") {
      res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ id: "conv-dup", botId: body.botId }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/conversations/conv-dup/messages") {
      runCounter++;
      const runId = `run-dup-${runCounter}`;
      res.writeHead(201, { "content-type": "application/json" }).end(
        JSON.stringify({
          message: { id: `u-dup-${runCounter}`, conversationId: "conv-dup", text: body.input },
          runs: [{ id: runId, conversationId: "conv-dup", state: "queued", attempt: 1 }],
        }),
      );
      return;
    }
    // Run 1: streams partial text, waits for reply.stop, emits cancelled (and a late duplicate cancelled)
    if (req.method === "GET" && url.pathname === "/v1/runs/run-dup-1/events") {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write(": connected\n\n");
      res.write(`id: 1\ndata: ${JSON.stringify({ id: 1, runId: "run-dup-1", type: "run.state_changed", state: "running", attempt: 1 })}\n\n`);
      res.write(`id: 2\ndata: ${JSON.stringify({ id: 2, runId: "run-dup-1", type: "run.output_changed", change: { revision: 1, delta: "The Silk Road was not a single road " } })}\n\n`);
      res.write(`id: 3\ndata: ${JSON.stringify({ id: 3, runId: "run-dup-1", type: "run.output_changed", change: { revision: 2, delta: "but a sprawling network of trade routes..." } })}\n\n`);
      if (stopRunState === "cancelled") {
        res.write(`id: 4\ndata: ${JSON.stringify({ id: 4, runId: "run-dup-1", type: "run.state_changed", state: "cancelled", attempt: 1 })}\n\n`);
        res.end();
      } else {
        stopSseRes = res;
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/runs/run-dup-1/cancel") {
      stopRunState = "cancelled";
      if (stopSseRes && !stopSseRes.writableEnded) {
        stopSseRes.write(`id: 4\ndata: ${JSON.stringify({ id: 4, runId: "run-dup-1", type: "run.state_changed", state: "cancelled", attempt: 1 })}\n\n`);
        // Simulate a late duplicate terminal event / trailing delta on the wire
        stopSseRes.write(`id: 5\ndata: ${JSON.stringify({ id: 5, runId: "run-dup-1", type: "run.state_changed", state: "cancelled", attempt: 1 })}\n\n`);
        stopSseRes.end();
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "run-dup-1", state: "cancelled", attempt: 1 }));
      return;
    }
    // Run 2: streams partial text then fails mid-stream
    if (req.method === "GET" && url.pathname === "/v1/runs/run-dup-2/events") {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write(": connected\n\n");
      res.write(`id: 1\ndata: ${JSON.stringify({ id: 1, runId: "run-dup-2", type: "run.state_changed", state: "running", attempt: 1 })}\n\n`);
      res.write(`id: 2\ndata: ${JSON.stringify({ id: 2, runId: "run-dup-2", type: "run.output_changed", change: { revision: 1, delta: "Partial answer before crash..." } })}\n\n`);
      res.write(`id: 3\ndata: ${JSON.stringify({ id: 3, runId: "run-dup-2", type: "run.state_changed", state: "failed", error: "upstream timeout", attempt: 1 })}\n\n`);
      res.end();
      return;
    }
    // Run 3: normal completed turn
    if (req.method === "GET" && url.pathname === "/v1/runs/run-dup-3") {
      res.writeHead(200).end(JSON.stringify({ id: "run-dup-3", state: "succeeded", output: "19 × 24 = 456." }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/runs/run-dup-3/events") {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write(": connected\n\n");
      res.write(`id: 1\ndata: ${JSON.stringify({ id: 1, runId: "run-dup-3", type: "run.state_changed", state: "running", attempt: 1 })}\n\n`);
      res.write(`id: 2\ndata: ${JSON.stringify({ id: 2, runId: "run-dup-3", type: "run.output_changed", change: { revision: 1, delta: "19 × 24 = 456." } })}\n\n`);
      res.write(`id: 3\ndata: ${JSON.stringify({ id: 3, runId: "run-dup-3", type: "run.state_changed", state: "succeeded", attempt: 1 })}\n\n`);
      res.end();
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
    HYPERBOT_API_URL: `http://127.0.0.1:${hbPort}`,
    API_BASE: "https://example.invalid/v1",
    API_KEY: "test-key",
    HYPERBOT_MODEL: "test-model",
  });

  const adapter = createAdapterServer({ config });
  const running = await adapter.start();
  const { port } = running;

  try {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/mobile/v1/ws`);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    const col = createWsCollector(ws);
    await col.rpc("session.open", { device_capabilities: [] });

    // 1. Mid-stream reply.stop after partial deltas
    const opStop = crypto.randomUUID();
    const delta2P = col.waitForEvent("message.delta", (d) => d.send_operation_id === opStop && d.seq === 2);
    const sendStopRes = await col.rpc("message.send", { operation_id: opStop, text: "Write a history of the Silk Road" });
    const userStopMsgId = (sendStopRes.result as { effect: { message_id: string } }).effect.message_id;
    await delta2P;

    const termStopP = col.waitForEvent("reply.terminal", (d) => d.send_operation_id === opStop);
    const stopReceipt = await col.rpc("reply.stop", {
      operation_id: crypto.randomUUID(),
      send_operation_id: opStop,
    });
    assert.equal((stopReceipt.result as { status: string }).status, "accepted");

    const termStop = (await termStopP).data as Record<string, unknown>;
    assert.equal(termStop.outcome_kind, "cancelled");
    assert.equal("message_id" in termStop, false, "cancelled reply.terminal must not include message_id");

    const replyStop = (await col.rpc("reply.get", { send_operation_id: opStop })).result as Record<string, unknown>;
    assert.equal(replyStop.status, "stopped");
    assert.equal("message_id" in replyStop, false, "stopped reply projection must not include message_id");

    const listAfterStop = (await col.rpc("message.list", {})).result as {
      messages: Array<{ message_id: string; author: string; reply_to?: string }>;
    };
    assert.equal(
      listAfterStop.messages.filter((m) => m.author === "beebou" && m.reply_to === userStopMsgId).length,
      0,
      "cancelled run must not persist an assistant message projection",
    );

    const syncAfterStop = (await col.rpc("state.sync", {})).result as {
      changes: Array<{ kind: string; value: Record<string, unknown> }>;
    };
    const syncedStopMsgs = syncAfterStop.changes.filter(
      (c) => c.kind === "message" && c.value.author === "beebou" && c.value.reply_to === userStopMsgId,
    );
    assert.equal(syncedStopMsgs.length, 0, "state.sync must not contain an assistant message for cancelled run");
    const syncedStopReply = syncAfterStop.changes.find(
      (c) => c.kind === "reply" && c.value.send_operation_id === opStop,
    );
    assert.ok(syncedStopReply);
    assert.equal(syncedStopReply.value.status, "stopped");
    assert.equal("message_id" in syncedStopReply.value, false);

    // Ensure only one reply.terminal was emitted for opStop despite duplicate SSE cancelled event
    const stopTerminals = col.frames.filter(
      (f) => f.type === "event" && f.event === "reply.terminal" && (f.data as Record<string, unknown>).send_operation_id === opStop,
    );
    assert.equal(stopTerminals.length, 1);

    // 2. Failed run after partial deltas
    const opFail = crypto.randomUUID();
    const termFailP = col.waitForEvent("reply.terminal", (d) => d.send_operation_id === opFail);
    const sendFailRes = await col.rpc("message.send", { operation_id: opFail, text: "Trigger failure" });
    const userFailMsgId = (sendFailRes.result as { effect: { message_id: string } }).effect.message_id;

    const termFail = (await termFailP).data as Record<string, unknown>;
    assert.equal(termFail.outcome_kind, "failed");
    assert.equal("message_id" in termFail, false, "failed reply.terminal must not include message_id");

    const replyFail = (await col.rpc("reply.get", { send_operation_id: opFail })).result as Record<string, unknown>;
    assert.equal(replyFail.status, "failed");
    assert.ok(replyFail.failure);
    assert.equal("message_id" in replyFail, false, "failed reply projection must not include message_id");

    const listAfterFail = (await col.rpc("message.list", {})).result as {
      messages: Array<{ message_id: string; author: string; reply_to?: string }>;
    };
    assert.equal(
      listAfterFail.messages.filter((m) => m.author === "beebou" && m.reply_to === userFailMsgId).length,
      0,
      "failed run must not persist an assistant message projection",
    );

    // 3. Normal completed run still persists assistant message projection and sets message_id
    const opOk = crypto.randomUUID();
    const termOkP = col.waitForEvent("reply.terminal", (d) => d.send_operation_id === opOk);
    const sendOkRes = await col.rpc("message.send", { operation_id: opOk, text: "What is 19 * 24?" });
    const userOkMsgId = (sendOkRes.result as { effect: { message_id: string } }).effect.message_id;

    const termOk = (await termOkP).data as Record<string, unknown>;
    assert.equal(termOk.outcome_kind, "completed");
    assert.equal(typeof termOk.message_id, "string");

    const replyOk = (await col.rpc("reply.get", { send_operation_id: opOk })).result as Record<string, unknown>;
    assert.equal(replyOk.status, "completed");
    assert.equal(replyOk.message_id, termOk.message_id);

    const listAfterOk = (await col.rpc("message.list", {})).result as {
      messages: Array<{ message_id: string; author: string; text: string; reply_to?: string }>;
    };
    const okAssistant = listAfterOk.messages.find((m) => m.message_id === replyOk.message_id);
    assert.ok(okAssistant);
    assert.equal(okAssistant.reply_to, userOkMsgId);
    assert.equal(okAssistant.text, "19 × 24 = 456.");

    ws.close();
  } finally {
    await running.close();
    mockHyperbot.closeAllConnections();
    await new Promise<void>((resolve) => mockHyperbot.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
