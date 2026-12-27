import crypto from "node:crypto";
import type { HyperbotActionRequest, HyperbotClient } from "../hyperbot/client.js";
import type { Hmc1Gateway, Hmc1Session } from "./transport.js";
import type { Task,Message,Receipt } from "./types.js";
import {
  assertNoUnknownKeys,
  Hmc1ProtocolError,
  isLowercaseUuidV4,
  isPlainObject,
  isValidId,
} from "./validation.js";

export interface InteractionOption {
  id: string;
  label: string;
}

export type InteractionCard = {
  bee_id?: string;
  interaction_id: string;
  source_message_id: string;
  task_id?: string;
  text: string;
  status: "open" | "answered" | "expired";
  expires_at?: string;
  expired_text?: string;
} & (
  | { kind: "approval"; decision?: "approved" | "rejected" }
  | { kind: "text" }
  | { kind: "choice"; options: InteractionOption[]; multiple: boolean }
  | { kind: "form"; fields: Array<Record<string, unknown>> }
  | { kind: "suggestion"; options: InteractionOption[] }
);

export type InteractionAnswer =
  | { kind: "approval"; approved: boolean }
  | { kind: "text"; text: string }
  | { kind: "choice"; option_ids: string[] }
  | { kind: "form"; values: Array<Record<string, unknown>> };

const INTERACTION_ANSWER_KEYS = new Set([
  "operation_id",
  "interaction_id",
  "expected_revision",
  "answer",
]);

export function mapActionStatus(status: HyperbotActionRequest["status"]): "open" | "answered" | "expired" {
  if (status === "pending") return "open";
  if (status === "expired") return "expired";
  return "answered";
}

export function mapActionToInteraction(
  action: HyperbotActionRequest,
  meta?: { sourceMessageId?: string; beeId?: string; taskId?: string },
): InteractionCard {
  const status = mapActionStatus(action.status);
  const base = {
    ...(meta?.beeId ? { bee_id: meta.beeId } : {}),
    interaction_id: action.id,
    source_message_id: meta?.sourceMessageId ?? `src-${action.runId}`,
    task_id: meta?.taskId ?? `task-${action.runId}`,
    status,
    ...(action.expiresAt ? { expires_at: action.expiresAt } : {}),
  };

  if (action.kind === "approval") {
    const text =
      action.prompt ??
      action.question ??
      (action.toolName ? `Approve tool execution: ${action.toolName}` : "Approval requested");
    return {
      ...base,
      kind: "approval",
      text,
      ...(action.status === "approved"
        ? { decision: "approved" as const }
        : action.status === "denied"
          ? { decision: "rejected" as const }
          : {}),
    };
  }

  if (action.kind === "clarification") {
    const text = action.question ?? action.prompt ?? (typeof action.parameters?.question==="string"?action.parameters.question:"Additional input requested");
    const rawOptions = Array.isArray(action.options) ? action.options : [];
    if (rawOptions.length > 0) {
      const options: InteractionOption[] = rawOptions.map((opt, idx) =>
        typeof opt === "string" ? { id: `opt_${idx + 1}`, label: opt } : { id: opt.id, label: opt.label },
      );
      return {
        ...base,
        kind: "choice",
        text,
        options,
        multiple: false,
      };
    }
    return {
      ...base,
      kind: "text",
      text,
    };
  }

  // takeover: Hyperbot requires desktop handback (returns 409 computer_handback_required on mobile resolve)
  return {
    ...base,
    kind: "text",
    text:
      action.prompt ??
      "Desktop takeover required: please complete this step on your computer (cannot be resolved from mobile).",
  };
}

export function validateInteractionAnswer(raw: unknown): InteractionAnswer {
  if (!isPlainObject(raw) || typeof raw.kind !== "string") {
    throw new Hmc1ProtocolError("INVALID_ARGUMENT", "answer must be an object with kind");
  }
  if (raw.kind === "approval") {
    if (typeof raw.approved !== "boolean") {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "approval answer requires boolean approved");
    }
    return { kind: "approval", approved: raw.approved };
  }
  if (raw.kind === "text") {
    if (typeof raw.text !== "string" || raw.text.trim() === "") {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "text answer requires non-empty text");
    }
    return { kind: "text", text: raw.text };
  }
  if (raw.kind === "choice") {
    if (!Array.isArray(raw.option_ids) || raw.option_ids.length === 0 || !raw.option_ids.every((x) => typeof x === "string")) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "choice answer requires non-empty string[] option_ids");
    }
    return { kind: "choice", option_ids: raw.option_ids as string[] };
  }
  if (raw.kind === "form") {
    if (!Array.isArray(raw.values)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "form answer requires array values");
    }
    return { kind: "form", values: raw.values as Array<Record<string, unknown>> };
  }
  throw new Hmc1ProtocolError("INVALID_ARGUMENT", `Unknown answer kind: ${raw.kind}`);
}

