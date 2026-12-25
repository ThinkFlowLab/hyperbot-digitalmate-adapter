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

export function buildHyperbotModelEnv(
  settings: ModelEnvSettings,
  workspaceDir: string,
): Record<string, string> {
  const env: Record<string, string> = {
    HYPERBOT_HOST: "127.0.0.1",
    HYPERBOT_DATA_ROOT: path.join(workspaceDir, "hyperbot"),
    HYPERBOT_MODEL_URL: settings.apiBase,
    HYPERBOT_MODEL_KEY: settings.apiKey,
  };
  if (settings.model) {
    env.HYPERBOT_MODEL = settings.model;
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
    const modelEnv = buildHyperbotModelEnv(settings, this.workspaceDir);
    this.appliedModelEnv = modelEnv;

    if (this.startCommand && !this.child) {
      this.child = spawn(this.startCommand, {
        shell: true,
        stdio: "inherit",
        env: {
          ...process.env,
          ...modelEnv,
        },
      });
      this.child.once("exit", () => {
        this.child = null;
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
        resolve();
      }, 5_000);
      proc.once("exit", () => {
        clearTimeout(killTimer);
        resolve();
      });
      proc.kill("SIGTERM");
    });
  }
}
