import { notifyReply } from "./notifications.js";
import { setTimeout as delay } from "node:timers/promises";
import type { HyperbotClient, HyperbotRunEvent } from "../hyperbot/client.js";
import { TERMINAL_RUN_STATES } from "../hyperbot/client.js";
import type { Hmc1Gateway } from "./transport.js";
import type {
  InteractionBridge,
  InteractionCard,
} from "./interaction-bridge.js";
import type { Task, Message, FileRef } from "./types.js";
import { HISTORY_PREFIX, type BotDirectory } from "./bot-directory.js";

type Feed = "runs" | "actions";
export class BackgroundFeed {
  private controller?: AbortController;
  constructor(
    private gateway: Hmc1Gateway,
    private client: HyperbotClient,
    private interactions: InteractionBridge,
    private directory: BotDirectory,
    private files: (a: string, run: string) => Promise<FileRef[]>,
    private notify: (a: string, run: string, id: string) => void,
    private dispatchingHome: (account: string) => boolean = () => false,
  ) {}
  start(account: string) {
    if (this.controller || !this.client.sdk) return;
    this.controller = new AbortController();
    for (const feed of ["runs", "actions"] as const)
      void this.follow(account, feed, this.controller.signal);
  }
  stop() {
    this.controller?.abort();
    this.controller = undefined;
  }
  private async follow(a: string, feed: Feed, signal: AbortSignal) {
    const sdk = this.client.sdk!;
    let retry = 500;
    while (!signal.aborted) {
      try {
        const cursor = this.gateway.store.feedPosition(a, feed);
        if (feed === "actions") await this.interactions.syncInbox(a);
        if (signal.aborted) return;
        const events =
          feed === "actions"
            ? sdk.actionEvents(cursor, signal)
            : sdk.runEvents({}, cursor, signal);
        for await (const e of events) {
          if (signal.aborted) return;
          await this.consume(a, feed, e, signal);
          retry = 500;
        }
      } catch {
        if (signal.aborted) return;
        retry = Math.min(15000, retry * 2);
      }
      await delay(retry, undefined, { signal }).catch(() => {});
    }
  }

