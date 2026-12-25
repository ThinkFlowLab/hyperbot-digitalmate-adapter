import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { buildHyperbotModelEnv, needsInsecureModelHttp } from "../../src/hyperbot-process.js";
import { loadConfig } from "../../src/config.js";

test("loadConfig defaults HYPERBOT_HEALTH_PATH to /health/ready per hyperbot#808", () => {
  const cfg = loadConfig({});
  assert.equal(cfg.hyperbot.healthPath, "/health/ready");
});

test("needsInsecureModelHttp enables opt-in only for non-loopback http:// endpoints", () => {
  assert.equal(needsInsecureModelHttp("http://litellm.internal:4000/v1"), true);
  assert.equal(needsInsecureModelHttp("http://10.0.0.5:4000/v1"), true);
  assert.equal(needsInsecureModelHttp("https://api.openai.com/v1"), false);
  assert.equal(needsInsecureModelHttp("http://127.0.0.1:4000/v1"), false);
  assert.equal(needsInsecureModelHttp("http://localhost:4000/v1"), false);
  assert.equal(needsInsecureModelHttp("http://[::1]:4000/v1"), false);
  assert.equal(needsInsecureModelHttp("not-a-url"), false);
});

test("buildHyperbotModelEnv sets HYPERBOT_DATA_DIR, HYPERBOT_PORT, and insecure HTTP opt-in", () => {
  const internalEnv = buildHyperbotModelEnv(
    { apiBase: "http://litellm.cluster.local:4000/v1", apiKey: "sk-test", model: "gpt-4o-mini" },
    "/data/state",
    "http://127.0.0.1:18701",
  );
  assert.equal(internalEnv.HYPERBOT_HOST, "127.0.0.1");
  assert.equal(internalEnv.HYPERBOT_DATA_DIR, path.join("/data/state", "hyperbot"));
  assert.equal(internalEnv.HYPERBOT_DATA_ROOT, undefined);
  assert.equal(internalEnv.HYPERBOT_ALLOW_INSECURE_MODEL_HTTP, "1");
  assert.equal(internalEnv.HYPERBOT_PORT, "18701");
  assert.equal(internalEnv.HYPERBOT_MODEL_URL, "http://litellm.cluster.local:4000/v1");
  assert.equal(internalEnv.HYPERBOT_MODEL_KEY, "sk-test");
  assert.equal(internalEnv.HYPERBOT_MODEL, "gpt-4o-mini");

  const httpsEnv = buildHyperbotModelEnv(
    { apiBase: "https://api.openai.com/v1", apiKey: "sk-https" },
    "/data/state",
  );
  assert.equal(httpsEnv.HYPERBOT_DATA_DIR, path.join("/data/state", "hyperbot"));
  assert.equal(httpsEnv.HYPERBOT_ALLOW_INSECURE_MODEL_HTTP, undefined);
  assert.equal(httpsEnv.HYPERBOT_PORT, undefined);
});
