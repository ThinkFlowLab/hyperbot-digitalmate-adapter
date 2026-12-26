import { randomUUID, createHash } from "node:crypto";
import type { HyperbotClient } from "../hyperbot/client.js";
import type { AdapterStore } from "../store/sqlite-store.js";
import type { Task, Message } from "./types.js";
import { Hmc1ProtocolError, hashPayload, isValidId } from "./validation.js";

export type Bee = {
  bee_id: string;
  name: string;
  access: "write" | "read";
  lifecycle: "active";
};
type Activity = {
  activity_id: string;
  role: "beebou" | "user" | "bee";
  kind: "input" | "dispatch" | "report";
  text: string;
  at: string;
  bee_id?: string;
  task_id: string;
};

export class Bees {
  constructor(
    private store: AdapterStore,
    private upstream: HyperbotClient,
  ) {}

  async refresh(account: string): Promise<Bee[]> {
    const bots = await this.upstream.listBots();
    const home = await this.upstream.resolveBotId();
    const bees: Bee[] = bots
      .filter((b) => b.id !== home && !b.shared)
      .map((b) => ({
        bee_id: b.id,
        name: b.name || b.id,
        access: "write",
        lifecycle: "active",
      }));
    const current = this.store.listObjects<Bee>(account, "bee");
    for (const bee of bees) {
      const row = current.find((c) => c.objectId === bee.bee_id);
      if (
        !row ||
        row.value.name !== bee.name ||
        row.value.access !== bee.access
      )
        this.store.upsertObject(account, "bee", bee.bee_id, bee);
    }
    for (const row of current)
      if (!bees.some((b) => b.bee_id === row.objectId))
        this.store.deleteObject(account, "bee", row.objectId);
    return bees;
  }

  async requireWrite(account: string, bee: string) {
    const list = await this.refresh(account);
    if (!list.some((b) => b.bee_id === bee && b.access === "write"))
      throw new Hmc1ProtocolError("FORBIDDEN", "Unknown or unavailable Bee");
  }

  add(
    account: string,
    message: Message,
    taskId: string,
    kind: Activity["kind"],
  ) {
    const activity: Activity = {
      activity_id: randomUUID(),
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

  async authorizedParent(account: string, parent: string, bot: string) {
    if (
      !isValidId(parent) ||
      !isValidId(bot) ||
      bot !== (await this.upstream.resolveBotId())
    )
      throw new Error("Unbound parent");
    const task = this.store.getObject<Task>(account, "task", "task-" + parent);
    if (
      !task ||
      task.deleted ||
      !["running", "queued", "waiting"].includes(task.value.status)
    )
      throw new Error("Inactive parent");
    const source = this.store.getObject<Message>(
      account,
      "message",
      task.value.source_message_id,
    );
    if (
      !source ||
      source.deleted ||
      source.value.bee_id ||
      source.value.author !== "user"
    )
      throw new Error("Not Home");
    return source.value.message_id;
  }
}

// Hyperbot call IDs are stable across delivery retries. Only the private tool path can supply them.
export function dispatchId(parent: string, call: string): string {
  const b = createHash("sha256")
    .update(JSON.stringify([parent, call]))
    .digest("hex");
  return [
    b.slice(0, 8),
    b.slice(8, 12),
    "4" + b.slice(13, 16),
    "a" + b.slice(17, 20),
    b.slice(20, 32),
  ].join("-");
}
