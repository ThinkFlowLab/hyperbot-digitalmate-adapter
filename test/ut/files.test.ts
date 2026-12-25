import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import {
  extractBoundary,
  isSafePathSegment,
  parseMultipartFile,
  sanitizeFilename,
} from "../../src/files/multipart.js";
import { FileService } from "../../src/files/file-service.js";
import { AdapterStore } from "../../src/store/sqlite-store.js";
import { Hmc1Gateway } from "../../src/hmc1/transport.js";
import { Hmc1ProtocolError } from "../../src/hmc1/validation.js";

test("[UT] multipart boundary extraction, parsing, filename sanitization, and path-traversal guards", () => {
  assert.equal(extractBoundary('multipart/form-data; boundary="abc123"'), "abc123");
  assert.equal(extractBoundary("multipart/form-data; boundary=----WebKitFormBoundary"), "----WebKitFormBoundary");
  assert.equal(extractBoundary("application/json"), null);

  assert.equal(isSafePathSegment("file_1234-abc.txt"), true);
  assert.equal(isSafePathSegment("../etc/passwd"), false);
  assert.equal(isSafePathSegment(".."), false);
  assert.equal(isSafePathSegment("a/b"), false);
  assert.equal(isSafePathSegment("a\\b"), false);

  assert.equal(sanitizeFilename("../../secret/report.pdf"), "report.pdf");

  const boundary = "----TestBoundary789";
  const body = Buffer.from(
    `--${boundary}\r\n` +
      'Content-Disposition: form-data; name="file"; filename="hello.txt"\r\n' +
      "Content-Type: text/plain\r\n\r\n" +
      "Hello DigitalMate!\r\n" +
      `--${boundary}--\r\n`,
    "utf8",
  );
  const parsed = parseMultipartFile(body, `multipart/form-data; boundary=${boundary}`);
  assert.equal(parsed.name, "hello.txt");
  assert.equal(parsed.mediaType, "text/plain");
  assert.equal(parsed.bytes.toString("utf8"), "Hello DigitalMate!");
});

test("[UT] FileService enforces If-Match versioning and rejects path traversal", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dm-ut-files-"));
  const store = new AdapterStore(path.join(tmpDir, "adapter", "adapter.sqlite"));
  const gateway = new Hmc1Gateway({ store });
  const svc = new FileService({ workspaceDir: tmpDir, store, gateway });

  try {
    const op1 = crypto.randomUUID();
    const { receipt } = svc.createFile("acc-1", {
      operationId: op1,
      name: "notes.md",
      mediaType: "text/markdown",
      bytes: Buffer.from("# v1"),
    });
    assert.equal(receipt.status, "accepted");
    const fileId = ((receipt as unknown as { effect: { file: { file_id: string } } }).effect.file).file_id;

    // Stale If-Match -> STALE_TARGET
    assert.throws(
      () =>
        svc.replaceFile("acc-1", {
          operationId: crypto.randomUUID(),
          fileId,
          ifMatch: '"v99"',
          mediaType: "text/markdown",
          bytes: Buffer.from("# v2"),
        }),
      (err: unknown) => err instanceof Hmc1ProtocolError && err.fault.code === "STALE_TARGET",
    );

    // Matching If-Match -> v2
    const rep = svc.replaceFile("acc-1", {
      operationId: crypto.randomUUID(),
      fileId,
      ifMatch: '"v1"',
      mediaType: "text/markdown",
      bytes: Buffer.from("# v2"),
    });
    assert.equal(((rep.receipt as unknown as { effect: { file: { version: string } } }).effect.file).version, "v2");

    // Path traversal rejected
    assert.throws(
      () => svc.getFileInfo("acc-1", "../etc/passwd"),
      (err: unknown) => err instanceof Hmc1ProtocolError && err.fault.code === "INVALID_ARGUMENT",
    );
  } finally {
    svc.close();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