  async consume(
    a: string,
    feed: Feed,
    e: HyperbotRunEvent,
    signal: AbortSignal,
  ) {
    const store = this.gateway.store;
    if (signal.aborted || e.id <= store.feedPosition(a, feed)) return;
    const advance = () => store.advanceFeed(a, feed, e.id);
    if (feed === "actions") {
      if (e.type === "action.required") await this.interactions.syncInbox(a);
      if (signal.aborted) return;
      const id =
        "actionId" in e && typeof e.actionId === "string"
          ? e.actionId
          : undefined;
      let changed = false;
      store.transaction(() => {
        const card =
          id && store.getObject<InteractionCard>(a, "interaction", id);
        if (
          id &&
          card &&
          !card.deleted &&
          card.value.task_id === "task-" + e.runId &&
          card.value.status === "open" &&
          ["action.resolved", "action.expired"].includes(e.type)
        ) {
          store.upsertObject(a, "interaction", id, {
            ...card.value,
            status: e.type === "action.expired" ? "expired" : "answered",
          });
          changed = true;
        }
        advance();
      });
      if (changed) this.gateway.emitStateChanged(a);
      return;
    }
    if (e.type !== "run.state_changed" && e.type !== "run.delivery_changed")
      return;
    const taskId = "task-" + e.runId;
    const existing = store.getObject<Task>(a, "task", taskId);
    if (
      existing?.deleted ||
      (existing &&
        ["succeeded", "stopped", "failed"].includes(existing.value.status) &&
        e.type !== "run.delivery_changed")
    )
      return advance();
    const run = await this.client.getRun(e.runId).catch((error) => {
      if (error?.status === 404 || error?.status === 403) return undefined;
      throw error;
    });
    if (signal.aborted) return;
    if (
      !run ||
      run.id !== e.runId ||
      !run.conversationId ||
      !run.botId ||
      run.groupId
    ) return advance();
    const { conversationId, botId } = run;
    const done = TERMINAL_RUN_STATES.has(run.state);
    const status: Task["status"] = done
      ? run.state === "succeeded" || run.state === "completed"
        ? "succeeded"
        : run.state === "failed"
          ? "failed"
          : "stopped"
      : run.state === "queued"
        ? "queued"
        : run.state.startsWith("waiting")
          ? "waiting"
          : "running";

    // A consultation is activity on a Home request. Its private input, draft,
    // reply and tools never become messages, files or controls on the phone.
    if (run.parentRunId && !run.triggerSource) {
      const parent = await this.client.getRun(run.parentRunId).catch(error => {
        if (error?.status === 404 || error?.status === 403) return undefined;
        throw error;
      });
      if (!parent || parent.id !== run.parentRunId || parent.groupId || parent.parentRunId ||
          parent.triggerSource || !parent.conversationId || parent.conversationId === conversationId ||
          !parent.botId || parent.botId === botId || parent.botId !== store.homeBot()) return advance();
      const home = () => store.currentTarget(a, parent.conversationId!, parent.botId!) === "home";
      if (!home()) return advance();
      const root = () => store.getObject<Task>(a, "task", "task-" + parent.id);
      // A fast worker may publish before message.send commits locally.
      // Retry this cursor when the in-flight send commits, regardless of latency.
      if (!root() && this.dispatchingHome(a)) throw new Error("Awaiting local Home binding");
      if (signal.aborted) return;
      if (!root() || root()?.deleted) return advance();
      const roster = await this.directory.refresh(a);
      if (signal.aborted) return;
      const task = root();
      if (!home() || !task || task.deleted || task.value.bee_id !== parent.botId ||
          !roster.some(b => b.bee_id === botId) || store.getObject(a, "task", taskId)?.deleted) return advance();
      const source = store.getObject<Message>(a, "message", task.value.source_message_id);
      if (!source || source.deleted || source.value.author !== "user" || source.value.bee_id) return advance();
      store.transaction(() => {
        this.directory.saveTask(a, {
          task_id:taskId, bee_id:botId, title:task.value.title, run_id:run.id,
          source_message_id:source.value.message_id, status, available_actions:[], files:[],
        });
        const record = (kind:"dispatch"|"report") => {
          const key = "consult-" + kind + "-" + run.id;
          if (!store.getObject(a, "activity", key)) store.upsertObject(a, "activity", key, {
            activity_id:key, task_id:taskId, bee_id:botId, kind,
            role:kind==="dispatch" ? "beebou" : "bee", text:task.value.title,
            at:kind==="dispatch" ? source.value.created_at : e.at ?? new Date().toISOString(),
          });
        };
        record("dispatch");
        if (status==="succeeded") record("report");
        advance();
      });
      this.gateway.emitStateChanged(a);
      return;
    }
    if (run.parentRunId || !["schedule", "webhook", "composio"].includes(run.triggerSource ?? "")) return advance();
    const target = store.currentTarget(a, conversationId, botId);
    if (target !== "home" && target !== "bee:" + botId) return advance();
    if (target === "home" && store.homeBot() !== botId) return advance();
    const sdk = this.client.sdk!;
    let page = await sdk.conversationChat(conversationId);
    const output = (m: (typeof page.messages)[number]) =>
      m.runId === run.id && m.authorKind === "bot" && m.authorId === botId;
    let published = page.messages.find(output);
    while (
      !signal.aborted &&
      page.before &&
      !page.runs.some((r) => r.run.id === run.id)
    ) {
      page = await sdk.conversationChat(conversationId, page.before);
      published ??= page.messages.find(output);
    }
    if (signal.aborted) return;
    const link = page.runs.find(
      (r) => r.run.id === run.id && r.run.botId === botId,
    );
    if (!link) return advance();
    const id =
      (target === "home" ? "" : HISTORY_PREFIX) + (published?.id ?? "");
    const files =
      status === "succeeded" && published ? await this.files(a, run.id) : [];
    if (signal.aborted) return;
    if (store.currentTarget(a, conversationId, botId) !== target)
      return advance();
    const before = store.getLatestRevision(a);
    let notify = false;
    store.transaction(() => {
      const task: Task = {
        task_id: taskId,
        bee_id: botId,
        title: run.triggerName || "Automation",
        source_message_id: link.sourceMessageId,
        status,
        ...(status === "queued" ? {} : { run_id: run.id }),
        available_actions: done || status === "queued" ? [] : ["stop"],
        files,
      };
      if (existing?.value.status !== status)
        this.directory.saveTask(a, task);
      if (
        published &&
        status === "succeeded" &&
        !store.getObject(a, "message", id)
      ) {
        const msg: Message = {
          message_id: id,
          author: target === "home" ? "beebou" : "bee",
          task_id: taskId,
          ...(target === "home" ? {} : { bee_id: botId, author_bee_id: botId }),
          text: published.text,
          created_at: published.at,
          files,
        };
        store.upsertObject(a, "message", id, msg);
        this.directory.add(a, msg, taskId, "report");
        notifyReply(store, a, msg);
        notify = true;
      }
      advance();
    });
    if (store.getLatestRevision(a) !== before) this.gateway.emitStateChanged(a);
    if (notify) this.notify(a, run.id, id);
    if (status === "waiting") await this.interactions.syncInbox(a);
  }
}
