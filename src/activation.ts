import type { AdapterConfig } from "./config.js";
import type { HyperbotUpstream, ModelEnvSettings } from "./hyperbot-process.js";

const PRIVACY_BEARER_RE = /^dm-privacy-v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const PRINTABLE_ASCII_RE = /^[!-~]+$/;
const MAX_RESPONSE_BYTES = 64 * 1024;


export class ActivationAuthError extends Error {
  readonly statusCode = 401;
  constructor(message: string) {
    super(message);
    this.name = "ActivationAuthError";
  }
}

export class ActivationTransientError extends Error {
  readonly statusCode = 503;
  constructor(message: string) {
    super(message);
    this.name = "ActivationTransientError";
  }
}

export interface VerifiedIdentity {
  userId: string;
  tenant: string;
  template?: string;
  workspace?: string;
  bindingId?: string;
  expiresAt: number;
  recoveryExpiresAt?: number;
}

export interface ModelSecret {
  apiBase: string;
  apiKey: string;
  revision: string;
}

export interface ActivationSnapshot {
  stage: "ingress" | "activating" | "ready" | "closed";
  mode: "two-stage" | "static";
  accountId: string | null;
  modelRevision: string | null;
  credentialExpiresAt: number | null;
}

export function extractPrivacyBearer(authHeader: string | string[] | undefined): string {
  const raw = Array.isArray(authHeader) ? authHeader[0] : authHeader;
  if (!raw || typeof raw !== "string") {
    throw new ActivationAuthError("Missing Authorization header");
  }
  const trimmed = raw.trim();
  if (!trimmed.startsWith("Bearer ")) {
    throw new ActivationAuthError("Authorization header must use Bearer scheme");
  }
  const token = trimmed.slice("Bearer ".length).trim();
  if (!token || token.length > 2048 || !PRIVACY_BEARER_RE.test(token)) {
    throw new ActivationAuthError("Invalid dm-privacy-v1 workload credential format");
  }
  return token;
}

export function validateModelUrl(rawUrl: string, allowedHosts: readonly string[]): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ActivationTransientError("Model API_BASE is not a valid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ActivationTransientError("Model API_BASE must use http or https");
  }
  if (allowedHosts.length > 0) {
    const host = parsed.hostname.toLowerCase();
    const hostPort = parsed.host.toLowerCase();
    const allowed = allowedHosts.some((h) => h === host || h === hostPort);
    if (!allowed) {
      throw new ActivationTransientError("Model API_BASE host is not in allowed hosts");
    }
  }
  return parsed.toString().replace(/\/+$/, "");
}

