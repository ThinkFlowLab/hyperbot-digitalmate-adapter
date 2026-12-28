import {connectSdk,type RuntimeSdk} from "./sdk.js";
import { Hmc1ProtocolError } from "../hmc1/validation.js";

export const maxUploadBytes = 8 * 1024 * 1024;
class TransientDownloadError extends Error {}
export interface OutputFile {id: string; runId: string; name: string; mediaType: string; size: number}

export interface HyperbotRun {
  id: string;
  botId?: string;
  conversationId?: string;
  groupId?: string;
  parentRunId?: string;
  childRunId?: string;
  triggerSource?: string;
  triggerName?: string;
  state: string;
  attempt?: number;
  output?: string;
  outputPreview?: string | null;
  outputRevision?: number;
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

export interface VisibleBot { id: string; name?: string; shared?: boolean; instructions?: string; profileVersion?: number }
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
  homeBinding?: HomeBinding;
  initialTools?: string[];
  initialHomeLabel?: string;
  initialPersonalCapture?: boolean;
  fetchImpl?: typeof fetch;
  reconnectDelayMs?: number;
  maxReconnectAttempts?: number;
}

export const TERMINAL_RUN_STATES = new Set(["succeeded", "completed", "failed", "cancelled", "interrupted"]);

// Read-only migration signatures. Never send these policies to a Bot.
const retiredAutomaticPrompts = new Set([
  "Answer simple requests directly. For complex multi-step work or independent review, use delegate once with the best matching specialist. Use an auto- capability if no current teammate fits. Never expose internal IDs or claim to have delegated without calling the tool.",
  "Answer simple requests directly. For complex multi-step work or independent review, use native delegate once. Compare eligible roles by purpose, reuse a suitable specialist or define one for the work. Continue the matching project for follow-ups. Keep unrelated projects separate. Never expose internal IDs or claim to have delegated without calling the tool.",
]);
// PATCH requires an explicit replacement. New profiles inherit the server default.
const neutralInstructions = "Help the user with their requests. Ask a short question when an important detail is missing.";

export class HyperbotClient {
  sdk?: RuntimeSdk;

  async loadSdk(dir?:string) {
    this.sdk = await connectSdk(dir,this.apiUrl,this.apiToken??"",this.fetchImpl);
  }

  private readonly apiUrl: string;
  private readonly apiToken?: string;
  readonly defaultBotId = "default";
  private readonly fetchImpl: typeof fetch;
  private readonly reconnectDelayMs: number;
  private readonly maxReconnectAttempts: number;

