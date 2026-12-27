import {randomUUID} from "node:crypto";
import type {HyperbotClient,HyperbotRun} from "../hyperbot/client.js";
import type {AdapterStore, DirectRun, Reservation} from "../store/sqlite-store.js";
import {BotDirectory,HISTORY_PREFIX} from "./bot-directory.js";
import type {Message,Receipt,Task,Progress} from "./types.js";
import {Hmc1ProtocolError,assertNoUnknownKeys,isValidId} from "./validation.js";

type Next={binding:DirectRun; source:Message; run:HyperbotRun; append:boolean; retry:boolean};
const ended=["failed","cancelled","interrupted","succeeded","completed"];
function permanent(error:unknown):boolean {
  if(error instanceof Hmc1ProtocolError)
    return ["STALE_TARGET","FORBIDDEN","NOT_FOUND"].includes(error.fault.code);
  if(!(error instanceof Error)) return false;
  const status="status" in error?error.status:Number(error.message.match(/failed \((\d+)\)/)?.[1]);
  return typeof status==="number" && [400,403,404,409,422].includes(status);
}
function stale():never {throw new Hmc1ProtocolError("STALE_TARGET","Execution changed");}
function matches(run:HyperbotRun,b:DirectRun) {
  return run.id===b.run && run.conversationId===b.chat && run.botId===b.bot && !run.groupId;
}

// Only the original dispatch can establish authority. A group handoff or a
// background run cannot be reconstructed from a task title or a Bot ID.
export class DirectControl {
  private work=new Map<string,Promise<void>>();
  constructor(private store:AdapterStore,private client:HyperbotClient,private directory:BotDirectory,
    private publish:(account:string,next:Next)=>void, private changed:(account:string)=>void) {}

  private source(a:string,b:DirectRun) {
    const task=this.store.getObject<Task>(a,"task",b.task);
    if(!task || task.deleted || task.value.bee_id!==b.bot || task.value.run_id!==b.run ||
       this.store.currentTarget(a,b.chat,b.bot)!=="bee:"+b.bot) stale();
    const src=this.store.getObject<Message>(a,"message",task.value.source_message_id);
    if(!src || src.deleted || src.value.author!=="user" || src.value.bee_id!==b.bot ||
       src.value.files.length!==b.artifacts.length) stale();
    return {task,src:src.value};
  }

  async submit(a:string,task:string,op:string,p:Record<string,unknown>):Promise<Receipt> {
    const b=this.store.direct(a,task);
    if(!b) throw new Hmc1ProtocolError("UNSUPPORTED","Requires a directly dispatched Bot task");
    const retry=p.action==="retry";
    assertNoUnknownKeys(p,new Set(["operation_id","task_id","action",...(retry?["expected_revision"]:["run_id","text"])]),"task.control");
    if(retry?(!Number.isSafeInteger(p.expected_revision)||Number(p.expected_revision)<1):
      (!isValidId(p.run_id)||typeof p.text!=="string"||!p.text.trim()||p.text.length>2000))
      throw new Hmc1ProtocolError("INVALID_ARGUMENT","Invalid task control");
    const check=()=>{
      const row=this.source(a,b).task;
      if(!row.value.available_actions.includes(retry?"retry":"preempt") ||
        (retry?row.revision!==p.expected_revision || !["failed","stopped"].includes(row.value.status):
          b.run!==p.run_id || !["running","waiting"].includes(row.value.status)) ||
        this.store.reservations(a).some(x=>x.task===task)) stale();
    };
    check();
    await this.directory.requireWrite(a,b.bot);
    const run=await this.client.getRun(b.run).catch((e:unknown)=>{
      if(permanent(e)) stale();
      throw e;
    });
    if(!matches(run,b) || run.attempt===undefined ||
      (retry?!["failed","cancelled","interrupted"].includes(run.state):
        run.state!=="running"&&!run.state.startsWith("waiting"))) stale();
    const attempt=run.attempt;
    this.store.transaction(()=>{
      check();
      const seq=this.store.reserveDirect(a,{op,task,run:b.run,attempt,text:retry?null:p.text as string});
      this.store.saveOperationReceipt(a,{operation_id:op,method:"task.control",status:"accepted",
        effect:{kind:"task",task_id:task},progress:{phase:retry?"previous_ended":"stopping",original_run_id:b.run,queue_seq:seq}});
    });
    await this.resume(a,op);
    return this.store.getOperation(a,op)!;
  }