export interface ConfigCenterClientOptions {
  baseUrl: string;
  tenant?: string;
  template?: string;
  allowedModelHosts?: string[];
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export class ConfigCenterClient {
  private readonly baseUrl: string;
  private readonly tenant?: string;
  private readonly template?: string;
  private readonly allowedModelHosts: string[];
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(options: ConfigCenterClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.tenant = options.tenant;
    this.template = options.template;
    this.allowedModelHosts = options.allowedModelHosts ?? [];
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
  }

  private async postJson(
    bearerToken: string,
    endpointPath: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/v1/${endpointPath}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${bearerToken}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (res.status === 401 || res.status === 403) {
        throw new ActivationAuthError(`Config center rejected workload credential (${res.status})`);
      }
      if (!res.ok) {
        throw new ActivationTransientError(`Config center returned HTTP ${res.status}`);
      }

      const text = await res.text();
      if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) {
        throw new ActivationTransientError("Config center response exceeded size limit");
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new ActivationTransientError("Config center returned invalid JSON");
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new ActivationTransientError("Config center returned non-object JSON");
      }
      return parsed as Record<string, unknown>;
    } catch (err) {
      if (err instanceof ActivationAuthError || err instanceof ActivationTransientError) {
        throw err;
      }
      throw new ActivationTransientError("Config center request failed or timed out");
    } finally {
      clearTimeout(timer);
    }
  }

  async identify(
    bearerToken: string,
    expected?: { workspace?: string; bindingId?: string; userId?: string },
  ): Promise<VerifiedIdentity> {
    const data = await this.postJson(bearerToken, "connector/identity", {});
    const userId = data.user_id;
    const tenant = data.tenant;
    const template = data.template;
    const purpose = data.purpose;
    const renewable = data.renewable;
    const hasBootstrap = Object.prototype.hasOwnProperty.call(data, "bootstrap_until");

    if (
      typeof userId !== "string" ||
      userId.trim() === "" ||
      typeof tenant !== "string" ||
      (this.tenant && tenant !== this.tenant) ||
      (this.template && template !== this.template) ||
      purpose !== "connector.tool" ||
      renewable !== true ||
      !hasBootstrap ||
      data.bootstrap_until !== null
    ) {
      throw new ActivationAuthError("Config center did not authorize a valid workload identity");
    }

    if (expected?.userId && userId !== expected.userId) {
      throw new ActivationAuthError("Workload identity principal differs from bound scope");
    }
    if (expected?.workspace && data.workspace !== expected.workspace) {
      throw new ActivationAuthError("Workload identity workspace differs from bound scope");
    }
    if (expected?.bindingId && data.binding_id !== expected.bindingId) {
      throw new ActivationAuthError("Workload identity binding_id differs from bound scope");
    }

    const expiresAt = data.expires_at;
    if (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt <= this.now())
      throw new ActivationAuthError("Missing or expired workload credential");

    const recoveryExpiresAt =
      typeof data.recovery_expires_at === "number" &&
      Number.isInteger(data.recovery_expires_at) &&
      data.recovery_expires_at > 0
        ? data.recovery_expires_at
        : undefined;

    return {
      userId,
      tenant,
      template: typeof template === "string" ? template : undefined,
      workspace: typeof data.workspace === "string" ? data.workspace : undefined,
      bindingId: typeof data.binding_id === "string" ? data.binding_id : undefined,
      expiresAt,
      recoveryExpiresAt,
    };
  }

  async getModelSecret(bearerToken: string, configName: string): Promise<ModelSecret> {
    const record = await this.postJson(bearerToken, "secret/get", { name: configName });
    const revision = record.revision;
    const rawValue = record.value;

    if (typeof revision !== "string" || revision.length === 0 || typeof rawValue !== "string") {
      throw new ActivationTransientError("Model secret record is missing revision or value");
    }

    let decodedObj: unknown;
    try {
      const decodedText = Buffer.from(rawValue, "base64").toString("utf8");
      decodedObj = JSON.parse(decodedText);
    } catch {
      throw new ActivationTransientError("Model secret value is not valid base64 JSON");
    }

    if (!decodedObj || typeof decodedObj !== "object" || Array.isArray(decodedObj)) {
      throw new ActivationTransientError("Model secret payload must be a JSON object");
    }

    const entries = decodedObj as Record<string, unknown>;
    const keys = Object.keys(entries).sort();
    if (keys.length !== 2 || keys[0] !== "API_BASE" || keys[1] !== "API_KEY") {
      throw new ActivationTransientError("Model secret must contain only API_BASE and API_KEY");
    }

    const apiBase = entries.API_BASE;
    const apiKey = entries.API_KEY;
    if (typeof apiBase !== "string" || typeof apiKey !== "string" || !PRINTABLE_ASCII_RE.test(apiKey)) {
      throw new ActivationTransientError("Model secret API_BASE or API_KEY is invalid");
    }

    const validatedBase = validateModelUrl(apiBase, this.allowedModelHosts);
    return {
      apiBase: validatedBase,
      apiKey,
      revision,
    };
  }

  async renewIdentity(
    bearerToken: string,
    expected: { userId: string; workspace?: string; bindingId?: string },
  ): Promise<{ token: string; identity: VerifiedIdentity }> {
    const renewed = await this.postJson(bearerToken, "identity/renew", {});
    const newToken = renewed.token;
    const renewExpiresAt = renewed.expires_at;

    if (
      typeof newToken !== "string" ||
      newToken.length > 2048 ||
      !PRIVACY_BEARER_RE.test(newToken) ||
      typeof renewExpiresAt !== "number" ||
      !Number.isInteger(renewExpiresAt) ||
      renewExpiresAt <= this.now()
    ) {
      throw new ActivationTransientError("Invalid response from /v1/identity/renew");
    }

    const identity = await this.identify(newToken, expected);
    return {
      token: newToken,
      identity: {
        ...identity,
        expiresAt: Math.min(renewExpiresAt, identity.expiresAt),
      },
    };
  }
}

