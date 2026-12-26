import type { AdapterStore } from "../store/sqlite-store.js";
import type { Hmc1Gateway } from "./transport.js";
import type { Message, Receipt } from "./types.js";
import { assertNoUnknownKeys, Hmc1ProtocolError, isLowercaseUuidV4, isValidId, makeFault } from "./validation.js";

const method = "notification.mark";
const keys = new Set(["operation_id","notification_id","state","expected_revision"]);

// Called inside the same transaction that publishes the visible message.
// The projection key is stable across delivery retries, including dismissal.
export function notifyReply(store: AdapterStore, account: string, message: Message) {
  const id = message.message_id;
  if (store.getObject(account, "notification", id)) return;
  const task = message.task_id && store.getObject(account,"task",message.task_id);
  if (message.task_id && (!task || task.deleted || task.value.status !== "succeeded")) return;
  const text = Array.from(message.text.trim()).slice(0,120).join("") || (message.files.length ? "Attachment ready" : "");
  if (!text) return;
  store.upsertObject(account, "notification", id, {
    notification_id: id, text, state: "new",
    target: message.task_id ? {kind:"task", id:message.task_id} : {kind:"home"},
  });
}

export function registerNotifications(gateway: Hmc1Gateway) {
  const store = gateway.store;
  gateway.registerMethod(method, (params, session) => {
    assertNoUnknownKeys(params, keys, method);
    const {operation_id, notification_id, expected_revision, state} = params;
    if (!isLowercaseUuidV4(operation_id) || !isValidId(notification_id)
        || typeof expected_revision !== "number" || !Number.isSafeInteger(expected_revision)
        || expected_revision <= 0 || (state !== "read" && state !== "dismissed")) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "Invalid notification update");
    }
    const account = session.accountId;
    let changed = false;
    const result = store.transaction(() => {
      const begin = store.beginOperation(account, operation_id, method, params);
      if (begin.kind === "conflict") throw new Hmc1ProtocolError("CONFLICT", "Operation already used");
      if (begin.kind === "replay") return begin.receipt;
      const row = store.getObject(account, "notification", notification_id);
      let receipt: Receipt;
      if (!row || row.deleted) {
        receipt = {operation_id, method, status:"rejected", error:makeFault("NOT_FOUND","Notification not found")};
      } else if (row.revision !== expected_revision) {
        receipt = {operation_id, method, status:"rejected", error:makeFault("STALE_TARGET","Notification changed")};
      } else if (row.value.state !== "new" && !(row.value.state === "read" && state === "dismissed")) {
        receipt = {operation_id, method, status:"rejected", error:makeFault("CONFLICT","Invalid notification transition")};
      } else {
        store.upsertObject(account, "notification", notification_id, {...row.value,state});
        receipt = {operation_id, method, status:"accepted", effect:{kind:"notification",notification_id}};
        changed = true;
      }
      store.saveOperationReceipt(account,receipt);
      return receipt;
    });
    if (changed) gateway.emitStateChanged(account);
    return result;
  });
}
