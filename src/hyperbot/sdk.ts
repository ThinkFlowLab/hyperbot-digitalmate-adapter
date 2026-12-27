import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  HyperbotRun,
  HyperbotMessage,
  HyperbotRunEvent,
} from "./client.js";

type Dispatch = { message: HyperbotMessage; runs: HyperbotRun[] };
type Input = {
  input: string;
  replyToMessageId?: string;
  artifactIds?: string[];
  mentionedBotIds?: string[];
};
export interface RuntimeSdk {
  createAutomaticTeam?(name: string, homeBotId: string, key: string): Promise<{ id: string }>;
  createConversation(
    id: string,
    key?: string,
  ): Promise<{ id: string; botId: string }>;
  postMessage(id: string, input: Input, key: string): Promise<Dispatch>;
  postGroupMessage(id: string, input: Input, key: string): Promise<Dispatch>;
  conversationChat(
    id: string,
    before?: string,
  ): Promise<{
    before?: string | null;
    messages: Array<{
      id: string;
      runId: string | null;
      authorId: string;
      authorKind: string;
      at: string;
      text: string;
    }>;
    runs: Array<{ sourceMessageId: string; run: HyperbotRun }>;
  }>;
  getRun(id: string): Promise<HyperbotRun>;
  executionEvents?(runId:string, cursor:number, signal:AbortSignal): AsyncIterable<{
    runId:string; id:number; at:string; attempt:number; type:string; state?:string; callId?:string; executionId?:string;
  }>;
  runEvents(
    filter: object,
    cursor: number,
    signal: AbortSignal,
  ): AsyncIterable<HyperbotRunEvent>;
  actionEvents(
    cursor: number,
    signal: AbortSignal,
  ): AsyncIterable<HyperbotRunEvent>;
}

export async function connectSdk(
  dir: string | undefined,
  url: string,
  token: string,
  fetcher: typeof fetch,
): Promise<RuntimeSdk | undefined> {
  const root = dir ?? "/opt/hyperbot/packages/sdk";
  const manifest = join(root, "package.json");
  if (!dir && !existsSync(manifest)) return undefined;
  const pkg = JSON.parse(readFileSync(manifest, "utf8"));
  if (pkg.name !== "@hyperbot/sdk" || !["0.0.3", "0.0.4"].includes(pkg.version))
    throw Error("Expected @hyperbot/sdk 0.0.3 or 0.0.4");
  const { HyperbotClient } = await import(
    pathToFileURL(join(root, "dist/index.js")).href
  );
  const sdk: RuntimeSdk = new HyperbotClient(url, token, {
    fetch: fetcher,
    requestTimeoutMs: 30000,
  });
  for (const key of [
    "conversationChat",
    "createConversation",
    "postMessage",
    "postGroupMessage",
    "getRun",
    "runEvents",
    "actionEvents",
  ] as const)
    if (typeof sdk[key] !== "function")
      throw Error("Incompatible Hyperbot SDK method " + key);
  return sdk;
}
