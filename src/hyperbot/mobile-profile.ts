import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join,resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The child API and adapter share one private directory. No callback route is
// mounted on the mobile-facing listener.
export function mobileProfile(env:NodeJS.ProcessEnv) {
  const base=env.HYPERBOT_PROFILE||"application";
  if (!["application","personal"].includes(base))
    throw Error("Mobile tool setup needs an application or personal profile");
  const dir=mkdtempSync(join(tmpdir(),"dm-tools-"));
  const file=join(dir,"profile.json");
  const socket=join(dir,"api.sock");
  const extension=fileURLToPath(new URL("./mobile-extension.js",import.meta.url));
  writeFileSync(file,JSON.stringify({base,extensions:[extension]}),{mode:0o600});
  return {env:{HYPERBOT_PROFILE:file,DIGITALMATE_TOOL_SOCKET:socket,
    HYPERBOT_SDK_PATH:resolve(env.HYPERBOT_SDK_PATH||"/opt/hyperbot/packages/sdk")},
    close:()=>rmSync(dir,{recursive:true,force:true})};
}