export interface ActivationManagerOptions {
  config: AdapterConfig;
  upstream: HyperbotUpstream;
  configCenter?: ConfigCenterClient;
  now?: () => number;
  onRenewed?: (identity: VerifiedIdentity) => void;
  onRenewalError?: (err: Error) => void;
}

export class ActivationManager {
  private readonly config: AdapterConfig;
  private readonly upstream: HyperbotUpstream;
  private readonly configCenter?: ConfigCenterClient;
  private readonly now: () => number;
  private readonly onRenewed?: (identity: VerifiedIdentity) => void;
  private readonly onRenewalError?: (err: Error) => void;

  private stage: "ingress" | "activating" | "ready" | "closed" = "ingress";
  private inFlight: Promise<VerifiedIdentity> | null = null;
  private boundIdentity: VerifiedIdentity | null = null;
  private modelRevision: string | null = null;
  private activeToken: string | null = null;
  private renewTimer: NodeJS.Timeout | null = null;

  constructor(options: ActivationManagerOptions) {
    this.config = options.config;
    this.upstream = options.upstream;
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
    this.onRenewed = options.onRenewed;
    this.onRenewalError = options.onRenewalError;

    if (options.configCenter) {
      this.configCenter = options.configCenter;
    } else if (options.config.twoStageActivation && options.config.cryptoUrl) {
      this.configCenter = new ConfigCenterClient({
        baseUrl: options.config.cryptoUrl,
        tenant: options.config.cryptoTenant,
        template: options.config.cryptoTemplate,
        allowedModelHosts: options.config.allowedModelHosts,
        timeoutMs: options.config.requestTimeoutMs,
        now: this.now,
      });
    }
  }

  get isReady(): boolean {
    return this.stage === "ready" && (!this.config.twoStageActivation ||
      (!!this.activeToken && !!this.boundIdentity && this.boundIdentity.expiresAt > this.now()));
  }

  getSnapshot(): ActivationSnapshot {
    return {
      stage: this.stage,
      mode: this.config.twoStageActivation ? "two-stage" : "static",
      accountId: this.boundIdentity?.userId ?? (this.config.twoStageActivation ? null : "local-dev"),
      modelRevision: this.modelRevision,
      credentialExpiresAt: this.boundIdentity?.expiresAt ?? null,
    };
  }

  /**
   * Returns current in-memory workload bearer token (never persisted or logged).
   */
  getActiveWorkloadToken(): string | null {
    return this.isReady ? this.activeToken : null;
  }

  async activateStatic(): Promise<void> {
    if (this.config.twoStageActivation) {
      return;
    }
    const { apiBase, apiKey, model } = this.config.staticModel;
    if (!apiBase || !apiKey) {
      throw new Error(
        "Static mode requires API_BASE/API_KEY or DIGITALMATE_MODEL_API_BASE/DIGITALMATE_MODEL_API_KEY",
      );
    }
    const validatedBase = validateModelUrl(apiBase, this.config.allowedModelHosts);
    this.stage = "activating";
    try {
      const settings: ModelEnvSettings = {
        apiBase: validatedBase,
        apiKey,
        model,
      };
      await this.upstream.configureAndStart(settings);
      this.boundIdentity = {
        userId: "local-dev",
        tenant: "local",
        expiresAt: Number.MAX_SAFE_INTEGER,
      };
      this.modelRevision = "static";
      this.stage = "ready";
    } catch (err) {
      this.stage = "ingress";
      throw err;
    }
  }

  private checkLive(identity: VerifiedIdentity): void {
    if (this.stage === "closed") throw new ActivationTransientError("Adapter is shutting down");
    if (identity.expiresAt <= this.now() || (this.boundIdentity && identity.tenant !== this.boundIdentity.tenant))
      throw new ActivationAuthError("Expired credential or tenant mismatch");
  }

  async authorizeHttp(header: string | undefined) {
    if (!this.isReady || !this.boundIdentity) throw new ActivationTransientError("Not ready");
    if (this.config.twoStageActivation) {
      const identity = await this.configCenter!.identify(extractPrivacyBearer(header), this.boundIdentity);
      this.checkLive(identity);
      if (!this.isReady) throw new ActivationTransientError("Not ready");
    }
    return this.boundIdentity.userId;
  }

