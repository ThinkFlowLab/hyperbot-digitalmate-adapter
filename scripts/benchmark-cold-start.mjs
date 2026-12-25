#!/usr/bin/env node
/**
 * Measures adapter cold-start latency:
 *   process spawn -> /health/ingress -> WS connect -> session.open -> first complete state.sync.
 * Target (Issue #9): P50 <= 6000 ms.
 */
import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";

const ITERATIONS = Number(process.env.BENCH_ITERATIONS ?? 10);

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on("error", reject);
  });
}

async function waitForHealth(url) {
  while (true) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

function rpc(ws, id, method, params) {
  return new Promise((resolve, reject) => {
    const onMsg = (raw) => {
      const frame = JSON.parse(raw.toString("utf8"));
      if (frame.type === "response" && frame.id === id) {
        ws.off("message", onMsg);
        resolve(frame);
      }
    };
    ws.on("message", onMsg);
    ws.send(JSON.stringify({ type: "request", id, method, params }));
  });
}

const mockHyperbot = http.createServer((req, res) => {
  res.writeHead(req.url === "/v1/health/ready" ? 200 : 404).end(JSON.stringify({ status: "ready" }));
});
await new Promise((r) => mockHyperbot.listen(0, "127.0.0.1", () => r()));
const hbPort = mockHyperbot.address().port;

const coldSamplesMs = [];
const wsToSyncSamplesMs = [];

for (let i = 0; i < ITERATIONS; i++) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `dm-bench-${i}-`));
  const port = await findFreePort();
  const t0 = performance.now();
  const proc = spawn(process.execPath, [path.resolve("dist/src/index.js")], {
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(port),
      DIGITALMATE_WORKSPACE: tmpDir,
      API_BASE: "http://127.0.0.1:4000/v1",
      API_KEY: "sk-bench",
      HYPERBOT_API_URL: `http://127.0.0.1:${hbPort}`,
    },
    stdio: "ignore",
  });

  await waitForHealth(`http://127.0.0.1:${port}/health/ready`);
  const tWs = performance.now();
  const ws = new WebSocket(`ws://127.0.0.1:${port}/digitalmate/ws`, { perMessageDeflate: false });
  await new Promise((r) => ws.once("open", () => r()));
  await rpc(ws, "1", "session.open", { device_capabilities: [] });
  await rpc(ws, "2", "state.sync", { limit: 100 });
  const tDone = performance.now();

  coldSamplesMs.push(tDone - t0);
  wsToSyncSamplesMs.push(tDone - tWs);

  ws.close();
  await new Promise((resolve) => {
    proc.once("exit", () => resolve());
    proc.kill("SIGTERM");
  });
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

mockHyperbot.closeAllConnections();
await new Promise((r) => mockHyperbot.close(() => r()));

function stats(arr) {
  const sorted = [...arr].sort((a, b) => a - b);
  const p = (q) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))];
  return {
    min: Number(sorted[0].toFixed(1)),
    p50: Number(p(0.5).toFixed(1)),
    p95: Number(p(0.95).toFixed(1)),
    max: Number(sorted[sorted.length - 1].toFixed(1)),
  };
}

const report = {
  iterations: ITERATIONS,
  processSpawnToFirstStateSyncMs: stats(coldSamplesMs),
  firstWsFrameToFirstStateSyncMs: stats(wsToSyncSamplesMs),
  targetP50Ms: 6000,
  pass: stats(coldSamplesMs).p50 <= 6000,
};

console.log(JSON.stringify(report, null, 2));
if (!report.pass) process.exit(1);
