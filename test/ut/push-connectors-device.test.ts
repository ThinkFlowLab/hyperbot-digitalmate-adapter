import test from "node:test";
import assert from "node:assert/strict";
import { redactPushPayload, validatePushOrigin } from "../../src/push/push-service.js";
import { AdapterStore } from "../../src/store/sqlite-store.js";
import { Hmc1Gateway } from "../../src/hmc1/transport.js";
import { DeviceBridge } from "../../src/hmc1/device-bridge.js";

test("[UT] validatePushOrigin enforces HTTPS and redactPushPayload strips tokens", () => {
  assert.equal(validatePushOrigin("https://gateway.digitalmate.internal:8443/extra"), "https://gateway.digitalmate.internal:8443");
  assert.throws(() => validatePushOrigin("http://gateway.digitalmate.internal"), /HTTPS/);
  assert.equal(validatePushOrigin("http://127.0.0.1:9999", true), "http://127.0.0.1:9999");

  const safe = redactPushPayload({ token: "secret-push-token", authorization: "Bearer dm-privacy-v1.a.b", title: "Hi" });
  assert.equal(safe.token, "[REDACTED]");
  assert.equal(safe.authorization, "[REDACTED]");
  assert.equal(safe.title, "Hi");
});

test("[UT] DeviceBridge rejects timed-out reverse device requests cleanly", async () => {
  const store = new AdapterStore(":memory:");
  const gateway = new Hmc1Gateway({ store });
  const deviceBridge = new DeviceBridge(gateway);

  try {
    await assert.rejects(
      () => deviceBridge.dispatchDeviceRequest("acc-1", { kind: "city.read", source_message_id: "m-1" }, { timeoutMs: 40 }),
      /timed out/,
    );
  } finally {
    deviceBridge.close();
    store.close();
  }
});
