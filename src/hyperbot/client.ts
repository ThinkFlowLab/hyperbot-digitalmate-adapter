import { Hmc1ProtocolError } from "../hmc1/validation.js";

export const maxUploadBytes = 8 * 1024 * 1024;
export interface OutputFile {id: string; runId: string; name: string; mediaType: string; size: number}

export interface HyperbotRun {
  id: string;
  botId?: string;
  conversationId?: string;
  state: string;
  attempt?: number;
  output?: string;
  error?: string;
}

export interface HyperbotActionRequest {
  id: string;
  runId: string;
  botId?: string;
  kind: "approval" | "clarification" | "takeover";
  status: "pending" | "approved" | "denied" | "answered" | "expired";
  prompt?: string;
  question?: string;
  toolName?: string;
  parameters?: Record<string, unknown>;
  options?: Array<string | { id: string; label: string }>;
  allowOther?: boolean;
  expiresAt?: string;
}

export interface VisibleBot { id: string; name?: string; shared?: boolean }
interface HomeBinding { homeBot(): string | undefined; bindHomeBot(id: string): void }

export interface HyperbotMessage {
  id: string;
  conversationId?: string;
  text?: string;
  createdAt?: string;
}

export interface HyperbotRunOutputChange {
  revision: number;
  delta: string | null;
  replace?: true;
}

export type HyperbotRunEvent =
  | {
      id: number;
      runId: string;
      at?: string;
      type: "run.output_changed";
      change: HyperbotRunOutputChange;
    }
  | {
      id: number;
      runId: string;
      at?: string;
      type: "run.state_changed";
      state: string;
      attempt?: number;
      error?: string;
    }
  | {
      id: number;
      runId: string;
      at?: string;
      type: string;
      [key: string]: unknown;
    };

export interface HyperbotClientOptions {
  apiUrl: string;
  apiToken?: string;
  defaultBotId?: string;
  homeBinding?: HomeBinding;
  initialTools?: string[];
  fetchImpl?: typeof fetch;
  reconnectDelayMs?: number;
  maxReconnectAttempts?: number;
}

export const TERMINAL_RUN_STATES = new Set(["succeeded", "completed", "failed", "cancelled", "interrupted"]);

export class HyperbotClient {
  private readonly apiUrl: string;
  private readonly apiToken?: string;
  readonly defaultBotId: string;
  private readonly fetchImpl: typeof fetch;
  private readonly reconnectDelayMs: number;
  private readonly maxReconnectAttempts: number;

  constructor(options: HyperbotClientOptions) {
    this.homeBinding = options.homeBinding;
    this.initialTools = options.initialTools ?? ["get_utc_time", "ask_user", "save_text_artifact"];
    this.apiUrl = options.apiUrl.replace(/\/+$/, "");
    this.apiToken = options.apiToken;
    this.defaultBotId = options.defaultBotId ?? "default";
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.reconnectDelayMs = options.reconnectDelayMs ?? 150;
    this.maxReconnectAttempts = options.maxReconnectAttempts ?? 20;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    const h: Record<string, string> = { ...extra };
    if (this.apiToken) {
      h.authorization = `Bearer ${this.apiToken}`;
    }
    return h;
  }

