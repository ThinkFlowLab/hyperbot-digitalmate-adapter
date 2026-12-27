import { outputMedia } from "./output-media.js";
import { maxUploadBytes, type OutputFile } from "../hyperbot/client.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import type { AdapterStore } from "../store/sqlite-store.js";
import type { Hmc1Gateway, Hmc1Session } from "../hmc1/transport.js";
import type { Receipt } from "../hmc1/types.js";
import {
  assertNoUnknownKeys,
  Hmc1ProtocolError,
  isLowercaseUuidV4,
  isValidId,
  makeFault,
} from "../hmc1/validation.js";
import { isSafePathSegment, parseMultipartFile, sanitizeFilename } from "./multipart.js";

export interface FileInfo {
  file_id: string;
  version: string;
  name: string;
  media_type: string;
  size_bytes: number;
  editable: boolean;
}

interface FileRecordRow {
  account_id: string;
  file_id: string;
  version: string;
  name: string;
  media_type: string;
  size_bytes: number;
  sha256: string;
  editable: number;
  delivered_at_ms: number | null;
  created_at_ms: number;
  updated_at_ms: number;
}

interface PendingTransfer {
  operationId: string;
  name: string;
  mediaType: string;
  expectedSize: number;
  expectedSha256: string;
  chunks: Buffer[];
  receivedBytes: number;
}

const MAX_CHUNK_BYTES = 65_536;
const MAX_HTTP_UPLOAD_BYTES = maxUploadBytes + 64 * 1024; // multipart framing
function checkSize(size: number): void {
  if (size > maxUploadBytes) throw new Hmc1ProtocolError("TOO_LARGE", "Attachments must be at most 8 MiB");
}
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

const BEGIN_KEYS = new Set(["operation_id", "name", "media_type", "size_bytes", "sha256"]);
const APPEND_KEYS = new Set(["operation_id", "offset", "data"]);
const COMMIT_KEYS = new Set(["operation_id"]);
const CANCEL_KEYS = new Set(["operation_id"]);
const READ_KEYS = new Set(["file_id", "version", "offset"]);
const INFO_KEYS = new Set(["file_id", "version"]);
const LIST_KEYS = new Set(["cursor", "limit"]);

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  res.end(payload);
}

async function readBodyBuffer(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total > maxBytes) {
      throw new Hmc1ProtocolError("TOO_LARGE", `Request body exceeds ${maxBytes} bytes`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function encodeListCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ v: 1, offset }), "utf8").toString("base64url");
}

function decodeListCursor(raw: string): number {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Record<string, unknown>;
    if (parsed.v !== 1 || typeof parsed.offset !== "number" || !Number.isInteger(parsed.offset) || parsed.offset < 0) {
      throw new Error("bad");
    }
    return parsed.offset;
  } catch {
    throw new Hmc1ProtocolError("INVALID_ARGUMENT", "Malformed list cursor");
  }
}

export class FileService {
  private readonly filesDir: string;
  private readonly db: DatabaseSync;
  private readonly store: AdapterStore;
  private readonly gateway: Hmc1Gateway;
  private readonly activeTransfers = new WeakMap<Hmc1Session, PendingTransfer>();
  private closed = false;

