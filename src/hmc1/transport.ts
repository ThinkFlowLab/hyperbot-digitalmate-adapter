import { displayMessage, messageDetail } from "./message-detail.js";
import { WebSocket, type RawData } from "ws";
import type { AdapterStore } from "../store/sqlite-store.js";
import type {
  ClientFeature,
  ClientPolicy,
  DeviceKind,
  EventFrame,
  Feature,
  ResponseFrame,
} from "./types.js";
import {
  Hmc1ProtocolError,
  IllegalFrameError,
  makeFault,
  parseJsonNoDuplicateKeys,
  isLowercaseUuidV4,
  validateOperationGetParams,
  validateRequestFrame,
  validateSessionOpenParams,
  validateStateSyncParams,
} from "./validation.js";

export interface Hmc1Session {
  readonly ws: WebSocket;
  readonly accountId: string;
  opened: boolean;
  deviceCapabilities: DeviceKind[];
  language?: string;
  timeZone?: string;
  clientFeatures: Set<ClientFeature>;
  negotiatedFeatures: Set<Feature>;
}

export type MethodHandler = (
  params: Record<string, unknown>,
  session: Hmc1Session,
) => Promise<unknown> | unknown;

const DEFAULT_CLIENT_POLICY: ClientPolicy = {
  policy_id: "current",
  send_retry_budget_per_message: 3,
  send_retry_budget_per_session: 12,
  send_retry_interval_ms: 1500,
  sync_retry_limit: 5,
  sync_retry_min_ms: 500,
  sync_retry_max_ms: 10000,
  initial_view_retry_ms: [500, 1000, 2000, 4000],
};

export interface Hmc1GatewayOptions {
  store: AdapterStore;
  supportedFeatures?: Feature[];
}

export class Hmc1Gateway {
  readonly store: AdapterStore;
  private readonly supportedFeatures: Feature[];
  private readonly methods = new Map<string, MethodHandler>();
  private readonly sessions = new Set<Hmc1Session>();
  private readonly pendingStateChanged = new Set<string>();
  private beforeStateSync?: (accountId: string) => Promise<void> | void;

  constructor(options: Hmc1GatewayOptions) {
    this.store = options.store;
    this.supportedFeatures = options.supportedFeatures ?? [
      "message_detail",
      "request_status",
      "reply_terminal",
      "history_clear",
      "files",
      "file_transfer",
      "file_edit",
      "harmony_push",
      "notifications",
      "connections",
      "device",
      "device.calendar.read",
    ];

    if (this.supportedFeatures.includes("message_detail")) {
      this.registerMethod("message.detail", (params, session) => messageDetail(this.store, session.accountId, params));
    }
    this.registerMethod("session.open", (params, session) => this.handleSessionOpen(params, session));
    this.registerMethod("state.sync", (params, session) => this.handleStateSync(params, session));
    this.registerMethod("operation.get", (params, session) => this.handleOperationGet(params, session));
  }

  setBeforeStateSync(hook: (accountId: string) => Promise<void> | void): void {
    this.beforeStateSync = hook;
  }

  registerMethod(method: string, handler: MethodHandler): void {
    this.methods.set(method, async (params, session) => {
      try {
        return await handler(params, session);
      } catch (error) {
        // An authoritative rejection must not leave the operation pending.
        const id = params.operation_id;
        if (error instanceof Hmc1ProtocolError && isLowercaseUuidV4(id) &&
            error.fault.code !== "UNAVAILABLE" && error.fault.code !== "CONFLICT" &&
            (this.store.getOperation(session.accountId, id)?.status === "pending" ||
              method === "history.clear" || method === "context.reset" || method === "task.clear")) {
          const op = this.store.beginOperation(session.accountId, id, method, params);
          if (op.kind !== "conflict" && op.receipt.status === "pending") {
            this.store.saveOperationReceipt(session.accountId, {
              operation_id:id, method, status:"rejected", error:error.fault,
            });
          }
        }
        throw error;
      }
    });
  }

  async dispatch(method: string, params: Record<string,unknown>, session: Hmc1Session): Promise<unknown> {
    const handler = this.methods.get(method);
    if (!handler) throw new Hmc1ProtocolError("UNSUPPORTED", "Unsupported method");
    return handler(params,session);
  }

  attachSocket(ws: WebSocket, accountId: string): Hmc1Session {
    const session: Hmc1Session = {
      ws,
      accountId,
      opened: false,
      deviceCapabilities: [],
      clientFeatures: new Set(),
      negotiatedFeatures: new Set(),
    };
    this.sessions.add(session);

    ws.on("message", (data: RawData, isBinary: boolean) => {
      if (isBinary) {
        ws.close(1002, "binary_frames_not_allowed");
        return;
      }
      const text = typeof data === "string" ? data : Buffer.isBuffer(data) ? data.toString("utf8") : Buffer.concat(data as Buffer[]).toString("utf8");
      void this.handleTextFrame(session, text);
    });

    ws.on("close", () => {
      this.sessions.delete(session);
    });

    ws.on("error", () => {
      this.sessions.delete(session);
    });

    return session;
  }

