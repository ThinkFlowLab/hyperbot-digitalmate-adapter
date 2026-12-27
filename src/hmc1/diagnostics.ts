import type { HyperbotClient } from "../hyperbot/client.js";
import type { Hmc1Gateway } from "./transport.js";
import type { Task } from "./types.js";
import { assertNoUnknownKeys, hashPayload, Hmc1ProtocolError, isPlainObject, isValidId } from "./validation.js";

const fields = (...names:string[]) => new Set(names);
const traceKeys = fields("task_id","run_id","cursor");
const batchKeys = fields("batch_id","turns");
const strings = ["trace_id","request_id","action","outcome","network_type","app_version","region","timezone"];
const counts = ["message_chars","started_at_ms","client_sent_at_ms","ended_at_ms","attempts","request_bytes","response_bytes"];
const turnKeys = fields(...strings,...counts,"task_id","timings","model_calls");
const timingKeys = fields("tap_ms","queued_ms","dequeued_ms","wire_send_ms","ack_ms","first_text_ms","last_text_ms","task_done_ms","display_done_ms");
const modelCounts = ["input_tokens","output_tokens","total_tokens"];
const durations = ["duration_ms","ttft_ms","tpot_ms"];
const modelKeys = fields("model","status","stream",...modelCounts,...durations);
const invalid = ():never => { throw new Hmc1ProtocolError("INVALID_ARGUMENT","Invalid diagnostic data"); };
const nonnegative = (n: unknown) => typeof n==="number" && Number.isFinite(n) && n>=0 && n<=Number.MAX_SAFE_INTEGER;
const count = (n: unknown) => nonnegative(n) && Number.isSafeInteger(n);

function metric(value: unknown) {
  if (!isPlainObject(value)) return invalid();
  assertNoUnknownKeys(value,turnKeys,"metric");
  const {timings,model_calls,task_id,trace_id} = value;
  if (!strings.every(k=>isValidId(value[k])) || !counts.every(k=>count(value[k])) ||
      (task_id!==undefined && !isValidId(task_id)) || !isPlainObject(timings) ||
      !Array.isArray(model_calls) || model_calls.length>32) return invalid();
  assertNoUnknownKeys(timings,timingKeys,"timings");
  if (!Object.values(timings).every(nonnegative)) return invalid();
  for (const call of model_calls) {
    if (!isPlainObject(call)) return invalid();
    assertNoUnknownKeys(call,modelKeys,"model call");
    if (!isValidId(call.model) || !isValidId(call.status) || typeof call.stream!=="boolean" ||
        !modelCounts.every(k=>count(call[k])) || !durations.every(k=>nonnegative(call[k]))) return invalid();
  }
  // The local sink only retains numeric measurements. No client strings,
  // prompt bodies, device identifiers, model names or location labels.
  return {id:hashPayload(trace_id), digest:hashPayload(value), measurements:JSON.stringify({
    ...Object.fromEntries(counts.map(k=>[k,value[k]])), timings,
    model_calls:model_calls.map(call=>Object.fromEntries([...modelCounts,...durations,"stream"].map(k=>[k,call[k]]))),
  })};
}

function unavailable() {
  return {status:"unavailable",spans:[],model_calls:[],next_cursor:null};
}

export function registerDiagnostics(gateway:Hmc1Gateway, client:HyperbotClient) {
  const {store}=gateway;
  gateway.registerMethod("diagnostic.submit",(p,s)=>{
    assertNoUnknownKeys(p,batchKeys,"diagnostic.submit");
    if (!isValidId(p.batch_id) || !Array.isArray(p.turns) || !p.turns.length ||
        p.turns.length>20 || Buffer.byteLength(JSON.stringify(p))>65536) return invalid();
    const rows=p.turns.map(metric);
    const accepted=store.recordMetrics(s.accountId,rows);
    return {batch_id:p.batch_id,accepted,duplicates:rows.length-accepted};
  });
  gateway.registerMethod("diagnostic.trace",async(p,s)=>{
    assertNoUnknownKeys(p,traceKeys,"diagnostic.trace");
    const {task_id,run_id,cursor}=p;
    if (!isValidId(task_id) || !isValidId(run_id) || (cursor!==undefined && !isValidId(cursor))) return invalid();
    const current=()=>store.getObject<Task>(s.accountId,"task",task_id);
    const task=current();
    if (!task || task.deleted || task.value.run_id!==run_id || task.value.task_id!==task_id) return unavailable();
    const sdk=client.sdk;
    if (!sdk?.executionEvents) return unavailable();
    const start = cursor===undefined ? 0 : Number(cursor.split(".")[0]);
    const pageRef=(offset:number)=>offset+"."+hashPayload([s.accountId,task_id,run_id,task.revision,offset]);
    if (cursor!==undefined && (!Number.isSafeInteger(start) || start<1 || pageRef(start)!==cursor))
      throw new Hmc1ProtocolError("CURSOR_EXPIRED","Trace changed");
    const spans:{span_id:string;name:string;started_at:string;duration_ms:number}[]=[];
    const calls = new Map<string,{id:number;at:string}>();
    let first:string|undefined, events=0;
    const controller=new AbortController();
    const timeout=setTimeout(()=>controller.abort(),3000);
    try {
      for await (const event of sdk.executionEvents(run_id,0,controller.signal)) {
        if (event.runId!==run_id || !Number.isFinite(Date.parse(event.at))) return unavailable();
        if (++events>4096) break;
        if (event.type==="run.state_changed") {
          first??=event.at;
          if (["succeeded","failed","cancelled"].includes(event.state??"")) {
            spans.push({span_id:String(event.id),name:"run",started_at:first,
              duration_ms:Math.max(0,Date.parse(event.at)-Date.parse(first))});
            first=undefined;
          }
        }
        if (!event.callId) continue;
        const id=JSON.stringify([event.attempt,event.executionId,event.callId]);
        if (event.type==="model.call_started") calls.set(id,event);
        const opened=calls.get(id);
        if (opened && event.type==="model.usage_reported") {
          calls.delete(id);
          spans.push({span_id:String(opened.id),name:"model",started_at:opened.at,
            duration_ms:Math.max(0,Date.parse(event.at)-Date.parse(opened.at))});
        }
      }
    } catch {
      if (!controller.signal.aborted) return unavailable();
    } finally {clearTimeout(timeout);controller.abort();}
    if (current()?.revision!==task.revision || !spans.length) return unavailable();
    if (start>=spans.length) throw new Hmc1ProtocolError("CURSOR_EXPIRED","Trace changed");
    // Native execution events lack TTFT, TPOT and stream mode. Never fabricate these.
    return {status:"partial",trace_id:hashPayload([s.accountId,task_id,run_id]),spans:spans.slice(start,start+100),
      model_calls:[],next_cursor:spans.length>start+100 ? pageRef(start+100) : null};
  });
}
