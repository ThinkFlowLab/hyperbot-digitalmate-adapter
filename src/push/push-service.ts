import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Hmc1Gateway, Hmc1Session } from "../hmc1/transport.js";
import { assertNoUnknownKeys, Hmc1ProtocolError, isValidId } from "../hmc1/validation.js";

export interface PushEvent {
  dedupKey: string;
  kind: "run_completed" | "interaction_needed" | "schedule_fired";
  title: string;
  body: string;
  target: { kind: "home" } | { kind: "task" | "interaction"; id: string };
}

export interface PushRegistration {
  account_id: string;
  instance_id: string;
  token: string;
  profile_id: string;
  generation: number;
  revoked: number;
  updated_at_ms: number;
}

const PUSH_REGISTER_KEYS = new Set(["instance_id", "token", "profile_id", "generation"]);
const PUSH_REVOKE_KEYS = new Set(["instance_id", "generation", "profile_id"]);

export function validatePushOrigin(rawOrigin: string, allowInsecureLocalhost = false): string {
  let parsed: URL;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    throw new Error("Invalid DIGITALMATE_PUSH_ORIGIN URL");
  }
  const isLocal = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  if (parsed.protocol !== "https:" && !(allowInsecureLocalhost && isLocal && parsed.protocol === "http:")) {
    throw new Error("Push origin must use HTTPS");
  }
  return parsed.origin;
}

export function redactPushPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const clone: Record<string, unknown> = { ...payload };
  if (typeof clone.token === "string") clone.token = "[REDACTED]";
  if (typeof clone.authorization === "string") clone.authorization = "[REDACTED]";
  return clone;
}

export interface PushServiceOptions {
  workspaceDir: string;
  workspaceId?: string;
  pushOrigin?: string;
  allowInsecureLocalhost?: boolean;
  gateway: Hmc1Gateway;
  getWorkloadToken: () => string | null;
  fetchImpl?: typeof fetch;
  maxRetries?: number;
  retryDelayMs?: number;
}

export class PushService {
  private readonly db: DatabaseSync;
  private readonly workspaceId: string;
  private readonly pushOrigin: string | null;
  private readonly getWorkloadToken: () => string | null;
  private readonly fetchImpl: typeof fetch;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private closed = false;

