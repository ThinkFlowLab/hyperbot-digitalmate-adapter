import {connectSdk,type RuntimeSdk} from "./sdk.js";
import { Hmc1ProtocolError } from "../hmc1/validation.js";

export const maxUploadBytes = 8 * 1024 * 1024;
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
  private automatic?: Promise<boolean>;

  automaticTeams(): Promise<boolean> {
    return this.automatic ??= this.requestJson<{ features?: string[] }>("GET", "/v1/capabilities")
      .then(result => Array.isArray(result.features) && result.features.includes("automatic-teams"))
      .catch(error => {
        if (error instanceof Error && /GET \/v1\/capabilities failed \((404|405)\)/.test(error.message)) return false;
        this.automatic = undefined;
        throw error;
      });
  }

  private readonly fetchImpl: typeof fetch;
  private readonly reconnectDelayMs: number;
  private readonly maxReconnectAttempts: number;

  constructor(options: HyperbotClientOptions) {
    this.homeBinding = options.homeBinding;
    this.initialPersonalCapture = options.initialPersonalCapture === true;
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
  private resolving?: Promise<string>;

  async listSkills(bot: string, chat: string, team: boolean): Promise<unknown> {
    if (team) await this.teamMembers(chat, bot);
    const query = new URLSearchParams(team ? {groupId:chat} : {conversationId:chat});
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
        ...(this.initialPersonalCapture && { personalCapture: true }),
      }, {"idempotency-key":"digitalmate-home-v2"});
    } else if (home.name === "Hyperbot" && home.profileVersion === 1 &&
               retiredAutomaticPrompts.has(home.instructions ?? "") && await this.automaticTeams()) {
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
    groupId?: string;
    idempotencyKey: string;
  }): Promise<{ id: string; name?: string; mediaType?: string; size?: number }> {
    if (input.bytes.byteLength > maxUploadBytes) throw new Hmc1ProtocolError("TOO_LARGE", "Attachment exceeds 8 MiB");
    if (input.groupId !== undefined) await this.checkedTeamHome(input.groupId);
    const query = input.groupId === undefined ? "" : "?groupId=" + encodeURIComponent(input.groupId);
    const res = await this.fetchImpl(`${this.apiUrl}/v1/artifacts/uploads${query}`, {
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

  async createTeam(home: string, key: string) {
    const name = "Home " + key.slice(0, 8);
    if (this.sdk?.createAutomaticTeam) return this.sdk.createAutomaticTeam(name, home, key);
    return this.requestJson<{id:string}>("POST", "/v1/groups/automatic", {name, homeBotId:home}, {"idempotency-key":key});
  }

  async teamMembers(groupId:string, home:string) {
    const group = "/v1/groups/" + encodeURIComponent(groupId);
    const members = await this.requestJson<Array<{kind:string;id:string}>>("GET",group+"/members");
    const actors = new Set(members.filter(m => m.kind === "bot").map(m => m.id));
    if (members.length !== actors.size + 1 || !members.some(m => m.kind === "user") || !actors.delete(home))
      throw new Hmc1ProtocolError("FORBIDDEN", "Home membership changed");
    return actors;
  }

  private async checkedTeamHome(groupId: string): Promise<string> {
    const home = await this.resolveBotId();
    const members = await this.teamMembers(groupId, home);
    if (members.size) {
      const owned = new Set((await this.listBots()).filter(b => !b.shared).map(b => b.id));
      for (const id of members) if (!owned.has(id)) throw new Hmc1ProtocolError("FORBIDDEN", "Invalid team member");
    }
    return home;
  }

  async sendTeamMessage(groupId:string, input: Parameters<HyperbotClient["sendMessage"]>[1]) {
    // Membership may change after the last file upload.
    const home = await this.checkedTeamHome(groupId);
    const group = "/v1/groups/" + encodeURIComponent(groupId);
    const message = {
      input:input.text, mentionedBotIds:[home], artifactIds:input.artifactIds,replyToMessageId:input.replyToMessageId
    };
    if (this.sdk) return this.sdk.postGroupMessage(groupId,message,input.idempotencyKey);
    return this.requestJson<{message:HyperbotMessage; runs:HyperbotRun[]}>("POST",group+"/messages",message,{"idempotency-key":input.idempotencyKey});
  }

  async groupTurn(groupId:string, source:string, root:string) {
    const prefix = "/v1/groups/"+encodeURIComponent(groupId);
    const ctx = await this.requestJson<{source:{id:string};runs:HyperbotRun[]}>("GET",
      prefix+"/runs/"+encodeURIComponent(root)+"/context");
    if (ctx.source.id !== source || !ctx.runs.some(r=>r.id===root && r.groupId===groupId))
      throw new Error("Unrelated group turn");
    const runs = ctx.runs.filter(r=>r.groupId===groupId);
    type Published = {id:string;groupId:string;runId:string;authorKind:string;authorId:string;at:string;text:string};
    const messages: Published[] = [];
    if (runs.some(r=>TERMINAL_RUN_STATES.has(r.state)) || runs.length > 1) {
      let after = source;
      for (;;) {
        const page = await this.requestJson<Published[]>("GET",prefix+"/messages?after="+encodeURIComponent(after));
        messages.push(...page.filter(m=>m.groupId===groupId && m.authorKind==="bot" &&
          runs.some(r=>r.id===m.runId && r.botId===m.authorId)));
        if (page.length < 100) break;
        const next = page.at(-1)!.id;
        if (next === after) throw new Error("Invalid group cursor");
        after = next;
      }
    }
    return {runs,messages};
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
