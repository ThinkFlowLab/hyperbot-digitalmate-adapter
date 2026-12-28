import { DirectControl } from "./direct-control.js";
import { registerPlans } from "./plans.js";
import { registerReports, withdrawReports } from "./reports.js";
import { displayMessage, textBytes } from "./message-detail.js";
import { registerSkills } from "./skills.js";
import { notifyReply, registerNotifications } from "./notifications.js";
import { BotDirectory, HISTORY_PREFIX } from "./bot-directory.js";
import crypto from "node:crypto";
import type { HyperbotActionRequest, HyperbotClient, HyperbotRun, HyperbotRunEvent } from "../hyperbot/client.js";
import type { InteractionBridge } from "./interaction-bridge.js";
import type { Hmc1Gateway, Hmc1Session } from "./transport.js";
import type { Context, Failure, FileRef, Message, Receipt, Reply, Task } from "./types.js";
import {
  assertNoUnknownKeys,
  Hmc1ProtocolError,
  isLowercaseUuidV4,
  isPlainObject,
  isValidId,
} from "./validation.js";

interface RequestRecord {
  send_operation_id: string;
  account_id: string;
  bee_id?: string;
  source_message_id: string;
  reply_message_id: string;
  task_id: string;
  run_id: string;
  attempt: number;
  status: "pending" | "completed" | "failed";
  error_code?: string;
}

const MESSAGE_SEND_KEYS = new Set([
  "operation_id",
  "text",
  "files",
  "reply_to",
  "bee_id",
  "delivery",
  "suggestion",
  "profiling",
]);
const MESSAGE_LIST_KEYS = new Set(["bee_id", "before", "limit"]);
const ACTIVITY_LIST_KEYS = new Set(["bee_id", "task_id", "cursor", "limit"]);
const REQUEST_GET_KEYS = new Set(["send_operation_id"]);
const REPLY_GET_KEYS = new Set(["send_operation_id"]);
const REPLY_STOP_KEYS = new Set(["operation_id", "send_operation_id"]);
const CONTEXT_RESET_KEYS = new Set(["operation_id", "bee_id", "expected_generation"]);
const HISTORY_CLEAR_KEYS = new Set(["operation_id", "bee_id", "through", "expected_generation"]);
const TASK_CLEAR_KEYS = new Set(["operation_id", "task_ids"]);

const FILE_REF_KEYS = new Set(["file_id", "version"]);

export interface MessageFileResolver {
  createFile?: import("../files/file-service.js").FileService["createFile"];
  claimFiles(account: string, refs: FileRef[]): void;
  importOutput?(account: string, file: import("../hyperbot/client.js").OutputFile, bytes: Buffer): FileRef;
  getFileInfo(accountId: string, fileId: string, version?: string): { name: string; version: string };
  getVersionBytes(
    accountId: string,
    fileId: string,
    version: string,
  ): { bytes: Buffer; mediaType: string; sizeBytes: number; sha256: string };
}

export class ConversationBridge {
  deviceTools?: import("./device-tools.js").DeviceTools;
  private readonly controls: DirectControl;
  private onDelivery?: (account: string, message: Message) => void;
  readonly directory: BotDirectory;
  private readonly gateway: Hmc1Gateway;
  private readonly hyperbot: HyperbotClient;
  private interactionBridge?: InteractionBridge;
  private fileResolver?: MessageFileResolver;
  private onRunCompleted?: (accountId: string, info: { runId: string; taskId: string; messageId: string; outcome: "completed" | "failed" | "cancelled" }) => void;
  private readonly creating = new Map<string, Promise<string>>();
  private readonly dispatching = new Map<string, number>();
  private readonly requests = new Map<string, RequestRecord>(); // accountId:sendOpId -> record
  private readonly activeStreams = new Map<string, AbortController>();
  private readonly reconciling = new Map<string, Promise<void>>(); // runId -> controller

  setFileResolver(resolver: MessageFileResolver): void {
    this.fileResolver = resolver;
    const report = registerReports(this.gateway,resolver);
    const plan = registerPlans(this.gateway,resolver);
    this.onDelivery = (account,msg) => {report(account,msg);plan(account,msg);};
  }

  setInteractionBridge(bridge: InteractionBridge): void {
    this.interactionBridge = bridge;
  }

  setOnRunCompleted(
    cb: (accountId: string, info: { runId: string; taskId: string; messageId: string; outcome: "completed" | "failed" | "cancelled" }) => void,
  ): void {
    this.onRunCompleted = cb;
  }

  constructor(gateway: Hmc1Gateway, hyperbot: HyperbotClient) {
    this.gateway = gateway;
    this.directory = new BotDirectory(gateway.store, hyperbot);
    this.hyperbot = hyperbot;
    this.controls=new DirectControl(gateway.store,hyperbot,this.directory,(account,next)=>{
      const {binding:b,source,run,append,retry}=next;
      const store=gateway.store;
      if(retry) {
        // Old cards have a separate action ID even though the task is reused.
        store.expireTaskInteractions(account, b.task);
      } else {
        store.upsertObject(account,"message",source.message_id,source);
        this.directory.add(account,source,b.task,"input");
      }
      const reply:Reply={send_operation_id:b.send,source_message_id:source.message_id,
        message_id:HISTORY_PREFIX+"msg-a-"+b.run,status:"waiting"};
      store.upsertObject(account,"reply",b.send,reply);
      this.directory.saveTask(account,{task_id:b.task,bee_id:b.bot,title:source.text.slice(0,80)||"Task",
        source_message_id:source.message_id,files:source.files,...(run.state==="queued"?
          {status:"queued",available_actions:append?["cancel_queue","append_queue"]:["cancel_queue"]}:
          {status:"running",run_id:b.run,available_actions:["steer","stop","preempt"]})});
      const ctx=this.ensureContext(account,b.bot);
      store.upsertObject(account,"context",ctx.context_id,{...ctx,phase:"busy"});
    },account=>gateway.emitStateChanged(account));

    gateway.reconcileControl=async(account,op)=>{
      await this.controls.resume(account,op);
      const link=gateway.store.steeringLink(account,op);
      if (!link) return;
      const entries=await hyperbot.steering(link.run,link.attempt).catch(()=>[]);
      const entry=entries.find(x=>x.runId===link.run && x.id===link.native_id && x.attempt===link.attempt);
      if (!entry || !["received","not_received"].includes(entry.status)) return;
      const current=gateway.store.getOperation(account,op);
      if (current?.status==="accepted" && current.progress?.phase==="pending_apply")
        gateway.store.saveOperationReceipt(account,{...current,progress:{...current.progress,
          phase:entry.status==="received"?"applied":"unapplied"}});
    };
    registerSkills(gateway,hyperbot);
    registerNotifications(gateway);
    gateway.registerMethod("message.send", (p, s) => this.handleMessageSend(p, s));
    gateway.registerMethod("message.list", (p, s) => this.handleMessageList(p, s));
    gateway.registerMethod("activity.list", (p, s) => this.handleActivityList(p, s));
    gateway.registerMethod("request.get", (p, s) => this.handleRequestGet(p, s));
    gateway.registerMethod("reply.get", (p, s) => this.handleReplyGet(p, s));
    gateway.registerMethod("reply.stop", (p, s) => this.handleReplyStop(p, s));
    gateway.registerMethod("task.control", (p, s) => this.handleTaskControl(p, s));
    gateway.registerMethod("context.reset", (p, s) => gateway.store.transaction(() => this.handleContextReset(p, s)));
    gateway.registerMethod("history.clear", (p, s) => gateway.store.transaction(() => this.handleHistoryClear(p, s)));
    const syncing=new Map<string,Promise<void>>();
    gateway.setBeforeStateSync(async accountId => {
      const current=syncing.get(accountId);
      if (current) return current;
      const work=Promise.all([this.reconcilePendingReplies(accountId), this.directory.refresh(accountId).catch(() => undefined)])
        .then(()=>{}).finally(()=>syncing.delete(accountId));
      syncing.set(accountId,work);
      await work;
    });
    gateway.registerMethod("task.clear", (p, s) => gateway.store.transaction(() => this.handleTaskClear(p, s)));
  }