  private async requestJson<T>(
    method: string,
    endpoint: string,
    body?: Record<string, unknown>,
    extraHeaders?: Record<string, string>,
  ): Promise<T> {
    const res = await this.fetchImpl(`${this.apiUrl}${endpoint}`, {
      method,
      headers: this.headers({
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...extraHeaders,
      }),
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Hyperbot ${method} ${endpoint} failed (${res.status}): ${text}`);
    }
    return (await res.json()) as T;
  }

  private readonly homeBinding?: HomeBinding;
  private readonly initialTools: string[];
  private resolving?: Promise<string>;

  async listBots(): Promise<VisibleBot[]> {
    return this.requestJson("GET", "/v1/bots");
  }

  private async resolveHome(): Promise<string> {
    let bots: VisibleBot[];
    try {
      bots = await this.listBots();
    } catch (error) {
      // Legacy upstream without a catalog: only use the configured ID.
      if (error instanceof Error && /GET \/v1\/bots failed \((404|405)\)/.test(error.message)) {
        return this.homeBinding?.homeBot() ?? this.defaultBotId;
      }
      throw error;
    }
    const owned = bots.filter(b => !b.shared);
    const explicit = this.defaultBotId !== "default" ? this.defaultBotId : this.homeBinding?.homeBot();
    let home = owned.find(b => b.id === (explicit ?? "default"));
    if (!home && explicit) throw new Hmc1ProtocolError("NOT_FOUND", "Bound Beebou is unavailable");
    if (!home) {
      const legacy = owned.filter(b => b.name === "Beebou");
      if (legacy.length > 1) throw new Hmc1ProtocolError("CONFLICT", "Set HYPERBOT_DEFAULT_BOT_ID to select Beebou");
      home = legacy[0];
    }
    if (!home) {
      home = await this.requestJson<VisibleBot>("POST", "/v1/bots", {
        name: "Beebou",
        instructions: "You are Beebou, the user's helpful personal assistant.",
        enabledTools: this.initialTools,
      }, {"idempotency-key":"digitalmate-home-v1"});
    }
    this.homeBinding?.bindHomeBot(home.id);
    return home.id;
  }

  async resolveBotId(requestedBotId?: string): Promise<string> {
    if (requestedBotId && requestedBotId !== this.defaultBotId) return requestedBotId;
    this.resolving ??= this.resolveHome().catch(error => {
      this.resolving = undefined;
      throw error;
    });
    return this.resolving;
  }

  async createConversation(botId?: string, creationKey?: string): Promise<{ id: string; botId: string }> {
    const resolvedBotId = await this.resolveBotId(botId);
    return this.requestJson("POST", "/v1/conversations", { botId: resolvedBotId },
      creationKey ? { "idempotency-key": creationKey } : undefined);
  }

  async uploadArtifact(input: {
    name: string;
    bytes: Buffer | Uint8Array;
    idempotencyKey: string;
  }): Promise<{ id: string; name?: string; mediaType?: string; size?: number }> {
    if (input.bytes.byteLength > maxUploadBytes) throw new Hmc1ProtocolError("TOO_LARGE", "Attachment exceeds 8 MiB");
    const res = await this.fetchImpl(`${this.apiUrl}/v1/artifacts/uploads`, {
      method: "POST",
      headers: this.headers({
        "content-type": "application/octet-stream",
        "idempotency-key": input.idempotencyKey,
        "x-hyperbot-file-name": encodeURIComponent(input.name),
      }),
      body: new Uint8Array(input.bytes),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      if (res.status === 413) throw new Hmc1ProtocolError("TOO_LARGE", "Attachment exceeds upstream upload limit");
      throw new Error(`Hyperbot POST /v1/artifacts/uploads failed (${res.status}): ${text}`);
    }
    return (await res.json()) as { id: string; name?: string; mediaType?: string; size?: number };
  }

  async listOutputs(runId: string, signal: AbortSignal): Promise<OutputFile[]> {
    const res = await this.fetchImpl(this.apiUrl + "/v1/runs/" + encodeURIComponent(runId) + "/artifacts",
      { headers: this.headers(), signal });
    if (!res.ok) return [];
    const items = await res.json() as OutputFile[];
    return items.filter(file => file.runId === runId && file.size >= 0 && file.size <= maxUploadBytes);
  }

  async downloadOutput(file: OutputFile, signal: AbortSignal): Promise<Buffer> {
    const res = await this.fetchImpl(this.apiUrl + "/v1/artifacts/" + encodeURIComponent(file.id) + "/download",
      { headers: this.headers(), signal });
    if (!res.ok || !res.body) throw new Error("Output unavailable");
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > file.size || total > maxUploadBytes) throw new Error("Invalid output length");
        chunks.push(value);
      }
    } finally {
      await reader.cancel();
    }
    if (total !== file.size) throw new Error("Incomplete output");
    return Buffer.concat(chunks);
  }

  async sendMessage(
    conversationId: string,
    input: {
      text: string;
      replyToMessageId?: string;
      artifactIds?: string[];
      idempotencyKey: string;
    },
  ): Promise<{ message: HyperbotMessage; runs: HyperbotRun[] }> {
    const body: Record<string, unknown> = { input: input.text };
    if (input.replyToMessageId) body.replyToMessageId = input.replyToMessageId;
    if (input.artifactIds && input.artifactIds.length > 0) body.artifactIds = input.artifactIds;
    return this.requestJson(
      "POST",
      `/v1/conversations/${encodeURIComponent(conversationId)}/messages?format=dispatch`,
      body,
      { "idempotency-key": input.idempotencyKey },
    );
  }

  async getRun(runId: string): Promise<HyperbotRun> {
    return this.requestJson("GET", `/v1/runs/${encodeURIComponent(runId)}`);
  }

  async cancelRun(runId: string, expectedAttempt?: number): Promise<HyperbotRun> {
    const body: Record<string, unknown> = {};
    if (expectedAttempt !== undefined) body.expectedAttempt = expectedAttempt;
    return this.requestJson("POST", `/v1/runs/${encodeURIComponent(runId)}/cancel`, body);
  }

  async listActionsInbox(): Promise<{ items: HyperbotActionRequest[]; eventCursor?: number }> {
    return this.requestJson("GET", "/v1/actions/inbox");
  }

  async resolveAction(
    actionId: string,
    input: { decision: "approve" | "deny" | "answer"; text?: string; expectedAttempt?: number },
  ): Promise<HyperbotActionRequest> {
    const body: Record<string, unknown> = { decision: input.decision };
    if (input.text !== undefined) body.text = input.text;
    if (input.expectedAttempt !== undefined) body.expectedAttempt = input.expectedAttempt;
    return this.requestJson("POST", `/v1/actions/${encodeURIComponent(actionId)}/resolve`, body);
  }

  async steerRun(
    runId: string,
    input: { text: string; expectedAttempt: number; idempotencyKey: string },
  ): Promise<Record<string, unknown>> {
    return this.requestJson(
      "POST",
      `/v1/runs/${encodeURIComponent(runId)}/steering`,
      { text: input.text, expectedAttempt: input.expectedAttempt },
      { "idempotency-key": input.idempotencyKey },
    );
  }

  /**
   * Subscribes to GET /v1/runs/:id/events SSE stream, automatically resuming with Last-Event-ID
   * across Hyperbot's 25s SSE window or transient disconnects until a terminal run state is reached.
   */
  async streamRunEvents(
    runId: string,
    options: {
      lastEventId?: number;
      signal?: AbortSignal;
      onEvent: (event: HyperbotRunEvent) => void;
      onReconcileRun?: (run: HyperbotRun) => void;
    },
  ): Promise<void> {
    let cursor = options.lastEventId ?? 0;
    let attempts = 0;

    while (!options.signal?.aborted) {
      let sawTerminal = false;
      try {
        const res = await this.fetchImpl(
          `${this.apiUrl}/v1/runs/${encodeURIComponent(runId)}/events`,
          {
            method: "GET",
            headers: this.headers({
              accept: "text/event-stream",
              ...(cursor > 0 ? { "last-event-id": String(cursor) } : {}),
            }),
            signal: options.signal,
          },
        );

        if (!res.ok || !res.body) {
          throw new Error(`SSE connection failed with status ${res.status}`);
        }

        attempts = 0;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        while (!options.signal?.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          let splitIdx: number;
          while ((splitIdx = buffer.indexOf("\n\n")) !== -1) {
            const rawBlock = buffer.slice(0, splitIdx);
            buffer = buffer.slice(splitIdx + 2);

            let eventId: number | undefined;
            const dataLines: string[] = [];
            for (const line of rawBlock.split(/\r?\n/)) {
              if (!line || line.startsWith(":")) continue;
              if (line.startsWith("id:")) {
                const parsedId = Number(line.slice(3).trim());
                if (Number.isSafeInteger(parsedId)) eventId = parsedId;
              } else if (line.startsWith("data:")) {
                dataLines.push(line.slice(5).trimStart());
              }
            }

            if (dataLines.length === 0) continue;
            let payload: HyperbotRunEvent;
            try {
              payload = JSON.parse(dataLines.join("\n")) as HyperbotRunEvent;
            } catch {
              continue;
            }

            const effectiveId = typeof payload.id === "number" ? payload.id : eventId;
            if (effectiveId !== undefined && effectiveId > cursor) {
              cursor = effectiveId;
            }

            options.onEvent(payload);
            if (payload.type === "run.state_changed" && TERMINAL_RUN_STATES.has(String(payload.state))) {
              sawTerminal = true;
              return;
            }
          }
        }
      } catch {
        if (options.signal?.aborted) return;
        attempts++;
        if (attempts > this.maxReconnectAttempts) {
          throw new Error(`Exceeded SSE reconnect attempts for run ${runId}`);
        }
      }

      if (sawTerminal || options.signal?.aborted) return;

      // Reconcile against Hyperbot persisted run state on stream close / gap
      try {
        const run = await this.getRun(runId);
        options.onReconcileRun?.(run);
        if (TERMINAL_RUN_STATES.has(run.state)) {
          return;
        }
      } catch {
        // will retry on next loop iteration
      }

      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.reconnectDelayMs);
        options.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    }
  }
}
