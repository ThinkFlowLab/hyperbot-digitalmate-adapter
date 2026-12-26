import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { ConversationBridge } from "./conversation-bridge.js";

// A sandbox-local, owner-only channel. This must never be mounted on the mobile listener.
export class BeeChannel {
  private dir?: string;
  private server?: ReturnType<typeof createServer>;

  bind(id: string) {
    if (this.dir) writeFileSync(join(this.dir, "home"), id, { mode: 0o600 });
  }

  async listen(bridge: ConversationBridge, account: () => string | null) {
    const dir = (this.dir = mkdtempSync("/tmp/dm-bees-"));
    try {
      const current = process.env.HYPERBOT_PROFILE || "personal";
      const profile = current.endsWith(".json")
        ? JSON.parse(readFileSync(current, "utf8"))
        : { base: current };
      const extensions = (profile.extensions ?? []).map((p: string) =>
        resolve(dirname(current), p),
      );
      extensions.push(
        fileURLToPath(new URL("./bee-extension.js", import.meta.url)),
      );
      const path = join(dir, "profile.json");
      writeFileSync(path, JSON.stringify({ ...profile, extensions }));
      const server = (this.server = createServer(async (req, res) => {
        try {
          const owner = account();
          if (!owner || req.method !== "POST") throw Error();
          req.setEncoding("utf8");
          let body = "";
          for await (const chunk of req) {
            body += chunk;
            if (body.length > 32000) throw Error();
          }
          const result = await bridge.beeTool(owner, JSON.parse(body));
          res.writeHead(200).end(JSON.stringify(result));
        } catch {
          res.writeHead(403).end();
        }
      }));
      server.listen(join(dir, "bee.sock"));
      await once(server, "listening");
      return { DIGITALMATE_BRIDGE_DIR: dir, HYPERBOT_PROFILE: path };
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close() {
    this.server?.close();
    if (this.dir) rmSync(this.dir, { recursive: true, force: true });
    this.dir = undefined;
  }
}
