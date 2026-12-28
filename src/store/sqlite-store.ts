import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Change, ProjectionKind, Receipt } from "../hmc1/types.js";
import { hashPayload, Hmc1ProtocolError } from "../hmc1/validation.js";

export type DirectRun = {task:string; run:string; bot:string; chat:string; artifacts:string[]; send:string};
export type Reservation = {seq:number; op:string; task:string; run:string; attempt:number; text:string|null};



export type BeginOperationResult =
  | { kind: "new"; receipt: Receipt }
  | { kind: "replay"; receipt: Receipt }
  | { kind: "conflict" };

export interface SyncResult {
  mode: "snapshot" | "delta";
  changes: Change[];
  cursor: string;
  has_more: boolean;
}

interface DecodedCursor {
  v: 2;
  scope: string;
  rev: number;
  mode: "snapshot" | "delta";
}

function encodeCursor(c: DecodedCursor): string {
  return Buffer.from(JSON.stringify(c), "utf8").toString("base64url");
}

function decodeCursor(raw: string): DecodedCursor {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
    const obj = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
    if (
      !obj ||
      obj.v !== 2 || typeof obj.scope !== "string" ||
      typeof obj.rev !== "number" ||
      !Number.isInteger(obj.rev) ||
      obj.rev < 0 ||
      (obj.mode !== "snapshot" && obj.mode !== "delta")
    ) {
      throw new Error("bad cursor");
    }
    return parsed as DecodedCursor;
  } catch {
    throw new Hmc1ProtocolError("CURSOR_EXPIRED", "State sync cursor is expired or unrecognized");
  }
}

