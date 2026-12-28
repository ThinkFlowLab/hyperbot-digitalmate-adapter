import crypto from "node:crypto";
import type { Hmc1Gateway, Hmc1Session } from "../hmc1/transport.js";
import type { Receipt } from "../hmc1/types.js";
import {
  assertNoUnknownKeys,
  Hmc1ProtocolError,
  isLowercaseUuidV4,
  isValidId,
} from "../hmc1/validation.js";

export type ConnectorProvider = "feishu" | "google" | "microsoft";

export interface ConnectionRecord {
  connection_id: string;
  provider: ConnectorProvider;
  status: "active" | "disconnected";
  subscribed: boolean;
  display_name?: string;
  [key: string]: unknown;
}

export interface AuthorizationAttempt {
  attempt_id: string;
  provider: ConnectorProvider;
  status: "waiting" | "active" | "expired" | "failed" | "cancelled";
  stage?: "app" | "account" | "consent";
  url?: string;
  expires_at?: string;
  user_code?: string;
  connection_id?: string;
}

const VALID_PROVIDERS = new Set<string>(["feishu", "google", "microsoft"]);
const START_KEYS = new Set(["operation_id", "provider", "connection_id"]);
const GET_ATTEMPT_KEYS = new Set(["attempt_id"]);
const CANCEL_KEYS = new Set(["operation_id", "attempt_id"]);
const CHECK_KEYS = new Set(["connection_id"]);
const SET_KEYS = new Set(["operation_id", "connection_id", "expected_revision", "subscribed"]);
const REMOVE_KEYS = new Set(["operation_id", "connection_id", "expected_revision"]);

export interface ConnectorBridgeOptions {
  gateway: Hmc1Gateway;
  enabledProviders?: ConnectorProvider[];
  oauthCallbackUrl?: string;
}

export class ConnectorBridge {
  private readonly gateway: Hmc1Gateway;
  private readonly enabledProviders: Set<ConnectorProvider>;
  private readonly oauthCallbackUrl: string;
  private readonly attempts = new Map<string, {attempt: AuthorizationAttempt; revision?: number}>();

  constructor(options: ConnectorBridgeOptions) {
    this.gateway = options.gateway;
    this.enabledProviders = new Set(options.enabledProviders ?? []);
    this.oauthCallbackUrl = options.oauthCallbackUrl ?? "digitalmate://oauth/callback";

    this.gateway.registerMethod("connection.start", (p, s) => this.handleStart(p, s));
    this.gateway.registerMethod("connection.getAttempt", (p, s) => this.handleGetAttempt(p, s));
    this.gateway.registerMethod("connection.cancel", (p, s) => this.handleCancel(p, s));
    this.gateway.registerMethod("connection.check", (p, s) => this.handleCheck(p, s));
    this.gateway.registerMethod("connection.set", (p, s) => this.handleSet(p, s));
    this.gateway.registerMethod("connection.remove", (p, s) => this.handleRemove(p, s));
  }

