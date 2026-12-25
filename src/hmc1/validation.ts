import crypto from "node:crypto";
import type { ClientFeature, DeviceKind, ErrorCode, Fault, RequestFrame } from "./types.js";

const UUID_V4_LOWER_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const VALID_DEVICE_KINDS = new Set<string>([
  "calendar.read",
  "calendar.create",
  "calendar.update",
  "calendar.delete",
  "city.read",
]);

const VALID_CLIENT_FEATURES = new Set<string>([
  "report_delivery_notice",
  "client_policy",
  "error_attribution_v1",
]);

export class Hmc1ProtocolError extends Error {
  readonly fault: Fault;
  constructor(code: ErrorCode, message: string, extra?: Partial<Fault>) {
    super(message);
    this.name = "Hmc1ProtocolError";
    this.fault = {
      code,
      message,
      trace_id: crypto.randomUUID(),
      ...extra,
    };
  }
}

export class IllegalFrameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IllegalFrameError";
  }
}

export function makeFault(code: ErrorCode, message: string, extra?: Partial<Fault>): Fault {
  return {
    code,
    message,
    trace_id: crypto.randomUUID(),
    ...extra,
  };
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isValidId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value, "utf8") <= 128;
}

export function isLowercaseUuidV4(value: unknown): value is string {
  return typeof value === "string" && UUID_V4_LOWER_RE.test(value);
}

export function assertNoUnknownKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  context: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", `Unknown field "${key}" in ${context}`);
    }
  }
}

/**
 * Parses a JSON text string and rejects duplicate keys in any nested object.
 * Throws IllegalFrameError on malformed JSON or duplicate object keys.
 */
export function parseJsonNoDuplicateKeys(input: string): unknown {
  let i = 0;
  const len = input.length;

  function skipWs(): void {
    while (i < len) {
      const c = input.charCodeAt(i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
        i++;
      } else {
        break;
      }
    }
  }

  function parseString(): string {
    if (input.charCodeAt(i) !== 0x22) {
      throw new IllegalFrameError("Expected string");
    }
    const start = i;
    i++;
    while (i < len) {
      const c = input.charCodeAt(i);
      if (c === 0x22) {
        i++;
        try {
          return JSON.parse(input.slice(start, i)) as string;
        } catch {
          throw new IllegalFrameError("Invalid JSON string escape");
        }
      }
      if (c === 0x5c) {
        i += 2;
      } else if (c < 0x20) {
        throw new IllegalFrameError("Unescaped control character in JSON string");
      } else {
        i++;
      }
    }
    throw new IllegalFrameError("Unterminated JSON string");
  }

  function parseObject(): Record<string, unknown> {
    i++; // '{'
    skipWs();
    const result: Record<string, unknown> = {};
    const seen = new Set<string>();
    if (i < len && input.charCodeAt(i) === 0x7d) {
      i++;
      return result;
    }
    while (true) {
      skipWs();
      if (i >= len || input.charCodeAt(i) !== 0x22) {
        throw new IllegalFrameError("Expected object key string");
      }
      const key = parseString();
      if (seen.has(key)) {
        throw new IllegalFrameError(`Duplicate JSON key: ${key}`);
      }
      seen.add(key);
      skipWs();
      if (i >= len || input.charCodeAt(i) !== 0x3a) {
        throw new IllegalFrameError("Expected ':' after object key");
      }
      i++;
      result[key] = parseValue();
      skipWs();
      if (i < len && input.charCodeAt(i) === 0x2c) {
        i++;
        continue;
      }
      if (i < len && input.charCodeAt(i) === 0x7d) {
        i++;
        return result;
      }
      throw new IllegalFrameError("Expected ',' or '}' in object");
    }
  }

  function parseArray(): unknown[] {
    i++; // '['
    skipWs();
    const arr: unknown[] = [];
    if (i < len && input.charCodeAt(i) === 0x5d) {
      i++;
      return arr;
    }
    while (true) {
      arr.push(parseValue());
      skipWs();
      if (i < len && input.charCodeAt(i) === 0x2c) {
        i++;
        continue;
      }
      if (i < len && input.charCodeAt(i) === 0x5d) {
        i++;
        return arr;
      }
      throw new IllegalFrameError("Expected ',' or ']' in array");
    }
  }

  function parsePrimitive(): unknown {
    const start = i;
    while (i < len) {
      const c = input.charCodeAt(i);
      if (
        c === 0x20 ||
        c === 0x09 ||
        c === 0x0a ||
        c === 0x0d ||
        c === 0x2c ||
        c === 0x7d ||
        c === 0x5d
      ) {
        break;
      }
      i++;
    }
    const token = input.slice(start, i);
    if (!token) throw new IllegalFrameError("Unexpected end of JSON");
    try {
      return JSON.parse(token);
    } catch {
      throw new IllegalFrameError(`Invalid JSON token: ${token}`);
    }
  }

  function parseValue(): unknown {
    skipWs();
    if (i >= len) throw new IllegalFrameError("Unexpected end of JSON");
    const c = input.charCodeAt(i);
    if (c === 0x7b) return parseObject();
    if (c === 0x5b) return parseArray();
    if (c === 0x22) return parseString();
    return parsePrimitive();
  }

  const parsed = parseValue();
  skipWs();
  if (i !== len) {
    throw new IllegalFrameError("Trailing data after JSON value");
  }
  return parsed;
}

const REQUEST_ENVELOPE_KEYS = new Set(["type", "id", "method", "params"]);

