import { randomUUID } from "node:crypto";
import type { HyperbotClient } from "../hyperbot/client.js";
import type { AdapterStore } from "../store/sqlite-store.js";
import type { Task, Message } from "./types.js";
import { Hmc1ProtocolError, hashPayload } from "./validation.js";

export const HISTORY_PREFIX = "bee-conversation:";

export type BotRow = {
  bee_id: string;
  name: string;
  access: "write" | "read";
  lifecycle: "active";
  status: "running" | "waiting" | "queued" | "idle" | "failed" | "unknown";
};
type Activity = {
  activity_id: string;
  role: "beebou" | "user" | "bee";
  kind: "input" | "report" | "dispatch";
  text: string;
  at: string;
  bee_id?: string;
  task_id: string;
};

export class BotDirectory {
  constructor(
    private store: AdapterStore,
    private upstream: HyperbotClient,
  ) {}

  // BST-C1 uses all visible work, then the latest dispatch (not the last
  // task to finish). The adapter owns this local, transactional projection.
  private status(account: string, bot: string): BotRow["status"] {
    const states = this.store.taskStates(account, bot);
    if (states.some(s => !["running", "waiting", "queued", "failed", "succeeded", "stopped"].includes(s))) return "unknown";
    for (const active of ["running", "waiting", "queued"] as const)
      if (states.includes(active)) return active;
    return states[0] === "failed" ? "failed" : "idle";
  }

  updateStatus(account: string, bot: string) {
    // Older Home task projections have no bee_id and no roster entry.
    if (!bot) return;
    const row = this.store.getObject<BotRow>(account, "bee", bot);
    if (!row || row.deleted) return;
    const status = this.status(account, bot);
    if (status !== row.value.status)
      this.store.upsertObject(account, "bee", bot, { ...row.value, status });
  }

  // Called in the same store transaction as delivery and cursor updates.
  saveTask(account: string, task: Task) {
    this.store.upsertObject(account, "task", task.task_id, task);
    this.updateStatus(account, task.bee_id);
  }

  async refresh(account: string): Promise<BotRow[]> {
    const bots = await this.upstream.listBots();
    const home = await this.upstream.resolveBotId();
    const rows: BotRow[] = bots
      .filter((b) => b.id !== home && !b.shared)
      .map((b) => ({
        bee_id: b.id,
        name: b.name || b.id,
        access: "write",
        lifecycle: "active",
        status: this.status(account, b.id),
      }));
    const current = this.store.listObjects<BotRow>(account, "bee");
    for (const bee of rows) {
      const row = current.find((c) => c.objectId === bee.bee_id);
      if (
        !row ||
        row.value.name !== bee.name ||
        row.value.status !== bee.status ||
        row.value.access !== bee.access
      )
        this.store.upsertObject(account, "bee", bee.bee_id, bee);
    }
    for (const row of current)
      if (!rows.some((b) => b.bee_id === row.objectId))
        this.store.deleteObject(account, "bee", row.objectId);
    return rows;
  }

  async requireWrite(account: string, bee: string) {
    const list = await this.refresh(account);
    if (!list.some((b) => b.bee_id === bee && b.access === "write"))
      throw new Hmc1ProtocolError("FORBIDDEN", "Unknown or unavailable Bot");
  }

  add(
    account: string,
    message: Message,
    taskId: string,
    kind: Activity["kind"],
  ) {
    const activity: Activity = {
      activity_id: message.message_id.startsWith(HISTORY_PREFIX)
        ? message.message_id.slice(HISTORY_PREFIX.length) : randomUUID(),
      task_id: taskId,
      role: message.author,
      kind,
      ...(message.bee_id ? { bee_id: message.bee_id } : {}),
      text: message.text,
      at: message.created_at,
    };
    this.store.upsertObject(
      account,
      "activity",
      activity.activity_id,
      activity,
    );
  }

  list(account: string, params: Record<string, unknown>) {
    const { bee_id: bee, task_id: task } = params;
    if (task) {
      const row = this.store.getObject<Task>(account, "task", String(task));
      if (!row || row.deleted)
        throw new Hmc1ProtocolError("NOT_FOUND", "Unknown task");
      if (bee && bee !== row.value.bee_id)
        throw new Hmc1ProtocolError("INVALID_ARGUMENT", "Bee/task mismatch");
    }
    const scope = hashPayload([account, bee ?? null, task ?? null]).slice(
      0,
      20,
    );
    const head = this.store.getLatestRevision(account);
    let before = head + 1;
    if (params.cursor) {
      const [tag, rev, extra] = String(params.cursor).split(".");
      before = Number(rev);
      if (
        tag !== scope ||
        extra !== undefined ||
        !Number.isSafeInteger(before) ||
        before < 1 ||
        before > head
      )
        throw new Hmc1ProtocolError(
          "CURSOR_EXPIRED",
          "Activity cursor is invalid",
        );
    }
    const limit = Number(params.limit ?? 30);
    const rows = this.store
      .listObjects<Activity>(account, "activity")
      .reverse()
      .filter(
        (r) =>
          r.revision < before &&
          (task ? r.value.task_id === task : r.value.bee_id === bee),
      );
    const page = rows.slice(0, limit);
    return {
      items: page.map((r) => r.value),
      next_cursor:
        rows.length > limit ? scope + "." + page.at(-1)!.revision : null,
    };
  }
}