  private handleStart(params: Record<string, unknown>, session: Hmc1Session): Receipt {
    assertNoUnknownKeys(params, START_KEYS, "connection.start");
    if (!isLowercaseUuidV4(params.operation_id)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "operation_id must be a lowercase UUID v4");
    }
    if (typeof params.provider !== "string" || !VALID_PROVIDERS.has(params.provider)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "Invalid provider");
    }
    const provider = params.provider as ConnectorProvider;
    const opId = params.operation_id;

    const begin = this.gateway.store.beginOperation(session.accountId, opId, "connection.start", params);
    if (begin.kind === "conflict") throw new Hmc1ProtocolError("CONFLICT", `operation_id ${opId} conflict`);
    if (begin.kind === "replay") return begin.receipt;

    if (!this.enabledProviders.has(provider)) {
      const fault = {
        code: "UNSUPPORTED" as const,
        message: `Connector provider "${provider}" is not configured in this sandbox`,
        trace_id: crypto.randomUUID(),
      };
      this.gateway.store.saveOperationReceipt(session.accountId, {
        operation_id: opId,
        method: "connection.start",
        status: "rejected",
        error: fault,
      });
      throw new Hmc1ProtocolError("UNSUPPORTED", fault.message, { trace_id: fault.trace_id });
    }

    const selected = params.connection_id;
    let revision: number | undefined;
    if (selected !== undefined) {
      if (!isValidId(selected)) throw new Hmc1ProtocolError("INVALID_ARGUMENT", "Invalid connection_id");
      const row = this.gateway.store.getObject<ConnectionRecord>(session.accountId, "connection", selected);
      if (!row || row.deleted || row.value.connection_id !== selected || row.value.provider !== provider)
        throw new Hmc1ProtocolError("NOT_FOUND", "Connection not found");
      revision = row.revision;
    }

    const attemptId = `att_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const userCode = crypto.randomBytes(4).toString("hex").toUpperCase();
    const attempt: AuthorizationAttempt = {
      attempt_id: attemptId,
      ...(selected !== undefined ? {connection_id: selected} : {}),
      provider,
      status: "waiting",
      stage: "consent",
      url: `${this.oauthCallbackUrl}?provider=${provider}&attempt=${attemptId}`,
      expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      user_code: `${userCode.slice(0, 4)}-${userCode.slice(4)}`,
    };

    const receipt: Receipt = {
      operation_id: opId,
      method: "connection.start",
      status: "accepted",
      effect: { kind: "authorization", attempt_id: attemptId },
    };
    this.gateway.store.saveAttempt(session.accountId, attemptId, provider, false, receipt);
    this.attempts.set(JSON.stringify([session.accountId,attemptId]), {attempt,revision});
    return receipt;
  }

  private lookup(account: string, attemptId: string): AuthorizationAttempt {
    const meta = this.gateway.store.attemptMetadata(account,attemptId);
    if (!meta || !VALID_PROVIDERS.has(meta.provider))
      throw new Hmc1ProtocolError("NOT_FOUND", "Authorization attempt not found");
    const key = JSON.stringify([account,attemptId]);
    const live = this.attempts.get(key);
    const current = live?.attempt;
    if (!meta.cancelled && current?.expires_at && Date.parse(current.expires_at) > Date.now()) {
      if (!current.connection_id) return current;
      const row = this.gateway.store.getObject<ConnectionRecord>(account, "connection", current.connection_id);
      if (row && !row.deleted && row.revision === live?.revision && row.value.provider === current.provider)
        return current;
    }
    // A restart discards the live challenge. Only a fresh start can issue a new one.
    this.attempts.delete(key);
    return { attempt_id:attemptId, provider:meta.provider as ConnectorProvider,
      status:meta.cancelled ? "cancelled" : "expired" };
  }

  private handleGetAttempt(params: Record<string, unknown>, session: Hmc1Session) {
    assertNoUnknownKeys(params, GET_ATTEMPT_KEYS, "connection.getAttempt");
    if (!isValidId(params.attempt_id)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "attempt_id must be a valid ID");
    }
    return this.lookup(session.accountId, params.attempt_id);
  }

  private handleCancel(params: Record<string, unknown>, session: Hmc1Session): Receipt {
    assertNoUnknownKeys(params, CANCEL_KEYS, "connection.cancel");
    if (!isLowercaseUuidV4(params.operation_id) || !isValidId(params.attempt_id)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "operation_id and attempt_id are required");
    }
    const opId = params.operation_id;
    const begin = this.gateway.store.beginOperation(session.accountId, opId, "connection.cancel", params);
    if (begin.kind === "conflict") throw new Hmc1ProtocolError("CONFLICT", `operation_id ${opId} conflict`);
    if (begin.kind === "replay") return begin.receipt;

    const att = this.lookup(session.accountId, params.attempt_id);
    if (att.status !== "waiting") throw new Hmc1ProtocolError("STALE_TARGET","Authorization attempt already closed");

    const receipt: Receipt = {
      operation_id: opId,
      method: "connection.cancel",
      status: "accepted",
      effect: { kind: "authorization", attempt_id: params.attempt_id },
    };
    this.gateway.store.saveAttempt(session.accountId,att.attempt_id,att.provider,true,receipt);
    this.attempts.delete(JSON.stringify([session.accountId,att.attempt_id]));
    return receipt;
  }

  private handleCheck(params: Record<string, unknown>, session: Hmc1Session) {
    assertNoUnknownKeys(params, CHECK_KEYS, "connection.check");
    if (!isValidId(params.connection_id)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "connection_id must be a valid ID");
    }
    const row = this.gateway.store.getObject<ConnectionRecord>(session.accountId, "connection", params.connection_id);
    if (!row || row.deleted) {
      throw new Hmc1ProtocolError("NOT_FOUND", `Connection ${params.connection_id} not found`);
    }
    return { connection: row.value, revision: row.revision };
  }

  private handleSet(params: Record<string, unknown>, session: Hmc1Session): Receipt {
    assertNoUnknownKeys(params, SET_KEYS, "connection.set");
    if (!isLowercaseUuidV4(params.operation_id) || !isValidId(params.connection_id)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "operation_id and connection_id are required");
    }
    if (typeof params.expected_revision !== "number" || !Number.isInteger(params.expected_revision)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "expected_revision must be an integer");
    }
    if (typeof params.subscribed !== "boolean") {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "subscribed must be a boolean");
    }

    const opId = params.operation_id;
    const begin = this.gateway.store.beginOperation(session.accountId, opId, "connection.set", params);
    if (begin.kind === "conflict") throw new Hmc1ProtocolError("CONFLICT", `operation_id ${opId} conflict`);
    if (begin.kind === "replay") return begin.receipt;

    const row = this.gateway.store.getObject<ConnectionRecord>(session.accountId, "connection", params.connection_id);
    if (!row || row.deleted) throw new Hmc1ProtocolError("NOT_FOUND", `Connection ${params.connection_id} not found`);
    if (row.revision !== params.expected_revision) {
      throw new Hmc1ProtocolError("STALE_TARGET", `Expected revision ${params.expected_revision}, actual ${row.revision}`);
    }

    this.gateway.store.upsertObject(session.accountId, "connection", params.connection_id, {
      ...row.value,
      subscribed: params.subscribed,
    });
    const receipt: Receipt = {
      operation_id: opId,
      method: "connection.set",
      status: "accepted",
      effect: { kind: "connection", connection_id: params.connection_id },
    };
    this.gateway.store.saveOperationReceipt(session.accountId, receipt);
    this.gateway.emitStateChanged(session.accountId);
    return receipt;
  }

  private handleRemove(params: Record<string, unknown>, session: Hmc1Session): Receipt {
    assertNoUnknownKeys(params, REMOVE_KEYS, "connection.remove");
    if (!isLowercaseUuidV4(params.operation_id) || !isValidId(params.connection_id)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "operation_id and connection_id are required");
    }
    if (typeof params.expected_revision !== "number" || !Number.isInteger(params.expected_revision)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "expected_revision must be an integer");
    }

    const opId = params.operation_id;
    const begin = this.gateway.store.beginOperation(session.accountId, opId, "connection.remove", params);
    if (begin.kind === "conflict") throw new Hmc1ProtocolError("CONFLICT", `operation_id ${opId} conflict`);
    if (begin.kind === "replay") return begin.receipt;

    const row = this.gateway.store.getObject<ConnectionRecord>(session.accountId, "connection", params.connection_id);
    if (!row || row.deleted) throw new Hmc1ProtocolError("NOT_FOUND", `Connection ${params.connection_id} not found`);
    if (row.revision !== params.expected_revision) {
      throw new Hmc1ProtocolError("STALE_TARGET", `Expected revision ${params.expected_revision}, actual ${row.revision}`);
    }

    this.gateway.store.deleteObject(session.accountId, "connection", params.connection_id);
    const receipt: Receipt = {
      operation_id: opId,
      method: "connection.remove",
      status: "accepted",
      effect: { kind: "connection", connection_id: params.connection_id },
    };
    this.gateway.store.saveOperationReceipt(session.accountId, receipt);
    this.gateway.emitStateChanged(session.accountId);
    return receipt;
  }
}