export class InteractionBridge {
  private readonly gateway: Hmc1Gateway;
  private readonly hyperbot: HyperbotClient;
  private readonly resolving = new Set<string>();
  private readonly actionKinds = new Map<string, HyperbotActionRequest>(); // interactionId -> latest HyperbotActionRequest
  private readonly onActionOpened?: (accountId: string, card: InteractionCard) => void;

  constructor(options: {
    gateway: Hmc1Gateway;
    hyperbot: HyperbotClient;
    onActionOpened?: (accountId: string, card: InteractionCard) => void;
  }) {
    this.gateway = options.gateway;
    this.hyperbot = options.hyperbot;
    this.onActionOpened = options.onActionOpened;

    this.gateway.registerMethod("interaction.answer", (p, s) => this.handleInteractionAnswer(p, s));
  }

  /**
   * Synchronizes pending/updated Hyperbot ActionRequests into HM-C1 interaction projections.
   */
  ingestAction(
    accountId: string,
    action: HyperbotActionRequest,
    meta?: { sourceMessageId?: string; beeId?: string; taskId?: string },
  ): { card: InteractionCard; revision: number } {
    const prev = this.gateway.store.getObject<InteractionCard>(accountId, "interaction", action.id);
    if (action.kind==="clarification" && action.toolName==="ask_user") {
      const options=action.parameters?.options;
      action={...action,allowOther:action.allowOther??(action.parameters?.allowOther!==false),
        options: action.options ?? (Array.isArray(options) && options.every(o=>typeof o==="string")?options:undefined)};
    }
    this.actionKinds.set(JSON.stringify([accountId,action.id]), action);
    const card = mapActionToInteraction(action, meta);
    if(prev && !prev.deleted && (JSON.stringify(prev.value)===JSON.stringify(card) ||
        (prev.value.status!=="open" && card.status==="open")))return {card:prev.value,revision:prev.revision};
    const { revision } = this.gateway.store.upsertObject(accountId, "interaction", action.id, card);
    this.gateway.emitStateChanged(accountId);

    if ((!prev || prev.value.status !== "open") && card.status === "open") {
      this.onActionOpened?.(accountId, card);
    }
    return { card, revision };
  }

  private closed=false;
  close(){this.closed=true;}

  async syncInbox(accountId: string): Promise<InteractionCard[]> {
    const { items } = await this.hyperbot.listActionsInbox();
    const cards: InteractionCard[] = [];
    if (this.closed) return cards;
    const store=this.gateway.store;
    for (const action of items) {
      const binding=store.direct(accountId,action.runId,"run");
      const taskId=binding?.task??"task-"+action.runId;
      const row=store.getObject<Task>(accountId,"task",taskId);
      if (row && (["stopped","failed","succeeded"].includes(row.value.status) ||
          row.value.run_id && row.value.run_id!==action.runId ||
          !binding && store.direct(accountId,taskId))) continue;
      const turn=store.pendingTurns(accountId).find(t=>t.root===action.runId);
      if(row?.deleted || (!row && !turn))continue;
      if(action.botId && action.botId!==(row?.value.bee_id??turn?.home))continue;
      const source=row?.value.source_message_id??turn!.source;
      const message=store.getObject<Message>(accountId,"message",source);
      if(message?.deleted || (!message && !row))continue;
      const beeId=message?.value.bee_id ?? (row?.value.bee_id===store.homeBot()?undefined:row?.value.bee_id);
      const { card } = this.ingestAction(accountId, action,{sourceMessageId:source,beeId,taskId});
      cards.push(card);
    }
    return cards;
  }

