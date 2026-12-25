import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";

test("loadConfig applies ADX defaults", () => {
  const cfg = loadConfig({});
  assert.equal(cfg.host, "0.0.0.0");
  assert.equal(cfg.port, 18092);
  assert.equal(cfg.workspaceDir, "/data/state");
  assert.equal(cfg.hyperbot.apiUrl, "http://127.0.0.1:8701");
  assert.equal(cfg.twoStageActivation, false);
});

test("loadConfig enables two-stage activation via privacy store or ADX flag", () => {
  const cfg = loadConfig({
    DIGITALMATE_CLIENT_AUTH: "gateway",
    DIGITALMATE_SECRET_STORE: "privacy",
    DIGITALMATE_MODEL_CONFIG_NAME: "MODEL_CFG",
    DIGITALMATE_CRYPTO_URL: "https://config.internal:8443/",
    DIGITALMATE_CRYPTO_TENANT: "t1",
    DIGITALMATE_ALLOWED_MODEL_HOSTS: "litellm.internal:4000, api.example.com",
  });
  assert.equal(cfg.twoStageActivation, true);
  assert.equal(cfg.cryptoUrl, "https://config.internal:8443");
  assert.deepEqual(cfg.allowedModelHosts, ["litellm.internal:4000", "api.example.com"]);

  const cfgFlag = loadConfig({
    DIGITALMATE_ADX_ACCOUNT_MODEL_CONFIG: "1",
    DIGITALMATE_CRYPTO_URL: "https://config.internal",
    DIGITALMATE_MODEL_CONFIG_NAME: "MODEL_CFG",
  });
  assert.equal(cfgFlag.twoStageActivation, true);
});

test("loadConfig throws when two-stage activation lacks required env", () => {
  assert.throws(
    () =>
      loadConfig({
        DIGITALMATE_ADX_ACCOUNT_MODEL_CONFIG: "1",
        DIGITALMATE_MODEL_CONFIG_NAME: "MODEL_CFG",
      }),
    /DIGITALMATE_CRYPTO_URL/,
  );

  assert.throws(
    () =>
      loadConfig({
        DIGITALMATE_ADX_ACCOUNT_MODEL_CONFIG: "1",
        DIGITALMATE_CRYPTO_URL: "https://config.internal",
      }),
    /DIGITALMATE_MODEL_CONFIG_NAME/,
  );
});

test("loadConfig resolves local dev static model fallbacks", () => {
  const cfg1 = loadConfig({
    API_BASE: "http://127.0.0.1:4000/v1",
    API_KEY: "sk-local",
  });
  assert.equal(cfg1.staticModel.apiBase, "http://127.0.0.1:4000/v1");
  assert.equal(cfg1.staticModel.apiKey, "sk-local");

  const cfg2 = loadConfig({
    API_BASE: "http://ignored",
    DIGITALMATE_MODEL_API_BASE: "http://preferred:4000/v1",
    DIGITALMATE_MODEL_API_KEY: "sk-preferred",
  });
  assert.equal(cfg2.staticModel.apiBase, "http://preferred:4000/v1");
  assert.equal(cfg2.staticModel.apiKey, "sk-preferred");
});
