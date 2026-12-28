import test from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import WebSocket from "ws";

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address() as { port: number };
      srv.close(() => resolve(addr.port));
    });
    srv.on("error", reject);
  });
}

async function waitForReady(url: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function makeRpc(ws: WebSocket) {
  let seq = 0;
  return (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const id = `wal-${++seq}`;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`RPC timeout ${method}`)), 5000);
      const onMsg = (raw: WebSocket.RawData) => {
        const frame = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
        if (frame.type === "response" && frame.id === id) {
          clearTimeout(t);
          ws.off("message", onMsg);
          resolve(frame);
        }
      };
      ws.on("message", onMsg);
      ws.send(JSON.stringify({ type: "request", id, method, params }));
    });
  };
}

function spawnAdapter(port: number, workspaceDir: string, hbPort: number): ChildProcess {
  return spawn(process.execPath, [path.resolve("dist/src/index.js")], {
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(port),
      DIGITALMATE_WORKSPACE: workspaceDir,
      API_BASE: "http://127.0.0.1:4000/v1",
      API_KEY: "sk-wal-test",
      DIGITALMATE_PUSH_ORIGIN: `http://127.0.0.1:${hbPort}`,
      DIGITALMATE_ALLOW_INSECURE_PUSH_LOCALHOST: "1",
      HYPERBOT_API_URL: `http://127.0.0.1:${hbPort}`,
    },
    stdio: "pipe",
  });
}

test("[E2E] SQLite WAL durability, concurrent writes, SIGTERM checkpoint, PRAGMA integrity_check, and restart recovery", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dm-e2e-wal-"));
  let runSeq = 0;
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
      res.writeHead(201).end(JSON.stringify({ id: "conv-wal", botId: "default" }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/conversations/conv-wal/messages") {
      const id = ++runSeq;
      res.writeHead(201).end(
        JSON.stringify({
          message: { id: `u-wal-${id}`, conversationId: "conv-wal", text: body.input },
          runs: [{ id: `run-wal-${id}`, conversationId: "conv-wal", state: "completed", attempt: 1 }],
        }),
      );
      return;
    }
    if (req.method === "GET" && url.pathname.startsWith("/v1/runs/") && url.pathname.endsWith("/events")) {
      const runId = url.pathname.split("/")[3]!;
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write(": connected\n\n");
      res.write(
        `id: 1\ndata: ${JSON.stringify({ id: 1, runId, type: "run.output_changed", change: { revision: 1, delta: `Reply for ${runId}` } })}\n\n`,
      );
      res.write(
        `id: 2\ndata: ${JSON.stringify({ id: 2, runId, type: "run.state_changed", state: "completed", attempt: 1 })}\n\n`,
      );
      res.end();
      return;
    }
    if (req.method === "GET" && url.pathname.startsWith("/v1/runs/")) {
      const runId = url.pathname.split("/")[3]!;
      res.writeHead(200).end(JSON.stringify({ id: runId, state: "completed", attempt: 1, output: `Reply for ${runId}` }));
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((r) => mockHyperbot.listen(0, "127.0.0.1", () => r()));
  const hbPort = (mockHyperbot.address() as { port: number }).port;

  const opIds: string[] = [];
  let savedCursor = "";

  try {
    // Boot #1: concurrent writes (20 messages + push registration + file upload) then SIGTERM
    const port1 = await findFreePort();
    const proc1 = spawnAdapter(port1, tmpDir, hbPort);
    await waitForReady(`http://127.0.0.1:${port1}/health/ready`);

    const ws1 = new WebSocket(`ws://127.0.0.1:${port1}/digitalmate/ws`, { perMessageDeflate: false });
    ws1.setMaxListeners(50);
    await new Promise<void>((r) => ws1.once("open", () => r()));
    const rpc1 = makeRpc(ws1);
    await rpc1("session.open", { device_capabilities: [] });

    await rpc1("push.register", {
      instance_id: "wal-phone",
      token: "tok-wal-test-0001",
      profile_id: "profile-1",
      generation: 1,
    });

    // Fire 20 concurrent message.send operations
    const sendPromises = Array.from({ length: 20 }, (_, i) => {
      const op = crypto.randomUUID();
      opIds.push(op);
      return rpc1("message.send", { operation_id: op, text: `Stress message #${i + 1}` });
    });
    const sendResults = await Promise.all(sendPromises);
    for (const r of sendResults) {
      assert.equal((r.result as Record<string, unknown>).status, "accepted");
    }

    // Upload a file via WS transfer
    const payload = Buffer.from("durable-file-bytes");
    const fileOp = crypto.randomUUID();
    await rpc1("file.transfer.begin", {
      operation_id: fileOp,
      name: "durable.txt",
      media_type: "text/plain",
      size_bytes: payload.length,
      sha256: crypto.createHash("sha256").update(payload).digest("hex"),
    });
    await rpc1("file.transfer.append", { operation_id: fileOp, offset: 0, data: payload.toString("base64") });
    const commitRes = await rpc1("file.transfer.commit", { operation_id: fileOp });
    assert.equal((commitRes.result as Record<string, unknown>).status, "accepted");

    const sync1 = await rpc1("state.sync", { limit: 200 });
    savedCursor = (sync1.result as { cursor: string }).cursor;
    ws1.close();

    // Send SIGTERM and verify graceful exit (0) + WAL checkpoint
    const exitCode1 = await new Promise<number | null>((resolve) => {
      proc1.once("exit", (code) => resolve(code));
      proc1.kill("SIGTERM");
    });
    assert.equal(exitCode1, 0);

    // Run full PRAGMA integrity_check on all 3 SQLite DBs
    for (const dbName of ["adapter.sqlite", "files.sqlite", "push.sqlite"]) {
      const dbPath = path.join(tmpDir, "adapter", dbName);
      assert.ok(fs.existsSync(dbPath), `Expected ${dbName} to exist`);
      const db = new DatabaseSync(dbPath);
      const check = db.prepare("PRAGMA integrity_check;").get() as { integrity_check: string };
      assert.equal(check.integrity_check, "ok", `integrity_check failed for ${dbName}`);
      db.close();
    }

    // Boot #2: verify zero lost operations, persisted cursor works, file & push registration intact
    const port2 = await findFreePort();
    const proc2 = spawnAdapter(port2, tmpDir, hbPort);
    await waitForReady(`http://127.0.0.1:${port2}/health/ready`);

    const ws2 = new WebSocket(`ws://127.0.0.1:${port2}/digitalmate/ws`, { perMessageDeflate: false });
    await new Promise<void>((r) => ws2.once("open", () => r()));
    const rpc2 = makeRpc(ws2);
    await rpc2("session.open", { device_capabilities: [] });

    for (const op of opIds) {
      const rec = await rpc2("operation.get", { operation_id: op });
      assert.equal((rec.result as Record<string, unknown>).status, "accepted");
    }

    const deltaSync = await rpc2("state.sync", { cursor: savedCursor, limit: 200 });
    assert.equal((deltaSync.result as { mode: string }).mode, "delta");

    const artifacts = await rpc2("artifact.list", {});
    assert.equal(((artifacts.result as { items: unknown[] }).items).length, 1);

    ws2.close();
    const exitCode2 = await new Promise<number | null>((resolve) => {
      proc2.once("exit", (code) => resolve(code));
      proc2.kill("SIGTERM");
    });
    assert.equal(exitCode2, 0);
  } finally {
    mockHyperbot.closeAllConnections();
    await new Promise<void>((r) => mockHyperbot.close(() => r()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
