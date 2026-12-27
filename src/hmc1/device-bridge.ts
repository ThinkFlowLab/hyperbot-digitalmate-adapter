import crypto from "node:crypto";
import type { Hmc1Gateway, Hmc1Session } from "./transport.js";
import type { DeviceKind } from "./types.js";
import { Hmc1ProtocolError, isValidId } from "./validation.js";

export interface DeviceCommandInput {
  kind: DeviceKind;
  source_message_id: string;
  start?: string;
  end?: string;
  event?: Record<string, unknown>;
  target?: Record<string, unknown>;
}

interface PendingDeviceCommand {
  only?: Hmc1Session;
  kind: DeviceKind;
  commandId: string;
  receiptToken: string;
  accountId: string;
  timer: NodeJS.Timeout;
  resolve: (result: Record<string, unknown>) => void;
  reject: (err: Error) => void;
}

export class DeviceBridge {
  private readonly gateway: Hmc1Gateway;
  private readonly pending = new Map<string, PendingDeviceCommand>();

  constructor(gateway: Hmc1Gateway) {
    this.gateway = gateway;
    this.gateway.registerMethod("device.result", (p, s) => this.handleDeviceResult(p, s));
  }

  dispatchDeviceRequest(
    accountId: string,
    input: DeviceCommandInput,
    options?: { timeoutMs?: number;only?:Hmc1Session },
  ): Promise<Record<string, unknown>> {
    const timeoutMs = options?.timeoutMs ?? 15_000;
    const commandId = `cmd_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const receiptToken = crypto.randomBytes(16).toString("hex");
    const deadline = new Date(Date.now() + timeoutMs).toISOString();

    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(commandId);
        this.gateway.emitEvent(accountId, "device.cancel", {
          command_id: commandId,
          reason: "expired",
        }, s => options?.only ? options.only === s : s.deviceCapabilities.includes(input.kind));
        reject(new Error(`Device request ${commandId} (${input.kind}) timed out`));
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(commandId, {
        only:options?.only, kind:input.kind, commandId,
        receiptToken,
        accountId,
        timer,
        resolve,
        reject,
      });

      this.gateway.emitEvent(
        accountId,
        "device.request",
        {
          command_id: commandId,
          receipt_token: receiptToken,
          source_message_id: input.source_message_id,
          deadline,
          kind: input.kind,
          ...(input.start ? { start: input.start } : {}),
          ...(input.end ? { end: input.end } : {}),
          ...(input.event ? { event: input.event } : {}),
          ...(input.target ? { target: input.target } : {}),
        },
        (s) => (!options?.only || options.only===s) && s.deviceCapabilities.includes(input.kind),
      );
    });
  }

  private handleDeviceResult(params: Record<string, unknown>, session: Hmc1Session) {
    if (!isValidId(params.command_id) || typeof params.receipt_token !== "string" || typeof params.status !== "string") {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "command_id, receipt_token, and status are required");
    }
    const entry = this.pending.get(params.command_id);
    const ack = {command_id:params.command_id,status:"recorded" as const};
    if (!entry) {
      this.gateway.store.deviceReceipt(session.accountId,params.command_id,params.receipt_token,params,false);
      return ack;
    }
    if ((entry.only && entry.only!==session) || entry.accountId !== session.accountId || entry.receiptToken !== params.receipt_token) {
      throw new Hmc1ProtocolError("NOT_FOUND", `Unknown or expired device command ${params.command_id}`);
    }
    if(params.status==="ok" && entry.kind!==params.kind) throw new Hmc1ProtocolError("INVALID_ARGUMENT","Wrong device result kind");
    this.gateway.store.deviceReceipt(session.accountId,params.command_id,params.receipt_token,params,true);
    clearTimeout(entry.timer);
    this.pending.delete(params.command_id);
    entry.resolve(params);
    return ack;
  }

  close(): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("DeviceBridge closed"));
    }
    this.pending.clear();
  }
}