  dispatchingHome(account: string) {
    return this.dispatching.has(this.targetKey(account));
  }

  private targetKey(accountId: string, beeId?: string): string {
    return JSON.stringify([accountId, this.contextIdFor(beeId)]);
  }

  private contextIdFor(beeId?: string): string {
    return beeId ? `bee:${beeId}` : "home";
  }

  private ensureContext(accountId: string, beeId?: string): Context {
    const contextId = this.contextIdFor(beeId);
    const existing = this.gateway.store.getObject<Context>(accountId, "context", contextId);
    if (existing && !existing.deleted) {
      return existing.value;
    }
    const ctx: Context = {
      ...(beeId ? { bee_id: beeId } : {}),
      context_id: contextId,
      generation: 1,
      phase: "ready",
    };
    this.gateway.store.upsertObject(accountId, "context", contextId, ctx);
    return ctx;
  }

  private quoteTarget(account: string, beeId: string | undefined, id: string): Message {
    const row = this.gateway.store.getObject<Message>(account, "message", id);
    if (!row || row.deleted || row.value.bee_id !== beeId)
      throw new Hmc1ProtocolError("NOT_FOUND", "Invalid quote target");
    return row.value;
  }

  private async resolveQuote(account: string, beeId: string | undefined, conversation: string, id: string) {
    const message = this.quoteTarget(account, beeId, id);
    const local = beeId && id.startsWith(HISTORY_PREFIX) ? id.slice(HISTORY_PREFIX.length) : id;
    // Completed foreground replies have stable run-derived IDs on HM-C1.
    // User messages and scheduled deliveries already carry upstream IDs.
    if (message.author === "user" || !local.startsWith("msg-a-")) return local;
    const bot = await this.hyperbot.resolveBotId(beeId);
    const upstream = await this.hyperbot.findBotMessageId(conversation, bot, local.slice("msg-a-".length));
    if (!upstream || this.gateway.store.currentTarget(account, conversation, bot) !== this.contextIdFor(beeId))
      throw new Hmc1ProtocolError("NOT_FOUND", "Invalid quote target");
    return upstream;
  }

  private async ensureConversation(accountId: string, beeId?: string): Promise<string> {
    const ctx = this.ensureContext(accountId, beeId);
    const botId = await this.hyperbot.resolveBotId(beeId);
    const target = ctx.context_id;
    const binding = this.gateway.store.conversationBinding(accountId, target, botId, ctx.generation);
    if (binding.conversation_id) return binding.conversation_id;
    const key = binding.creation_key;
    const pending = this.creating.get(key);
    if (pending) return pending;
    const work = this.hyperbot.createConversation(botId, key).then((conversation) => {
      this.gateway.store.bindConversation(key, conversation.id);
      return conversation.id;
    }).finally(() => this.creating.delete(key));
    this.creating.set(key, work);
    return work;
  }

  private busy(account: string, bee?: string): boolean {
    if (this.dispatching.has(this.targetKey(account, bee))) return true;
    const store = this.gateway.store;
    if (bee && store.reservations(account).some(r=>store.direct(account,r.task)?.bot===bee)) return true;
    return store.listObjects<Reply>(account, "reply").some(({ value }) =>
      (value.status === "waiting" || value.status === "streaming") &&
      value.source_message_id && store.getObject<Message>(account, "message", value.source_message_id)?.value.bee_id === bee);
  }

