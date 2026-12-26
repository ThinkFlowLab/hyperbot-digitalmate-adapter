import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as wait} from "node:timers/promises";
import {fixture} from "../fixture.js";
import {FileService} from "../../src/files/file-service.js";
import {maxUploadBytes, HyperbotClient} from "../../src/hyperbot/client.js";

test("reject oversized transfers before buffering, including upstream 413",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"dm-size-"));
  const a=fixture();
  const files=new FileService({workspaceDir:dir,store:a.store,gateway:a.gateway});
  t.after(()=>{files.close();a.close();rmSync(dir,{recursive:true,force:true});});
  const input={operation_id:crypto.randomUUID(),name:"big.txt",media_type:"text/plain",sha256:"a".repeat(64)};
  await assert.rejects(a.rpc("file.transfer.begin",{...input,size_bytes:maxUploadBytes+1}),/8 MiB/);
  assert.deepEqual(await a.rpc("file.transfer.begin",{...input,size_bytes:maxUploadBytes}),{offset:0});
  assert.throws(()=>files.createFile("a",{operationId:input.operation_id,name:"big",mediaType:"text/plain",
    bytes:Buffer.alloc(9*1024*1024)}),/8 MiB/);
  const client=new HyperbotClient({apiUrl:"http://local",fetchImpl:async()=>new Response(null,{status:413})});
  await assert.rejects(client.uploadArtifact({name:"x",bytes:Buffer.of(1),idempotencyKey:"x"}),
    error=>(error as any).fault.code==="TOO_LARGE");
});

test("successful private Run imports a downloadable output once, scoped to its account",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"dm-result-"));
  const a=fixture();
  const files=new FileService({workspaceDir:dir,store:a.store,gateway:a.gateway});
  t.after(()=>{files.close();a.close();rmSync(dir,{recursive:true,force:true});});
  a.bridge.setFileResolver(files);
  const artifact={id:"art",runId:"",name:"result.txt",mediaType:"text/plain",size:2};
  a.client.listOutputs=async runId=>{artifact.runId=runId;return [artifact];};
  a.client.downloadOutput=async()=>Buffer.from("ok");
  await a.send();
  a.terminal[0]!();
  await wait(5);
  const result=(await a.rpc("message.list",{})).messages.at(-1);
  const ref=result.files[0];
  assert.deepEqual(files.importOutput("a",artifact,Buffer.from("ok")),ref);
  assert.equal(files.getVersionBytes("a",ref.file_id,ref.version).bytes.toString(),"ok");
  assert.throws(()=>files.getVersionBytes("b",ref.file_id,ref.version));
  assert.equal((await a.rpc("artifact.listRecent",{})).items.length,1);
});