  constructor(options: { workspaceDir: string; store: AdapterStore; gateway: Hmc1Gateway }) {
    this.filesDir = path.join(options.workspaceDir, "files");
    this.store = options.store;
    this.gateway = options.gateway;
    fs.mkdirSync(this.filesDir, { recursive: true });

    const dbPath = path.join(options.workspaceDir, "adapter", "files.sqlite");
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS upload_drafts (
        account_id TEXT NOT NULL, file_id TEXT NOT NULL, version TEXT NOT NULL,
        PRIMARY KEY(account_id, file_id)
      );
      CREATE TABLE IF NOT EXISTS pending_discards (
        account_id TEXT NOT NULL, operation_id TEXT NOT NULL, file_id TEXT NOT NULL, version TEXT NOT NULL,
        PRIMARY KEY(account_id, operation_id)
      );
      CREATE TABLE IF NOT EXISTS files (
        account_id TEXT NOT NULL,
        file_id TEXT NOT NULL,
        version TEXT NOT NULL,
        name TEXT NOT NULL,
        media_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        editable INTEGER NOT NULL DEFAULT 1,
        delivered_at_ms INTEGER,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (account_id, file_id)
      );

      CREATE TABLE IF NOT EXISTS file_versions (
        account_id TEXT NOT NULL,
        file_id TEXT NOT NULL,
        version TEXT NOT NULL,
        media_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        PRIMARY KEY (account_id, file_id, version)
      );
    `);

    for (const row of this.db.prepare("SELECT * FROM pending_discards").all()) {
      this.finishDiscard(String(row.account_id), String(row.operation_id), String(row.file_id), String(row.version));
    }
    this.gateway.registerMethod("file.discard", (p, s) => this.discard(p, s.accountId));
    this.gateway.registerMethod("file.transfer.begin", (p, s) => this.handleTransferBegin(p, s));
    this.gateway.registerMethod("file.transfer.append", (p, s) => this.handleTransferAppend(p, s));
    this.gateway.registerMethod("file.transfer.commit", (p, s) => this.handleTransferCommit(p, s));
    this.gateway.registerMethod("file.transfer.cancel", (p, s) => this.handleTransferCancel(p, s));
    this.gateway.registerMethod("file.transfer.read", (p, s) => this.handleTransferRead(p, s));
    this.gateway.registerMethod("file.transfer.info", (p, s) => this.handleTransferInfo(p, s));
    this.gateway.registerMethod("artifact.list", (p, s) => this.handleArtifactList(p, s));
    this.gateway.registerMethod("artifact.listRecent", (p, s) => this.handleArtifactListRecent(p, s));
  }

  private mutateFiles<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  // Reserve the entire set before the first network call. An uncertain
  // upstream submission cannot safely be treated as an unpublished draft.
  claimFiles(account: string, refs: {file_id:string; version:string}[]) {
    this.mutateFiles(() => {
      for (const ref of refs) {
        this.getFileInfo(account, ref.file_id, ref.version);
        this.db.prepare("DELETE FROM upload_drafts WHERE account_id=? AND file_id=?").run(account, ref.file_id);
      }
    });
  }

  private finishDiscard(account: string, operation_id: string, file_id: string, version: string): Receipt {
    const result: Receipt = {method:"file.discard",operation_id,status:"accepted",effect:{kind:"discarded",file_id}};
    this.store.saveOperationReceipt(account,result);
    // Metadata was already withdrawn. If the disk is unavailable the
    // pending row survives and startup retries just this unpublished blob.
    try {
      fs.rmSync(this.blobPath(file_id,version),{force:true});
      this.db.prepare("DELETE FROM pending_discards WHERE account_id=? AND operation_id=?").run(account,operation_id);
    } catch { /* retry on startup */ }
    return result;
  }

  private discard(params: Record<string,unknown>, account: string): Receipt {
    const method = "file.discard";
    assertNoUnknownKeys(params, new Set(["operation_id","file_id","version"]), method);
    const {operation_id,file_id,version} = params;
    if (!isLowercaseUuidV4(operation_id) || !isValidId(file_id) || !isValidId(version))
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "Expected an operation, file and version");
    const begin = this.store.beginOperation(account, operation_id, method, params);
    if (begin.kind === "conflict") throw new Hmc1ProtocolError("CONFLICT","Operation already used");
    if (begin.kind === "replay" && begin.receipt.status !== "pending") return begin.receipt;
    try {
      this.mutateFiles(() => {
        if (this.db.prepare("SELECT 1 FROM pending_discards WHERE account_id=? AND operation_id=?")
            .get(account,operation_id)) return;
        const current = this.getFileInfo(account, file_id);
        if (current.version !== version) throw new Hmc1ProtocolError("STALE_TARGET","File version changed");
        const removed = this.db.prepare("DELETE FROM upload_drafts WHERE account_id=? AND file_id=? AND version=?")
          .run(account,file_id,version);
        if (!removed.changes) throw new Hmc1ProtocolError("CONFLICT","Only unpublished uploads may be discarded");
        this.db.prepare("DELETE FROM file_versions WHERE account_id=? AND file_id=?").run(account,file_id);
        this.db.prepare("DELETE FROM files WHERE account_id=? AND file_id=?").run(account,file_id);
        this.db.prepare("INSERT INTO pending_discards VALUES (?,?,?,?)").run(account,operation_id,file_id,version);
      });
    } catch (error) {
      if (!(error instanceof Hmc1ProtocolError)) throw error;
      const receipt: Receipt = {method,operation_id,status:"rejected",error:error.fault};
      this.store.saveOperationReceipt(account,receipt);
      return receipt;
    }
    return this.finishDiscard(account,operation_id,file_id,version);
  }

  private blobPath(fileId: string, version: string): string {
    if (!isSafePathSegment(fileId) || !isSafePathSegment(version)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "Invalid file_id or version");
    }
    const resolved = path.resolve(this.filesDir, fileId, version);
    const rootResolved = path.resolve(this.filesDir);
    if (!resolved.startsWith(rootResolved + path.sep)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "Path traversal rejected");
    }
    return resolved;
  }

  private toFileInfo(row: FileRecordRow): FileInfo {
    return {
      file_id: row.file_id,
      version: row.version,
      name: row.name,
      media_type: row.media_type,
      size_bytes: row.size_bytes,
      editable: row.editable === 1,
    };
  }

  importOutput(accountId: string, file: OutputFile, bytes: Buffer) {
    const operationId = "output-" + crypto.createHash("sha256").update(JSON.stringify([file.runId,file.id])).digest("hex");
    const {receipt} = this.createFile(accountId, {
      operationId, name:file.name, mediaType:outputMedia(file, bytes), bytes, editable:false,
    });
    if (receipt.status !== "accepted") throw new Error("Output is not committed");
    const {file_id,version} = receipt.effect.file as FileInfo;
    return {file_id,version};
  }

  createFile(
    accountId: string,
    input: {
      operationId: string;
      name: string;
      mediaType: string;
      bytes: Buffer;
      editable?: boolean;
      deliveredAtMs?: number | null;
    },
  ): { receipt: Receipt; replayed: boolean } {
    checkSize(input.bytes.length);
    const sha256 = crypto.createHash("sha256").update(input.bytes).digest("hex");
    const safeName = sanitizeFilename(input.name);
    const begin = this.store.beginOperation(accountId, input.operationId, "file.upload", {
      operation_id: input.operationId,
      name: safeName,
      media_type: input.mediaType,
      size_bytes: input.bytes.length,
      sha256,
    });
    if (begin.kind === "conflict") {
      throw new Hmc1ProtocolError("CONFLICT", `operation_id ${input.operationId} conflict`);
    }
    if (begin.kind === "replay") {
      return { receipt: begin.receipt, replayed: true };
    }

    const fileId = `file_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const version = "v1";
    const dest = this.blobPath(fileId, version);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, input.bytes);

