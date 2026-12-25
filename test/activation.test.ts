import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
  ActivationAuthError,
  ActivationManager,
  ActivationTransientError,
  ConfigCenterClient,
  extractPrivacyBearer,
  validateModelUrl,
} from "../src/activation.js";
import { loadConfig } from "../src/config.js";
import { HyperbotUpstream } from "../src/hyperbot-process.js";

function encodeSecret(obj: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64");
}

test("extractPrivacyBearer validates dm-privacy-v1 token format", () => {
  const valid = "dm-privacy-v1.eyJ1c2VyIjoiMSJ9.c2lnbmF0dXJl";
  assert.equal(extractPrivacyBearer(`Bearer ${valid}`), valid);
  assert.throws(() => extractPrivacyBearer(undefined), ActivationAuthError);
  assert.throws(() => extractPrivacyBearer("Basic abc"), ActivationAuthError);
  assert.throws(() => extractPrivacyBearer("Bearer not-a-privacy-token"), ActivationAuthError);
});

test("validateModelUrl enforces scheme and allowed hosts", () => {
  assert.equal(
    validateModelUrl("http://litellm.internal:4000/v1/", ["litellm.internal:4000"]),
    "http://litellm.internal:4000/v1",
  );
  assert.throws(
    () => validateModelUrl("http://evil.example.com/v1", ["litellm.internal:4000"]),
    ActivationTransientError,
  );
  assert.throws(() => validateModelUrl("ftp://litellm.internal/v1", []), ActivationTransientError);
});

test("ConfigCenterClient identifies, fetches model secret, and performs two-step renewal", async () => {
  let renewCalls = 0;
  let identityCalls = 0;
  const nowSec = Math.floor(Date.now() / 1000);
  const initialToken = "dm-privacy-v1.payload1.sig1";
  const renewedToken = "dm-privacy-v1.payload2.sig2";

  const mockServer = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
    const auth = req.headers.authorization;

    if (req.url === "/v1/connector/identity") {
      identityCalls++;
      if (auth !== `Bearer ${initialToken}` && auth !== `Bearer ${renewedToken}`) {
        res.writeHead(401).end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          user_id: "user-42",
          tenant: "tenant-a",
          template: "dm-hive",
          purpose: "connector.tool",
          renewable: true,
          bootstrap_until: null,
          workspace: "w-user-42",
          binding_id: "digitalmate-b42",
          expires_at: nowSec + 300,
          recovery_expires_at: nowSec + 3600,
        }),
      );
      return;
    }

    if (req.url === "/v1/secret/get") {
      assert.equal(body.name, "DM_MODEL_CFG");
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          revision: "rev-1",
          value: encodeSecret({
            API_BASE: "http://litellm.internal:4000/v1",
            API_KEY: "sk-cluster-secret",
          }),
        }),
      );
      return;
    }

    if (req.url === "/v1/identity/renew") {
      renewCalls++;
      assert.equal(auth, `Bearer ${initialToken}`);
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          token: renewedToken,
          expires_at: nowSec + 600,
        }),
      );
      return;
    }

    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", () => resolve()));
  const { port } = mockServer.address() as { port: number };

  try {
    const client = new ConfigCenterClient({
      baseUrl: `http://127.0.0.1:${port}`,
      tenant: "tenant-a",
      template: "dm-hive",
      allowedModelHosts: ["litellm.internal:4000"],
    });

    const id = await client.identify(initialToken);
    assert.equal(id.userId, "user-42");
    assert.equal(id.workspace, "w-user-42");

    const secret = await client.getModelSecret(initialToken, "DM_MODEL_CFG");
    assert.equal(secret.apiBase, "http://litellm.internal:4000/v1");
    assert.equal(secret.apiKey, "sk-cluster-secret");
    assert.equal(secret.revision, "rev-1");

    const renewed = await client.renewIdentity(initialToken, {
      userId: "user-42",
      workspace: "w-user-42",
      bindingId: "digitalmate-b42",
    });
    assert.equal(renewed.token, renewedToken);
    assert.equal(renewed.identity.userId, "user-42");
    assert.equal(renewCalls, 1);
    assert.equal(identityCalls, 2);
  } finally {
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  }
});

