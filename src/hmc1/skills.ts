import type { HyperbotClient } from "../hyperbot/client.js";
import type { Hmc1Gateway } from "./transport.js";
import { assertNoUnknownKeys, Hmc1ProtocolError, isPlainObject } from "./validation.js";

function project(catalog: unknown) {
  if (!Array.isArray(catalog)) throw new Error("Missing skill list");
  const seen = new Set<string>();
  const skills = catalog.map(item => {
    if (!isPlainObject(item)) throw new Error("Invalid skill");
    const { name, revision } = item;
    if (typeof name !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(name) ||
        typeof revision !== "string" || !revision.trim() || seen.has(name)) throw new Error("Invalid skill metadata");
    seen.add(name);
    // Native skills do not supply DigitalMate display bundles. Use the contract
    // fallback, never model instructions, file paths or permission descriptions.
    return {skill_id:name, title:name, version:revision, capabilities:[]};
  });
  return {skills:skills.sort((a,b) => a.skill_id < b.skill_id ? -1 : a.skill_id > b.skill_id ? 1 : 0)};
}

export function registerSkills(gateway: Hmc1Gateway, upstream: HyperbotClient) {
  gateway.registerMethod("skill.list", async (params, session) => {
    assertNoUnknownKeys(params, new Set(), "skill.list");
    try {
      const current = () => gateway.store.skillTarget(session.accountId);
      const target = current();
      if (!target) throw new Error("Home not bound");
      const catalog = await upstream.listSkills(target.bot, target.chat, target.team);
      const after = current();
      if (!after || after.bot !== target.bot || after.chat !== target.chat || after.team !== target.team ||
          after.generation !== target.generation) throw new Error("Home changed");
      return project(catalog);
    } catch {
      throw new Hmc1ProtocolError("UNAVAILABLE", "Home skill catalog is unavailable");
    }
  });
}
