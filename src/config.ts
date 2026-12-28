import path from "node:path";

export interface AdapterConfig {
  host: string;
  port: number;
  workspaceDir: string;
  adapterStateDir: string;
  deviceSocket?:string;
  diagnostics?: boolean;
  twoStageActivation: boolean;
  clientAuth: string | undefined;
  secretStore: string | undefined;
  cryptoUrl: string | undefined;
  cryptoTenant: string | undefined;
  cryptoTemplate: string | undefined;
  modelConfigName: string | undefined;
  allowedModelHosts: string[];
  workspaceId: string | undefined;
  pushOrigin: string | undefined;
  allowInsecurePushLocalhost: boolean;
  enabledConnectorProviders: Array<"feishu" | "google" | "microsoft">;
  oauthCallbackUrl: string | undefined;
  renewLeadSeconds: number;
  requestTimeoutMs: number;
  staticModel: {
    apiBase: string | undefined;
    apiKey: string | undefined;
    model: string | undefined;
  };
  hyperbot: {
    apiUrl: string;
    apiToken: string | undefined;
    sdkPath?: string;
    initialTools?: string[];
    initialHomeLabel?: string;
    initialPersonalCapture?: boolean;
    healthPath: string;
    startCommand: string | undefined;
    readyTimeoutMs: number;
    readyPollIntervalMs: number;
  };
}

function parsePort(raw: string | undefined, fallback: number): number {
  if (!raw || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    throw new Error(`Invalid PORT value: ${raw}`);
  }
  return n;
}

function parsePositiveInt(raw: string | undefined, fallback: number, name: string): number {
  if (!raw || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`Invalid ${name} value: ${raw}`);
  }
  return n;
}

function parseAllowedHosts(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h.length > 0);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AdapterConfig {
  const host = env.HOST?.trim() || "0.0.0.0";
  const port = parsePort(env.PORT, 18092);
  const workspaceDir = env.DIGITALMATE_WORKSPACE?.trim() || "/data/state";
  const adapterStateDir = path.join(workspaceDir, "adapter");

  const clientAuth = env.DIGITALMATE_CLIENT_AUTH?.trim() || undefined;
  const secretStore = env.DIGITALMATE_SECRET_STORE?.trim() || undefined;
  const modelConfigName = env.DIGITALMATE_MODEL_CONFIG_NAME?.trim() || undefined;
  const adxAccountModelFlag = env.DIGITALMATE_ADX_ACCOUNT_MODEL_CONFIG?.trim() === "1";

  const twoStageActivation =
    adxAccountModelFlag ||
    Boolean(clientAuth && secretStore === "privacy" && modelConfigName);

  const cryptoUrl = env.DIGITALMATE_CRYPTO_URL?.trim().replace(/\/+$/, "") || undefined;
  const cryptoTenant = env.DIGITALMATE_CRYPTO_TENANT?.trim() || undefined;
  const cryptoTemplate = env.DIGITALMATE_CRYPTO_TEMPLATE?.trim() || undefined;
  const workspaceId = env.DIGITALMATE_WORKSPACE_ID?.trim() || env.DIGITALMATE_ADX_WORKSPACE?.trim() || undefined;

  const allowedModelHosts = parseAllowedHosts(env.DIGITALMATE_ALLOWED_MODEL_HOSTS);
  const pushOrigin = env.DIGITALMATE_PUSH_ORIGIN?.trim() || undefined;
  const allowInsecurePushLocalhost = env.DIGITALMATE_ALLOW_INSECURE_PUSH_LOCALHOST?.trim() === "1";
  const enabledConnectorProviders = (env.DIGITALMATE_ENABLED_CONNECTORS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s): s is "feishu" | "google" | "microsoft" => s === "feishu" || s === "google" || s === "microsoft");
  const oauthCallbackUrl = env.DIGITALMATE_OAUTH_CALLBACK_URL?.trim() || undefined;

  const apiBase =
    env.DIGITALMATE_MODEL_API_BASE?.trim() ||
    env.API_BASE?.trim() ||
    env.HYPERBOT_MODEL_URL?.trim() ||
    undefined;
  const apiKey =
    env.DIGITALMATE_MODEL_API_KEY?.trim() ||
    env.API_KEY?.trim() ||
    env.HYPERBOT_MODEL_KEY?.trim() ||
    undefined;
  const model =
    env.DIGITALMATE_MODEL?.trim() ||
    env.HYPERBOT_MODEL?.trim() ||
    undefined;

  const hyperbotApiUrl = (env.HYPERBOT_API_URL?.trim() || "http://127.0.0.1:8701").replace(/\/+$/, "");
  const hyperbotApiToken = env.HYPERBOT_API_TOKEN?.trim() || undefined;
  const hyperbotHealthPath = env.HYPERBOT_HEALTH_PATH?.trim() || "/health/ready";
  const hyperbotStartCommand = env.HYPERBOT_START_COMMAND?.trim() || undefined;

  const renewLeadSeconds = parsePositiveInt(env.DIGITALMATE_RENEW_LEAD_SECONDS, 45, "DIGITALMATE_RENEW_LEAD_SECONDS");
  const requestTimeoutMs = parsePositiveInt(env.DIGITALMATE_CONFIG_TIMEOUT_MS, 10_000, "DIGITALMATE_CONFIG_TIMEOUT_MS");
  const readyTimeoutMs = parsePositiveInt(env.HYPERBOT_READY_TIMEOUT_MS, 30_000, "HYPERBOT_READY_TIMEOUT_MS");
  const readyPollIntervalMs = parsePositiveInt(env.HYPERBOT_READY_POLL_MS, 250, "HYPERBOT_READY_POLL_MS");

  if (twoStageActivation) {
    if (!cryptoUrl) {
      throw new Error("DIGITALMATE_CRYPTO_URL is required when two-stage activation is enabled");
    }
    if (!modelConfigName) {
      throw new Error("DIGITALMATE_MODEL_CONFIG_NAME is required when two-stage activation is enabled");
    }
  }

  return {
    host,
    port,
    workspaceDir,
    adapterStateDir,
    deviceSocket:env.DIGITALMATE_TOOL_SOCKET,
    diagnostics: env.DIGITALMATE_DIAGNOSTICS === "1",
    twoStageActivation,
    clientAuth,
    secretStore,
    cryptoUrl,
    cryptoTenant,
    cryptoTemplate,
    modelConfigName,
    allowedModelHosts,
    workspaceId,
    pushOrigin,
    allowInsecurePushLocalhost,
    enabledConnectorProviders,
    oauthCallbackUrl,
    renewLeadSeconds,
    requestTimeoutMs,
    staticModel: {
      apiBase,
      apiKey,
      model,
    },
    hyperbot: {
      apiUrl: hyperbotApiUrl,
      apiToken: hyperbotApiToken,
      sdkPath: env.HYPERBOT_SDK_PATH?.trim() || undefined,
      initialPersonalCapture: env.DIGITALMATE_INITIAL_PERSONAL_CAPTURE?.trim() === "1",
      initialHomeLabel: env.DIGITALMATE_INITIAL_HOME_LABEL?.trim() || undefined,
      initialTools: env.DIGITALMATE_INITIAL_TOOLS?.split(",").map(s => s.trim()).filter(Boolean),
      healthPath: hyperbotHealthPath,
      startCommand: hyperbotStartCommand,
      readyTimeoutMs,
      readyPollIntervalMs,
    },
  };
}
