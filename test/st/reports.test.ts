import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as wait} from "node:timers/promises";
import {fixture} from "../fixture.js";
import {FileService} from "../../src/files/file-service.js";

function reports(dir:string) {
  const a=fixture(join(dir,"adapter.db"));
  const files=new FileService({workspaceDir:dir,store:a.store,gateway:a.gateway});
  a.bridge.setFileResolver(files);
  const deliver=async(name:string,body:string)=>{
    const bytes=Buffer.from(body);
    a.client.listOutputs=async runId=>[{id:crypto.randomUUID(),runId,name,mediaType:"text/markdown",size:bytes.length}];
    a.client.downloadOutput=async()=>bytes;
    await a.send();
    a.terminal.at(-1)!();
    await wait(10);
    return a.store.listObjects("a","report");
  };
  return {...a,deliver,files,close(){files.close();a.close();}};
}

test("explicit reports retain exact UTF-8 detail and evidence until source withdrawal",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"dm-reports-"));
  let a=reports(dir);
  t.after(()=>{a.close();rmSync(dir,{recursive:true,force:true});});
  const body="# 年度总结\n"+"资料🗓".repeat(9000);
  assert.equal((await a.deliver("notes.md",body)).length,0);
  const [row]=await a.deliver("summary.report.md",body);
  const id={report_id:row!.objectId};
  const query={...id,plan_version:1};
  const v=await a.rpc("report.get",id);
  assert.equal(v.report.status,"ready");
  assert.equal(v.report.title,"年度总结");
  assert.deepEqual(v.report.files,(await a.rpc("message.list",{})).messages.at(-1).files);
  const item=(await a.rpc("report.evidence",query)).items[0];
  const detail={...query,detail_id:item.detail_id};
  const first=await a.rpc("report.detail",detail);
  assert.ok(first.next_cursor);
  a.close();a=reports(dir);
  assert.deepEqual(await a.rpc("report.get",query),v);
  let page=first,all=page.text;
  while(page.next_cursor) {
    page=await a.rpc("report.detail",{...detail,cursor:page.next_cursor});
    assert.ok(Buffer.byteLength(page.text)<=32768);
    all+=page.text;
  }
  assert.equal(all,body);
  await assert.rejects(a.rpc("report.evidence",{...query,limit:0}),/Invalid/);
  await assert.rejects(a.rpc("report.get",{...id,plan_version:2}),/unavailable/);
  await assert.rejects(a.rpc("report.detail",{...detail,detail_id:"other"}),/unavailable/);
  await assert.rejects(a.rpc("report.detail",{...detail,cursor:"invalid"}),/cursor/);
  for (const method of ["report.get","report.evidence","report.detail"])
    await assert.rejects(a.rpc(method,method==="report.detail"?detail:query,"b"),/unavailable/);
  const through=(await a.rpc("message.list",{})).messages.at(-1).message_id;
  await a.rpc("history.clear",{operation_id:crypto.randomUUID(),expected_generation:1,through});
  await assert.rejects(a.rpc("report.detail",{...detail,cursor:first.next_cursor}),/unavailable/);
  assert.equal(a.store.listObjects("a","report").length,0);
});
