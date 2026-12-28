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

test("native downloads require exact length and allow retry after short or overflowing reads",async()=>{
  const artifact={id:"art",runId:"r",name:"result.csv",mediaType:"text/plain",size:3};
  let body="ab";
  const client=new HyperbotClient({apiUrl:"http://local",fetchImpl:async()=>new Response(body)});
  const read=()=>client.downloadOutput(artifact,AbortSignal.timeout(1000));
  await assert.rejects(read(),/Incomplete output/);
  body="abcd";
  await assert.rejects(read(),/Invalid output length/);
  body="a,b";
  assert.equal((await read()).toString(),body);
});

test("mobile file hints require matching bytes and preserve opaque downloads",async()=>{
  const {outputMedia}=await import("../../src/files/output-media.js");
  const opaque="application/octet-stream";
  const infer=(name:string,bytes:Buffer,mediaType=opaque)=>outputMedia({name,mediaType,id:"a",runId:"r",size:bytes.length},bytes);
  assert.equal(infer("EXAMPLE.CSV",Buffer.from("城市,金额\n北京,2"),"text/plain"),"text/csv");
  assert.equal(infer("binary.csv",Buffer.from([255])),opaque);
  assert.equal(infer("raw.md",Buffer.of(0)),opaque);
  assert.equal(infer("notes.txt",Buffer.from("text")),"text/plain");
  assert.equal(infer("index.html",Buffer.from("<script>")),opaque);
  assert.equal(infer("renamed.pdf",Buffer.from("text")),opaque);
  assert.equal(infer("broken.pdf",Buffer.from("%PDF-1.6\n")),opaque);
  assert.equal(infer("renamed.docx",Buffer.from("not a ZIP")),opaque);
});

test("reconnect retries only a truncated download from the committed run",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"dm-recover-output-"));
  const file=join(dir,"adapter.db");
  const sender=fixture(file);
  const op=(await sender.send()).operation_id;
  const id=String(sender.store.listObjects("a","task")[0]!.value.run_id);
  sender.close();
  const csv=Buffer.from("city,total\n杭州,2\n");
  let downloads=0;
  const a=fixture(file,async (input,init)=>{
    assert.equal(init?.method??"GET","GET");
    const path=new URL(String(input)).pathname;
    if(path==="/v1/runs/"+id+"/artifacts")
      return Response.json([{id:"export",runId:id,name:"table.csv",mediaType:"text/plain",size:csv.length}]);
    if(path==="/v1/artifacts/export/download")return new Response(++downloads===1?csv.subarray(0,3):csv);
    throw Error(path);
  });
  const files=new FileService({workspaceDir:dir,store:a.store,gateway:a.gateway});
  t.after(()=>{files.close();a.close();rmSync(dir,{recursive:true,force:true});});
  a.bridge.setFileResolver(files);
  a.client.getRun=async run=>{assert.equal(run,id);return {id,state:"succeeded",output:"exported"};};
  await Promise.all([a.bridge.reconcileReply("a",op),a.bridge.reconcileReply("a",op)]);
  await a.bridge.reconcileReply("a",op);
  assert.equal(downloads,2);
  assert.equal(a.targets.length,0);
  const result=(await a.rpc("message.list",{})).messages.at(-1);
  assert.equal(result.text,"exported");
  assert.equal(result.files.length,1);
  const [ref]=result.files;
  const saved=files.getVersionBytes("a",ref.file_id,ref.version);
  assert.deepEqual(saved.bytes,csv);
  assert.equal(saved.sizeBytes,csv.length);
  assert.equal(saved.mediaType,"text/csv");
  assert.equal((await a.rpc("artifact.listRecent",{})).items.length,1);
});

test("delivery recovery bounds retries and respects authorization and size limits",async()=>{
  for(const [status,expected] of [[503,2],[403,1],[413,1],[200,1]] as const) {
    let calls=0;
    const client=new HyperbotClient({apiUrl:"http://local",fetchImpl:async()=>{
      calls++;
      return new Response("oversized",{status});
    }});
    const file={id:"id",runId:"r",name:"result",mediaType:"text/plain",size:2};
    await assert.rejects(client.recoverOutput(file,AbortSignal.timeout(1000)));
    assert.equal(calls,expected);
  }
});
