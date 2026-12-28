import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {pathToFileURL} from "node:url";
import test from "node:test";

test("the native directory lock excludes an independent process and is released on exit", {timeout:15000},async t=>{
  const root=process.env.HYPERBOT_TEST_ROOT;
  assert.ok(root,"Set HYPERBOT_TEST_ROOT to a built Hyperbot checkout");
  const url=pathToFileURL(resolve(root,"packages/persistence/dist/data-directory.js")).href;
  const {lockDataDirectory}=await import(url);
  const dir=mkdtempSync(join(process.env.DIGITALMATE_TEST_STORAGE_PARENT || tmpdir(),"dm-lock-"));
  const child=spawn(process.execPath,["--input-type=module","-e",`
    const {lockDataDirectory}=await import(process.argv[1]);
    const release=lockDataDirectory(process.argv[2]);
    process.on("message",()=>{release();process.disconnect()});
    process.on("disconnect",()=>process.exit(0));
    process.send("locked");
  `,url,dir],{stdio:["ignore","ignore","inherit","ipc"]});
  const exit=once(child,"exit");
  t.after(async()=>{
    if (child.connected) child.disconnect();
    if (child.exitCode===null && !child.signalCode) child.kill();
    await exit;
    rmSync(dir,{recursive:true,force:true});
  });
  const result=await Promise.race([once(child,"message"),exit]);
  assert.equal(result[0],"locked");
  assert.throws(()=>lockDataDirectory(dir),/in use/);
  child.send("release");
  assert.equal((await exit)[0],0);
  const release=lockDataDirectory(dir);
  release();
});
