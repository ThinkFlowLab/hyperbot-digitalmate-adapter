import { isUtf8 } from "node:buffer";
import type { AdapterStore } from "../store/sqlite-store.js";
import type { MessageFileResolver } from "./conversation-bridge.js";
import type { Hmc1Gateway } from "./transport.js";
import type { Message, FileRef } from "./types.js";
import { endOfPage, textBytes } from "./message-detail.js";
import { assertNoUnknownKeys, hashPayload, Hmc1ProtocolError, isValidId } from "./validation.js";

type Report = {report_id:string;source_message_id:string;task_ids:string[];plan_version:number;
  title:string;status:"ready"|"awaiting_confirmation"|"failed";files:FileRef[]};
type Field = {field_id:string;kind:"text";text:string};
type Version = {
  report:Report;
  plan:{title:string;summary:string;outline:string[];fields:{kind:"text";field_id:string;label:string;required:boolean}[];
    values:Field[];feedback:string;facts:{label:string;value:string}[]};
  detail_ids:string[];previous_version?:number;changes:{field:string;before:string;after:string}[];
  failure?:{category:"service";message:string;retryable:boolean;trace_id:string};
};
type Delivery = {version:Version;name:string;body:string;source:FileRef};
const invalid = ():never=>{throw new Hmc1ProtocolError("INVALID_ARGUMENT","Invalid report request");};
const missing = ():never=>{throw new Hmc1ProtocolError("NOT_FOUND","Report unavailable");};
const positive = (v:unknown):v is number=>Number.isSafeInteger(v) && Number(v)>0;

export function withdrawReports(store:AdapterStore,account:string,match:(r:Report)=>boolean) {
  for (const row of store.listObjects<Report>(account,"report")) {
    if (match(row.value)) store.deleteObject(account,"report",row.objectId);
  }
}

function lookup(store:AdapterStore,account:string,id:unknown,version?:unknown):Delivery {
  if (!isValidId(id) || (version!==undefined && !positive(version))) return invalid();
  const head=store.getObject<Report>(account,"report",id);
  if (!head || head.deleted || head.value.report_id!==id) return missing();
  const current=head.value.plan_version;
  if (version && version>current) return missing();
  const doc=store.document<Delivery>(account,"report",id,version??current);
  if (!doc || doc.version.report.report_id!==id) return missing();
  return doc;
}

function paging(account:string,label:string,doc:Delivery,cursor:unknown,length:number) {
  const {report_id,plan_version}=doc.version.report;
  const encode=(offset:number)=>offset+"."+hashPayload([account,report_id,plan_version,label,offset]);
  if (cursor!==undefined && !isValidId(cursor)) return invalid();
  const start=cursor===undefined?0:Number(cursor.split(".")[0]);
  if (cursor!==undefined && (!positive(start)||start>=length||encode(start)!==cursor))
    throw new Hmc1ProtocolError("CURSOR_EXPIRED","Invalid report cursor");
  return {start,next:(end:number)=>end<length?encode(end):null};
}

export function registerReports(gateway:Hmc1Gateway,files:MessageFileResolver) {
  const {store}=gateway;
  gateway.registerMethod("report.get",(p,s)=>{
    assertNoUnknownKeys(p,new Set(["report_id","plan_version"]),"report.get");
    return lookup(store,s.accountId,p.report_id,p.plan_version).version;
  });
  gateway.registerMethod("report.detail",(p,s)=>{
    assertNoUnknownKeys(p,new Set(["report_id","plan_version","detail_id","cursor"]),"report.detail");
    if (!positive(p.plan_version)||!isValidId(p.detail_id)) return invalid();
    const doc=lookup(store,s.accountId,p.report_id,p.plan_version);
    if (!doc.version.detail_ids.includes(p.detail_id)) return missing();
    const bytes=Buffer.from(doc.body);
    const page=paging(s.accountId,p.detail_id,doc,p.cursor,bytes.length);
    const end=endOfPage(bytes,page.start,textBytes);
    return {content_type:"text/markdown",text:bytes.toString("utf8",page.start,end),next_cursor:page.next(end)};
  });
  gateway.registerMethod("report.evidence",(p,s)=>{
    assertNoUnknownKeys(p,new Set(["report_id","plan_version","limit","cursor"]),"report.evidence");
    const limit=p.limit===undefined?30:p.limit;
    if (!positive(p.plan_version)||!positive(limit)||limit>100) return invalid();
    const doc=lookup(store,s.accountId,p.report_id,p.plan_version);
    const items=[{evidence_id:doc.source.file_id,category:"file",title:doc.name,summary:doc.version.plan.summary,
      usage:"source",detail_id:doc.version.detail_ids[0]}];
    const page=paging(s.accountId,"evidence",doc,p.cursor,items.length);
    return {items:items.slice(page.start,page.start+limit),next_cursor:page.next(page.start+limit)};
  });
  // Only process a native Bot's public, approved output during publication.
  // Never infer reports from chat text, filenames of user uploads or private events.
  return (account:string,msg:Message)=>{
    if (msg.author==="user" || !msg.reply_to || !msg.files.length) return;
    const source=store.getObject<Message>(account,"message",msg.reply_to);
    if (!source || source.deleted || source.value.author!=="user") return;
    for(const ref of msg.files) {
      let name:string,body:string;
      try {
        name=files.getFileInfo(account,ref.file_id,ref.version).name;
        if (!/\.report\.md$/i.test(name)) continue;
        const {bytes,mediaType}=files.getVersionBytes(account,ref.file_id,ref.version);
        if (mediaType!=="text/markdown" || bytes.length>1024*1024 || !isUtf8(bytes) || bytes.includes(0)) continue;
        body=bytes.toString("utf8");
      } catch {continue;}
      if (!body.trim()) continue;
      const report_id="report-"+hashPayload([account,msg.message_id,ref]);
      if (store.getObject(account,"report",report_id)) continue;
      const draft=/\.draft\.report\.md$/i.test(name);
      const headings=Array.from(body.matchAll(/^#{1,6}[ \t]+(.+)$/gm),m=>m[1]!.trim().slice(0,160).replace(/[\ud800-\udbff]$/,"")).filter(Boolean);
      const title=headings[0]??name;
      const report:Report={report_id,plan_version:1,title,status:draft?"awaiting_confirmation":"ready",
        source_message_id:msg.reply_to,task_ids:msg.task_id?[msg.task_id]:[],files:[ref]};
      const plan:Version["plan"]={title,summary:body.trim().slice(0,320).replace(/[\ud800-\udbff]$/,""),outline:headings.slice(0,64),
        fields:draft?[{field_id:"title",kind:"text",label:"标题",required:true}]:[],
        values:draft?[{field_id:"title",kind:"text",text:title}]:[],feedback:"",facts:[{label:"来源",value:name}]};
      const delivery:Delivery={name,body,source:ref,version:{report,plan,changes:[],detail_ids:[ref.file_id]}};
      store.appendDocument(account,"report",report_id,1,delivery);
      store.upsertObject(account,"report",report_id,report);
    }
  };
}
