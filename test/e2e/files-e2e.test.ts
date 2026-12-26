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
    res.writeHead(req.url === "/health/ready" ? 200 : 404).end(JSON.stringify({ status: "ready" }));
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

test("[E2E] message.send with files uploads artifacts to Hyperbot, passes artifactIds, and preserves files on projections (#31)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dm-e2e-attach-"));
  const uploadedArtifacts: Array<{ name: string; idempotencyKey: string; body: string; id: string }> = [];
  const dispatchedBodies: Array<Record<string, unknown>> = [];

  const mockHyperbot = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks);

    if (url.pathname === "/health/ready") {
      res.writeHead(200).end(JSON.stringify({ status: "ready" }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/bots") {
      res.writeHead(200).end(JSON.stringify([{ id: "default", name: "Hyperbot" }]));
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/artifacts/uploads") {
      const id = `art-${uploadedArtifacts.length + 1}`;
      const name = decodeURIComponent(String(req.headers["x-hyperbot-file-name"] ?? ""));
      const idempotencyKey = String(req.headers["idempotency-key"] ?? "");
      uploadedArtifacts.push({ name, idempotencyKey, body: raw.toString("utf8"), id });
      res.writeHead(201).end(JSON.stringify({ id, name, mediaType: "text/plain", size: raw.length }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/conversations") {
      res.writeHead(201).end(JSON.stringify({ id: "conv-attach", botId: "default" }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/conversations/conv-attach/messages") {
      const body = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      dispatchedBodies.push(body);
      res.writeHead(201).end(
        JSON.stringify({
          message: { id: "u-attach-1", conversationId: "conv-attach", text: body.input },
          runs: [{ id: "run-attach-1", conversationId: "conv-attach", state: "running", attempt: 1 }],
        }),
      );
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/runs/run-attach-1/events") {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write('id: 1\ndata: {"id":1,"runId":"run-attach-1","type":"run.output_changed","change":{"revision":1,"delta":"Saw TOKEN-31"}}\n\n');
      res.write('id: 2\ndata: {"id":2,"runId":"run-attach-1","type":"run.state_changed","state":"succeeded"}\n\n');
      res.end();
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/runs/run-attach-1") {
      res.writeHead(200).end(JSON.stringify({ id: "run-attach-1", state: "succeeded", output: "Saw TOKEN-31" }));
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((r) => mockHyperbot.listen(0, "127.0.0.1", () => r()));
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
    const boundary = "----DmAttachTest";
    const fileContent = "secret-note-TOKEN-31";
    const mpBody = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="note.txt"\r\nContent-Type: text/plain\r\n\r\n${fileContent}\r\n--${boundary}--\r\n`,
      "utf8",
    );
    const upRes = await fetch(`http://127.0.0.1:${running.port}/mobile/v1/files`, {
      method: "POST",
      headers: {
        "idempotency-key": crypto.randomUUID(),
        "content-type": `multipart/form-data; boundary=${boundary}`,
      },
      body: mpBody,
    });
    assert.equal(upRes.status, 201);
    const upJson = (await upRes.json()) as { effect: { file: { file_id: string; version: string } } };
    const { file_id, version } = upJson.effect.file;

    const ws = new WebSocket(`ws://127.0.0.1:${running.port}/mobile/v1/ws`, { perMessageDeflate: false });
    await new Promise<void>((r) => ws.once("open", () => r()));
    const events: Array<Record<string, unknown>> = [];
    ws.on("message", (raw) => {
      const frame = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      if (frame.type === "event") events.push(frame);
    });
    const rpc = makeRpc(ws);
    await rpc("session.open", { device_capabilities: [] });

    // Malformed files entry -> INVALID_ARGUMENT
    const badRes = await rpc("message.send", {
      operation_id: crypto.randomUUID(),
      text: "bad",
      files: [{ file_id }],
    });
    assert.equal((badRes.error as { code: string }).code, "INVALID_ARGUMENT");

    // Non-existent file -> rejected receipt with NOT_FOUND, no dispatch
    const missingRes = await rpc("message.send", {
      operation_id: crypto.randomUUID(),
      text: "missing",
      files: [{ file_id: "file_missing", version: "v1" }],
    });
    assert.equal((missingRes.result as { status: string; error?: { code: string } }).status, "rejected");
    assert.equal((missingRes.result as { error?: { code: string } }).error?.code, "NOT_FOUND");
    assert.equal(dispatchedBodies.length, 0);

    // Valid send with attached file
    const sendOp = crypto.randomUUID();
    const sendRes = await rpc("message.send", {
      operation_id: sendOp,
      text: "Read note.txt",
      files: [{ file_id, version }],
    });
    assert.equal((sendRes.result as { status: string }).status, "accepted");

    // Wait for reply.terminal
    for (let i = 0; i < 40; i++) {
      if (events.some((e) => e.event === "reply.terminal" && (e.data as { send_operation_id?: string })?.send_operation_id === sendOp)) {
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }

    assert.equal(uploadedArtifacts.length, 1);
    assert.equal(uploadedArtifacts[0]?.name, "note.txt");
    assert.equal(uploadedArtifacts[0]?.body, fileContent);
    assert.equal(uploadedArtifacts[0]?.idempotencyKey, `${sendOp}-f0`);

    assert.equal(dispatchedBodies.length, 1);
    assert.deepEqual(dispatchedBodies[0]?.artifactIds, ["art-1"]);

    const msgList = await rpc("message.list", { limit: 20 });
    const msgs = (msgList.result as { messages: Array<{ author: string; files: Array<{ file_id: string; version: string }> }> }).messages;
    const userMsg = msgs.find((m) => m.author === "user");
    assert.deepEqual(userMsg?.files, [{ file_id, version }]);

    const syncRes = await rpc("state.sync", { limit: 100 });
    const changes = (syncRes.result as { changes: Array<{ kind: string; value?: { files?: Array<{ file_id: string; version: string }> } }> }).changes;
    const taskChange = changes.find((c) => c.kind === "task");
    assert.deepEqual(taskChange?.value?.files, [{ file_id, version }]);

    ws.close();
  } finally {
    await running.close();
    mockHyperbot.closeAllConnections();
    await new Promise<void>((resolve) => mockHyperbot.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