  private sendFrame(ws: WebSocket, frame: ResponseFrame | EventFrame): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify(frame));
  }

  private async handleTextFrame(session: Hmc1Session, text: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = parseJsonNoDuplicateKeys(text);
    } catch {
      session.ws.close(1002, "illegal_json_frame");
      return;
    }

    let reqFrame;
    try {
      reqFrame = validateRequestFrame(parsed);
    } catch (err) {
      if (err instanceof IllegalFrameError) {
        session.ws.close(1002, "illegal_envelope");
        return;
      }
      session.ws.close(1002, "illegal_frame");
      return;
    }

    try {
      if (reqFrame.method !== "session.open" && !session.opened) {
        throw new Hmc1ProtocolError("NOT_READY", "session.open must be called before other methods");
      }
      const handler = this.methods.get(reqFrame.method);
      if (!handler) {
        throw new Hmc1ProtocolError("UNSUPPORTED", `Unsupported method: ${reqFrame.method}`);
      }
      const result = await handler(reqFrame.params, session);
      this.sendFrame(session.ws, {
        type: "response",
        id: reqFrame.id,
        result,
      });
    } catch (err) {
      const fault =
        err instanceof Hmc1ProtocolError
          ? err.fault
          : makeFault("UNAVAILABLE", err instanceof Error ? err.message : "Internal error");
      this.sendFrame(session.ws, {
        type: "response",
        id: reqFrame.id,
        error: fault,
      });
    }
  }

  private handleSessionOpen(
    params: Record<string, unknown>,
    session: Hmc1Session,
  ): { account_id: string; features: Feature[]; client_policy?: ClientPolicy } {
    if (session.opened) {
      throw new Hmc1ProtocolError("CONFLICT", "session.open may only be called once per connection");
    }
    const validated = validateSessionOpenParams(params);
    session.opened = true;
    session.deviceCapabilities = validated.device_capabilities;
    session.language = validated.language;
    session.timeZone = validated.time_zone;
    session.clientFeatures = new Set(validated.client_features ?? []);
    session.negotiatedFeatures = new Set(this.supportedFeatures);
    if (!this.methods.has("push.register") || !this.methods.has("push.revoke")) session.negotiatedFeatures.delete("harmony_push");
    if (this.methods.has("plan.complete")) session.negotiatedFeatures.add("plans");
    if (this.methods.has("report.change")) session.negotiatedFeatures.add("reports");
    if (this.methods.has("diagnostic.trace") && this.methods.has("diagnostic.submit")) session.negotiatedFeatures.add("diagnostics");
    if (this.methods.has("skill.list")) session.negotiatedFeatures.add("skills");

    // Ensure default home context exists so snapshot has a valid home context
    const existingCtx = this.store.getObject(session.accountId, "context", "home");
    if (!existingCtx) {
      this.store.upsertObject(session.accountId, "context", "home", {
        context_id: "home",
        generation: 1,
        phase: "ready",
      });
    }

    const result: { account_id: string; features: Feature[]; client_policy?: ClientPolicy } = {
      account_id: session.accountId,
      features: [...session.negotiatedFeatures],
    };
    if (session.clientFeatures.has("client_policy")) {
      result.client_policy = DEFAULT_CLIENT_POLICY;
    }
    return result;
  }

  private async handleStateSync(params: Record<string, unknown>, session: Hmc1Session) {
    const { cursor, limit } = validateStateSyncParams(params);
    if (this.beforeStateSync) {
      await this.beforeStateSync(session.accountId);
    }
    const result = this.store.syncState(session.accountId, cursor, limit);
    for (const change of result.changes) {
      if (change.kind === "message" && "value" in change) change.value = displayMessage(change.value);
    }
    return result;
  }

  reconcileControl?: (account:string,op:string)=>Promise<void>;
  private async handleOperationGet(params: Record<string, unknown>, session: Hmc1Session) {
    const { operation_id } = validateOperationGetParams(params);
    const old=this.store.getOperation(session.accountId,operation_id);
    if(old?.status==="accepted" && old.method==="task.control" && ["pending_apply","stopping","awaiting_stop","previous_ended"].includes(old.progress?.phase??""))
      await this.reconcileControl?.(session.accountId,operation_id);
    const receipt = this.store.getOperation(session.accountId, operation_id);
    if (!receipt) {
      throw new Hmc1ProtocolError("NOT_FOUND", `Operation ${operation_id} not found`);
    }
    return receipt;
  }

  /**
   * Emits a coalesced state.changed hint event ({}) to all opened sessions for accountId.
   */
  emitStateChanged(accountId: string): void {
    if (this.pendingStateChanged.has(accountId)) return;
    this.pendingStateChanged.add(accountId);
    queueMicrotask(() => {
      this.pendingStateChanged.delete(accountId);
      this.emitEvent(accountId, "state.changed", {});
    });
  }

  emitEvent(
    accountId: string,
    event: string,
    data: Record<string, unknown>,
    predicate?: (session: Hmc1Session) => boolean,
  ): void {
    for (const session of this.sessions) {
      if (session.accountId !== accountId || !session.opened) continue;
      if (predicate && !predicate(session)) continue;
      this.sendFrame(session.ws, {
        type: "event",
        event,
        data,
      });
    }
  }

  revokeAccount(accountId: string, reason = "authorization_revoked"): void {
    for (const session of this.sessions) {
      if (session.accountId === accountId) {
        session.ws.close(4401, reason);
      }
    }
  }

  closeAll(code: 1012 | 1013 = 1012, reason = "service_restart"): void {
    for (const session of this.sessions) {
      session.ws.close(code, reason);
    }
  }
}