  private async handleMessageSend(params: Record<string, unknown>, session: Hmc1Session): Promise<Receipt> {
    assertNoUnknownKeys(params, MESSAGE_SEND_KEYS, "message.send");
    if (!isLowercaseUuidV4(params.operation_id)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "operation_id must be a lowercase UUID v4");
    }
    const text = params.text;
    if (text !== undefined && typeof text !== "string") {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "text must be a string");
    }
    const rawFiles = params.files;
    if (rawFiles !== undefined && !Array.isArray(rawFiles)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "files must be an array");
    }
    const fileRefs: FileRef[] = [];
    if (rawFiles) {
      for (const item of rawFiles) {
        if (!isPlainObject(item)) {
          throw new Hmc1ProtocolError("INVALID_ARGUMENT", "Each file reference must be an object");
        }
        assertNoUnknownKeys(item, FILE_REF_KEYS, "message.send.files[]");
        if (!isValidId(item.file_id) || !isValidId(item.version)) {
          throw new Hmc1ProtocolError("INVALID_ARGUMENT", "Each file reference requires valid file_id and version");
        }
        fileRefs.push({ file_id: item.file_id, version: item.version });
      }
    }
    if ((!text || text.trim() === "") && fileRefs.length === 0) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "message.send requires non-empty text or files");
    }
    if (params.bee_id !== undefined && !isValidId(params.bee_id)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "bee_id must be a valid ID");
    }
    if (params.reply_to !== undefined && !isValidId(params.reply_to)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "reply_to must be a valid ID");
    }
    if (params.delivery !== undefined && params.delivery !== "normal" && params.delivery !== "queue") {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "delivery must be 'normal' or 'queue'");
    }

    if (fileRefs.length && !this.fileResolver) throw new Hmc1ProtocolError("UNSUPPORTED","Attachments unavailable");
    const opId = params.operation_id;
    const beeId = params.bee_id as string | undefined;
    const replyTo = params.reply_to as string | undefined;
    if (params.delivery === "queue" && !beeId) throw new Hmc1ProtocolError("INVALID_ARGUMENT","Queue requires a Bee");
    if (replyTo && !this.gateway.store.getOperation(session.accountId, opId)) {
      this.quoteTarget(session.accountId, beeId, replyTo);
    }
    const begin = this.gateway.store.beginOperation(session.accountId, opId, "message.send", params);
    if (begin.kind === "conflict") {
      throw new Hmc1ProtocolError("CONFLICT", `operation_id ${opId} already used with different method or content`);
    }
    if (begin.kind === "replay") {
      return begin.receipt;
    }

    const store = this.gateway.store;
    if (!beeId && store.pendingStops(session.accountId, opId).length) {
      if (fileRefs.length) this.fileResolver?.claimFiles(session.accountId,fileRefs);
      const messageId = crypto.randomUUID();
      const receipt: Receipt = {operation_id:opId,method:"message.send",status:"accepted",
        effect:{kind:"message",message_id:messageId}};
      store.transaction(() => {
        store.upsertObject(session.accountId,"message",messageId,{message_id:messageId,author:"user",
          text:text ?? "", files:fileRefs, created_at:new Date().toISOString(),operation_id:opId});
        store.upsertObject(session.accountId,"reply",opId,{send_operation_id:opId,source_message_id:messageId,status:"stopped"});
        store.saveOperationReceipt(session.accountId,receipt);
        store.finishStops(session.accountId,opId,true);
      });
      this.gateway.emitStateChanged(session.accountId);
      return receipt;
    }
    const target = this.targetKey(session.accountId, beeId);
    this.dispatching.set(target, (this.dispatching.get(target) ?? 0) + 1);
    try {
      if (beeId) await this.directory.requireWrite(session.accountId,beeId);
      if (fileRefs.length) this.fileResolver?.claimFiles(session.accountId,fileRefs);
      const conversationId = await this.ensureConversation(session.accountId, beeId);
      const replyToMessageId = replyTo
        ? await this.resolveQuote(session.accountId, beeId, conversationId, replyTo) : undefined;
      const artifactIds: string[] = [];
      if (fileRefs.length > 0 && this.fileResolver) {
        for (let i = 0; i < fileRefs.length; i++) {
          const ref = fileRefs[i]!;
          const info = this.fileResolver.getFileInfo(session.accountId, ref.file_id, ref.version);
          const blob = this.fileResolver.getVersionBytes(session.accountId, ref.file_id, ref.version);
          const uploaded = await this.hyperbot.uploadArtifact({
            name: info.name,
            bytes: blob.bytes,
            idempotencyKey: `${opId}-f${i}`,
          });
          artifactIds.push(uploaded.id);
        }
      }

      if (replyTo) this.quoteTarget(session.accountId, beeId, replyTo);
      const dispatched = await this.hyperbot.sendMessage(conversationId, {
        text: text ?? "",
        replyToMessageId,
        ...(artifactIds.length > 0 ? { artifactIds } : {}),
        idempotencyKey: opId,
      });

      const prefix = beeId ? HISTORY_PREFIX : "";
      const userMessageId = prefix + (dispatched.message?.id || `msg-u-${crypto.randomUUID().slice(0, 8)}`);
      const run = dispatched.runs?.[0];
      if (!run?.id) {
        throw new Error("Hyperbot dispatch response did not include a run");
      }

      if (run.groupId || run.parentRunId || (run.conversationId && run.conversationId !== conversationId))
        throw new Error("Unexpected private dispatch");
      const append=run.state==="queued" && await this.hyperbot.queuedSteering();
      const replyMessageId = prefix + `msg-a-${run.id}`;
      const taskId = `task-${run.id}`;
      const nowIso = new Date().toISOString();

      const {reqRecord,receipt} = store.transaction(() => {
        const userMsg: Message = {
          ...(beeId ? { bee_id: beeId } : {}),
          message_id: userMessageId,
          author: "user",
          text: text ?? "",
          files: fileRefs,
          created_at: dispatched.message?.createdAt ?? nowIso,
          ...(replyTo ? { reply_to: replyTo } : {}),
          operation_id: opId,
        };
        this.directory.add(session.accountId,userMsg,taskId,"input");
        this.gateway.store.upsertObject(session.accountId, "message", userMessageId, userMsg);

        const initialReply: Reply = {
          send_operation_id: opId,
          source_message_id: userMessageId,
          message_id: replyMessageId,
          status: "waiting",
        };
        this.gateway.store.upsertObject(session.accountId, "reply", opId, initialReply);

        const direct=beeId && run.botId===beeId && run.conversationId===conversationId && !run.groupId;
        if(direct) store.bindDirect(session.accountId,{task:taskId,run:run.id,chat:conversationId,
          bot:beeId!,artifacts:artifactIds,send:opId});
        const taskObj: Task = {
          task_id: taskId,
          bee_id: beeId ?? run.botId ?? this.hyperbot.defaultBotId,
          title: (text ?? "").slice(0, 80) || "Task",
          ...(run.state==="queued"?{}:{run_id:run.id}),
          source_message_id: userMessageId,
          status: run.state === "queued" ? "queued" : "running",
          available_actions: run.state==="queued"?(append?["cancel_queue","append_queue"]:["cancel_queue"]):direct?["steer","stop","preempt"]:["steer", "stop"],
          files: fileRefs,
        };
        this.directory.saveTask(session.accountId, taskObj);

        const ctx = this.ensureContext(session.accountId, beeId);
        this.gateway.store.upsertObject(session.accountId, "context", ctx.context_id, {
          ...ctx,
          phase: "busy",
        });

        const reqRecord: RequestRecord = {
          send_operation_id: opId,
          account_id: session.accountId,
          bee_id: beeId,
          source_message_id: userMessageId,
          reply_message_id: replyMessageId,
          task_id: taskId,
          run_id: run.id,
          attempt: run.attempt ?? 1,
          status: "pending",
        };
        this.requests.set(JSON.stringify([session.accountId, opId]), reqRecord);

        const receipt: Receipt = {
          operation_id: opId,
          method: "message.send",
          status: "accepted",
          effect: { kind: "message", message_id: userMessageId },
        };
        this.gateway.store.saveOperationReceipt(session.accountId, receipt);
        return {reqRecord,receipt};
      });
      this.gateway.emitStateChanged(session.accountId);

      if (run.botId) this.deviceTools?.bind(run.id,{session,source:userMessageId,bot:run.botId,
        conversation:conversationId});
      if (beeId) store.finishStops(session.accountId, opId, false);
      if (store.pendingStops(session.accountId, opId).length) {
        await this.applyStops(reqRecord);
      }
      this.startRunStream(reqRecord);
      return receipt;
    } catch (err) {
      const fault =
        err instanceof Hmc1ProtocolError
          ? err.fault
          : {
              code: "UNAVAILABLE" as const,
              message: err instanceof Error ? err.message : "Failed to dispatch message",
              trace_id: crypto.randomUUID(),
            };
      const rejected: Receipt = {
        operation_id: opId,
        method: "message.send",
        status: "rejected",
        error: fault,
      };
      this.gateway.store.saveOperationReceipt(session.accountId, rejected);
      store.finishStops(session.accountId, opId, false);
      return rejected;
    } finally {
      const remaining = this.dispatching.get(target)! - 1;
      if (remaining) this.dispatching.set(target, remaining);
      else this.dispatching.delete(target);
    }
  }

  private readonly closing = new AbortController();
  private readonly publishing = new Map<string, Promise<void>>();

  async collectOutputs(record: Pick<RequestRecord,"account_id"|"run_id">): Promise<FileRef[]> {
    const signal = AbortSignal.any([this.closing.signal, AbortSignal.timeout(3000)]);
    const refs: FileRef[] = [];
    const files = await this.hyperbot.listOutputs(record.run_id,signal).catch(() => []);
    for (const file of files) {
      if (signal.aborted) break;
      try {
        const bytes = await this.hyperbot.recoverOutput(file,signal);
        if (!signal.aborted && this.fileResolver?.importOutput) {
          refs.push(this.fileResolver.importOutput(record.account_id,file,bytes));
        }
      } catch {
        // A missing artifact must not hide a successful text reply.
      }
    }
    return refs;
  }

  private finalizeProjection(
    record: RequestRecord, outcome: "completed" | "failed" | "cancelled", errorMsg?: string, finalOutput?: string,
  ): Promise<void> {
    const active = this.publishing.get(record.run_id);
    if (active) return active;
    if (outcome !== "completed" || !this.fileResolver?.importOutput) {
      this.publish(record,outcome,errorMsg,finalOutput);
      return Promise.resolve();
    }
    const work = this.collectOutputs(record).then(files => {
      if (!this.closing.signal.aborted) this.publish(record,outcome,errorMsg,finalOutput,files);
    }).finally(() => this.publishing.delete(record.run_id));
    this.publishing.set(record.run_id, work);
    return work;
  }

  private publish(
    record: RequestRecord,
    outcome: "completed" | "failed" | "cancelled",
    errorMsg?: string,
    finalOutput?: string,
    files: FileRef[] = [],
  ): void {
    const store = this.gateway.store;
    const binding=store.direct(record.account_id,record.task_id);
    if(binding && binding.run!==record.run_id) return;
    const current = store.getObject<Reply>(record.account_id, "reply", record.send_operation_id);
    if (!current || current.deleted || !["waiting", "streaming"].includes(current.value.status)) return;
    store.transaction(() => {
      let published: Message | undefined;
      const resolvedText = finalOutput ?? "";
      const nowIso = new Date().toISOString();

      // HM-C1 contract (#29): only COMPLETED projects an assistant message row
      // and attaches message_id to the terminal reply / reply.terminal.
      if (outcome === "completed") {
        const assistantMsg: Message = {
          ...(record.bee_id ? { bee_id: record.bee_id } : {}),
          message_id: record.reply_message_id,
          author: record.bee_id ? "bee" : "beebou",
          ...(record.bee_id ? { author_bee_id: record.bee_id } : {}),
          text: resolvedText,
          files,
          created_at: nowIso,
          reply_to: record.source_message_id,
          task_id: record.task_id,
        };
        this.gateway.store.upsertObject(record.account_id, "message", record.reply_message_id, assistantMsg);
        this.onDelivery?.(record.account_id,assistantMsg);
        published = assistantMsg;
        this.directory.add(record.account_id,assistantMsg,record.task_id,"report");
      }

      if (outcome === "failed") {
        const failure: Failure = {
          category: "service",
          message: errorMsg ?? "Run failed",
          trace_id: crypto.randomUUID(),
          retryable: true,
        };
        const failedReply: Reply = {
          send_operation_id: record.send_operation_id,
          source_message_id: record.source_message_id,
          status: "failed",
          failure,
        };
        this.gateway.store.upsertObject(record.account_id, "reply", record.send_operation_id, failedReply);
        record.status = "failed";
        record.error_code = "UNAVAILABLE";
      } else {
        const doneReply: Reply = {
          send_operation_id: record.send_operation_id,
          source_message_id: record.source_message_id,
          ...(outcome === "completed" ? { message_id: record.reply_message_id } : {}),
          status: outcome === "completed" ? "completed" : "stopped",
        };
        this.gateway.store.upsertObject(record.account_id, "reply", record.send_operation_id, doneReply);
        record.status = outcome === "completed" ? "completed" : "failed";
      }

      const existingTask = this.gateway.store.getObject<Task>(record.account_id, "task", record.task_id);
      if (existingTask && !existingTask.deleted) {
        const updatedTask: Task = {
          ...existingTask.value,
          run_id:record.run_id,
          status: outcome === "completed" ? "succeeded" : outcome === "cancelled" ? "stopped" : "failed",
          available_actions: binding && outcome!=="completed" ? ["retry"] : [],
          ...(outcome === "failed" ? { failure: errorMsg ?? "Run failed" } : {}),
        };
        this.directory.saveTask(record.account_id, updatedTask);
        if (published) notifyReply(store, record.account_id, published);
      }

      const ctx = this.ensureContext(record.account_id, record.bee_id);
      this.gateway.store.upsertObject(record.account_id, "context", ctx.context_id, {
        ...ctx,
        phase: this.busy(record.account_id, record.bee_id) ? "busy" : "ready",
      });

      // A terminal run may arrive without a last action.updated event.
      // Commit the card revisions with the reply, before notifying the phone.
      store.expireTaskInteractions(record.account_id, record.task_id);
      store.finishStops(record.account_id, record.send_operation_id, true);
    });
    this.requests.delete(JSON.stringify([record.account_id, record.send_operation_id]));
    this.gateway.emitStateChanged(record.account_id);

    this.onRunCompleted?.(record.account_id, {
      runId: record.run_id,
      taskId: record.task_id,
      messageId: record.reply_message_id,
      outcome,
    });

    if (!record.bee_id) this.gateway.emitEvent(
      record.account_id,
      "reply.terminal",
      {
        send_operation_id: record.send_operation_id,
        outcome_kind: outcome,
        ...(outcome === "completed" ? { message_id: record.reply_message_id } : {}),
      },
      (s) => s.negotiatedFeatures.has("reply_terminal"),
    );
  }

  async reconcileReply(accountId: string, sendOpId: string): Promise<void> {
    const replyObj = this.gateway.store.getObject<Reply>(accountId, "reply", sendOpId);
    if (!replyObj || replyObj.deleted) return;
    const reply = replyObj.value;
    if (reply.status !== "waiting" && reply.status !== "streaming") return;

    const key = JSON.stringify([accountId, sendOpId]);
    const inFlight = this.reconciling.get(key);
    if (inFlight) {
      await inFlight;
      return;
    }

    const work = (async () => {
      const projectedId = reply.message_id?.replace(/^bee-conversation:/,"");
      const knownRun = projectedId?.startsWith("msg-a-") ? projectedId.slice(6) : undefined;
      const binding=knownRun?this.gateway.store.direct(accountId,knownRun,"run"):undefined;
      const matchedTask = knownRun ? this.gateway.store.getObject<Task>(accountId,"task",binding?.task??"task-"+knownRun)?.value :
        this.gateway.store.listObjects<Task>(accountId,"task").find(r=>r.value.source_message_id===reply.source_message_id)?.value;
      if (knownRun && matchedTask && !binding && this.gateway.store.direct(accountId,matchedTask.task_id)) return;
      const runId = matchedTask?.run_id ?? knownRun;

      if (runId && this.activeStreams.has(runId)) {
        const active = this.requests.get(key);
        if (active) await this.applyStops(active);
        return;
      }

      const taskId = matchedTask?.task_id ?? (runId ? `task-${runId}` : `task-${sendOpId}`);
      const replyMessageId = reply.message_id ?? (runId ? `msg-a-${runId}` : `msg-a-${sendOpId}`);
      const beeId = reply.source_message_id
        ? this.gateway.store.getObject<Message>(accountId,"message",reply.source_message_id)?.value.bee_id
        : undefined;

      const record: RequestRecord = this.requests.get(key) ?? {
        send_operation_id: sendOpId,
        account_id: accountId,
        bee_id: beeId,
        source_message_id: reply.source_message_id ?? "",
        reply_message_id: replyMessageId,
        task_id: taskId,
        run_id: runId ?? "",
        attempt: 1,
        status: "pending",
      };

      if (!runId) {
        this.finalizeProjection(record, "failed", "Unable to resolve upstream run");
        return;
      }

      try {
        const run = await this.hyperbot.getRun(runId);
        if (run.groupId || run.parentRunId || run.id !== runId) {
          this.finalizeProjection(record, "cancelled");
          return;
        }
        if (run.attempt !== undefined) record.attempt = run.attempt;
        if (run.state === "succeeded" || run.state === "completed") {
          await this.finalizeProjection(record, "completed", undefined, run.output ?? "");
        } else if (run.state === "failed") {
          this.finalizeProjection(record, "failed", run.error);
        } else if (run.state === "cancelled" || run.state === "interrupted") {
          this.finalizeProjection(record, "cancelled");
        } else {
          // Run is still active upstream: re-attach live SSE stream after restart
          this.requests.set(key, record);
          await this.applyStops(record);
          if (!this.activeStreams.has(runId)) {
            this.startRunStream(record);
          }
        }
      } catch (err) {
        if (err instanceof Error && (/(404)/.test(err.message) || ("status" in err && err.status===404))) {
          this.finalizeProjection(record, "failed", "Upstream run no longer exists");
        }
        // Transient upstream errors leave the projection intact for retry on next poll.
      }
    })();

    this.reconciling.set(key, work);
    try {
      await work;
    } finally {
      this.reconciling.delete(key);
    }
  }

  async reconcilePendingReplies(accountId?: string): Promise<void> {
    const accounts = accountId ? [accountId] : this.gateway.store.listAccountIds();
    const pending: Array<Promise<void>> = [];
    for (const acc of accounts) {
      for(const r of this.gateway.store.reservations(acc)) pending.push(this.controls.resume(acc,r.op));
      for (const id of this.gateway.store.pendingReplies(acc)) pending.push(this.reconcileReply(acc,id));
    }
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }
  }

  private startRunStream(record: RequestRecord): void {
    const controller = new AbortController();
    this.activeStreams.set(record.run_id, controller);

    let draftText = "";
    let previewCleared = false;
    let seq = 0;
    let finalized = false;

    const finalize = (outcome: "completed" | "failed" | "cancelled", errorMsg?: string, finalOutput?: string): void => {
      if (finalized) return;
      finalized = true;
      this.activeStreams.delete(record.run_id);

      void this.finalizeProjection(record, outcome, errorMsg, finalOutput)
        .catch(() => { /* Leave waiting for state.sync reconciliation. */ });
    };

    const started=(state:string)=>{
      if(state!=="running" && !state.startsWith("waiting")) return;
      const row=this.gateway.store.getObject<Task>(record.account_id,"task",record.task_id);
      if (!row || row.deleted || row.value.status!=="queued") return;
      const binding=this.gateway.store.direct(record.account_id,record.task_id);
      if(binding && binding.run!==record.run_id) return;
      this.directory.saveTask(record.account_id,{...row.value,run_id:record.run_id,
        status:state==="running"?"running":"waiting",available_actions:binding?["steer","stop","preempt"]:["steer","stop"]});
      this.gateway.emitStateChanged(record.account_id);
    };
    const handleEvent = (ev: HyperbotRunEvent): void => {
      if (finalized) return;

      if (ev.type === "run.output_changed" && ev.change) {
        const ch = ev.change as { delta: string | null; replace?: true };
        if (ch.delta === null) {
          // Real Hyperbot emits delta: null to clear outputPreview (including right before state: "succeeded").
          // Do not blank the client UI with an empty message.delta.
          previewCleared = true;
          return;
        }
        if (ch.replace || previewCleared) {
          draftText = ch.delta;
          previewCleared = false;
        } else {
          draftText += ch.delta;
        }
        // Never send a clipped draft or allocate a sequence for a skipped frame.
        if (draftText.length > textBytes || Buffer.byteLength(draftText) > textBytes) return;
        seq++;

        const streamingReply: Reply = {
          send_operation_id: record.send_operation_id,
          source_message_id: record.source_message_id,
          message_id: record.reply_message_id,
          status: "streaming",
        };
        if (seq === 1) this.gateway.store.upsertObject(record.account_id, "reply", record.send_operation_id, streamingReply);

        this.gateway.emitEvent(record.account_id, "message.delta", {
          ...(record.bee_id ? { bee_id: record.bee_id } : {}),
          message_id: record.reply_message_id,
          send_operation_id: record.send_operation_id,
          seq,
          text: draftText,
        });
        return;
      }

      if (ev.type === "action.created" || ev.type === "action.updated" || ev.type === "action.resolved") {
        const action = (ev as unknown as { action?: HyperbotActionRequest }).action;
        if (action && action.runId===record.run_id && this.interactionBridge) {
          const binding=this.gateway.store.direct(record.account_id,record.task_id);
          if(binding && binding.run!==action.runId) return;
          this.interactionBridge.ingestAction(record.account_id, action, {
            taskId: record.task_id,
            sourceMessageId: record.source_message_id,
            beeId: record.bee_id,
          });
        }
        return;
      }

      if (ev.type === "run.state_changed") {
        if (String(ev.state) === "waiting_user" && this.interactionBridge) {
          void this.interactionBridge.syncInbox(record.account_id).catch(() => {});
        }
        const state = String(ev.state);
        started(state);
        if (typeof ev.attempt === "number") {
          record.attempt = ev.attempt;
        }
        if (state === "succeeded" || state === "completed") {
          // A preview can be incomplete or superseded. Use the same committed
          // result as restart recovery. A transient read leaves the reply pending.
          finalized = true;
          this.activeStreams.delete(record.run_id);
          void this.reconcileReply(record.account_id, record.send_operation_id)
            .catch(() => { /* Retry on the next state.sync. */ });
        } else if (state === "failed") {
          finalize("failed", typeof ev.error === "string" ? ev.error : undefined);
        } else if (state === "cancelled" || state === "interrupted") {
          finalize("cancelled");
        }
      }
    };

    const handleReconcile = (run: HyperbotRun): void => {
      if (finalized) return;
      if (run.id !== record.run_id || run.parentRunId || run.groupId) {
        finalize("cancelled");
        return;
      }
      if (run.attempt !== undefined) record.attempt = run.attempt;
      started(run.state);
      if (run.state === "succeeded" || run.state === "completed") {
        finalize("completed", undefined, run.output ?? "");
      } else if (run.state === "failed") {
        finalize("failed", run.error);
      } else if (run.state === "cancelled" || run.state === "interrupted") {
        finalize("cancelled");
      }
    };

    void this.hyperbot
      .streamRunEvents(record.run_id, {
        signal: controller.signal,
        onEvent: handleEvent,
        onReconcileRun: handleReconcile,
      })
      .catch(() => {
        if (!finalized && !controller.signal.aborted) {
          finalize("failed", "Lost connection to Hyperbot event stream");
        }
      });
  }

  private handleActivityList(
    params: Record<string, unknown>,
    session: Hmc1Session,
  ): { items: Array<Record<string, unknown>>; next_cursor: string | null } {
    assertNoUnknownKeys(params, ACTIVITY_LIST_KEYS, "activity.list");
    if (params.bee_id !== undefined && !isValidId(params.bee_id)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "bee_id must be a valid ID");
    }
    if (params.task_id !== undefined && !isValidId(params.task_id)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "task_id must be a valid ID");
    }
    if (params.cursor !== undefined && !isValidId(params.cursor)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "cursor must be a valid ID");
    }
    if (params.limit !== undefined && (typeof params.limit !== "number" || !Number.isInteger(params.limit) || params.limit < 1 || params.limit > 100)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "limit must be an integer between 1 and 100");
    }
    return this.directory.list(session.accountId,params);
  }

  private handleMessageList(params: Record<string, unknown>, session: Hmc1Session) {
    assertNoUnknownKeys(params, MESSAGE_LIST_KEYS, "message.list");
    if (params.bee_id !== undefined && !isValidId(params.bee_id)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "bee_id must be a valid ID");
    }
    if (params.before !== undefined && !isValidId(params.before)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "before must be a valid ID");
    }
    let limit = 30;
    if (params.limit !== undefined) {
      if (typeof params.limit !== "number" || !Number.isInteger(params.limit) || params.limit < 1 || params.limit > 100) {
        throw new Hmc1ProtocolError("INVALID_ARGUMENT", "limit must be an integer between 1 and 100");
      }
      limit = params.limit;
    }

    const beeId = params.bee_id as string | undefined;
    const all = this.gateway.store
      .listObjects<Message>(session.accountId, "message")
      .map((r) => r.value)
      .filter((m) => (beeId === undefined ? m.bee_id === undefined : m.bee_id === beeId));

    let endIdx = all.length;
    if (params.before) {
      const idx = all.findIndex((m) => m.message_id === params.before);
      if (idx === -1) {
        return { messages: [], next_before: null };
      }
      endIdx = idx;
    }

    const startIdx = Math.max(0, endIdx - limit);
    const page = all.slice(startIdx, endIdx);
    const nextBefore = startIdx > 0 ? (page[0]?.message_id ?? null) : null;
    return {
      messages: page.map(displayMessage),
      next_before: nextBefore,
    };
  }

  private async handleRequestGet(params: Record<string, unknown>, session: Hmc1Session) {
    assertNoUnknownKeys(params, REQUEST_GET_KEYS, "request.get");
    if (!isLowercaseUuidV4(params.send_operation_id)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "send_operation_id must be a lowercase UUID v4");
    }
    const sendOpId = params.send_operation_id;
    await this.reconcileReply(session.accountId, sendOpId);
    const reply = this.gateway.store.getObject<Reply>(session.accountId, "reply", sendOpId);
    const rec = this.requests.get(JSON.stringify([session.accountId, sendOpId]));
    if (reply?.deleted || (!reply && !rec)) {
      throw new Hmc1ProtocolError("NOT_FOUND", `Request ${sendOpId} not found`);
    }
    const replyVal = reply?.value;
    const status =
      replyVal?.status === "completed"
        ? "completed"
        : replyVal?.status === "failed" || replyVal?.status === "stopped"
          ? "failed"
          : "pending";
    const replyIds = replyVal?.message_id ? [replyVal.message_id] : [];
    return {
      send_operation_id: sendOpId,
      status,
      reply_ids: replyIds,
      ...(replyVal?.status === "stopped" ? {error_code:"CANCELLED"} : status === "failed" ? {error_code:"UNAVAILABLE"} : {}),
    };
  }

  private async handleReplyGet(params: Record<string, unknown>, session: Hmc1Session) {
    assertNoUnknownKeys(params, REPLY_GET_KEYS, "reply.get");
    if (!isLowercaseUuidV4(params.send_operation_id)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "send_operation_id must be a lowercase UUID v4");
    }
    await this.reconcileReply(session.accountId, params.send_operation_id);
    const reply = this.gateway.store.getObject<Reply>(session.accountId, "reply", params.send_operation_id);
    if (!reply || reply.deleted) {
      throw new Hmc1ProtocolError("NOT_FOUND", `Reply for ${params.send_operation_id} not found`);
    }
    return reply.value;
  }

  private async handleReplyStop(params: Record<string, unknown>, session: Hmc1Session): Promise<Receipt> {
    assertNoUnknownKeys(params, REPLY_STOP_KEYS, "reply.stop");
    if (!isLowercaseUuidV4(params.operation_id)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "operation_id must be a lowercase UUID v4");
    }
    if (!isLowercaseUuidV4(params.send_operation_id)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "send_operation_id must be a lowercase UUID v4");
    }
    const opId = params.operation_id;
    const sendOpId = params.send_operation_id;

    if (opId === sendOpId) throw new Hmc1ProtocolError("INVALID_ARGUMENT", "Stop needs a distinct operation ID");
    const store = this.gateway.store;
    const begin = store.beginOperation(session.accountId, opId, "reply.stop", params);
    if (begin.kind === "conflict") {
      throw new Hmc1ProtocolError("CONFLICT", `operation_id ${opId} conflict`);
    }
    if (begin.kind === "replay") return begin.receipt;

    const account = session.accountId;
    store.rememberStop(account, sendOpId, opId);
    const original = store.getOperation(account, sendOpId);
    const row = store.getObject<Reply>(account, "reply", sendOpId);
    const source = row?.value.source_message_id;
    const msg = source && store.getObject<Message>(account,"message",source);
    if (original && (original.method !== "message.send" || original.status === "rejected" ||
        row?.deleted || (msg && msg.value.bee_id))) {
      store.finishStops(account, sendOpId, false);
    } else if (row && ["stopped","completed","failed"].includes(row.value.status)) {
      store.finishStops(account, sendOpId, true);
    } else if (row) {
      const rec = this.requests.get(JSON.stringify([account, sendOpId]));
      if (rec) await this.applyStops(rec);
      else await this.reconcileReply(account, sendOpId);
    }
    return store.getOperation(account, opId)!;
  }

  private async applyStops(rec: RequestRecord): Promise<void> {
    const store = this.gateway.store;
    if (!store.pendingStops(rec.account_id, rec.send_operation_id).length) return;
    if (rec.bee_id) return store.finishStops(rec.account_id, rec.send_operation_id, false);
    try {
      await this.hyperbot.cancelRun(rec.run_id, rec.attempt);
      store.finishStops(rec.account_id, rec.send_operation_id, true);
    } catch {
      // Retain the intent until a later reconciliation observes the authoritative result.
    }
  }

  private async handleTaskControl(params: Record<string, unknown>, session: Hmc1Session): Promise<Receipt> {
    if (!isLowercaseUuidV4(params.operation_id)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "operation_id must be a lowercase UUID v4");
    }
    if (!isValidId(params.task_id)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "task_id must be a valid ID");
    }
    const action = params.action;
    if (
      action !== "steer" &&
      action !== "preempt" &&
      action !== "stop" &&
      action !== "retry" &&
      action !== "cancel_queue" &&
      action !== "append_queue"
    ) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", `Invalid task.control action: ${String(action)}`);
    }

    const opId = params.operation_id;
    const taskId = params.task_id;
    const begin = this.gateway.store.beginOperation(session.accountId, opId, "task.control", params);
    if (begin.kind === "conflict") {
      throw new Hmc1ProtocolError("CONFLICT", `operation_id ${opId} conflict`);
    }
    if (begin.kind === "replay") return begin.receipt;

    if (action === "preempt" || action === "retry") {
      const receipt=await this.controls.submit(session.accountId,taskId,opId,params);
      if(receipt.status==="accepted" && receipt.progress?.phase==="successor_started") {
        const run=receipt.progress.successor_run_id;
        const b=run?this.gateway.store.direct(session.accountId,run,"run"):undefined;
        const src=this.gateway.store.getObject<Reply>(session.accountId,"reply",opId)?.value.source_message_id;
        if(b && src) this.deviceTools?.bind(b.run,{session,source:src,bot:b.bot,conversation:b.chat});
        await this.reconcileReply(session.accountId,opId);
      }
      return receipt;
    }

    const taskRow = this.gateway.store.getObject<Task>(session.accountId, "task", taskId);
    if (!taskRow || taskRow.deleted) {
      throw new Hmc1ProtocolError("NOT_FOUND", `Task ${taskId} not found`);
    }

    if (action==="cancel_queue" || action==="append_queue") {
      const append=action==="append_queue";
      assertNoUnknownKeys(params,new Set(["operation_id","task_id","expected_revision","action",...(append?["text"]:[])]),action);
      if (append && (typeof params.text!=="string"||!params.text.trim()||params.text.length>2000))
        throw new Hmc1ProtocolError("INVALID_ARGUMENT","Invalid queue instruction");
      if (!Number.isSafeInteger(params.expected_revision)||Number(params.expected_revision)<1)
        throw new Hmc1ProtocolError("INVALID_ARGUMENT","Invalid task revision");
      if (taskRow.revision!==params.expected_revision || taskRow.value.status!=="queued" ||
          !taskRow.value.available_actions.includes(action) || !taskId.startsWith("task-"))
        throw new Hmc1ProtocolError("STALE_TARGET","Task no longer queued");
      // The public queued shape has no run_id. A retry preserves the task
      // identity, so its native run must come from the current binding.
      const id=this.gateway.store.direct(session.accountId,taskId)?.run??taskRow.value.task_id.slice(5);
      if (append && !(await this.hyperbot.queuedSteering()))
        throw new Hmc1ProtocolError("UNSUPPORTED","Queue steering unavailable");
      const run=await this.hyperbot.getRun(id);
      const fresh=this.gateway.store.getObject<Task>(session.accountId,"task",taskId);
      if (run.id!==id || run.botId!==taskRow.value.bee_id || run.state!=="queued" || fresh?.revision!==taskRow.revision)
        throw new Hmc1ProtocolError("STALE_TARGET","Task already started");
      if (append) {
        const attempt=run.attempt??0;
        const native=await this.hyperbot.steerRun(id,{text:params.text as string,expectedAttempt:attempt,
          onlyIfQueued:true,idempotencyKey:opId}).catch((e:unknown)=>{
          if(e instanceof Error && e.message.includes("(409)")) throw new Hmc1ProtocolError("STALE_TARGET","Queue changed");
          throw e;
        });
        if (native.runId!==id || native.attempt!==attempt || !isValidId(native.id))
          throw new Hmc1ProtocolError("UNAVAILABLE","Missing native steering receipt");
        const nativeId=native.id;
        const receipt:Receipt={operation_id:opId,method:"task.control",status:"accepted",effect:{kind:"task",task_id:taskId},
          progress:{phase:"pending_apply",original_run_id:id}};
        this.gateway.store.transaction(()=>{
          this.gateway.store.linkSteering(session.accountId,opId,id,attempt,nativeId);
          this.gateway.store.saveOperationReceipt(session.accountId,receipt);
        });
        return receipt;
      }
      const stopped=await this.hyperbot.cancelRun(id,run.attempt,true).catch((e:unknown)=>{
        if(e instanceof Error && e.message.includes("(409)")) throw new Hmc1ProtocolError("STALE_TARGET","Attempt changed");
        throw e;
      });
      if(stopped.id!==id || stopped.state!=="cancelled")
        throw new Hmc1ProtocolError("STALE_TARGET","Task already started");
      const receipt:Receipt={operation_id:opId,method:"task.control",status:"accepted",effect:{kind:"task",task_id:taskId}};
      this.gateway.store.saveOperationReceipt(session.accountId,receipt);
      return receipt;
    }
    if (!isValidId(params.run_id)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "run_id is required for stop/steer");
    }
    if (params.expected_revision !== undefined) {
      if (!Number.isSafeInteger(params.expected_revision) || Number(params.expected_revision) < 1)
        throw new Hmc1ProtocolError("INVALID_ARGUMENT", "Invalid task revision");
      if (params.expected_revision !== taskRow.revision)
        throw new Hmc1ProtocolError("STALE_TARGET", "Task changed");
    }
    const runId = params.run_id;
    if (runId !== taskRow.value.run_id) throw new Hmc1ProtocolError("STALE_TARGET", "Run does not belong to task");

    if (!taskRow.value.available_actions.includes(action))
      throw new Hmc1ProtocolError("STALE_TARGET", "Action unavailable for this task");
    if (action === "stop") {
      await this.hyperbot.cancelRun(runId);
      const receipt: Receipt = {
        operation_id: opId,
        method: "task.control",
        status: "accepted",
        effect: { kind: "task", task_id: taskId },
        progress: { phase: "stopping", original_run_id: runId },
      };
      this.gateway.store.saveOperationReceipt(session.accountId, receipt);
      return receipt;
    }

    // action === "steer"
    if (typeof params.text !== "string" || params.text.trim() === "") {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "steer requires non-empty text");
    }
    const rec = [...this.requests.values()].find((r) => r.run_id === runId && r.account_id === session.accountId);
    const attempt=rec?.attempt ?? 1;
    const native=await this.hyperbot.steerRun(runId, {
      text: params.text,
      expectedAttempt: attempt,
      idempotencyKey: opId,
    });
    // Older servers only acknowledge admission. Never poll a different
    // attempt or present that acknowledgement as applied.
    const admissionOnly=native.status==="accepted" && native.runId===undefined &&
      native.attempt===undefined && native.id===undefined;
    const nativeId=native.runId===runId && native.attempt===attempt && isValidId(native.id)
      ? native.id : undefined;
    if (!nativeId && !admissionOnly)
      throw new Hmc1ProtocolError("UNAVAILABLE","Missing native steering receipt");
    const receipt: Receipt = {
      operation_id: opId,
      method: "task.control",
      status: "accepted",
      effect: { kind: "task", task_id: taskId },
      progress: {phase:native.status==="received"?"applied":native.status==="not_received"?"unapplied":"pending_apply",original_run_id:runId},
    };
    this.gateway.store.transaction(()=>{
      if (nativeId) this.gateway.store.linkSteering(session.accountId,opId,runId,attempt,nativeId);
      this.gateway.store.saveOperationReceipt(session.accountId,receipt);
    });
    return receipt;
  }

  private handleContextReset(params: Record<string, unknown>, session: Hmc1Session): Receipt {
    assertNoUnknownKeys(params, CONTEXT_RESET_KEYS, "context.reset");
    if (!isLowercaseUuidV4(params.operation_id)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "operation_id must be a lowercase UUID v4");
    }
    if (params.bee_id !== undefined && !isValidId(params.bee_id)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "bee_id must be a valid ID");
    }
    if (typeof params.expected_generation !== "number" || !Number.isInteger(params.expected_generation)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "expected_generation must be an integer");
    }

    const opId = params.operation_id;
    const beeId = params.bee_id as string | undefined;
    const begin = this.gateway.store.beginOperation(session.accountId, opId, "context.reset", params);
    if (begin.kind === "conflict") throw new Hmc1ProtocolError("CONFLICT", `operation_id ${opId} conflict`);
    if (begin.kind === "replay") return begin.receipt;

    const ctx = this.ensureContext(session.accountId, beeId);
    if (ctx.generation !== params.expected_generation) {
      throw new Hmc1ProtocolError("STALE_TARGET", `Expected generation ${params.expected_generation}, actual ${ctx.generation}`);
    }

    if (this.busy(session.accountId, beeId)) throw new Hmc1ProtocolError("BUSY", "Reply still pending");
    const nextGen = ctx.generation + 1;
    this.gateway.store.upsertObject(session.accountId, "context", ctx.context_id, {
      ...ctx,
      generation: nextGen,
      phase: "ready",
    });

    const receipt: Receipt = {
      operation_id: opId,
      method: "context.reset",
      status: "accepted",
      effect: { kind: "context", generation: nextGen },
    };
    this.gateway.store.saveOperationReceipt(session.accountId, receipt);
    this.gateway.emitStateChanged(session.accountId);
    return receipt;
  }

  private handleHistoryClear(params: Record<string, unknown>, session: Hmc1Session): Receipt {
    assertNoUnknownKeys(params, HISTORY_CLEAR_KEYS, "history.clear");
    if (!isLowercaseUuidV4(params.operation_id)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "operation_id must be a lowercase UUID v4");
    }
    if (!isValidId(params.through)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "through must be a valid message ID");
    }
    if (params.bee_id !== undefined && !isValidId(params.bee_id)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "bee_id must be a valid ID");
    }
    if (typeof params.expected_generation !== "number" || !Number.isInteger(params.expected_generation)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "expected_generation must be an integer");
    }

    const opId = params.operation_id;
    const beeId = params.bee_id as string | undefined;
    const through = params.through;
    const begin = this.gateway.store.beginOperation(session.accountId, opId, "history.clear", params);
    if (begin.kind === "conflict") throw new Hmc1ProtocolError("CONFLICT", `operation_id ${opId} conflict`);
    if (begin.kind === "replay") return begin.receipt;

    const ctx = this.ensureContext(session.accountId, beeId);
    if (ctx.generation !== params.expected_generation) {
      throw new Hmc1ProtocolError("STALE_TARGET", `Expected generation ${params.expected_generation}, actual ${ctx.generation}`);
    }

    const msgs = this.gateway.store
      .listObjects<Message>(session.accountId, "message")
      .filter((r) => (beeId === undefined ? r.value.bee_id === undefined : r.value.bee_id === beeId));

    const targetIdx = msgs.findIndex((m) => m.objectId === through);
    if (targetIdx === -1) {
      throw new Hmc1ProtocolError("NOT_FOUND", `Message ${through} not found`);
    }

    if (this.busy(session.accountId, beeId)) throw new Hmc1ProtocolError("BUSY", "Reply still pending");
    if (targetIdx !== msgs.length - 1) throw new Hmc1ProtocolError("STALE_TARGET", "Newer messages exist");
    const ids = new Set(msgs.map((row) => row.objectId));
    withdrawReports(this.gateway.store,session.accountId,r=>ids.has(r.source_message_id));
    for (const { objectId, value } of this.gateway.store.listObjects<Reply>(session.accountId, "reply")) {
      if (value.source_message_id && ids.has(value.source_message_id)) {
        this.gateway.store.deleteObject(session.accountId, "reply", objectId);
        this.requests.delete(JSON.stringify([session.accountId, objectId]));
      }
    }
    for (let i = 0; i <= targetIdx; i++) {
      const id = msgs[i]!.objectId;
      this.gateway.store.deleteObject(session.accountId, "message", id);
      const notice = this.gateway.store.getObject(session.accountId, "notification", id);
      if (notice && !notice.deleted) this.gateway.store.deleteObject(session.accountId, "notification", id);
    }

    const nextGen = ctx.generation + 1;
    this.gateway.store.upsertObject(session.accountId, "context", ctx.context_id, {
      ...ctx,
      generation: nextGen,
    });

    const receipt: Receipt = {
      operation_id: opId,
      method: "history.clear",
      status: "accepted",
      effect: { kind: "history", through, generation: nextGen },
    };
    this.gateway.store.saveOperationReceipt(session.accountId, receipt);
    this.gateway.emitStateChanged(session.accountId);
    return receipt;
  }

  private handleTaskClear(params: Record<string, unknown>, session: Hmc1Session): Receipt {
    assertNoUnknownKeys(params, TASK_CLEAR_KEYS, "task.clear");
    if (!isLowercaseUuidV4(params.operation_id)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "operation_id must be a lowercase UUID v4");
    }
    if (!Array.isArray(params.task_ids) || params.task_ids.length < 1 || params.task_ids.length > 100) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "task_ids must be an array of 1..100 IDs");
    }
    for (const id of params.task_ids) {
      if (!isValidId(id)) {
        throw new Hmc1ProtocolError("INVALID_ARGUMENT", "each task_id must be a valid ID");
      }
    }

    const opId = params.operation_id;
    const taskIds = params.task_ids as string[];
    const begin = this.gateway.store.beginOperation(session.accountId, opId, "task.clear", params);
    if (begin.kind === "conflict") throw new Hmc1ProtocolError("CONFLICT", `operation_id ${opId} conflict`);
    if (begin.kind === "replay") return begin.receipt;

    if (new Set(taskIds).size !== taskIds.length)
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "task_ids must be distinct");

    // Validate the entire batch before clearing any part of a conversation.
    // Unknown, already cleared and other-account targets are indistinguishable.
    const store = this.gateway.store;
    const account = session.accountId;
    const cleared = new Set<string>();
    const reserved=new Set(store.reservations(account).map(r=>r.task));
    const skippedIds: string[] = [];
    const owners = new Set<string>();
    for (const id of taskIds) {
      const row = store.getObject<Task>(account, "task", id);
      if (!row || row.deleted)
        throw new Hmc1ProtocolError("NOT_FOUND", "Unknown task");
      if (!reserved.has(id) && ["succeeded", "failed", "stopped"].includes(row.value.status)) {
        cleared.add(id);
        owners.add(row.value.bee_id);
      } else skippedIds.push(id);
    }

    const clearedIds = [...cleared];
    if (cleared.size) {
      withdrawReports(store,account,r=>r.task_ids.some(id=>cleared.has(id)));
      for (const id of cleared) {
        store.deleteObject(account,"task",id);
        store.removeDirect(account,id);
      }
      // A shared source message or Bot is not evidence that an item belongs
      // to this task. Home and private chat messages retain their own lifecycle.
      for (const kind of ["activity", "interaction", "notification"] as const) {
        for (const row of store.listObjects(account, kind)) {
          const target = row.value.target as {kind?:string; id?:string} | undefined;
          const id = kind === "notification" && target?.kind === "task" ? target.id : row.value.task_id;
          if (typeof id === "string" && cleared.has(id))
            store.deleteObject(account, kind, row.objectId);
        }
      }
      for (const bot of owners) this.directory.updateStatus(account, bot);
    }

    const receipt: Receipt = {
      operation_id: opId,
      method: "task.clear",
      status: "accepted",
      effect: { kind: "cleared", cleared_ids: clearedIds, skipped_ids: skippedIds },
    };
    this.gateway.store.saveOperationReceipt(session.accountId, receipt);
    if (clearedIds.length > 0) {
      this.gateway.emitStateChanged(session.accountId);
    }
    return receipt;
  }

  close(): void {
    this.closing.abort();
    for (const controller of this.activeStreams.values()) {
      controller.abort();
    }
    this.activeStreams.clear();
  }
}