  resume(a:string,op:string) {
    const k=JSON.stringify([a,op]);
    const current=this.work.get(k);
    if(current) return current;
    const r=this.store.reservations(a).find(x=>x.op===op);
    if(!r) return Promise.resolve();
    const work=this.advance(a,r).catch((e:unknown)=>{
      // Unknown transport outcomes are replayed with the same dispatch key.
      if(permanent(e)) {
        this.store.transaction(()=>{
          this.progress(a,r,{phase:"failed",failure:{category:"service",trace_id:randomUUID(),
            message:"Unable to start successor",retryable:false}});
          this.store.finishDirect(a,r.op);
        });
      }
    }).finally(()=>this.work.delete(k));
    this.work.set(k,work);
    return work;
  }

  private progress(a:string,r:Reservation,p:Progress) {
    const receipt=this.store.getOperation(a,r.op);
    if(receipt?.status!=="accepted") stale();
    this.store.saveOperationReceipt(a,{...receipt,progress:{...receipt.progress,...p}});
  }

  private async advance(a:string,r:Reservation) {
    const b=this.store.direct(a,r.task);
    if(!b || b.run!==r.run) stale();
    const {src}=this.source(a,b);
    await this.directory.requireWrite(a,b.bot);
    const retry=r.text===null;
    const old=this.store.getOperation(a,r.op);
    if(old?.status!=="accepted") stale();
    if(old.progress?.phase!=="previous_ended") {
      let run=await this.client.getRun(b.run);
      if(!matches(run,b)||run.attempt!==r.attempt) stale();
      if(!ended.includes(run.state)) {
        if(old.progress?.phase==="awaiting_stop") return;
        try {run=await this.client.cancelRun(b.run,r.attempt);}
        catch(e) {
          if(!(e instanceof Error && e.message.includes("(409)"))) throw e;
          run=await this.client.getRun(b.run);
        }
        if(!matches(run,b)||run.attempt!==r.attempt) stale();
        if(!ended.includes(run.state)) return this.progress(a,r,{phase:"awaiting_stop"});
      }
      this.progress(a,r,{phase:"previous_ended"});
    }
    const artifacts=retry?b.artifacts:[];
    const text=r.text??src.text;
    const dispatched=await this.client.sendMessage(b.chat,{text,idempotencyKey:r.op,
      ...(artifacts.length?{artifactIds:artifacts}:{}),
      ...(retry && src.reply_to?{replyToMessageId:src.reply_to.replace(/^bee-conversation:/,"")}:{})});
    const run=dispatched.runs[0];
    const msg=dispatched.message;
    if(!run || !isValidId(run.id) || run.id===b.run || !matches(run,{...b,run:run.id}) ||
      !isValidId(msg?.id) || msg.conversationId && msg.conversationId!==b.chat) stale();
    const task=retry?r.task:"task-"+run.id;
    const source:Message=retry?src:{author:"user",message_id:HISTORY_PREFIX+msg.id,bee_id:b.bot,
      text,files:[],operation_id:r.op,created_at:msg.createdAt??new Date().toISOString()};
    const binding={...b,task,run:run.id,send:r.op,artifacts};
    const append=run.state==="queued" && await this.client.queuedSteering();
    this.store.transaction(()=>{
      this.source(a,b);
      if(!this.store.reservations(a).some(x=>x.seq===r.seq)) stale();
      this.store.bindDirect(a,binding);
      this.publish(a,{binding,source,run,append,retry});
      this.progress(a,r,{phase:"successor_started",successor_task_id:task,successor_run_id:run.id});
      this.store.finishDirect(a,r.op);
    });
    this.changed(a);
  }
}