test("ConfigCenterClient rejects bootstrap tokens and secrets with extra keys", async () => {
  const token = "dm-privacy-v1.boot.sig";
  const mockServer = http.createServer((req, res) => {
    if (req.url === "/v1/connector/identity") {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          user_id: "user-1",
          tenant: "t1",
          purpose: "connector.tool",
          renewable: true,
          bootstrap_until: 9999999999,
        }),
      );
      return;
    }
    if (req.url === "/v1/secret/get") {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          revision: "rev-2",
          value: encodeSecret({
            API_BASE: "http://litellm.internal:4000/v1",
            API_KEY: "sk-1",
            EXTRA: "forbidden",
          }),
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", () => resolve()));
  const { port } = mockServer.address() as { port: number };

  try {
    const client = new ConfigCenterClient({ baseUrl: `http://127.0.0.1:${port}`, tenant: "t1" });
    await assert.rejects(() => client.identify(token), ActivationAuthError);
    await assert.rejects(() => client.getModelSecret(token, "CFG"), ActivationTransientError);
  } finally {
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  }
});

test("ActivationManager activates once, maps Hyperbot env, and renews before TTL expiry", async () => {
  let fakeNow = 1_700_000_000;
  let renewedCount = 0;
  const token1 = "dm-privacy-v1.aaa.bbb";
  const token2 = "dm-privacy-v1.ccc.ddd";

  const mockHyperbot = http.createServer((req, res) => {
    if (req.url === "/v1/health/ready") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ status: "ok" }));
      return;
    }
    res.writeHead(404).end();
  });

  const mockConfig = http.createServer((req, res) => {
    if (req.url === "/v1/connector/identity") {
      const isSecond = req.headers.authorization === `Bearer ${token2}`;
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          user_id: "u-100",
          tenant: "prod",
          purpose: "connector.tool",
          renewable: true,
          bootstrap_until: null,
          workspace: "w-100",
          binding_id: "b-100",
          expires_at: isSecond ? fakeNow + 300 : fakeNow + 46,
        }),
      );
      return;
    }
    if (req.url === "/v1/secret/get") {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          revision: "rev-9",
          value: encodeSecret({
            API_BASE: "http://litellm.cluster.local:4000/v1",
            API_KEY: "sk-live",
          }),
        }),
      );
      return;
    }
    if (req.url === "/v1/identity/renew") {
      renewedCount++;
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          token: token2,
          expires_at: fakeNow + 300,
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

  try {
    const config = loadConfig({
      DIGITALMATE_CLIENT_AUTH: "gateway",
      DIGITALMATE_SECRET_STORE: "privacy",
      DIGITALMATE_MODEL_CONFIG_NAME: "MODEL_CFG",
      DIGITALMATE_CRYPTO_URL: `http://127.0.0.1:${cfgPort}`,
      DIGITALMATE_CRYPTO_TENANT: "prod",
      DIGITALMATE_WORKSPACE: "/tmp/dm-test-state",
      DIGITALMATE_RENEW_LEAD_SECONDS: "45",
      HYPERBOT_API_URL: `http://127.0.0.1:${hbPort}`,
      HYPERBOT_MODEL: "gpt-4o-mini",
    });

    const upstream = new HyperbotUpstream({
      apiUrl: config.hyperbot.apiUrl,
      healthPath: config.hyperbot.healthPath,
      workspaceDir: config.workspaceDir,
    });

    let renewPromiseResolve!: () => void;
    const renewHappened = new Promise<void>((r) => {
      renewPromiseResolve = r;
    });

    const manager = new ActivationManager({
      config,
      upstream,
      now: () => fakeNow,
      onRenewed: () => renewPromiseResolve(),
    });

    assert.equal(manager.isReady, false);

    // Concurrent first upgrades share single-flight activation
    const [r1, r2] = await Promise.all([
      manager.authorizeUpgrade(`Bearer ${token1}`),
      manager.authorizeUpgrade(`Bearer ${token1}`),
    ]);
    assert.equal(r1.accountId, "u-100");
    assert.equal(r2.accountId, "u-100");
    assert.equal(manager.isReady, true);

    const appliedEnv = upstream.getAppliedModelEnv();
    assert.equal(appliedEnv?.HYPERBOT_MODEL_URL, "http://litellm.cluster.local:4000/v1");
    assert.equal(appliedEnv?.HYPERBOT_MODEL_KEY, "sk-live");
    assert.equal(appliedEnv?.HYPERBOT_MODEL, "gpt-4o-mini");
    assert.equal(appliedEnv?.HYPERBOT_HOST, "127.0.0.1");

    // Renewal triggers after ~1s because expires_at = fakeNow + 46 and lead = 45
    await Promise.race([
      renewHappened,
      new Promise((_, rej) => setTimeout(() => rej(new Error("renewal timeout")), 3000)),
    ]);
    assert.equal(renewedCount, 1);
    assert.equal(manager.getActiveWorkloadToken(), token2);

    manager.close();
    assert.equal(manager.getActiveWorkloadToken(), null);
  } finally {
    await Promise.all([
      new Promise<void>((resolve) => mockHyperbot.close(() => resolve())),
      new Promise<void>((resolve) => mockConfig.close(() => resolve())),
    ]);
  }
});