  private async handleInteractionAnswer(params: Record<string, unknown>, session: Hmc1Session): Promise<Receipt> {
    assertNoUnknownKeys(params, INTERACTION_ANSWER_KEYS, "interaction.answer");
    if (!isLowercaseUuidV4(params.operation_id)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "operation_id must be a lowercase UUID v4");
    }
    if (!isValidId(params.interaction_id)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "interaction_id must be a valid ID");
    }
    if (typeof params.expected_revision !== "number" || !Number.isInteger(params.expected_revision) || params.expected_revision < 1) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "expected_revision must be a positive integer");
    }
    const answer = validateInteractionAnswer(params.answer);
    const opId = params.operation_id;
    const interactionId = params.interaction_id;

    const begin = this.gateway.store.beginOperation(session.accountId, opId, "interaction.answer", params);
    if (begin.kind === "conflict") {
      throw new Hmc1ProtocolError("CONFLICT", `operation_id ${opId} conflict`);
    }
    if (begin.kind === "replay") {
      return begin.receipt;
    }

    const row = this.gateway.store.getObject<InteractionCard>(session.accountId, "interaction", interactionId);
    if (!row || row.deleted) {
      throw new Hmc1ProtocolError("NOT_FOUND", `Interaction ${interactionId} not found`);
    }
    const card = row.value;

    if (card.status !== "open") {
      throw new Hmc1ProtocolError("INTERACTION_CLOSED", `Interaction ${interactionId} is already ${card.status}`);
    }
    if (card.expires_at && Date.parse(card.expires_at) <= Date.now()) {
      const expiredCard: InteractionCard = { ...card, status: "expired" };
      this.gateway.store.upsertObject(session.accountId, "interaction", interactionId, expiredCard);
      this.gateway.emitStateChanged(session.accountId);
      throw new Hmc1ProtocolError("INTERACTION_CLOSED", `Interaction ${interactionId} has expired`);
    }
    if (row.revision !== params.expected_revision) {
      throw new Hmc1ProtocolError(
        "STALE_TARGET",
        `Expected revision ${params.expected_revision}, actual ${row.revision}`,
      );
    }

    const actionKey=JSON.stringify([session.accountId,interactionId]);
    if(!this.actionKinds.has(actionKey))await this.syncInbox(session.accountId);
    const rawAction = this.actionKinds.get(actionKey);
    if(!rawAction)throw new Hmc1ProtocolError("INTERACTION_CLOSED","Action is no longer available");
    if (rawAction?.kind === "takeover") {
      const fault = {
        code: "UNSUPPORTED" as const,
        message: "Takeover actions require computer handback and cannot be resolved via mobile interaction.answer",
        trace_id: crypto.randomUUID(),
      };
      this.gateway.store.saveOperationReceipt(session.accountId, {
        operation_id: opId,
        method: "interaction.answer",
        status: "rejected",
        error: fault,
      });
      throw new Hmc1ProtocolError("UNSUPPORTED", fault.message, { trace_id: fault.trace_id });
    }

    if (card.kind === "form" || answer.kind === "form") {
      throw new Hmc1ProtocolError("UNSUPPORTED", "Form interaction cards are not supported by Hyperbot upstream");
    }

    let resolvePayload: { decision: "approve" | "deny" | "answer"; text?: string };
    let updatedCard: InteractionCard;

    if (card.kind === "approval") {
      if (answer.kind !== "approval") {
        throw new Hmc1ProtocolError("INVALID_ARGUMENT", "Approval card requires approval answer");
      }
      resolvePayload = { decision: answer.approved ? "approve" : "deny" };
      updatedCard = {
        ...card,
        status: "answered",
        decision: answer.approved ? "approved" : "rejected",
      };
    } else if (card.kind === "choice") {
      if (answer.kind === "choice") {
        if (answer.option_ids.length > 1) {
          throw new Hmc1ProtocolError("UNSUPPORTED", "Multiple choice answers are not supported by Hyperbot clarification");
        }
        const opt = card.options.find((o) => o.id === answer.option_ids[0]);
        if (!opt) {
          throw new Hmc1ProtocolError("INVALID_ARGUMENT", `Unknown option_id: ${answer.option_ids[0]}`);
        }
        resolvePayload = { decision: "answer", text: opt.label };
      } else if (answer.kind === "text" && rawAction?.allowOther) {
        resolvePayload = { decision: "answer", text: answer.text };
      } else {
        throw new Hmc1ProtocolError("INVALID_ARGUMENT", "Choice card requires choice answer");
      }
      updatedCard = { ...card, status: "answered" };
    } else if (card.kind === "text") {
      if (answer.kind !== "text") {
        throw new Hmc1ProtocolError("INVALID_ARGUMENT", "Text card requires text answer");
      }
      resolvePayload = { decision: "answer", text: answer.text };
      updatedCard = { ...card, status: "answered" };
    } else {
      throw new Hmc1ProtocolError("UNSUPPORTED", `Interaction kind "${card.kind}" is not supported`);
    }

    const store=this.gateway.store;
    const account=session.accountId;
    // The inbox refresh above can race another session or a task retry.
    const latest=store.getObject<InteractionCard>(account,"interaction",interactionId);
    if (!latest || latest.deleted || latest.value.status!=="open" || rawAction.status!=="pending")
      throw new Hmc1ProtocolError("INTERACTION_CLOSED","Action is no longer available");
    if (latest.revision!==row.revision)
      throw new Hmc1ProtocolError("STALE_TARGET","Interaction changed during refresh");
    const direct=card.task_id && store.direct(account,card.task_id);
    if (direct && direct.run!==rawAction.runId)
      throw new Hmc1ProtocolError("INTERACTION_CLOSED","Execution replaced");
    if (this.resolving.has(actionKey)) throw new Hmc1ProtocolError("BUSY","Answer in progress");
    this.resolving.add(actionKey);
    try {
      await this.hyperbot.resolveAction(interactionId, resolvePayload);
    } finally {
      this.resolving.delete(actionKey);
    }
    const current=store.getObject<InteractionCard>(account,"interaction",interactionId);
    if(current && !current.deleted && current.revision===row.revision)
      store.upsertObject(account, "interaction", interactionId, updatedCard);
    const receipt: Receipt = {
      operation_id: opId,
      method: "interaction.answer",
      status: "accepted",
      effect: { kind: "interaction", interaction_id: interactionId },
    };
    this.gateway.store.saveOperationReceipt(session.accountId, receipt);
    this.gateway.emitStateChanged(session.accountId);
    return receipt;
  }
}
