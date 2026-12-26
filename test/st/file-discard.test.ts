import { strict as assert } from "node:assert";
import test, { type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fixture } from "../fixture.js";
import { FileService } from "../../src/files/file-service.js";

function uploads(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(),"discard-"));
  function open() {
    const x = fixture(join(dir,"adapter","state.sqlite"));
    const files = new FileService({workspaceDir:dir,store:x.store,gateway:x.gateway});
    x.bridge.setFileResolver(files);
    return {...x,files,close(){ files.close(); x.close(); }};
  }
  let x = open();
  t.after(() => { x.close(); rmSync(dir,{recursive:true,force:true}); });
  return {
    get app() { return x; },
    restart() { x.close(); x=open(); },
    upload() {
      const result = x.files.createFile("a",{operationId:crypto.randomUUID(),name:"note.md",mediaType:"text/markdown",bytes:Buffer.of(1)});
      assert.equal(result.receipt.status,"accepted");
      const {file_id,version} = result.receipt.effect.file as {file_id:string; version:string};
      return {file_id,version};
    },
    discard(ref:{file_id:string;version:string}, account="a", id:string=crypto.randomUUID()) {
      return x.rpc("file.discard",{operation_id:id,...ref},account);
    }
  };
}

test("discard wins before send, removes content and survives replay and restart",async t=>{
  const u = uploads(t);
  const ref = u.upload(), op = crypto.randomUUID();
  assert.equal((await u.discard(ref,"b")).error.code,"NOT_FOUND");
  assert.equal((await u.discard({...ref,version:"v2"})).error.code,"STALE_TARGET");
  const result = await u.discard(ref,"a",op);
  assert.deepEqual(result.effect,{kind:"discarded",file_id:ref.file_id});
  u.restart();
  assert.deepEqual(await u.discard(ref,"a",op),result);
  await assert.rejects(u.discard({...ref,version:"v2"},"a",op));
  const msg = await u.app.send({files:[ref]});
  assert.equal(msg.error.code,"NOT_FOUND");
  assert.equal(u.app.targets.length,0);
  assert.equal(u.app.store.listObjects("a","message").length,0);
  assert.throws(()=>u.app.files.getVersionBytes("a",ref.file_id,ref.version));
  assert.deepEqual((await u.app.rpc("artifact.list",{})).items,[]);
});

test("in-flight send claims all drafts before upload, while a bad reference rolls back the set",async t=>{
  const u=uploads(t);
  const a=u.upload(), b=u.upload(), c=u.upload();
  const invalid=await u.app.send({files:[c,{file_id:"missing",version:"v1"}]});
  assert.equal(invalid.error.code,"NOT_FOUND");
  assert.equal((await u.discard(c)).status,"accepted");
  let release!:()=>void;
  const wait = new Promise<void>(r=>{release=r;});
  let begin!:()=>void;
  const started = new Promise<void>(r=>{begin=r;});
  u.app.client.uploadArtifact=async()=>{begin();await wait;return {id:crypto.randomUUID()};};
  const send=u.app.send({files:[a,b]});
  await started;
  assert.equal((await u.discard(b)).error.code,"CONFLICT");
  release();
  assert.equal((await send).status,"accepted");
  assert.equal((await u.discard(a)).error.code,"CONFLICT");
  const ref=u.app.files.importOutput("a",{id:"f",runId:"r",name:"result.txt",mediaType:"text/plain",size:1},Buffer.of(1));
  assert.equal((await u.discard(ref)).error.code,"CONFLICT");
});

test("a crash between metadata withdrawal and receipt publication is reconciled",async t=>{
  const u=uploads(t);
  const ref=u.upload(), op=crypto.randomUUID();
  u.app.store.saveOperationReceipt=()=>{throw new Error("simulated interruption");};
  await assert.rejects(u.discard(ref,"a",op),/simulated interruption/);
  u.restart();
  assert.equal(u.app.store.getOperation("a",op)?.status,"accepted");
  assert.equal((await u.discard(ref,"a",op)).status,"accepted");
  assert.throws(()=>u.app.files.getFileInfo("a",ref.file_id));
});
