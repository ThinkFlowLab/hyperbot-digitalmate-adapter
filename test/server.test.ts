import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { loadConfig } from "../src/config.js";
import { createAdapterServer } from "../src/server.js";

function encodeSecret(obj: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64");
}

function wsConnect(url: string, headers: Record<string, string> = {}): Promise<{ ws?: WebSocket; statusCode?: number }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers, perMessageDeflate: false });
    ws.once("open", () => resolve({ ws }));
    ws.once("unexpected-response", (_req, res) => {
      resolve({ statusCode: res.statusCode });
    });
    ws.once("error", () => {
      // handled via unexpected-response or timeout
    });
  });
}

test("Two-stage server transitions /health/ingress (200) -> WS activation -> /health/ready (200)", async () => {
  let hyperbotHealthy = true;
  let configCenterUnavailable = false;
  const validToken = "dm-privacy-v1.user1.sig1";

  const mockHyperbot = http.createServer((req, res) => {
    if (req.url === "/health/ready") {
      res.writeHead(hyperbotHealthy ? 200 : 503).end(JSON.stringify({ ok: hyperbotHealthy }));
      return;
    }
    res.writeHead(404).end();
  });

  const mockConfig = http.createServer((req, res) => {
    if (configCenterUnavailable) {
      res.writeHead(503).end(JSON.stringify({ error: "unavailable" }));
      return;
    }
    if (req.headers.authorization !== `Bearer ${validToken}`) {
      res.writeHead(401).end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (req.url === "/v1/connector/identity") {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          user_id: "user-harmony-1",
          tenant: "dm",
          purpose: "connector.tool",
          renewable: true,
          bootstrap_until: null,
          expires_at: Math.floor(Date.now() / 1000) + 300,
        }),
      );
      return;
    }
    if (req.url === "/v1/secret/get") {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          revision: "r1",
          value: encodeSecret({
            API_BASE: "http://litellm.internal:4000/v1",
            API_KEY: "sk-dm",
          }),
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });

  await Promise.all([
    new Promise<void>((resolve) => mockHyperbot.listen(0, "127.0.0.1", () => resolve())),
    new Promise<void>((resolve) => mockConfig.listen(0, "127.0.0.1", () => resolve())),
  ]);

  const hbPort = (mockHyperbot.address() as { port: number }).port;
  const cfgPort = (mockConfig.address() as { port: number }).port;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dm-srv-test-"));
  const config = loadConfig({
    HOST: "127.0.0.1",
    PORT: "0",
    DIGITALMATE_WORKSPACE: tmpDir,
    DIGITALMATE_CLIENT_AUTH: "gateway",
    DIGITALMATE_SECRET_STORE: "privacy",
    DIGITALMATE_MODEL_CONFIG_NAME: "MODEL_CFG",
    DIGITALMATE_CRYPTO_URL: `http://127.0.0.1:${cfgPort}`,
    DIGITALMATE_CRYPTO_TENANT: "dm",
    HYPERBOT_API_URL: `http://127.0.0.1:${hbPort}`,
  });

  const adapter = createAdapterServer({ config });
  const running = await adapter.start();

  try {
    const base = `http://127.0.0.1:${running.port}`;

    // Stage 1: ingress=200, ready=503, business=503
    const ingressRes = await fetch(`${base}/health/ingress`);
    assert.equal(ingressRes.status, 200);
    const readyBefore = await fetch(`${base}/health/ready`);
    assert.equal(readyBefore.status, 503);
    const bizBefore = await fetch(`${base}/mobile/v1/files`);
    assert.equal(bizBefore.status, 503);

    // Invalid auth on WS upgrade -> 401
    const unauth = await wsConnect(`ws://127.0.0.1:${running.port}/digitalmate/ws`);
    assert.equal(unauth.statusCode, 401);

    // Config center transient error -> 503, ingress remains open
    configCenterUnavailable = true;
    const transient = await wsConnect(`ws://127.0.0.1:${running.port}/digitalmate/ws`, {
      Authorization: `Bearer ${validToken}`,
    });
    assert.equal(transient.statusCode, 503);
    assert.equal((await fetch(`${base}/health/ready`)).status, 503);

    // Valid activation on /digitalmate/ws -> 101 Switching Protocols + /health/ready=200
    configCenterUnavailable = false;
    const [ok1,invalid] = await Promise.all([wsConnect(`ws://127.0.0.1:${running.port}/digitalmate/ws`, {
      Authorization: `Bearer ${validToken}`,
    }),wsConnect("ws://127.0.0.1:"+running.port+"/digitalmate/ws",{Authorization:"Bearer dm-privacy-v1.other.sig"})]);
    assert.equal(invalid.statusCode,401);
    assert.ok(ok1.ws);
    ok1.ws.close();

    const readyAfter = await fetch(`${base}/health/ready`);
    assert.equal(readyAfter.status, 200);
    const readyJson = (await readyAfter.json()) as Record<string, unknown>;
    assert.equal(readyJson.account_id, "user-harmony-1");

    const files = base+"/mobile/v1/files/missing";
    assert.equal((await fetch(files)).status,401);
    assert.equal((await fetch(files,{headers:{authorization:"Bearer dm-privacy-v1.other.sig"}})).status,401);
    assert.equal((await fetch(files,{headers:{authorization:"Bearer "+validToken}})).status,404);
    assert.equal(running.activation.getActiveWorkloadToken(),validToken);
    // Alias /mobile/v1/ws also works
    const ok2 = await wsConnect(`ws://127.0.0.1:${running.port}/mobile/v1/ws`, {
      Authorization: `Bearer ${validToken}`,
    });
    assert.ok(ok2.ws);
    ok2.ws.close();

    // If Hyperbot upstream degrades, /health/ready drops to 503
    hyperbotHealthy = false;
    assert.equal((await fetch(`${base}/health/ready`)).status, 503);
  } finally {
    await running.close();
    await Promise.all([
      new Promise<void>((resolve) => mockHyperbot.close(() => resolve())),
      new Promise<void>((resolve) => mockConfig.close(() => resolve())),
    ]);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Static local dev mode activates on startup without config center", async () => {
  const mockHyperbot = http.createServer((req, res) => {
    if (req.url === "/health/ready") {
      res.writeHead(200).end(JSON.stringify({ status: "ok" }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => mockHyperbot.listen(0, "127.0.0.1", () => resolve()));
  const hbPort = (mockHyperbot.address() as { port: number }).port;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dm-srv-static-"));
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
    const readyRes = await fetch(`http://127.0.0.1:${running.port}/health/ready`);
    assert.equal(readyRes.status, 200);
    const body = (await readyRes.json()) as Record<string, unknown>;
    assert.equal(body.mode, "static");

    const conn = await wsConnect(`ws://127.0.0.1:${running.port}/mobile/v1/ws`);
    assert.ok(conn.ws);
    conn.ws.close();
  } finally {
    await running.close();
    await new Promise<void>((resolve) => mockHyperbot.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
