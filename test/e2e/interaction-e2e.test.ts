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

test("[E2E] Hyperbot run raises ActionRequest -> state.changed -> state.sync -> interaction.answer -> /v1/actions/:id/resolve -> reply.terminal", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dm-e2e-int-"));
  let sseRes: http.ServerResponse | null = null;
  let runState = "running";
  let actionResolved = false;

  const pendingAction = {
    id: "act-e2e-1",
    runId: "run-e2e-1",
    kind: "clarification",
    status: "pending",
    question: "Pick deployment region",
    options: [
      { id: "cn-east", label: "CN East" },
      { id: "ap-south", label: "AP South" },
    ],
  };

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
      res.writeHead(201).end(JSON.stringify({ id: "conv-e2e", botId: "default" }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/conversations/conv-e2e/messages") {
      res.writeHead(201).end(
        JSON.stringify({
          message: { id: "u-e2e-1", conversationId: "conv-e2e", text: body.input },
          runs: [{ id: "run-e2e-1", conversationId: "conv-e2e", state: "running", attempt: 1 }],
        }),
      );
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/actions/inbox") {
      res.writeHead(200).end(JSON.stringify({ items: actionResolved ? [] : [pendingAction], eventCursor: 1 }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/runs/run-e2e-1") {
      res.writeHead(200).end(JSON.stringify({ id: "run-e2e-1", state: runState, attempt: 1, output: runState === "completed" ? "Deployed to CN East!" : undefined }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/runs/run-e2e-1/events") {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write(": connected\n\n");
      sseRes = res;
      // Emit waiting_user so adapter fetches inbox and projects interaction card
      runState = "waiting_user";
      res.write(
        `id: 1\ndata: ${JSON.stringify({ id: 1, runId: "run-e2e-1", type: "run.state_changed", state: "waiting_user", attempt: 1 })}\n\n`,
      );
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/actions/act-e2e-1/resolve") {
      assert.equal(body.decision, "answer");
      assert.equal(body.text, "CN East");
      actionResolved = true;
      res.writeHead(200).end(JSON.stringify({ ...pendingAction, status: "answered" }));
      // Resume run and finish!
      runState = "completed";
      if (sseRes && !sseRes.writableEnded) {
        sseRes.write(
          `id: 2\ndata: ${JSON.stringify({ id: 2, runId: "run-e2e-1", type: "run.output_changed", change: { revision: 1, delta: "Deployed to CN East!" } })}\n\n`,
        );
        sseRes.write(
          `id: 3\ndata: ${JSON.stringify({ id: 3, runId: "run-e2e-1", type: "run.state_changed", state: "completed", attempt: 1 })}\n\n`,
        );
        sseRes.end();
      }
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

    let seq = 0;
    const events: Array<Record<string, unknown>> = [];
    const pending = new Map<string, (f: Record<string, unknown>) => void>();
    const waiters: Array<{ fn: (f: Record<string, unknown>) => boolean; resolve: (f: Record<string, unknown>) => void }> = [];

    ws.on("message", (raw) => {
      const f = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      if (f.type === "response" && typeof f.id === "string") {
        pending.get(f.id)?.(f);
        pending.delete(f.id);
      } else if (f.type === "event") {
        events.push(f);
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i]!.fn(f)) {
            waiters[i]!.resolve(f);
            waiters.splice(i, 1);
          }
        }
      }
    });

    const rpc = (method: string, params: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const id = `e-${++seq}`;
        const t = setTimeout(() => reject(new Error(`timeout ${method}`)), 4000);
        pending.set(id, (f) => {
          clearTimeout(t);
          resolve(f);
        });
        ws.send(JSON.stringify({ type: "request", id, method, params }));
      });

    const waitEvent = (fn: (f: Record<string, unknown>) => boolean) => {
      const hit = events.find(fn);
      if (hit) return Promise.resolve(hit);
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("timeout waiting for event")), 4000);
        waiters.push({
          fn,
          resolve: (f) => {
            clearTimeout(t);
            resolve(f);
          },
        });
      });
    };

    await rpc("session.open", { device_capabilities: [] });
    const sendOp = crypto.randomUUID();
    await rpc("message.send", { operation_id: sendOp, text: "Deploy service" });

    // Poll state.sync until the interaction card appears
    let cardChange: { revision: number; value: { interaction_id: string; kind: string } } | undefined;
    for (let attempt = 0; attempt < 20 && !cardChange; attempt++) {
      const sync = await rpc("state.sync", {});
      const changes = (sync.result as { changes: Array<{ kind: string; revision: number; value?: Record<string, unknown> }> }).changes;
      const found = changes.find((c) => c.kind === "interaction" && c.value?.interaction_id === "act-e2e-1");
      if (found) {
        cardChange = found as unknown as { revision: number; value: { interaction_id: string; kind: string } };
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(cardChange, "Expected interaction card in state.sync");
    assert.equal(cardChange.value.kind, "choice");

    // Answer the choice card
    const ansRes = await rpc("interaction.answer", {
      operation_id: crypto.randomUUID(),
      interaction_id: "act-e2e-1",
      expected_revision: cardChange.revision,
      answer: { kind: "choice", option_ids: ["cn-east"] },
    });
    assert.equal((ansRes.result as Record<string, unknown>).status, "accepted");

    // Wait for reply.terminal (completed)
    const term = await waitEvent(
      (f) => f.event === "reply.terminal" && (f.data as Record<string, unknown>).send_operation_id === sendOp,
    );
    assert.equal((term.data as Record<string, unknown>).outcome_kind, "completed");

    const list = await rpc("message.list", {});
    const msgs = (list.result as { messages: Array<{ text: string }> }).messages;
    assert.ok(msgs.some((m) => m.text === "Deployed to CN East!"));

    ws.close();
  } finally {
    await running.close();
    mockHyperbot.closeAllConnections();
    await new Promise<void>((resolve) => mockHyperbot.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
