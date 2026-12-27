import { createHash } from "node:crypto";
import type { Message } from "./types.js";
import type { AdapterStore } from "../store/sqlite-store.js";
import { assertNoUnknownKeys, Hmc1ProtocolError, isValidId } from "./validation.js";

// HM-C1 wire.text_bytes and projection.answer_truncated_notice.
export const textBytes = 32_768;
const notice = "…（回复过长，仅展示部分内容 / Reply truncated）";
const previewBytes = textBytes - Buffer.byteLength(notice);
const detailKeys = new Set(["message_id", "text_ref", "cursor"]);
const ref = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
function boundary(bytes: Buffer, offset: number) {
  return offset === bytes.length || (bytes[offset]! & 0xc0) !== 0x80;
}
export function endOfPage(bytes: Buffer, offset: number, budget: number) {
  let end = Math.min(bytes.length, offset + budget);
  while (end > offset && !boundary(bytes,end)) end--;
  return end;
}
function longAnswer(item: Record<string, unknown>): item is Message {
  return (item.author === "bee" || item.author === "beebou") && typeof item.text === "string"
    && Buffer.byteLength(item.text) > textBytes;
}
export function displayMessage(value: Record<string, unknown>) {
  if (!longAnswer(value)) return value;
  const bytes = Buffer.from(value.text);
  return {...value, text:bytes.toString("utf8",0,endOfPage(bytes,0,previewBytes)) + notice, text_ref:ref(value.text)};
}

export function messageDetail(store: AdapterStore, account: string, params: Record<string,unknown>) {
  assertNoUnknownKeys(params,detailKeys,"message.detail");
  const {message_id, text_ref, cursor} = params;
  if (!isValidId(message_id) || typeof text_ref !== "string" || !/^[0-9a-f]{64}$/.test(text_ref) ||
      (cursor !== undefined && (typeof cursor !== "string" || !/^[1-9][0-9]{0,14}$/.test(cursor)))) {
    throw new Hmc1ProtocolError("INVALID_ARGUMENT", "Invalid message reference or cursor");
  }
  // The account's canonical projection is re-read every page, including after history.clear.
  const row = store.getObject<Message>(account,"message",message_id);
  if (!row || row.deleted || row.value.message_id !== message_id || !longAnswer(row.value) ||
      ref(row.value.text) !== text_ref) throw new Hmc1ProtocolError("NOT_FOUND", "Answer is unavailable");
  const start = Number(cursor ?? 0);
  const bytes = Buffer.from(row.value.text);
  if (start >= bytes.length || !boundary(bytes,start)) {
    throw new Hmc1ProtocolError("INVALID_ARGUMENT", "Invalid UTF-8 byte offset");
  }
  const end = endOfPage(bytes,start,textBytes);
  return {message_id, text_ref, text:bytes.toString("utf8",start,end), next_cursor:end === bytes.length ? null : String(end)};
}