export function validateRequestFrame(raw: unknown): RequestFrame {
  if (!isPlainObject(raw)) {
    throw new IllegalFrameError("Frame must be a JSON object");
  }
  for (const key of Object.keys(raw)) {
    if (!REQUEST_ENVELOPE_KEYS.has(key)) {
      throw new IllegalFrameError(`Unknown envelope field: ${key}`);
    }
  }
  if (raw.type !== "request") {
    throw new IllegalFrameError("Client frame type must be 'request'");
  }
  if (!isValidId(raw.id)) {
    throw new IllegalFrameError("Request frame id must be a non-empty string (<=128 UTF-8 bytes)");
  }
  if (typeof raw.method !== "string" || raw.method.length === 0) {
    throw new IllegalFrameError("Request frame method must be a non-empty string");
  }
  if (!isPlainObject(raw.params)) {
    throw new IllegalFrameError("Request frame params must be a JSON object");
  }
  return {
    type: "request",
    id: raw.id,
    method: raw.method,
    params: raw.params,
  };
}

export interface SessionOpenParams {
  device_capabilities: DeviceKind[];
  language?: string;
  time_zone?: string;
  client_features?: ClientFeature[];
  calendar_write_version?: 1;
  write_proof_version?: 1;
}

const SESSION_OPEN_KEYS = new Set([
  "device_capabilities",
  "language",
  "time_zone",
  "client_features",
  "calendar_write_version",
  "write_proof_version",
]);

export function validateSessionOpenParams(params: Record<string, unknown>): SessionOpenParams {
  assertNoUnknownKeys(params, SESSION_OPEN_KEYS, "session.open");

  if (!Array.isArray(params.device_capabilities)) {
    throw new Hmc1ProtocolError("INVALID_ARGUMENT", "device_capabilities must be an array");
  }
  const caps: DeviceKind[] = [];
  for (const item of params.device_capabilities) {
    if (typeof item !== "string" || !VALID_DEVICE_KINDS.has(item)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", `Invalid device capability: ${String(item)}`);
    }
    caps.push(item as DeviceKind);
  }

  let language: string | undefined;
  if (params.language !== undefined) {
    if (typeof params.language !== "string" || params.language.trim() === "") {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "language must be a non-empty string");
    }
    language = params.language;
  }

  let time_zone: string | undefined;
  if (params.time_zone !== undefined) {
    if (typeof params.time_zone !== "string" || params.time_zone.trim() === "") {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "time_zone must be a non-empty string");
    }
    time_zone = params.time_zone;
  }

  let client_features: ClientFeature[] | undefined;
  if (params.client_features !== undefined) {
    if (!Array.isArray(params.client_features)) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "client_features must be an array");
    }
    client_features = [];
    for (const f of params.client_features) {
      if (typeof f !== "string" || !VALID_CLIENT_FEATURES.has(f)) {
        throw new Hmc1ProtocolError("INVALID_ARGUMENT", `Invalid client_feature: ${String(f)}`);
      }
      client_features.push(f as ClientFeature);
    }
  }

  if (params.calendar_write_version !== undefined && params.calendar_write_version !== 1) {
    throw new Hmc1ProtocolError("INVALID_ARGUMENT", "calendar_write_version must be 1");
  }
  if (params.write_proof_version !== undefined && params.write_proof_version !== 1) {
    throw new Hmc1ProtocolError("INVALID_ARGUMENT", "write_proof_version must be 1");
  }

  return {
    device_capabilities: caps,
    language,
    time_zone,
    client_features,
    calendar_write_version: params.calendar_write_version as 1 | undefined,
    write_proof_version: params.write_proof_version as 1 | undefined,
  };
}

const STATE_SYNC_KEYS = new Set(["cursor", "limit"]);

export function validateStateSyncParams(params: Record<string, unknown>): {
  cursor?: string;
  limit: number;
} {
  assertNoUnknownKeys(params, STATE_SYNC_KEYS, "state.sync");
  let cursor: string | undefined;
  if (params.cursor !== undefined) {
    if (
      typeof params.cursor !== "string" ||
      params.cursor.length === 0 ||
      Buffer.byteLength(params.cursor, "utf8") > 2048
    ) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "cursor must be a non-empty string (<=2048 bytes)");
    }
    cursor = params.cursor;
  }

  let limit = 100;
  if (params.limit !== undefined) {
    if (
      typeof params.limit !== "number" ||
      !Number.isInteger(params.limit) ||
      params.limit < 1 ||
      params.limit > 200
    ) {
      throw new Hmc1ProtocolError("INVALID_ARGUMENT", "limit must be an integer between 1 and 200");
    }
    limit = params.limit;
  }
  return { cursor, limit };
}

const OPERATION_GET_KEYS = new Set(["operation_id"]);

export function validateOperationGetParams(params: Record<string, unknown>): {
  operation_id: string;
} {
  assertNoUnknownKeys(params, OPERATION_GET_KEYS, "operation.get");
  if (!isLowercaseUuidV4(params.operation_id)) {
    throw new Hmc1ProtocolError("INVALID_ARGUMENT", "operation_id must be a lowercase UUID v4");
  }
  return { operation_id: params.operation_id };
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((v) => canonicalJson(v)).join(",") + "]";
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(obj[k])).join(",") + "}";
}

export function hashPayload(value: unknown): string {
  return crypto.createHash("sha256").update(canonicalJson(value)).digest("hex");
}
