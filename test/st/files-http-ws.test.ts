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

function buildMultipart(filename: string, mediaType: string, bytes: Buffer): { body: Buffer; contentType: string } {
  const boundary = "----DmStBoundary" + crypto.randomBytes(6).toString("hex");
  const head = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: ${mediaType}\r\n\r\n`,
    "utf8",
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  return {
    body: Buffer.concat([head, bytes, tail]),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

function makeRpc(ws: WebSocket) {
  let seq = 0;
  return (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const id = `st-${++seq}`;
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

test("[ST] HTTP /mobile/v1/files upload, Idempotency-Key replay/CONFLICT, GET, PUT If-Match 200/412, and WS chunked transfer rules", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dm-st-files-"));
  const mockHyperbot = http.createServer((req, res) => {
    res.writeHead(req.url === "/v1/health/ready" ? 200 : 404).end(JSON.stringify({ status: "ready" }));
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
    const base = `http://127.0.0.1:${running.port}`;
    const opUpload = crypto.randomUUID();
    const mp1 = buildMultipart("spec.txt", "text/plain", Buffer.from("version-1-content"));

    // 1. POST upload -> 201
    const res1 = await fetch(`${base}/mobile/v1/files`, {
      method: "POST",
      headers: { "idempotency-key": opUpload, "content-type": mp1.contentType },
      body: new Uint8Array(mp1.body),
    });
    assert.equal(res1.status, 201);
    const r1 = (await res1.json()) as { status: string; effect: { file: { file_id: string; version: string } } };
    assert.equal(r1.status, "accepted");
    const fileId = r1.effect.file.file_id;

    // 2. Idempotent replay -> same file_id
    const resReplay = await fetch(`${base}/mobile/v1/files`, {
      method: "POST",
      headers: { "idempotency-key": opUpload, "content-type": mp1.contentType },
      body: new Uint8Array(mp1.body),
    });
    assert.equal(resReplay.status, 201);
    assert.deepEqual(await resReplay.json(), r1);

    // 3. Same Idempotency-Key + mutated content -> 409 CONFLICT
    const mpMutated = buildMultipart("spec.txt", "text/plain", Buffer.from("mutated"));
    const resConflict = await fetch(`${base}/mobile/v1/files`, {
      method: "POST",
      headers: { "idempotency-key": opUpload, "content-type": mpMutated.contentType },
      body: new Uint8Array(mpMutated.body),
    });
    assert.equal(resConflict.status, 409);

    // 4. GET metadata & version bytes
    const infoRes = await fetch(`${base}/mobile/v1/files/${fileId}`);
    assert.equal(infoRes.status, 200);
    assert.equal(((await infoRes.json()) as { name: string }).name, "spec.txt");

    const verRes = await fetch(`${base}/mobile/v1/files/${fileId}/versions/v1`);
    assert.equal(verRes.status, 200);
    assert.equal(verRes.headers.get("etag"), '"v1"');
    assert.equal(await verRes.text(), "version-1-content");

    // 5. PUT replace with wrong If-Match -> 412, correct If-Match -> 200 v2
    const putStale = await fetch(`${base}/mobile/v1/files/${fileId}`, {
      method: "PUT",
      headers: { "idempotency-key": crypto.randomUUID(), "if-match": '"v9"', "content-type": "text/plain" },
      body: "version-2-content",
    });
    assert.equal(putStale.status, 412);

    const putOk = await fetch(`${base}/mobile/v1/files/${fileId}`, {
      method: "PUT",
      headers: { "idempotency-key": crypto.randomUUID(), "if-match": '"v1"', "content-type": "text/plain" },
      body: "version-2-content",
    });
    assert.equal(putOk.status, 200);
    const putBody = (await putOk.json()) as { effect: { file: { version: string } } };
    assert.equal(putBody.effect.file.version, "v2");

    // 6. WS chunked transfer validation (offset mismatch, >65536 chunk, SHA-256 mismatch, cancel)
    const ws = new WebSocket(`ws://127.0.0.1:${running.port}/digitalmate/ws`, { perMessageDeflate: false });
    await new Promise<void>((r) => ws.once("open", () => r()));
    const rpc = makeRpc(ws);
    await rpc("session.open", { device_capabilities: [] });

    const badOp = crypto.randomUUID();
    const beginRes = await rpc("file.transfer.begin", {
      operation_id: badOp,
      name: "bad.bin",
      media_type: "application/octet-stream",
      size_bytes: 10,
      sha256: "0".repeat(64),
    });
    assert.deepEqual(beginRes.result, { offset: 0 });

    // Wrong offset -> CONFLICT
    const wrongOffset = await rpc("file.transfer.append", {
      operation_id: badOp,
      offset: 5,
      data: Buffer.from("12345").toString("base64"),
    });
    assert.equal((wrongOffset.error as Record<string, unknown>).code, "CONFLICT");

    // Oversized chunk (>65536 raw bytes) -> TOO_LARGE
    const bigChunk = await rpc("file.transfer.append", {
      operation_id: badOp,
      offset: 0,
      data: Buffer.alloc(65_537, 1).toString("base64"),
    });
    assert.equal((bigChunk.error as Record<string, unknown>).code, "TOO_LARGE");

    // Append 10 bytes then commit with wrong sha256 -> INVALID_ARGUMENT
    await rpc("file.transfer.append", {
      operation_id: badOp,
      offset: 0,
      data: Buffer.from("0123456789").toString("base64"),
    });
    const badCommit = await rpc("file.transfer.commit", { operation_id: badOp });
    assert.equal((badCommit.error as Record<string, unknown>).code, "INVALID_ARGUMENT");

    // Cancel clears transfer
    const cancelRes = await rpc("file.transfer.cancel", { operation_id: badOp });
    assert.deepEqual(cancelRes.result, { cancelled: true });

    ws.close();
  } finally {
    await running.close();
    mockHyperbot.closeAllConnections();
    await new Promise<void>((resolve) => mockHyperbot.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
