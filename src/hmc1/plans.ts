import { isUtf8 } from "node:buffer";
import type { MessageFileResolver } from "./conversation-bridge.js";
import type { Hmc1Gateway } from "./transport.js";
import type { Message, FileRef } from "./types.js";
import { documentOperation } from "./document-operation.js";
import { assertNoUnknownKeys, hashPayload, Hmc1ProtocolError, isValidId } from "./validation.js";

type Summary = {plan_id:string;title:string;goal_preview:string;status:"in_progress"|"completed";
  origin:{kind:"bee";bee_id:string};created_at:string;updated_at:string;completed_at?:string};
type Detail = {goal:string;source:FileRef;name:string;
  stages:{stage_id:string;title:string;status:"planned"|"open"|"closed"}[]};

const short=(s:string)=>s.slice(0,160).replace(/[\ud800-\udbff]$/,"");
export function registerPlans(gateway:Hmc1Gateway,files:MessageFileResolver) {
  const {store}=gateway;
  const read=(account:string,id:unknown)=>{
    if (!isValidId(id)) throw new Hmc1ProtocolError("INVALID_ARGUMENT","Invalid plan ID");
    const row=store.getObject<Summary>(account,"plan",id);
    if (!row || row.deleted || row.value.plan_id!==id)
      throw new Hmc1ProtocolError("NOT_FOUND","Plan unavailable");
    const detail=store.document<Detail>(account,"plan",id,row.revision);
    if (!detail) throw new Hmc1ProtocolError("UNAVAILABLE","Plan detail unavailable");
    return {summary:row.value,revision:row.revision,detail};
  };
  const publish=(account:string,summary:Summary,detail:Detail)=>{
    const {revision}=store.upsertObject(account,"plan",summary.plan_id,summary);
    store.appendDocument(account,"plan",summary.plan_id,revision,detail);
    return revision;
  };
  gateway.registerMethod("plan.get",(p,s)=>{
    assertNoUnknownKeys(p,new Set(["plan_id"]),"plan.get");
    const {summary,revision,detail:{source,name,goal,stages}}=read(s.accountId,p.plan_id);
    let available:boolean|null=null;
    try {
      const file=files.getFileInfo(s.accountId,source.file_id,source.version);
      available=file.version===source.version;
    } catch (e) {
      if (e instanceof Hmc1ProtocolError && e.fault.code==="NOT_FOUND") available=false;
    }
    const products=[{product_id:source.file_id,title:name,role:"primary",available,...(available?{file:source}:{})}];
    return {revision,plan:{...summary,goal,stages,products}};
  });
  gateway.registerMethod("plan.complete",(p,s)=>documentOperation(gateway,s.accountId,"plan.complete",p,()=>{
    assertNoUnknownKeys(p,new Set(["operation_id","plan_id","expected_revision"]),"plan.complete");
    if (!Number.isSafeInteger(p.expected_revision)||Number(p.expected_revision)<1)
      throw new Hmc1ProtocolError("INVALID_ARGUMENT","Invalid plan revision");
    const {summary,revision,detail}=read(s.accountId,p.plan_id);
    const effect={kind:"plan",plan_id:summary.plan_id,revision};
    if (summary.status==="completed") return effect;
    if (revision!==p.expected_revision) throw new Hmc1ProtocolError("STALE_TARGET","Plan has changed");
    const now=new Date().toISOString();
    effect.revision=publish(s.accountId,{...summary,status:"completed",updated_at:now,completed_at:now},detail);
    return effect;
  }));

  return (account:string,msg:Message)=>{
    const bot=msg.author_bee_id;
    if (msg.author!=="bee" || !bot || !msg.reply_to || !msg.files.length) return;
    const source=store.getObject<Message>(account,"message",msg.reply_to);
    if (!source || source.deleted || source.value.author!=="user") return;
    for (const ref of msg.files) {
      let name:string,body:string;
      try {
        name=files.getFileInfo(account,ref.file_id,ref.version).name;
        if (!/\.plan\.md$/i.test(name)) continue;
        const {bytes,mediaType}=files.getVersionBytes(account,ref.file_id,ref.version);
        if (mediaType!=="text/markdown" || bytes.length>32768 || !isUtf8(bytes) || bytes.includes(0)) continue;
        body=bytes.toString("utf8");
      } catch {continue;}
      const title=short(body.match(/^#\s+([^\n]+)/m)?.[1]?.trim()??name);
      const goal=body.split(/^[-*] \[[ xX]\] /m)[0]!.replace(/^# [^\n]*\n?/,"").trim()||title;
      if (!title || !goal) continue;
      const stages:Detail["stages"]=[];
      let open=false;
      for(const row of body.matchAll(/^[-*] \[([ xX])\] (.+)$/gm)) {
        const label=short(row[2]!.trim());
        if (!label) continue;
        const done=row[1]!==" ";
        stages.push({stage_id:String(stages.length+1),title:label,status:done?"closed":open?"planned":"open"});
        if (!done) open=true;
      }
      if (stages.length>100) continue;
      const plan_id="plan-"+hashPayload([account,bot,msg.message_id,ref]);
      if (store.getObject(account,"plan",plan_id)) continue;
      publish(account,{plan_id,title,goal_preview:short(goal),status:"in_progress",origin:{kind:"bee",bee_id:bot},
        created_at:msg.created_at,updated_at:msg.created_at},{source:ref,name,goal,stages});
    }
  };
}
