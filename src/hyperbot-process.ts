import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";

export interface ModelEnvSettings {
  apiBase: string;
  apiKey: string;
  model?: string;
}

export interface HyperbotUpstreamOptions {
  apiUrl: string;
  healthPath: string;
  workspaceDir: string;
  startCommand?: string;
  readyTimeoutMs?: number;
  readyPollIntervalMs?: number;
  fetchImpl?: typeof fetch;
}

function isLoopbackHost(hostname: string): boolean {
  const bare = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return bare === "localhost" || bare === "::1" || bare === "127.0.0.1" || bare.startsWith("127.");
}

export function needsInsecureModelHttp(apiBase: string): boolean {
  try {
    const parsed = new URL(apiBase);
    return parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

export function buildHyperbotModelEnv(
  settings: ModelEnvSettings,
  workspaceDir: string,
  apiUrl?: string,
): Record<string, string> {
  const env: Record<string, string> = {
    HYPERBOT_HOST: "127.0.0.1",
    HYPERBOT_DATA_DIR: path.join(workspaceDir, "hyperbot"),
    HYPERBOT_MODEL_URL: settings.apiBase,
    HYPERBOT_MODEL_KEY: settings.apiKey,
  };
  if (settings.model) {
    env.HYPERBOT_MODEL = settings.model;
  }
  if (needsInsecureModelHttp(settings.apiBase)) {
    env.HYPERBOT_ALLOW_INSECURE_MODEL_HTTP = "1";
  }
  if (apiUrl) {
    try {
      const parsed = new URL(apiUrl);
      if (parsed.port) {
        env.HYPERBOT_PORT = parsed.port;
      }
    } catch {
      // Ignore unparseable apiUrl; Hyperbot defaults to 8701.
    }
  }
  return env;
}

export class HyperbotUpstream {
  private readonly apiUrl: string;
  private readonly healthPath: string;
  private readonly workspaceDir: string;
  private readonly startCommand?: string;
  private readonly readyTimeoutMs: number;
  private readonly readyPollIntervalMs: number;
  private readonly fetchImpl: typeof fetch;
  private child: ChildProcess | null = null;
  private appliedModelEnv: Record<string, string> | null = null;

  constructor(options: HyperbotUpstreamOptions) {
    this.apiUrl = options.apiUrl.replace(/\/+$/, "");
    this.healthPath = options.healthPath.startsWith("/")
      ? options.healthPath
      : `/${options.healthPath}`;
    this.workspaceDir = options.workspaceDir;
    this.startCommand = options.startCommand;
    this.readyTimeoutMs = options.readyTimeoutMs ?? 30_000;
    this.readyPollIntervalMs = options.readyPollIntervalMs ?? 250;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  getAppliedModelEnv(): Record<string, string> | null {
    return this.appliedModelEnv ? { ...this.appliedModelEnv } : null;
  }

  async configureAndStart(settings: ModelEnvSettings): Promise<void> {
    const modelEnv = buildHyperbotModelEnv(settings, this.workspaceDir, this.apiUrl);
    this.appliedModelEnv = modelEnv;

    if (this.startCommand && !this.child) {
      this.child = spawn(this.startCommand, {
        shell: true,
        stdio: "inherit",
        env: {
          ...process.env,
          HYPERBOT_PROFILE: process.env.HYPERBOT_PROFILE || "personal",
          HYPERBOT_PRIVATE_SPECIALISTS: process.env.HYPERBOT_PRIVATE_SPECIALISTS ?? "1",
          ...modelEnv,
        },
      });
      const running = this.child;
      this.child.once("exit", () => {
        if (this.child === running) this.child = null;
      });
    }

    await this.waitUntilReady();
  }

  async checkReady(): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3_000);
    try {
      const res = await this.fetchImpl(`${this.apiUrl}${this.healthPath}`, {
        method: "GET",
        signal: controller.signal,
      });
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async waitUntilReady(): Promise<void> {
    const deadline = Date.now() + this.readyTimeoutMs;
    while (Date.now() <= deadline) {
      if (await this.checkReady()) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, this.readyPollIntervalMs));
    }
    throw new Error(`Hyperbot upstream at ${this.apiUrl}${this.healthPath} did not become ready within ${this.readyTimeoutMs}ms`);
  }

  async stop(): Promise<void> {
    if (!this.child) return;
    const proc = this.child;
    this.child = null;
    if (proc.exitCode !== null || proc.killed) return;
    await new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        proc.kill("SIGKILL");
      }, 40_000);
      proc.once("exit", () => {
        clearTimeout(killTimer);
        resolve();
      });
      proc.kill("SIGTERM");
    });
  }
}