  async authorizeUpgrade(authHeader: string | string[] | undefined): Promise<{ accountId: string }> {
    if (this.stage === "closed") {
      throw new ActivationTransientError("Adapter is shutting down");
    }

    if (!this.config.twoStageActivation) {
      if (this.stage !== "ready") {
        throw new ActivationTransientError("Adapter is not ready yet");
      }
      return { accountId: this.boundIdentity?.userId ?? "local-dev" };
    }

    const token = extractPrivacyBearer(authHeader);

    if (this.stage === "ready" && this.boundIdentity) {
      const verified = await this.configCenter!.identify(token, {
        userId: this.boundIdentity.userId,
        workspace: this.boundIdentity.workspace,
        bindingId: this.boundIdentity.bindingId,
      });
      this.checkLive(verified);
      this.activeToken = token;
      this.boundIdentity = verified;
      this.scheduleRenewal();
      return { accountId: verified.userId };
    }

    if (this.inFlight) {
      await this.inFlight;
      return this.authorizeUpgrade(authHeader);
    }

    this.stage = "activating";
    const task = this.runTwoStageActivation(token);
    this.inFlight = task;
    try {
      const identity = await task;
      return { accountId: identity.userId };
    } finally {
      this.inFlight = null;
    }
  }

  private async runTwoStageActivation(token: string): Promise<VerifiedIdentity> {
    if (!this.configCenter || !this.config.modelConfigName) {
      this.stage = "ingress";
      throw new ActivationTransientError("Two-stage activation is misconfigured");
    }

    try {
      const identity = await this.configCenter.identify(token, {
        workspace: this.config.workspaceId,
      });
      const secret = await this.configCenter.getModelSecret(token, this.config.modelConfigName);

      this.checkLive(identity);
      await this.upstream.configureAndStart({
        apiBase: secret.apiBase,
        apiKey: secret.apiKey,
        model: this.config.staticModel.model,
      });

      this.checkLive(identity);
      this.activeToken = token;
      this.boundIdentity = identity;
      this.modelRevision = secret.revision;
      this.stage = "ready";
      this.scheduleRenewal();
      return identity;
    } catch (err) {
      if (this.stage !== "closed") {
        this.stage = "ingress";
      }
      throw err;
    }
  }

  async renewNow(): Promise<VerifiedIdentity> {
    if (!this.configCenter || !this.activeToken || !this.boundIdentity) {
      throw new ActivationTransientError("Cannot renew before activation");
    }
    const previous = this.boundIdentity;
    const { token, identity } = await this.configCenter.renewIdentity(this.activeToken, {
      userId: this.boundIdentity.userId,
      workspace: this.boundIdentity.workspace,
      bindingId: this.boundIdentity.bindingId,
    });
    this.checkLive(identity);
    if (this.boundIdentity !== previous) return this.boundIdentity;
    this.activeToken = token;
    this.boundIdentity = identity;
    this.scheduleRenewal();
    this.onRenewed?.(identity);
    return identity;
  }

  private scheduleRenewal(): void {
    if (this.renewTimer) {
      clearTimeout(this.renewTimer);
      this.renewTimer = null;
    }
    if (this.stage !== "ready" || !this.config.twoStageActivation || !this.boundIdentity) {
      return;
    }
    const secondsUntilRenew = Math.max(
      1,
      this.boundIdentity.expiresAt - this.now() - this.config.renewLeadSeconds,
    );
    this.renewTimer = setTimeout(() => {
      this.renewTimer = null;
      if (this.stage !== "ready") return;
      const previous = this.boundIdentity;
      void this.renewNow().catch((err: unknown) => {
        if (this.stage !== "ready" || previous !== this.boundIdentity) return;
        this.activeToken = null;
        this.onRenewalError?.(err instanceof Error ? err : new Error(String(err)));
      });
    }, secondsUntilRenew * 1000);
    this.renewTimer.unref?.();
  }

  close(): void {
    this.stage = "closed";
    if (this.renewTimer) {
      clearTimeout(this.renewTimer);
      this.renewTimer = null;
    }
    this.activeToken = null;
  }
}
