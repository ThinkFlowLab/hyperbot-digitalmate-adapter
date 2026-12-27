import { textBytes } from "./message-detail.js";
import { notifyReply } from "./notifications.js";
import {
  TERMINAL_RUN_STATES,
  type HyperbotClient,
} from "../hyperbot/client.js";
import type { GroupTurn } from "../store/sqlite-store.js";
import type { BotDirectory } from "./bot-directory.js";
import type { Hmc1Gateway } from "./transport.js";
import type { Context, FileRef, Message, Reply, Task } from "./types.js";

// Only Hyperbot creates work. Project public group messages, never coordination notes or run.output.
export class GroupObserver {
  onDelivery?: (account: string, message: Message) => void;
  private closed = false;
  private previews = new Map<string, { revision: number; seq: number; growing: boolean }>();
  private active = new Map<string, Promise<void>>();
  private timers = new Map<string, NodeJS.Timeout>();
  constructor(
    private gateway: Hmc1Gateway,
    private client: HyperbotClient,
    private directory: BotDirectory,
    private files: (account: string, run: string) => Promise<FileRef[]>,
    private notify: (
      account: string,
      info: {
        runId: string;
        taskId: string;
        messageId: string;
        outcome: "completed";
      },
    ) => void,
    private inbox: (account: string) => Promise<unknown> | undefined,
  ) {}
  close() {
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.previews.clear();
  }
  resume(account: string) {
    for (const t of this.gateway.store.pendingTurns(account))
      if (!this.timers.has(t.root)) void this.refresh(t);
  }
  refresh(t: GroupTurn): Promise<void> {
    const pending = this.active.get(t.root);
    if (pending) return pending;
    clearTimeout(this.timers.get(t.root));
    this.timers.delete(t.root);
    const work = this.read(t)
      .catch(() => false)
      .then((done) => {
        this.active.delete(t.root);
        if (done || this.closed) this.previews.delete(t.root);
        if (!done && !this.closed)
          this.timers.set(
            t.root,
            setTimeout(() => void this.refresh(t), this.previews.get(t.root)?.growing ? 350 : 1500).unref(),
          );
      });
    this.active.set(t.root, work);
    return work;
  }
  private async read(t: GroupTurn) {
    const { account: a, source, op } = t;
    const { runs, messages } = await this.client.groupTurn(
      t.groupId,
      source,
      t.root,
    );
    if (this.closed) return true;
    const root = runs.find((r) => r.id === t.root && r.botId === t.home);
    if (!root) throw Error("Invalid initial speaker");
    const members = runs.length > 1 ? await this.client.teamMembers(t.groupId, t.home) : new Set<string>();
    const others = runs.filter(
      (r) =>
        r.botId &&
        members.has(r.botId) && r.parentRunId === t.root,
    );
    if (this.closed) return true;
    const store = this.gateway.store;
    if (others.some(r => !store.getObject(a, "task", "task-" + r.id))) {
      const owned = await this.directory.refresh(a);
      if (this.closed) return true;
      if (others.some(r => !owned.some(b => b.bee_id === r.botId))) throw Error("Unknown teammate");
    }
    // Revocation terminates the upstream pair and removes the child from the
    // roster. Settle only a previously projected task. Never import new
    // messages, files or activity from a removed member.
    const missing = root.childRunId && !others.some(r => r.id === root.childRunId);
    const removed = missing && runs.find(r => r.id === root.childRunId &&
      r.parentRunId === root.id && r.botId && r.botId !== t.home && !members.has(r.botId));
    if (missing && (!removed || !TERMINAL_RUN_STATES.has(root.state) ||
        !TERMINAL_RUN_STATES.has(removed.state))) return false;
    if (
      !others.length &&
      store.pendingStops(a, op).length &&
      !TERMINAL_RUN_STATES.has(root.state)
    ) {
      await this.client.cancelRun(root.id, root.attempt);
      return false;
    }
    if ([root, ...others].some((r) => r.state === "waiting_user"))
      await this.inbox(a);
    if (this.closed) return true;
    const reply = store.getObject<Reply>(a, "reply", op);
    const pending =
      reply &&
      !reply.deleted &&
      ["waiting", "streaming"].includes(reply.value.status);
    // Forward only the host's public preview. Raw output and the contents
    // of a delegated stage may include private coordination notes.
    const previous = this.previews.get(t.root);
    if (previous) previous.growing = false;
    if (pending && runs.length === 1 && root.state === "running" && !root.parentRunId && !root.childRunId
        && reply.value.source_message_id === source && reply.value.message_id && root.outputPreview
        && typeof root.outputRevision === "number" && Number.isSafeInteger(root.outputRevision)) {
      if (root.outputRevision > (previous?.revision ?? 0)) {
        // Even a suppressed revision supersedes older snapshots. Only frames
        // actually sent advance the mobile sequence or start streaming.
        const preview = {revision:root.outputRevision, seq:previous?.seq ?? 0, growing:false};
        this.previews.set(t.root, preview);
        if (Buffer.byteLength(root.outputPreview) <= textBytes) {
          preview.growing = true;
          const seq = ++preview.seq;
          if (reply.value.status === "waiting") {
            store.upsertObject(a, "reply", op, {...reply.value, status:"streaming"});
          }
          this.gateway.emitEvent(a, "message.delta", {
            message_id:reply.value.message_id, send_operation_id:op, seq, text:root.outputPreview,
          });
        }
      }

    }
    const published = messages.filter(
      (m) =>
        (m.runId === root.id
          ? pending
          : others.some((r) => r.id === m.runId)) &&
        !store.getObject(a, "message", m.id),
    );
    const refs = new Map<string, FileRef[]>();
    for (const m of published) refs.set(m.id, await this.files(a, m.runId));
    if (this.closed) return true;
    const terminal = TERMINAL_RUN_STATES.has(root.state);
    const settled =
      terminal && others.every((r) => TERMINAL_RUN_STATES.has(r.state));
    const append=others.some(r=>r.state==="queued") && await this.client.queuedSteering();
    if (this.closed) return true;
    const before = store.getLatestRevision(a);
    const answer = messages.find((m) => m.runId === root.id);
    const outcome =
      others.length || ["succeeded", "completed"].includes(root.state)
        ? "completed"
        : root.state === "failed"
          ? "failed"
          : "cancelled";
    const finish = pending && (terminal || others.length > 0);
    store.transaction(() => {
      if (removed) {
        const id = "task-" + removed.id;
        const task = store.getObject<Task>(a, "task", id);
        if (task && !task.deleted && task.value.bee_id === removed.botId &&
            task.value.source_message_id === source && !["succeeded", "failed", "stopped"].includes(task.value.status)) {
          this.directory.saveTask(a, {
            ...task.value, status: removed.state === "failed" ? "failed" : "stopped", available_actions: [],
          });
        }
      }
      for (const run of others) {
        const id = "task-" + run.id;
        const prev = store.getObject<Task>(a, "task", id);
        if (prev?.deleted) continue;
        const done = TERMINAL_RUN_STATES.has(run.state);
        const status = done
          ? run.state === "failed"
            ? "failed"
            : ["cancelled", "interrupted"].includes(run.state)
              ? "stopped"
              : "succeeded"
          : run.state === "queued"
            ? "queued"
            : run.state.startsWith("waiting")
              ? "waiting"
              : "running";
        if (prev?.value.status === status) continue;
        const input = store.getObject<Message>(a, "message", source)?.value;
        const task: Task = {
          task_id: id,
          bee_id: run.botId!,
          source_message_id: source,
          title: prev?.value.title || input?.text?.slice(0, 80) || "Task",
          status,
          ...(status === "queued" ? {} : { run_id: run.id }),
          available_actions: done ? [] : status === "queued" ? (append?["cancel_queue","append_queue"]:["cancel_queue"]) : ["stop"],
          files:
            refs.get(messages.find((m) => m.runId === run.id)?.id ?? "") ?? [],
        };
        this.directory.saveTask(a, task);
        if (!prev && input?.text) {
          // A native parent/child edge is the evidence for the mobile dispatch label.
          const handoff = run.parentRunId === root.id;
          this.directory.add(a, { ...input, author: handoff ? "beebou" : "user", bee_id: run.botId },
            id, handoff ? "dispatch" : "input");
        }
      }
      for (const m of published) {
        const direct = m.runId === root.id;
        const msg: Message = {
          message_id: m.id,
          author: direct ? "beebou" : "bee",
          text: m.text,
          files: refs.get(m.id) ?? [],
          created_at: m.at,
          reply_to: source,
          ...(direct
            ? {}
            : { author_bee_id: m.authorId, task_id: "task-" + m.runId }),
        };
        store.upsertObject(a, "message", m.id, msg);
        this.onDelivery?.(a,msg);
        if (!direct || (terminal && !others.length && outcome === "completed")) notifyReply(store, a, msg);
        if (!direct)
          this.directory.add(
            a,
            { ...msg, bee_id: m.authorId },
            msg.task_id!,
            "report",
          );
      }
      if (finish) {
        const base = { send_operation_id: op, source_message_id: source };
        const value: Reply =
          outcome === "failed"
            ? {
                ...base,
                status: "failed",
                failure: {
                  category: "service",
                  message: "Group turn failed",
                  retryable: true,
                  trace_id: crypto.randomUUID(),
                },
              }
            : {
                ...base,
                status: outcome === "completed" ? "completed" : "stopped",
                ...(answer ? { message_id: answer.id } : {}),
              };
        store.upsertObject(a, "reply", op, value);
        store.finishStops(a, op, true);
        const ctx = store.getObject<Context>(a, "context", "home");
        if (
          ctx &&
          !store
            .listObjects<Reply>(a, "reply")
            .some(
              ({ value: v }) =>
                ["waiting", "streaming"].includes(v.status) &&
                v.source_message_id &&
                !store.getObject<Message>(a, "message", v.source_message_id)
                  ?.value.bee_id,
            )
        )
          store.upsertObject(a, "context", "home", {
            ...ctx.value,
            phase: "ready",
          });
      }
      if (settled) store.finishTurn(a, op);
    });
    if (store.getLatestRevision(a) !== before) this.gateway.emitStateChanged(a);
    if (finish)
      this.gateway.emitEvent(
        a,
        "reply.terminal",
        {
          send_operation_id: op,
          outcome_kind: outcome,
          ...(answer ? { message_id: answer.id } : {}),
        },
        (s) => s.negotiatedFeatures.has("reply_terminal"),
      );
    for (const m of published)
      this.notify(a, {
        runId: m.runId,
        taskId: m.runId === root.id ? "" : "task-" + m.runId,
        messageId: m.id,
        outcome: "completed",
      });
    return settled;
  }
}
