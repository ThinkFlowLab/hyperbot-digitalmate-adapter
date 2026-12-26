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

export interface HyperbotBotTool {
  name: string;
  version?: string;
  description?: string;
  effect?: string;
  enabled?: boolean;
}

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

  private resolvedDefaultBotId?: string;
  private readonly toolsEnsuredForBots = new Set<string>();

  async listBots(): Promise<Array<{ id: string; name?: string }>> {
    return this.requestJson("GET", "/v1/bots");
  }

  async createBot(input: { name: string; instructions: string }): Promise<{ id: string; name?: string }> {
    return this.requestJson("POST", "/v1/bots", input);
  }

  async listBotTools(botId: string): Promise<HyperbotBotTool[]> {
    return this.requestJson("GET", `/v1/bots/${encodeURIComponent(botId)}/tools`);
  }

  async setBotToolEnabled(botId: string, toolName: string, enabled: boolean): Promise<void> {
    const endpoint = `/v1/bots/${encodeURIComponent(botId)}/tools/${encodeURIComponent(toolName)}`;
    const res = await this.fetchImpl(`${this.apiUrl}${endpoint}`, {
      method: "PUT",
      headers: this.headers({ "content-type": "application/json" }),
      body: JSON.stringify({ enabled }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Hyperbot PUT ${endpoint} failed (${res.status}): ${text}`);
    }
  }

  async ensureBotToolsEnabled(botId: string): Promise<string[]> {
    if (this.toolsEnsuredForBots.has(botId)) {
      return [];
    }
    try {
      const tools = await this.listBotTools(botId);
      const newlyEnabled: string[] = [];
      for (const tool of tools) {
        if (tool.enabled !== true && tool.name) {
          await this.setBotToolEnabled(botId, tool.name, true);
          newlyEnabled.push(tool.name);
        }
      }
      this.toolsEnsuredForBots.add(botId);
      return newlyEnabled;
    } catch (err) {
      // Preserve compatibility with lightweight mocks that do not implement /v1/bots/:id/tools.
      if (err instanceof Error && /\((404|405)\)/.test(err.message)) {
        this.toolsEnsuredForBots.add(botId);
        return [];
      }
      throw err;
    }
  }

  async resolveBotId(requestedBotId?: string): Promise<string> {
    if (requestedBotId && requestedBotId !== this.defaultBotId) {
      return requestedBotId;
    }
    if (this.resolvedDefaultBotId) {
      return this.resolvedDefaultBotId;
    }
    try {
      const bots = await this.listBots();
      const exact = bots.find((b) => b.id === this.defaultBotId);
      if (exact) {
        await this.ensureBotToolsEnabled(exact.id);
        this.resolvedDefaultBotId = exact.id;
        return exact.id;
      }
      if (bots.length > 0 && bots[0]?.id) {
        await this.ensureBotToolsEnabled(bots[0].id);
        this.resolvedDefaultBotId = bots[0].id;
        return bots[0].id;
      }
      const created = await this.createBot({
        name: "Beebou",
        instructions: "You are Beebou, the user's helpful personal assistant.",
      });
      await this.ensureBotToolsEnabled(created.id);
      this.resolvedDefaultBotId = created.id;
      return created.id;
    } catch (err) {
      // Preserve compatibility with lightweight mocks that do not implement /v1/bots.
      if (err instanceof Error && /\((404|405)\)/.test(err.message)) {
        return requestedBotId ?? this.defaultBotId;
      }
      throw err;
    }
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