  constructor(options: HyperbotClientOptions) {
    this.homeBinding = options.homeBinding;
    this.initialPersonalCapture = options.initialPersonalCapture === true;
    this.initialHomeLabel = options.initialHomeLabel?.trim() || undefined;
    if (this.initialHomeLabel && (this.initialHomeLabel.length > 64 ||
        Array.from(this.initialHomeLabel).some(c => c < " " || c === "\u2028" || c === "\u2029"))) {
      throw new Error("Invalid initial Home display label");
    }
    this.initialTools = options.initialTools ?? ["get_utc_time", "ask_user", "save_text_artifact"];
    this.apiUrl = options.apiUrl.replace(/\/+$/, "");
    this.apiToken = options.apiToken;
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
      signal: AbortSignal.timeout(30_000),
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
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  private readonly homeBinding?: HomeBinding;
  private readonly initialPersonalCapture: boolean;
  private readonly initialTools: string[];
  private readonly initialHomeLabel?: string;
  private resolving?: Promise<string>;

  async listSkills(bot: string, chat: string): Promise<unknown> {
    const query = new URLSearchParams({conversationId:chat});
    return this.requestJson("GET", "/v1/bots/" + encodeURIComponent(bot) + "/skills?" + query);
  }

  async listBots(): Promise<VisibleBot[]> {
    return this.requestJson("GET", "/v1/bots");
  }

  private async resolveHome(): Promise<string> {
    let bots: VisibleBot[];
    try {
      bots = await this.listBots();
    } catch (error) {
      // Legacy upstream without a catalog: use the bound Home or legacy default.
      if (error instanceof Error && /GET \/v1\/bots failed \((404|405)\)/.test(error.message)) {
        return this.homeBinding?.homeBot() ?? this.defaultBotId;
      }
      throw error;
    }
    const owned = bots.filter(b => !b.shared);
    const explicit = this.homeBinding?.homeBot();
    let home = owned.find(b => b.id === (explicit ?? "default"));
    if (!home && explicit) throw new Hmc1ProtocolError("NOT_FOUND", "Bound Home Bot is unavailable");
    // Match only the exact, unedited profile generated by the previous adapter.
    const factoryProfile = (bot: VisibleBot) => bot.name === "Beebou" && bot.profileVersion === 1 &&
      bot.instructions === "You are Beebou, the user's helpful personal assistant.";
    if (!home) {
      const matches = owned.filter(b => b.name === "Hyperbot" || factoryProfile(b));
      // Never pick an arbitrary personal Bot when names collide.
      if (matches.length === 1) home = matches[0];
    }
    if (!home) {
      home = await this.requestJson<VisibleBot>("POST", "/v1/bots", {
        name: "Hyperbot",
        enabledTools: this.initialTools,
        ...(this.initialHomeLabel && {instructions:
          "You are the user's personal assistant in DigitalMate. Your display name is " +
          JSON.stringify(this.initialHomeLabel) + ". Use this identity when introducing yourself. " +
          "Distinguish your role from the model provider. Describe access in user-facing terms. " +
          "For access questions answer directly in one or two sentences. Your workspace is on the service side, separate from phone storage. " +
          "A path supplied by the user cannot establish that a file exists or that you can read it. " +
          "State only the known boundary and any uncertainty. Do not probe, list internal tools, explain infrastructure, " +
          "or suggest technical diagnostics when the user asks only about access."}),
        ...(this.initialPersonalCapture && { personalCapture: true }),
      }, {"idempotency-key":"digitalmate-home-v2"});
    } else if (home.name === "Hyperbot" && home.profileVersion === 1 &&
               retiredAutomaticPrompts.has(home.instructions ?? "")) {
      await this.requestJson("PATCH", "/v1/bots/" + encodeURIComponent(home.id), {
        expectedVersion: home.profileVersion, instructions: neutralInstructions,
      });
    } else if (factoryProfile(home)) {
      await this.requestJson("PATCH", "/v1/bots/" + encodeURIComponent(home.id), {
        name: "Hyperbot", expectedVersion: home.profileVersion,
        instructions: neutralInstructions,
      });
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
    if (this.sdk) return this.sdk.createConversation(resolvedBotId,creationKey);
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

  // Retry only the immutable artifact GET. Both reads share the original
  // deadline. Never resubmit the run or retry a permission/size rejection.
  async recoverOutput(file: OutputFile, signal: AbortSignal): Promise<Buffer> {
    try {
      return await this.downloadOutput(file, signal);
    } catch (error) {
      if (signal.aborted || !(error instanceof TransientDownloadError || error instanceof TypeError)) throw error;
      return this.downloadOutput(file, signal);
    }
  }

  async downloadOutput(file: OutputFile, signal: AbortSignal): Promise<Buffer> {
    const res = await this.fetchImpl(this.apiUrl + "/v1/artifacts/" + encodeURIComponent(file.id) + "/download",
      { headers: this.headers(), signal });
    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => {});
      if (res.status >= 500 || res.status === 408) throw new TransientDownloadError("Output unavailable");
      throw new Error("Output unavailable");
    }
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
    if (total !== file.size) throw new TransientDownloadError("Incomplete output");
    return Buffer.concat(chunks);
  }

  async findBotMessageId(conversationId: string, botId: string, runId: string): Promise<string | undefined> {
    let before: string | undefined;
    const seen = new Set<string>();
    for (let i = 0; i < 32; i++) {
      const query = before ? `?before=${encodeURIComponent(before)}` : "";
      const page: Awaited<ReturnType<RuntimeSdk["conversationChat"]>> = this.sdk
        ? await this.sdk.conversationChat(conversationId, before)
        : await this.requestJson("GET", `/v1/conversations/${encodeURIComponent(conversationId)}/chat${query}`);
      const message = page.messages.find(m =>
        m.runId === runId && m.authorKind === "bot" && m.authorId === botId);
      if (message) return message.id;
      if (!page.before) return undefined;
      if (seen.has(page.before)) break;
      before = page.before;
      seen.add(before);
    }
    throw new Hmc1ProtocolError("UNAVAILABLE", "Could not finish quote lookup");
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
    if (this.sdk) return this.sdk.postMessage(conversationId,{input:input.text,replyToMessageId:input.replyToMessageId,
      artifactIds:input.artifactIds},input.idempotencyKey);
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
    if(this.sdk) return this.sdk.getRun(runId);
    return this.requestJson("GET", `/v1/runs/${encodeURIComponent(runId)}`);
  }

  async cancelRun(runId: string, expectedAttempt?: number, onlyIfQueued=false): Promise<HyperbotRun> {
    const body: Record<string, unknown> = {};
    if (expectedAttempt !== undefined) body.expectedAttempt = expectedAttempt;
    if (onlyIfQueued) body.onlyIfQueued=true;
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

  async queuedSteering() {
    try {
      const flags=await this.requestJson<{features?:string[]}>("GET","/v1/capabilities");
      return Array.isArray(flags.features) && flags.features.includes("queue-only-steering");
    } catch {return false;}
  }

  async steering(run:string,attempt:number):Promise<{id:string;runId:string;attempt:number;status:string}[]> {
    return this.requestJson("GET","/v1/runs/"+encodeURIComponent(run)+"/steering?attempt="+attempt);
  }

  async steerRun(
    runId: string,
    input: { text: string; expectedAttempt: number; idempotencyKey: string; onlyIfQueued?:boolean },
  ): Promise<Record<string, unknown>> {
    return this.requestJson(
      "POST",
      `/v1/runs/${encodeURIComponent(runId)}/steering`,
      { text: input.text, expectedAttempt: input.expectedAttempt, ...(input.onlyIfQueued && {onlyIfQueued:true}) },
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