  constructor(options: PushServiceOptions) {
    this.workspaceId = options.workspaceId ?? "w-local";
    this.pushOrigin = options.pushOrigin
      ? validatePushOrigin(options.pushOrigin, options.allowInsecureLocalhost)
      : null;
    this.getWorkloadToken = options.getWorkloadToken;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.maxRetries = options.maxRetries ?? 2;
    this.retryDelayMs = options.retryDelayMs ?? 100;

    const dbPath = path.join(options.workspaceDir, "adapter", "push.sqlite");
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS push_registrations (
        account_id TEXT NOT NULL,
        instance_id TEXT NOT NULL,
        token TEXT NOT NULL,
        profile_id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (account_id, instance_id)
      );

      CREATE TABLE IF NOT EXISTS push_dedup (
        dedup_key TEXT PRIMARY KEY,
        sent_at_ms INTEGER NOT NULL
      );
    `);

    // Revocation must still be possible after the delivery gateway goes offline.
    options.gateway.registerMethod("push.revoke", (p, s) => this.handlePushRevoke(p, s));
    if (this.pushOrigin) options.gateway.registerMethod("push.register", (p, s) => this.handlePushRegister(p, s));
  }

  private validateDevice(params: Record<string, unknown>, requireProfile: boolean) {
    if (!isValidId(params.instance_id) || params.instance_id.length < 8)
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "Invalid push instance");
    const profile = params.profile_id;
    if ((requireProfile || profile !== undefined) &&
        (!isValidId(profile) || profile.length < 8 || profile.length > 64))
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "Invalid push profile");
    if (typeof params.generation !== "number" || !Number.isSafeInteger(params.generation) || params.generation < 1)
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "Invalid push generation");
    return { instance:params.instance_id, generation:params.generation, profile:typeof profile==="string"?profile:"" };
  }

  private handlePushRegister(params: Record<string, unknown>, session: Hmc1Session) {
    assertNoUnknownKeys(params, PUSH_REGISTER_KEYS, "push.register");
    const { instance, generation, profile } = this.validateDevice(params, true);
    const token = params.token;
    if (typeof token !== "string" || !token.trim() || token.length < 16 || token.length > 4096)
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "Invalid push token");

    const result = this.db
      .prepare(
        `INSERT INTO push_registrations (account_id, instance_id, token, profile_id, generation, revoked, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, 0, ?)
         ON CONFLICT(account_id, instance_id) DO UPDATE SET
           token = excluded.token,
           profile_id = excluded.profile_id,
           generation = excluded.generation,
           revoked = 0,
           updated_at_ms = excluded.updated_at_ms
         WHERE excluded.generation > push_registrations.generation`,
      )
      .run(session.accountId, instance, token, profile, generation, Date.now());
    if (!result.changes) {
      // Only a byte-identical replay of a live binding may succeed without writing.
      const current = this.db.prepare("SELECT generation, revoked, token, profile_id FROM push_registrations WHERE account_id=? AND instance_id=?")
        .get(session.accountId, instance);
      if (!current || current.generation !== generation || current.revoked)
        throw new Hmc1ProtocolError("STALE_TARGET", "Push registration superseded");
      if (current.token !== token || current.profile_id !== profile)
        throw new Hmc1ProtocolError("CONFLICT", "Push binding changed within a generation");
    }

    return {
      instance_id: params.instance_id,
      generation: params.generation,
      status: "registered" as const,
      push_enabled: true,
      workspace_id: this.workspaceId,
      principal_id: session.accountId,
    };
  }

  private handlePushRevoke(params: Record<string, unknown>, session: Hmc1Session) {
    assertNoUnknownKeys(params, PUSH_REVOKE_KEYS, "push.revoke");
    const { instance, generation } = this.validateDevice(params, false);
    // A revoke can arrive before registration. Keep its generation even then.
    const result = this.db.prepare(`INSERT INTO push_registrations
      (account_id, instance_id, token, profile_id, generation, revoked, updated_at_ms)
      VALUES (?, ?, '', '', ?, 1, ?)
      ON CONFLICT(account_id, instance_id) DO UPDATE SET
        token='', profile_id='', generation=excluded.generation, revoked=1, updated_at_ms=excluded.updated_at_ms
      WHERE excluded.generation >= push_registrations.generation`)
      .run(session.accountId, instance, generation, Date.now());
    if (!result.changes) throw new Hmc1ProtocolError("STALE_TARGET", "Push revocation superseded");

    return {
      instance_id: params.instance_id,
      generation: params.generation,
      status: "revoked" as const,
      push_enabled: false,
    };
  }

  listActiveRegistrations(accountId: string): PushRegistration[] {
    return this.db
      .prepare("SELECT * FROM push_registrations WHERE account_id = ? AND revoked = 0")
      .all(accountId) as unknown as PushRegistration[];
  }

  async sendPush(accountId: string, event: PushEvent): Promise<{ sent: number; deduplicated: boolean }> {
    if (!this.pushOrigin) {
      return { sent: 0, deduplicated: false };
    }

    const already = this.db
      .prepare("SELECT 1 FROM push_dedup WHERE dedup_key = ?")
      .get(event.dedupKey);
    if (already) {
      return { sent: 0, deduplicated: true };
    }

    const targets = this.listActiveRegistrations(accountId);
    if (targets.length === 0) {
      return { sent: 0, deduplicated: false };
    }

    const bearer = this.getWorkloadToken();
    const url = `${this.pushOrigin}/api/digitalmate/push/v1/send`;
    let sent = 0;

    for (const target of targets) {
      const payload = {
        workspace_id: this.workspaceId,
        principal_id: accountId,
        instance_id: target.instance_id,
        profile_id: target.profile_id,
        token: target.token,
        event_kind: event.kind,
        title: event.title,
        body: event.body,
        target: event.target,
        dedup_key: event.dedupKey,
      };

      let delivered = false;
      for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
        // A revoke or replacement may arrive during backoff or a previous target's send.
        if (this.closed || !this.db.prepare("SELECT 1 FROM push_registrations WHERE account_id=? AND instance_id=? AND generation=? AND revoked=0")
          .get(accountId, target.instance_id, target.generation)) break;
        try {
          const res = await this.fetchImpl(url, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
            },
            body: JSON.stringify(payload),
          });
          if (res.ok) {
            delivered = true;
            break;
          }
          if (res.status < 500) {
            break;
          }
        } catch {
          // transient error, retry
        }
        if (attempt < this.maxRetries) {
          await new Promise((r) => setTimeout(r, this.retryDelayMs * (attempt + 1)));
        }
      }
      if (delivered) sent++;
    }

    if (sent > 0) {
      this.db
        .prepare("INSERT OR IGNORE INTO push_dedup (dedup_key, sent_at_ms) VALUES (?, ?)")
        .run(event.dedupKey, Date.now());
    }
    return { sent, deduplicated: false };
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