    const now = Date.now();
    const editable = input.editable === false ? 0 : 1;
    const deliveredAtMs = input.deliveredAtMs === undefined ? now : input.deliveredAtMs;

    this.db
      .prepare(
        `INSERT INTO files (account_id, file_id, version, name, media_type, size_bytes, sha256, editable, delivered_at_ms, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(accountId, fileId, version, safeName, input.mediaType, input.bytes.length, sha256, editable, deliveredAtMs, now, now);

    this.db
      .prepare(
        `INSERT INTO file_versions (account_id, file_id, version, media_type, size_bytes, sha256, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(accountId, fileId, version, input.mediaType, input.bytes.length, sha256, now);

    // Only new user uploads are discardable. Never infer that legacy
    // records or files delivered by a Bot are unreferenced.
    if (editable && isLowercaseUuidV4(input.operationId)) {
      this.db.prepare("INSERT INTO upload_drafts VALUES (?,?,?)").run(accountId,fileId,version);
    }
    const fileInfo: FileInfo = {
      file_id: fileId,
      version,
      name: safeName,
      media_type: input.mediaType,
      size_bytes: input.bytes.length,
      editable: editable === 1,
    };
    const receipt: Receipt = {
      operation_id: input.operationId,
      method: "file.upload",
      status: "accepted",
      effect: { kind: "file", file: fileInfo },
    };
    this.store.saveOperationReceipt(accountId, receipt);
    return { receipt, replayed: false };
  }

  replaceFile(
    accountId: string,
    input: {
      operationId: string;
      fileId: string;
      ifMatch: string;
      mediaType: string;
      bytes: Buffer;
    },
  ): { receipt: Receipt; replayed: boolean } {
    if (!isSafePathSegment(input.fileId)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "Invalid file_id");
    }
    checkSize(input.bytes.length);
    const sha256 = crypto.createHash("sha256").update(input.bytes).digest("hex");
    const cleanMatch = input.ifMatch.replace(/^W\//i, "").replace(/^"|"$/g, "");

    const begin = this.store.beginOperation(accountId, input.operationId, "file.replace", {
      operation_id: input.operationId,
      file_id: input.fileId,
      if_match: cleanMatch,
      media_type: input.mediaType,
      size_bytes: input.bytes.length,
      sha256,
    });
    if (begin.kind === "conflict") {
      throw new Hmc1ProtocolError("CONFLICT", `operation_id ${input.operationId} conflict`);
    }
    if (begin.kind === "replay") {
      return { receipt: begin.receipt, replayed: true };
    }

    const existing = this.db
      .prepare("SELECT * FROM files WHERE account_id = ? AND file_id = ?")
      .get(accountId, input.fileId) as FileRecordRow | undefined;
    if (!existing) {
      throw new Hmc1ProtocolError("NOT_FOUND", `File ${input.fileId} not found`);
    }
    if (!existing.editable) throw new Hmc1ProtocolError("FORBIDDEN", "Read-only output");
    if (existing.version !== cleanMatch) {
      throw new Hmc1ProtocolError("STALE_TARGET", `If-Match "${cleanMatch}" does not match current version "${existing.version}"`);
    }

    const prevNum = Number(existing.version.replace(/^v/, "")) || 1;
    const nextVersion = `v${prevNum + 1}`;
    const dest = this.blobPath(input.fileId, nextVersion);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, input.bytes);

    const now = Date.now();
    this.db
      .prepare(
        `UPDATE files SET version = ?, media_type = ?, size_bytes = ?, sha256 = ?, updated_at_ms = ?
         WHERE account_id = ? AND file_id = ?`,
      )
      .run(nextVersion, input.mediaType, input.bytes.length, sha256, now, accountId, input.fileId);

    this.db
      .prepare(
        `INSERT INTO file_versions (account_id, file_id, version, media_type, size_bytes, sha256, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(accountId, input.fileId, nextVersion, input.mediaType, input.bytes.length, sha256, now);

    const fileInfo: FileInfo = {
      file_id: input.fileId,
      version: nextVersion,
      name: existing.name,
      media_type: input.mediaType,
      size_bytes: input.bytes.length,
      editable: existing.editable === 1,
    };
    const receipt: Receipt = {
      operation_id: input.operationId,
      method: "file.replace",
      status: "accepted",
      effect: { kind: "file", file: fileInfo },
    };
    this.store.saveOperationReceipt(accountId, receipt);
    return { receipt, replayed: false };
  }

  getFileInfo(accountId: string, fileId: string, version?: string): FileInfo {
    if (!isSafePathSegment(fileId)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "Invalid file_id");
    }
    const row = this.db
      .prepare("SELECT * FROM files WHERE account_id = ? AND file_id = ?")
      .get(accountId, fileId) as FileRecordRow | undefined;
    if (!row) {
      throw new Hmc1ProtocolError("NOT_FOUND", `File ${fileId} not found`);
    }
    if (!version || version === row.version) {
      return this.toFileInfo(row);
    }
    if (!isSafePathSegment(version)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "Invalid version");
    }
    const ver = this.db
      .prepare("SELECT media_type, size_bytes FROM file_versions WHERE account_id = ? AND file_id = ? AND version = ?")
      .get(accountId, fileId, version) as { media_type: string; size_bytes: number } | undefined;
    if (!ver) {
      throw new Hmc1ProtocolError("NOT_FOUND", `Version ${version} of file ${fileId} not found`);
    }
    return {
      file_id: row.file_id,
      version,
      name: row.name,
      media_type: ver.media_type,
      size_bytes: ver.size_bytes,
      editable: row.editable === 1,
    };
  }

  getVersionBytes(
    accountId: string,
    fileId: string,
    version: string,
  ): { bytes: Buffer; mediaType: string; sizeBytes: number; sha256: string } {
    if (!isSafePathSegment(fileId) || !isSafePathSegment(version)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "Invalid file_id or version");
    }
    const ver = this.db
      .prepare("SELECT media_type, size_bytes, sha256 FROM file_versions WHERE account_id = ? AND file_id = ? AND version = ?")
      .get(accountId, fileId, version) as { media_type: string; size_bytes: number; sha256: string } | undefined;
    if (!ver) {
      throw new Hmc1ProtocolError("NOT_FOUND", `File ${fileId} version ${version} not found`);
    }
    const p = this.blobPath(fileId, version);
    if (!fs.existsSync(p)) {
      throw new Hmc1ProtocolError("NOT_FOUND", "File content missing on disk");
    }
    return {
      bytes: fs.readFileSync(p),
      mediaType: ver.media_type,
      sizeBytes: ver.size_bytes,
      sha256: ver.sha256,
    };
  }

  async handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
    accountId: string,
  ): Promise<boolean> {
    if (!pathname.startsWith("/mobile/v1/files")) {
      return false;
    }

    try {
      // POST /mobile/v1/files
      if (req.method === "POST" && pathname === "/mobile/v1/files") {
        const key = req.headers["idempotency-key"];
        const opId = Array.isArray(key) ? key[0] : key;
        if (!isLowercaseUuidV4(opId)) {
          sendJson(res, 400, { error: makeFault("INVALID_ARGUMENT", "Idempotency-Key must be a lowercase UUID v4") });
          return true;
        }
        const rawBody = await readBodyBuffer(req, MAX_HTTP_UPLOAD_BYTES);
        let parsed;
        try {
          parsed = parseMultipartFile(rawBody, req.headers["content-type"]);
        } catch (err) {
          sendJson(res, 400, {
            error: makeFault("INVALID_ARGUMENT", err instanceof Error ? err.message : "Invalid multipart upload"),
          });
          return true;
        }
        const { receipt } = this.createFile(accountId, {
          operationId: opId,
          name: parsed.name,
          mediaType: parsed.mediaType,
          bytes: parsed.bytes,
        });
        sendJson(res, 201, receipt);
        return true;
      }

      // GET /mobile/v1/files/{file_id}/versions/{version}
      const verMatch = pathname.match(/^\/mobile\/v1\/files\/([^/]+)\/versions\/([^/]+)$/);
      if (req.method === "GET" && verMatch) {
        const fileId = decodeURIComponent(verMatch[1]!);
        const version = decodeURIComponent(verMatch[2]!);
        const data = this.getVersionBytes(accountId, fileId, version);
        res.writeHead(200, {
          "content-type": data.mediaType,
          "content-length": String(data.bytes.length),
          etag: `"${version}"`,
          "cache-control": "private, max-age=31536000, immutable",
        });
        res.end(data.bytes);
        return true;
      }

      // GET or PUT /mobile/v1/files/{file_id}
      const fileMatch = pathname.match(/^\/mobile\/v1\/files\/([^/]+)$/);
      if (fileMatch) {
        const fileId = decodeURIComponent(fileMatch[1]!);
        if (req.method === "GET") {
          const info = this.getFileInfo(accountId, fileId);
          sendJson(res, 200, info);
          return true;
        }
        if (req.method === "PUT") {
          const key = req.headers["idempotency-key"];
          const opId = Array.isArray(key) ? key[0] : key;
          if (!isLowercaseUuidV4(opId)) {
            sendJson(res, 400, { error: makeFault("INVALID_ARGUMENT", "Idempotency-Key must be a lowercase UUID v4") });
            return true;
          }
          const ifMatchRaw = req.headers["if-match"];
          const ifMatch = Array.isArray(ifMatchRaw) ? ifMatchRaw[0] : ifMatchRaw;
          if (!ifMatch || ifMatch.trim() === "") {
            sendJson(res, 400, { error: makeFault("INVALID_ARGUMENT", "If-Match header is required") });
            return true;
          }
          const mediaType = (req.headers["content-type"]?.split(";")[0]?.trim()) || "application/octet-stream";
          const bytes = await readBodyBuffer(req, MAX_HTTP_UPLOAD_BYTES);
          const { receipt } = this.replaceFile(accountId, {
            operationId: opId,
            fileId,
            ifMatch: ifMatch.trim(),
            mediaType,
            bytes,
          });
          sendJson(res, 200, receipt);
          return true;
        }
      }

      sendJson(res, 404, { error: makeFault("NOT_FOUND", "Unknown file route") });
      return true;
    } catch (err) {
      if (err instanceof Hmc1ProtocolError) {
        const status =
          err.fault.code === "FORBIDDEN" ? 403 : err.fault.code === "NOT_FOUND"
            ? 404
            : err.fault.code === "CONFLICT"
              ? 409
              : err.fault.code === "STALE_TARGET"
                ? 412
                : err.fault.code === "TOO_LARGE"
                  ? 413
                  : 400;
        sendJson(res, status, { error: err.fault });
        return true;
      }
      sendJson(res, 500, { error: makeFault("UNAVAILABLE", err instanceof Error ? err.message : "File error") });
      return true;
    }
  }

  private handleTransferBegin(params: Record<string, unknown>, session: Hmc1Session) {
    assertNoUnknownKeys(params, BEGIN_KEYS, "file.transfer.begin");
    if (!isLowercaseUuidV4(params.operation_id)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "operation_id must be a lowercase UUID v4");
    }
    if (typeof params.name !== "string" || params.name.trim() === "") {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "name must be a non-empty string");
    }
    if (typeof params.media_type !== "string" || params.media_type.trim() === "") {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "media_type must be a non-empty string");
    }
    if (typeof params.size_bytes !== "number" || !Number.isInteger(params.size_bytes) || params.size_bytes < 0) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "size_bytes must be a non-negative integer");
    }
    if (typeof params.sha256 !== "string" || !SHA256_HEX_RE.test(params.sha256)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "sha256 must be a 64-char lowercase hex string");
    }

    checkSize(params.size_bytes);
    // One upload per connection; a new begin replaces any unfinished one.
    this.activeTransfers.set(session, {
      operationId: params.operation_id,
      name: sanitizeFilename(params.name),
      mediaType: params.media_type,
      expectedSize: params.size_bytes,
      expectedSha256: params.sha256,
      chunks: [],
      receivedBytes: 0,
    });
    return { offset: 0 };
  }

  private handleTransferAppend(params: Record<string, unknown>, session: Hmc1Session) {
    assertNoUnknownKeys(params, APPEND_KEYS, "file.transfer.append");
    if (!isLowercaseUuidV4(params.operation_id)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "operation_id must be a lowercase UUID v4");
    }
    if (typeof params.offset !== "number" || !Number.isInteger(params.offset) || params.offset < 0) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "offset must be a non-negative integer");
    }
    if (typeof params.data !== "string") {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "data must be a base64 string");
    }

    const active = this.activeTransfers.get(session);
    if (!active || active.operationId !== params.operation_id) {
      throw new Hmc1ProtocolError("NOT_FOUND", "No active transfer for operation_id");
    }
    if (params.offset !== active.receivedBytes) {
      throw new Hmc1ProtocolError(
        "CONFLICT",
        `Expected offset ${active.receivedBytes}, got ${params.offset}`,
      );
    }

    const chunk = Buffer.from(params.data, "base64");
    if (chunk.length > MAX_CHUNK_BYTES) {
      throw new Hmc1ProtocolError("TOO_LARGE", `Chunk exceeds ${MAX_CHUNK_BYTES} raw bytes`);
    }
    if (active.receivedBytes + chunk.length > active.expectedSize) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "Transfer exceeds declared size_bytes");
    }

    active.chunks.push(chunk);
    active.receivedBytes += chunk.length;
    return { offset: active.receivedBytes };
  }

  private handleTransferCommit(params: Record<string, unknown>, session: Hmc1Session): Receipt {
    assertNoUnknownKeys(params, COMMIT_KEYS, "file.transfer.commit");
    if (!isLowercaseUuidV4(params.operation_id)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "operation_id must be a lowercase UUID v4");
    }

    // Check replay first if already committed
    const existing = this.store.getOperation(session.accountId, params.operation_id);
    const active = this.activeTransfers.get(session);
    if (!active || active.operationId !== params.operation_id) {
      if (existing && existing.method === "file.upload") {
        return existing;
      }
      throw new Hmc1ProtocolError("NOT_FOUND", "No active transfer to commit for operation_id");
    }

    if (active.receivedBytes !== active.expectedSize) {
      throw new Hmc1ProtocolError(
        "INVALID_ARGUMENT",
        `Size mismatch: received ${active.receivedBytes} bytes, expected ${active.expectedSize}`,
      );
    }

    const fullBytes = Buffer.concat(active.chunks);
    const actualSha = crypto.createHash("sha256").update(fullBytes).digest("hex");
    if (actualSha !== active.expectedSha256) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "SHA-256 checksum mismatch");
    }

    this.activeTransfers.delete(session);
    const { receipt } = this.createFile(session.accountId, {
      operationId: active.operationId,
      name: active.name,
      mediaType: active.mediaType,
      bytes: fullBytes,
    });
    return receipt;
  }

  private handleTransferCancel(params: Record<string, unknown>, session: Hmc1Session) {
    assertNoUnknownKeys(params, CANCEL_KEYS, "file.transfer.cancel");
    if (!isLowercaseUuidV4(params.operation_id)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "operation_id must be a lowercase UUID v4");
    }
    const active = this.activeTransfers.get(session);
    if (active && active.operationId === params.operation_id) {
      this.activeTransfers.delete(session);
    }
    return { cancelled: true };
  }

  private handleTransferRead(params: Record<string, unknown>, session: Hmc1Session) {
    assertNoUnknownKeys(params, READ_KEYS, "file.transfer.read");
    if (!isValidId(params.file_id) || !isValidId(params.version)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "file_id and version are required");
    }
    if (typeof params.offset !== "number" || !Number.isInteger(params.offset) || params.offset < 0) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "offset must be a non-negative integer");
    }

    const data = this.getVersionBytes(session.accountId, params.file_id, params.version);
    if (params.offset > data.sizeBytes) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "offset exceeds size_bytes");
    }
    const slice = data.bytes.subarray(params.offset, Math.min(data.sizeBytes, params.offset + MAX_CHUNK_BYTES));
    return {
      offset: params.offset,
      size_bytes: data.sizeBytes,
      media_type: data.mediaType,
      sha256: data.sha256,
      data: slice.toString("base64"),
    };
  }

  private handleTransferInfo(params: Record<string, unknown>, session: Hmc1Session): FileInfo {
    assertNoUnknownKeys(params, INFO_KEYS, "file.transfer.info");
    if (!isValidId(params.file_id)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "file_id is required");
    }
    if (params.version !== undefined && !isValidId(params.version)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "version must be a valid ID");
    }
    return this.getFileInfo(session.accountId, params.file_id, params.version as string | undefined);
  }

  private parseListParams(params: Record<string, unknown>, method: string): { offset: number; limit: number } {
    assertNoUnknownKeys(params, LIST_KEYS, method);
    const offset = params.cursor !== undefined ? decodeListCursor(String(params.cursor)) : 0;
    let limit = 30;
    if (params.limit !== undefined) {
      if (typeof params.limit !== "number" || !Number.isInteger(params.limit) || params.limit < 1 || params.limit > 100) {
        throw new Hmc1ProtocolError("INVALID_ARGUMENT", "limit must be an integer between 1 and 100");
      }
      limit = params.limit;
    }
    return { offset, limit };
  }

  private handleArtifactList(params: Record<string, unknown>, session: Hmc1Session) {
    const { offset, limit } = this.parseListParams(params, "artifact.list");
    const rows = this.db
      .prepare("SELECT * FROM files WHERE account_id = ? ORDER BY updated_at_ms DESC, file_id ASC LIMIT ? OFFSET ?")
      .all(session.accountId, limit + 1, offset) as unknown as FileRecordRow[];
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    return {
      items: page.map((r) => this.toFileInfo(r)),
      next_cursor: hasMore ? encodeListCursor(offset + limit) : null,
    };
  }

  private handleArtifactListRecent(params: Record<string, unknown>, session: Hmc1Session) {
    const { offset, limit } = this.parseListParams(params, "artifact.listRecent");
    const rows = this.db
      .prepare("SELECT * FROM files WHERE account_id = ? ORDER BY COALESCE(delivered_at_ms, updated_at_ms) DESC, file_id ASC LIMIT ? OFFSET ?")
      .all(session.accountId, limit + 1, offset) as unknown as FileRecordRow[];
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    return {
      items: page.map((r) => ({
        info: this.toFileInfo(r),
        delivered_at_ms: r.delivered_at_ms,
      })),
      next_cursor: hasMore ? encodeListCursor(offset + limit) : null,
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      // ignore
    }
    this.db.close();
  }
}