export class AdapterStore {
  private readonly storeId: string;
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS document_versions (
        account_id TEXT NOT NULL, kind TEXT NOT NULL, document_id TEXT NOT NULL,
        version INTEGER NOT NULL, content TEXT NOT NULL,
        PRIMARY KEY(account_id, kind, document_id, version)
      );
      CREATE TABLE IF NOT EXISTS device_receipts (
        account_id TEXT NOT NULL, command_id TEXT NOT NULL,
        token_digest TEXT NOT NULL, result_digest TEXT NOT NULL,
        PRIMARY KEY(account_id, command_id)
      );
      CREATE TABLE IF NOT EXISTS mobile_metrics (
        account_id TEXT NOT NULL, trace_digest TEXT NOT NULL, content_digest TEXT NOT NULL,
        measurements TEXT NOT NULL, PRIMARY KEY(account_id, trace_digest)
      );
      CREATE TABLE IF NOT EXISTS account_meta (
        account_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS home_bot (
        slot INTEGER PRIMARY KEY CHECK(slot=1), bot_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS conversation_bindings (
        account_id TEXT NOT NULL, target TEXT NOT NULL, bot_id TEXT NOT NULL,
        generation INTEGER NOT NULL, creation_key TEXT NOT NULL UNIQUE,
        conversation_id TEXT UNIQUE,
        PRIMARY KEY(account_id, target, bot_id, generation)
      );

      CREATE TABLE IF NOT EXISTS feed_positions (
        account TEXT NOT NULL, feed TEXT NOT NULL, position INTEGER NOT NULL, PRIMARY KEY(account,feed)
      );
      CREATE TABLE IF NOT EXISTS stop_intents (
        account_id TEXT NOT NULL, send_id TEXT NOT NULL, stop_id TEXT NOT NULL,
        PRIMARY KEY(account_id, send_id, stop_id)
      );
      CREATE TABLE IF NOT EXISTS direct_runs (
        account TEXT NOT NULL, task TEXT NOT NULL, run TEXT NOT NULL, bot TEXT NOT NULL,
        chat TEXT NOT NULL, artifacts TEXT NOT NULL, send TEXT NOT NULL,
        PRIMARY KEY(account,task), UNIQUE(account,run)
      );
      CREATE TABLE IF NOT EXISTS direct_successors (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL, op TEXT NOT NULL,
        task TEXT NOT NULL, run TEXT NOT NULL, attempt INTEGER NOT NULL, text TEXT,
        UNIQUE(account,task), UNIQUE(account,op)
      );
      CREATE TABLE IF NOT EXISTS steering_links (
        account TEXT NOT NULL, op TEXT NOT NULL, run TEXT NOT NULL, attempt INTEGER NOT NULL, native_id TEXT NOT NULL,
        PRIMARY KEY(account,op)
      );
      CREATE TABLE IF NOT EXISTS connection_attempts (
        account_id TEXT NOT NULL, attempt_id TEXT NOT NULL, provider TEXT NOT NULL,
        cancelled INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(account_id, attempt_id)
      );
      CREATE TABLE IF NOT EXISTS operations (
        account_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        method TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        status TEXT NOT NULL,
        receipt_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (account_id, operation_id)
      );

      CREATE TABLE IF NOT EXISTS projections (
        account_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        object_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        deleted INTEGER NOT NULL DEFAULT 0,
        value_json TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (account_id, kind, object_id)
      );

      CREATE TABLE IF NOT EXISTS sync_identity (
        slot INTEGER PRIMARY KEY CHECK(slot=1), store_id TEXT NOT NULL
      );
      INSERT OR IGNORE INTO sync_identity VALUES (1, lower(hex(randomblob(16))));

      CREATE INDEX IF NOT EXISTS idx_active_tasks_by_bot
        ON projections (account_id, json_extract(value_json, '$.bee_id'))
        WHERE kind = 'task' AND deleted = 0;
      CREATE INDEX IF NOT EXISTS idx_projections_account_rev
        ON projections (account_id, revision);
    `);
    this.storeId = String(this.db.prepare("SELECT store_id FROM sync_identity WHERE slot=1").get()!.store_id);
  }

  transaction<T>(body: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = body();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  // The workspace, like the upstream database, belongs to one activated owner.
  homeBot(): string | undefined {
    return this.db.prepare("SELECT bot_id FROM home_bot WHERE slot=1").get()?.bot_id as string | undefined;
  }

  bindHomeBot(botId: string): void {
    this.db.prepare("INSERT OR REPLACE INTO home_bot VALUES (1, ?)").run(botId);
  }

  // Persist the key before the HTTP call, including across a lost creation response.
  conversationBinding(account: string, target: string, bot: string, generation: number) {
    this.db.prepare(`INSERT OR IGNORE INTO conversation_bindings
      (account_id, target, bot_id, generation, creation_key) VALUES (?, ?, ?, ?, ?)`)
      .run(account, target, bot, generation, crypto.randomUUID());
    return this.db.prepare(`SELECT creation_key, conversation_id FROM conversation_bindings
      WHERE account_id=? AND target=? AND bot_id=? AND generation=?`)
      .get(account, target, bot, generation) as { creation_key: string; conversation_id: string | null };
  }

  bindConversation(key: string, id: string): void {
    this.db.prepare("UPDATE conversation_bindings SET conversation_id=? WHERE creation_key=?").run(id, key);
  }

  feedPosition(account:string,feed:string):number {
    return Number(this.db.prepare("SELECT position FROM feed_positions WHERE account=? AND feed=?").get(account,feed)?.position??0);
  }

  advanceFeed(account:string,feed:string,position:number) {
    this.db.prepare("INSERT INTO feed_positions VALUES(?,?,?) ON CONFLICT(account,feed) DO UPDATE SET position=max(position,excluded.position)").run(account,feed,position);
  }

  appendDocument(account:string, kind:"report"|"plan", id:string, version:number, content:unknown) {
    this.db.prepare("INSERT INTO document_versions VALUES(?,?,?,?,?)")
      .run(account,kind,id,version,JSON.stringify(content));
  }

  document<T>(account:string, kind:"report"|"plan", id:string, version:number):T|undefined {
    const row=this.db.prepare("SELECT content FROM document_versions WHERE account_id=? AND kind=? AND document_id=? AND version=?")
      .get(account,kind,id,version);
    return row ? JSON.parse(String(row.content)) as T : undefined;
  }

  recordMetrics(account:string, rows:{id:string;digest:string;measurements:string}[]) {
    return this.transaction(()=>{
      let accepted=0;
      const find=this.db.prepare("SELECT content_digest FROM mobile_metrics WHERE account_id=? AND trace_digest=?");
      const add=this.db.prepare("INSERT INTO mobile_metrics VALUES(?,?,?,?)");
      for (const row of rows) {
        const previous=find.get(account,row.id);
        if (previous) {
          if (previous.content_digest!==row.digest) throw new Hmc1ProtocolError("CONFLICT","Diagnostic trace changed");
          continue;
        }
        add.run(account,row.id,row.digest,row.measurements);
        accepted++;
      }
      this.db.prepare(`DELETE FROM mobile_metrics WHERE rowid IN
        (SELECT rowid FROM mobile_metrics WHERE account_id=? ORDER BY rowid DESC LIMIT -1 OFFSET 1000)`).run(account);
      return accepted;
    });
  }

  skillTarget(account: string) {
    const rows = this.db.prepare(`SELECT b.bot_id AS bot, b.conversation_id AS chat, b.target, b.generation
      FROM conversation_bindings b JOIN projections p
        ON p.account_id=b.account_id AND p.kind='context' AND p.object_id='home' AND p.deleted=0
        AND json_extract(p.value_json,'$.generation')=b.generation
      WHERE b.account_id=? AND b.target = 'home' AND b.conversation_id IS NOT NULL
      LIMIT 2`).all(account) as Array<{bot:string;chat:string;target:string;generation:number}>;
    const row = rows.length === 1 ? rows[0] : undefined;
    const home = this.homeBot();
    if (home && row?.bot !== home) return undefined;
    return row && {bot:row.bot, chat:row.chat, generation:row.generation};
  }

  currentTarget(account:string,conversation:string,bot:string): string | undefined {
    return this.db.prepare(`SELECT b.target FROM conversation_bindings b JOIN projections p
      ON p.account_id=b.account_id AND p.kind='context' AND p.object_id=b.target AND p.deleted=0
      AND json_extract(p.value_json,'$.generation')=b.generation
      WHERE b.account_id=? AND b.conversation_id=? AND b.bot_id=?`).get(account,conversation,bot)?.target as string|undefined;
  }

  // Only a live, validated command can create a receipt. A retry proves the
  // same account, token and result, without retaining any device payload.
  deviceReceipt(account:string, command:string, token:string, result:Record<string,unknown>, first:boolean) {
    const digest = hashPayload(token);
    if (first) {
      this.db.prepare("INSERT INTO device_receipts VALUES (?,?,?,?)")
        .run(account,command,digest,hashPayload(result));
      return;
    }
    const row = this.db.prepare("SELECT token_digest,result_digest FROM device_receipts WHERE account_id=? AND command_id=?")
      .get(account,command);
    if (!row || row.token_digest !== digest)
      throw new Hmc1ProtocolError("NOT_FOUND","Unknown or expired device command");
    if (row.result_digest !== hashPayload(result))
      throw new Hmc1ProtocolError("CONFLICT","Device command already has a different result");
  }

  expireTaskInteractions(account: string, task: string): void {
    const rows = this.db.prepare(`SELECT object_id, value_json FROM projections
      WHERE account_id = ? AND kind = 'interaction' AND deleted = 0
      AND json_extract(value_json, '$.task_id') = ?
      AND json_extract(value_json, '$.status') = 'open'`).all(account, task);
    for (const row of rows) {
      this.upsertObject(account, "interaction", String(row.object_id), {
        ...JSON.parse(String(row.value_json)), status: "expired",
      });
    }
  }

  pendingReplies(account:string):string[] {
    return this.db.prepare("SELECT object_id FROM projections WHERE account_id=? AND kind='reply' AND deleted=0 AND json_extract(value_json,'$.status') IN ('waiting','streaming')").all(account).map(r=>String(r.object_id));
  }

  private nextRevision(accountId: string): number {
    this.db
      .prepare(
        `INSERT INTO account_meta (account_id, revision) VALUES (?, 1)
         ON CONFLICT(account_id) DO UPDATE SET revision = revision + 1`,
      )
      .run(accountId);
    const row = this.db
      .prepare("SELECT revision FROM account_meta WHERE account_id = ?")
      .get(accountId) as { revision: number };
    return row.revision;
  }

  getLatestRevision(accountId: string): number {
    const row = this.db
      .prepare("SELECT revision FROM account_meta WHERE account_id = ?")
      .get(accountId) as { revision: number } | undefined;
    return row?.revision ?? 0;
  }

  beginOperation(
    accountId: string,
    operationId: string,
    method: string,
    params: Record<string, unknown>,
  ): BeginOperationResult {
    const payloadHash = hashPayload(params);
    const existing = this.db
      .prepare(
        "SELECT method, payload_hash, receipt_json FROM operations WHERE account_id = ? AND operation_id = ?",
      )
      .get(accountId, operationId) as
      | { method: string; payload_hash: string; receipt_json: string }
      | undefined;

    if (existing) {
      if (existing.method !== method || existing.payload_hash !== payloadHash) {
        return { kind: "conflict" };
      }
      return {
        kind: "replay",
        receipt: JSON.parse(existing.receipt_json) as Receipt,
      };
    }

    const now = Date.now();
    const pending: Receipt = {
      operation_id: operationId,
      method,
      status: "pending",
    };
    this.db
      .prepare(
        `INSERT INTO operations (account_id, operation_id, method, payload_hash, status, receipt_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(accountId, operationId, method, payloadHash, "pending", JSON.stringify(pending), now, now);

    if (method !== "message.send" || params.bee_id !== undefined) this.finishStops(accountId, operationId, false);
    return { kind: "new", receipt: pending };
  }

  rememberStop(account: string, send: string, stop: string): void {
    this.db.prepare("INSERT OR IGNORE INTO stop_intents VALUES (?, ?, ?)").run(account, send, stop);
  }

  pendingStops(account: string, send: string): string[] {
    return this.db.prepare("SELECT stop_id FROM stop_intents WHERE account_id=? AND send_id=?")
      .all(account, send).map(row => String(row.stop_id));
  }

  finishStops(account: string, send: string, valid: boolean): void {
    for (const id of this.pendingStops(account, send)) {
      const base = {operation_id:id, method:"reply.stop"};
      this.saveOperationReceipt(account, valid
        ? {...base,status:"accepted",effect:{kind:"reply",send_operation_id:send}}
        : {...base,status:"rejected",error:{code:"STALE_TARGET",message:"Not a Home send",trace_id:crypto.randomUUID()}});
    }
    this.db.prepare("DELETE FROM stop_intents WHERE account_id=? AND send_id=?").run(account,send);
  }

  bindDirect(account:string,b:DirectRun) {
    this.db.prepare(`INSERT INTO direct_runs VALUES(?,?,?,?,?,?,?) ON CONFLICT(account,task) DO UPDATE SET
      run=excluded.run, artifacts=excluded.artifacts, send=excluded.send`)
      .run(account,b.task,b.run,b.bot,b.chat,JSON.stringify(b.artifacts),b.send);
  }

  direct(account:string,id:string,by:"task"|"run"="task"):DirectRun|undefined {
    const row=this.db.prepare("SELECT task,run,bot,chat,artifacts,send FROM direct_runs WHERE account=? AND "+
      (by==="task"?"task":"run")+"=?").get(account,id) as (Omit<DirectRun,"artifacts">&{artifacts:string})|undefined;
    return row && {...row,artifacts:JSON.parse(row.artifacts)};
  }

  reserveDirect(account:string,r:Omit<Reservation,"seq">) {
    return Number(this.db.prepare("INSERT INTO direct_successors(account,op,task,run,attempt,text) VALUES(?,?,?,?,?,?)")
      .run(account,r.op,r.task,r.run,r.attempt,r.text).lastInsertRowid);
  }

  reservations(account:string):Reservation[] {
    return this.db.prepare("SELECT seq,op,task,run,attempt,text FROM direct_successors WHERE account=? ORDER BY seq")
      .all(account) as Reservation[];
  }

  finishDirect(account:string,op:string) {
    this.db.prepare("DELETE FROM direct_successors WHERE account=? AND op=?").run(account,op);
  }

  removeDirect(account:string,task:string) {
    this.db.prepare("DELETE FROM direct_runs WHERE account=? AND task=?").run(account,task);
  }

  linkSteering(account:string,op:string,run:string,attempt:number,id:string) {
    this.db.prepare("INSERT INTO steering_links VALUES(?,?,?,?,?)").run(account,op,run,attempt,id);
  }

  steeringLink(account:string,op:string) {
    return this.db.prepare("SELECT run,attempt,native_id FROM steering_links WHERE account=? AND op=?")
      .get(account,op) as {run:string;attempt:number;native_id:string}|undefined;
  }

  // Keep the receipt and its recovery metadata together. Consent URLs and
  // codes are process-local and never copied to the durable operations log.
  saveAttempt(account: string, attempt: string, provider: string, cancelled: boolean, receipt: Receipt) {
    this.transaction(() => {
      this.db.prepare(`INSERT INTO connection_attempts VALUES (?, ?, ?, ?)
        ON CONFLICT(account_id, attempt_id) DO UPDATE SET cancelled=1 WHERE excluded.cancelled=1`)
        .run(account, attempt, provider, Number(cancelled));
      this.saveOperationReceipt(account,receipt);
    });
  }

  attemptMetadata(account: string, attempt: string) {
    return this.db.prepare("SELECT provider, cancelled FROM connection_attempts WHERE account_id=? AND attempt_id=?")
      .get(account,attempt) as {provider:string;cancelled:number}|undefined;
  }

  saveOperationReceipt(accountId: string, receipt: Receipt): void {
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE operations SET status = ?, receipt_json = ?, updated_at = ?
         WHERE account_id = ? AND operation_id = ?`,
      )
      .run(receipt.status, JSON.stringify(receipt), now, accountId, receipt.operation_id);
  }

  getOperation(accountId: string, operationId: string): Receipt | null {
    const row = this.db
      .prepare("SELECT receipt_json FROM operations WHERE account_id = ? AND operation_id = ?")
      .get(accountId, operationId) as { receipt_json: string } | undefined;
    return row ? (JSON.parse(row.receipt_json) as Receipt) : null;
  }

  upsertObject(
    accountId: string,
    kind: ProjectionKind,
    objectId: string,
    value: Record<string, unknown>,
  ): { revision: number } {
    const rev = this.nextRevision(accountId);
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO projections (account_id, kind, object_id, revision, deleted, value_json, updated_at)
         VALUES (?, ?, ?, ?, 0, ?, ?)
         ON CONFLICT(account_id, kind, object_id) DO UPDATE SET
           revision = excluded.revision,
           deleted = 0,
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`,
      )
      .run(accountId, kind, objectId, rev, JSON.stringify(value), now);
    return { revision: rev };
  }

  deleteObject(accountId: string, kind: ProjectionKind, objectId: string): { revision: number } {
    const rev = this.nextRevision(accountId);
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO projections (account_id, kind, object_id, revision, deleted, value_json, updated_at)
         VALUES (?, ?, ?, ?, 1, NULL, ?)
         ON CONFLICT(account_id, kind, object_id) DO UPDATE SET
           revision = excluded.revision,
           deleted = 1,
           value_json = NULL,
           updated_at = excluded.updated_at`,
      )
      .run(accountId, kind, objectId, rev, now);
    return { revision: rev };
  }

  getObject<T extends Record<string, unknown> = Record<string, unknown>>(
    accountId: string,
    kind: ProjectionKind,
    objectId: string,
  ): { revision: number; value: T; deleted: boolean } | null {
    const row = this.db
      .prepare(
        "SELECT revision, deleted, value_json FROM projections WHERE account_id = ? AND kind = ? AND object_id = ?",
      )
      .get(accountId, kind, objectId) as
      | { revision: number; deleted: number; value_json: string | null }
      | undefined;
    if (!row) return null;
    return {
      revision: row.revision,
      deleted: row.deleted === 1,
      value: row.value_json ? (JSON.parse(row.value_json) as T) : ({} as T),
    };
  }

  listAccountIds(): string[] {
    const rows = this.db
      .prepare("SELECT DISTINCT account_id FROM projections ORDER BY account_id ASC")
      .all() as Array<{ account_id: string }>;
    return rows.map((r) => r.account_id);
  }

  // The projection is inserted at dispatch. ON CONFLICT updates preserve
  // rowid, whereas revision and updated_at advance again on completion.
  taskStates(account: string, bot: string): string[] {
    return this.db.prepare(`SELECT json_extract(value_json, '$.status') AS status
      FROM projections WHERE account_id = ? AND kind = 'task' AND deleted = 0
      AND json_extract(value_json, '$.bee_id') = ? ORDER BY rowid DESC`)
      .all(account, bot).map(row => String(row.status));
  }

  listObjects<T extends Record<string, unknown> = Record<string, unknown>>(
    accountId: string,
    kind: ProjectionKind,
  ): Array<{ objectId: string; revision: number; value: T }> {
    const rows = this.db
      .prepare(
        "SELECT object_id, revision, value_json FROM projections WHERE account_id = ? AND kind = ? AND deleted = 0 ORDER BY revision ASC",
      )
      .all(accountId, kind) as Array<{ object_id: string; revision: number; value_json: string }>;
    return rows.map((r) => ({
      objectId: r.object_id,
      revision: r.revision,
      value: JSON.parse(r.value_json) as T,
    }));
  }

  syncState(accountId: string, cursorStr: string | undefined, limit: number): SyncResult {
    const scope = hashPayload([this.storeId,accountId]).slice(0,24);
    const latestRev = this.getLatestRevision(accountId);

    if (!cursorStr) {
      const rows = this.db
        .prepare(
          `SELECT kind, object_id, revision, value_json
           FROM projections
           WHERE account_id = ? AND deleted = 0
           ORDER BY revision ASC
           LIMIT ?`,
        )
        .all(accountId, limit + 1) as Array<{
        kind: ProjectionKind;
        object_id: string;
        revision: number;
        value_json: string;
      }>;

      const hasMore = rows.length > limit;
      const page = hasMore ? rows.slice(0, limit) : rows;
      const changes: Change[] = page.map((r) => ({
        kind: r.kind,
        revision: r.revision,
        value: JSON.parse(r.value_json) as Record<string, unknown>,
      }));
      const nextRev = hasMore ? (page[page.length - 1]?.revision ?? 0) : latestRev;
      const nextCursor = encodeCursor({
        v: 2, scope,
        rev: nextRev,
        mode: hasMore ? "snapshot" : "delta",
      });
      return {
        mode: "snapshot",
        changes,
        cursor: nextCursor,
        has_more: hasMore,
      };
    }

    const decoded = decodeCursor(cursorStr);
    if (decoded.scope !== scope) throw new Hmc1ProtocolError("CURSOR_EXPIRED", "State cursor belongs to a different account or store");
    if (decoded.rev > latestRev) {
      throw new Hmc1ProtocolError("CURSOR_EXPIRED", "Cursor revision is ahead of current server state");
    }

    if (decoded.mode === "snapshot") {
      const rows = this.db
        .prepare(
          `SELECT kind, object_id, revision, value_json
           FROM projections
           WHERE account_id = ? AND deleted = 0 AND revision > ?
           ORDER BY revision ASC
           LIMIT ?`,
        )
        .all(accountId, decoded.rev, limit + 1) as Array<{
        kind: ProjectionKind;
        object_id: string;
        revision: number;
        value_json: string;
      }>;
      const hasMore = rows.length > limit;
      const page = hasMore ? rows.slice(0, limit) : rows;
      const changes: Change[] = page.map((r) => ({
        kind: r.kind,
        revision: r.revision,
        value: JSON.parse(r.value_json) as Record<string, unknown>,
      }));
      const nextRev = hasMore ? (page[page.length - 1]?.revision ?? decoded.rev) : latestRev;
      return {
        mode: "snapshot",
        changes,
        cursor: encodeCursor({ v: 2, scope, rev: nextRev, mode: hasMore ? "snapshot" : "delta" }),
        has_more: hasMore,
      };
    }

    const rows = this.db
      .prepare(
        `SELECT kind, object_id, revision, deleted, value_json
         FROM projections
         WHERE account_id = ? AND revision > ?
         ORDER BY revision ASC
         LIMIT ?`,
      )
      .all(accountId, decoded.rev, limit + 1) as Array<{
      kind: ProjectionKind;
      object_id: string;
      revision: number;
      deleted: number;
      value_json: string | null;
    }>;

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const changes: Change[] = page.map((r) =>
      r.deleted === 1
        ? { kind: r.kind, revision: r.revision, deleted_id: r.object_id }
        : {
            kind: r.kind,
            revision: r.revision,
            value: JSON.parse(r.value_json ?? "{}") as Record<string, unknown>,
          },
    );
    const nextRev = page.length > 0 ? (page[page.length - 1]?.revision ?? decoded.rev) : decoded.rev;
    return {
      mode: "delta",
      changes,
      cursor: encodeCursor({ v: 2, scope, rev: nextRev, mode: "delta" }),
      has_more: hasMore,
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      // ignore checkpoint errors on in-memory DBs
    }
    this.db.close();
  }
}
