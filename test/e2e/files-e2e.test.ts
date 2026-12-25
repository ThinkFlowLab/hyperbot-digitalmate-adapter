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

function makeRpc(ws: WebSocket) {
  let seq = 0;
  return (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const id = `e2e-${++seq}`;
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

test("[E2E] Multi-chunk WS upload (>64KiB) -> HTTP replace -> WS chunked read -> artifact.list/listRecent -> restart durability", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dm-e2e-files-"));
  const mockHyperbot = http.createServer((req, res) => {
    res.writeHead(req.url === "/v1/health/ready" ? 200 : 404).end(JSON.stringify({ status: "ready" }));
  });
  await new Promise<void>((resolve) => mockHyperbot.listen(0, "127.0.0.1", () => resolve()));
  const hbPort = (mockHyperbot.address() as { port: number }).port;

  const makeConfig = () =>
    loadConfig({
      HOST: "127.0.0.1",
      PORT: "0",
      DIGITALMATE_WORKSPACE: tmpDir,
      API_BASE: "http://127.0.0.1:4000/v1",
      API_KEY: "sk-dev",
      HYPERBOT_API_URL: `http://127.0.0.1:${hbPort}`,
    });

  // 140 KiB payload (> 2 chunks of 65536 bytes)
  const originalBytes = crypto.randomBytes(140 * 1024);
  const originalSha = crypto.createHash("sha256").update(originalBytes).digest("hex");
  const uploadOp = crypto.randomUUID();
  let fileId = "";

  // Boot #1: upload via WS chunks, update via HTTP PUT, read chunks back, list artifacts
  const run1 = await createAdapterServer({ config: makeConfig() }).start();
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${run1.port}/mobile/v1/ws`, { perMessageDeflate: false });
    await new Promise<void>((r) => ws.once("open", () => r()));
    const rpc = makeRpc(ws);
    await rpc("session.open", { device_capabilities: [] });

    await rpc("file.transfer.begin", {
      operation_id: uploadOp,
      name: "dataset.bin",
      media_type: "application/octet-stream",
      size_bytes: originalBytes.length,
      sha256: originalSha,
    });

    let offset = 0;
    while (offset < originalBytes.length) {
      const slice = originalBytes.subarray(offset, Math.min(originalBytes.length, offset + 65_536));
      const appRes = await rpc("file.transfer.append", {
        operation_id: uploadOp,
        offset,
        data: slice.toString("base64"),
      });
      offset += slice.length;
      assert.equal((appRes.result as { offset: number }).offset, offset);
    }

    const commitRes = await rpc("file.transfer.commit", { operation_id: uploadOp });
    const receipt = commitRes.result as { status: string; effect: { file: { file_id: string; version: string } } };
    assert.equal(receipt.status, "accepted");
    fileId = receipt.effect.file.file_id;
    assert.equal(receipt.effect.file.version, "v1");

    // Read back all chunks via file.transfer.read
    const readChunks: Buffer[] = [];
    let readOffset = 0;
    while (readOffset < originalBytes.length) {
      const r = await rpc("file.transfer.read", { file_id: fileId, version: "v1", offset: readOffset });
      const resObj = r.result as { data: string; sha256: string; size_bytes: number };
      assert.equal(resObj.sha256, originalSha);
      const buf = Buffer.from(resObj.data, "base64");
      readChunks.push(buf);
      readOffset += buf.length;
    }
    assert.equal(Buffer.concat(readChunks).equals(originalBytes), true);

    // HTTP PUT replace -> v2
    const v2Bytes = Buffer.from("updated-v2-payload");
    const putRes = await fetch(`http://127.0.0.1:${run1.port}/mobile/v1/files/${fileId}`, {
      method: "PUT",
      headers: {
        "idempotency-key": crypto.randomUUID(),
        "if-match": '"v1"',
        "content-type": "text/plain",
      },
      body: v2Bytes,
    });
    assert.equal(putRes.status, 200);

    ws.close();
  } finally {
    await run1.close();
  }

  // Boot #2: verify persistence across full restart (artifact.list, artifact.listRecent, info, read v1 & v2, operation.get)
  const run2 = await createAdapterServer({ config: makeConfig() }).start();
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${run2.port}/digitalmate/ws`, { perMessageDeflate: false });
    await new Promise<void>((r) => ws.once("open", () => r()));
    const rpc = makeRpc(ws);
    await rpc("session.open", { device_capabilities: [] });

    const info = await rpc("file.transfer.info", { file_id: fileId });
    assert.equal((info.result as { version: string }).version, "v2");

    const v2Read = await rpc("file.transfer.read", { file_id: fileId, version: "v2", offset: 0 });
    assert.equal(Buffer.from((v2Read.result as { data: string }).data, "base64").toString("utf8"), "updated-v2-payload");

    const listRes = await rpc("artifact.list", { limit: 10 });
    const listItems = (listRes.result as { items: Array<{ file_id: string }> }).items;
    assert.equal(listItems.length, 1);
    assert.equal(listItems[0]?.file_id, fileId);

    const recentRes = await rpc("artifact.listRecent", { limit: 10 });
    const recentItems = (recentRes.result as { items: Array<{ info: { file_id: string }; delivered_at_ms: number | null }> }).items;
    assert.equal(recentItems.length, 1);
    assert.equal(recentItems[0]?.info.file_id, fileId);
    assert.equal(typeof recentItems[0]?.delivered_at_ms, "number");

    const opRes = await rpc("operation.get", { operation_id: uploadOp });
    assert.equal((opRes.result as { status: string }).status, "accepted");

    ws.close();
  } finally {
    await run2.close();
    mockHyperbot.closeAllConnections();
    await new Promise<void>((resolve) => mockHyperbot.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
