// Loaded in the Hyperbot Node process by ServerExtensionV1, never by the Worker.
import { request } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const dir = process.env.DIGITALMATE_BRIDGE_DIR!;
const core = pathToFileURL(
  join(process.cwd(), "packages/core/dist/index.js"),
).href;
const { toolServices } = await import(core);
const list = {
  name: "list_bees",
  version: "1",
  effect: "read",
  description:
    "List the owner's persistent Bees. Use before delegating to a named Bee.",
  parameters: { type: "object", properties: {}, additionalProperties: false },
};
const dispatch = {
  name: "dispatch_bee",
  version: "1",
  effect: "write",
  description:
    "Ask the user for approval to send an independent assignment to a Bee from list_bees. The Bee reports separately to Home. Send only the information needed for this task.",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["bee_id", "task"],
    properties: {
      bee_id: { type: "string", minLength: 1, maxLength: 128 },
      task: { type: "string", minLength: 1, maxLength: 4000 },
    },
  },
};
interface Scope {
  botId: string;
  runId: string;
  conversationId?: string;
  groupId?: string;
  triggerSource?: string;
  hostExecution?: unknown;
  callId: string;
  signal: AbortSignal;
}
function allowed(s: Scope) {
  if (!s.conversationId || s.groupId || s.triggerSource || s.hostExecution)
    return false;
  try {
    return readFileSync(join(dir, "home"), "utf8") === s.botId;
  } catch {
    return false;
  }
}
const provider = {
  definitions(scope: Scope) {
    return allowed(scope)
      ? [list, dispatch].map((definition) => ({
          definition,
          binding: definition.name,
        }))
      : [];
  },
  async execute(
    tool: { definition: { name: string } },
    args: Record<string, string>,
    s: Scope,
  ) {
    if (!allowed(s)) throw Error("Home binding changed");
    const data = {
      bot: s.botId,
      parent: s.runId,
      call: s.callId,
      ...(tool.definition.name === dispatch.name
        ? { bee: args.bee_id, text: args.task }
        : {}),
    };
    return new Promise((resolve, reject) => {
      const req = request(
        {
          socketPath: join(dir, "bee.sock"),
          method: "POST",
          signal: AbortSignal.any([s.signal, AbortSignal.timeout(10000)]),
        },
        (res) => {
          let content = "";
          res.on("data", (chunk) => {
            content += chunk;
          });
          res.on("error", reject);
          res.on("end", () =>
            res.statusCode === 200
              ? resolve({ content })
              : reject(Error("Bee request failed")),
          );
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify(data));
    });
  },
};
export default {
  apiVersion: 1,
  id: "digitalmate",
  version: "1",
  plugins: [
    {
      id: "digitalmate-bees",
      version: "1",
      contributes: [toolServices.scoped],
      activate(host: {
        contribute(service: unknown, provider: unknown): void;
      }) {
        host.contribute(toolServices.scoped, provider);
      },
    },
  ],
};
