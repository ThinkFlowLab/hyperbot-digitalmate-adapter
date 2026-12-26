export type Id = string;
export type Instant = string;
export type Cursor = string;

export type Feature =
  | "files"
  | "file_transfer"
  | "file_edit"
  | "device"
  | "device.calendar.read"
  | "connections"
  | "notifications"
  | "history_clear"
  | "reports"
  | "diagnostics"
  | "quota"
  | "skills"
  | "message_detail"
  | "plans"
  | "request_status"
  | "harmony_push"
  | "reply_terminal"
  | "report_delivery_notice";

export type ClientFeature = "report_delivery_notice" | "client_policy" | "error_attribution_v1";

export type DeviceKind =
  | "calendar.read"
  | "calendar.create"
  | "calendar.update"
  | "calendar.delete"
  | "city.read";

export type ErrorCode =
  | "INVALID_ARGUMENT"
  | "UNAUTHENTICATED"
  | "NOT_FOUND"
  | "FORBIDDEN"
  | "NOT_READY"
  | "UNSUPPORTED"
  | "CONFLICT"
  | "STALE_TARGET"
  | "INTERACTION_CLOSED"
  | "CURSOR_EXPIRED"
  | "RATE_LIMITED"
  | "TOO_LARGE"
  | "UNAVAILABLE"
  | "BUSY"
  | "CAPACITY_BUSY"
  | "QUOTA_EXHAUSTED";

export type Fault = {
  code: ErrorCode;
  message: string;
  trace_id: Id;
  retry_after_ms?: number;
  reason?: "view_rebuild";
  rejected_field?: string;
};

export type FileRef = { file_id: Id; version: Id };

export type Failure = {
  category: "quota" | "capacity" | "auth" | "permission" | "input" | "service" | "unknown";
  message: string;
  trace_id: Id;
  retryable: boolean;
  code?: string;
};

export type Message = {
  bee_id?: Id;
  message_id: Id;
  author: "user" | "beebou" | "bee";
  author_bee_id?: Id;
  text: string;
  text_ref?: string;
  files: FileRef[];
  created_at: Instant;
  reply_to?: Id;
  task_id?: Id;
  operation_id?: Id;
};

export type Reply = {
  send_operation_id: Id;
  source_message_id?: Id;
  message_id?: Id;
} & (
  | { status: "waiting" | "streaming" | "completed" | "stopped" }
  | { status: "failed"; failure: Failure }
);

export type TaskAction = "steer" | "preempt" | "stop" | "retry" | "cancel_queue" | "append_queue";

export type Task = {
  task_id: Id;
  bee_id: Id;
  title: string;
  run_id?: Id;
  source_message_id: Id;
  status: "queued" | "running" | "waiting" | "succeeded" | "failed" | "stopped";
  available_actions: TaskAction[];
  activity?: string;
  files: FileRef[];
  failure?: string;
  failure_detail?: Failure;
};

export type Context = {
  bee_id?: Id;
  context_id: Id;
  generation: number;
  phase: "ready" | "busy";
};

export type Config = {
  config_id: "current";
  split_conversations: boolean;
  profiling_allowed: boolean;
  telemetry_allowed: boolean;
};

export type ClientPolicy = {
  policy_id: "current";
  send_retry_budget_per_message: number;
  send_retry_budget_per_session: number;
  send_retry_interval_ms: number;
  sync_retry_limit: number;
  sync_retry_min_ms: number;
  sync_retry_max_ms: number;
  initial_view_retry_ms: number[];
};

export type ProjectionKind =
  | "bee"
  | "message"
  | "task"
  | "interaction"
  | "notification"
  | "connection"
  | "reply"
  | "context"
  | "config"
  | "activity"
  | "report"
  | "client_policy"
  | "plan"
  | "report_delivery_notice";

export type Change =
  | { kind: ProjectionKind; revision: number; value: Record<string, unknown> }
  | { kind: ProjectionKind; revision: number; deleted_id: Id };

export type Progress = {
  phase:
    | "pending_apply"
    | "applied"
    | "unapplied"
    | "queued"
    | "stopping"
    | "awaiting_stop"
    | "previous_ended"
    | "successor_started"
    | "failed";
  original_run_id?: Id;
  queue_seq?: number;
  successor_task_id?: Id;
  successor_run_id?: Id;
  failure?: Failure;
};

export type Receipt =
  | { operation_id: Id; method: string; status: "pending" }
  | { operation_id: Id; method: string; status: "rejected"; error: Fault }
  | { operation_id: Id; method: string; status: "accepted"; effect: Record<string, unknown>; progress?: Progress };

export interface RequestFrame {
  type: "request";
  id: Id;
  method: string;
  params: Record<string, unknown>;
}

export type ResponseFrame =
  | { type: "response"; id: Id; result: unknown }
  | { type: "response"; id: Id; error: Fault };

export interface EventFrame {
  type: "event";
  event: string;
  data: Record<string, unknown>;
}
