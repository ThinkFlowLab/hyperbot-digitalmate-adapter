import { lstatSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import {createServer} from "node:http";
import type { HyperbotClient } from "../hyperbot/client.js";
import type { Hmc1Session } from "./transport.js";
import type { DeviceBridge, DeviceCommandInput } from "./device-bridge.js";
import { isPlainObject,isValidId,hashPayload } from "./validation.js";

type Origin={session:Hmc1Session;source:string;bot:string;group?:string;conversation?:string;expires:number};
const unavailable={status:"unavailable"};
// The model can use a numeric offset. HM-C1 validates a UTC instant before
// consulting the OS calendar. Never interpret a floating time on the server.
function instant(value: unknown): Date | undefined {
  if (typeof value !== "string" || value.length > 40 || value[10] !== "T") return;
  const zone = value.endsWith("Z") ? 1 : 6;
  if (zone === 6 && ((value.at(-6) !== "+" && value.at(-6) !== "-") || value.at(-3) !== ":")) return;
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime()) || parsed.getUTCFullYear() < 0 || parsed.getUTCFullYear() > 9999) return;
  // Date accepts some nonexistent dates by rolling into the next month.
  // Validate the wall clock separately so genuine UTC day changes survive.
  const local = value.slice(0, -zone);
  const wall = new Date(local + "Z");
  if (!Number.isFinite(wall.getTime()) || wall.toISOString().slice(0, 10) !== local.slice(0, 10)) return;
  return parsed;
}
function command(name:string,args:Record<string,unknown>,source_message_id:string):DeviceCommandInput|undefined {
  if(name==="read_device_city" && !Object.keys(args).length) return {kind:"city.read",source_message_id};
  if (name !== "read_device_calendar" || Object.keys(args).length !== 2) return;
  const start = instant(args.start), end = instant(args.end);
  if (!start || !end) return;
  const duration = end.getTime() - start.getTime();
  if (duration <= 0 || duration > 31 * 86400000) return;
  return {kind:"calendar.read",start:start.toISOString(),end:end.toISOString(),source_message_id};
}

// Return only fields in the negotiated read contract. Never send receipt
// tokens, calendar IDs, coordinates, or arbitrary client data to the model.
function result(kind:string,r:Record<string,unknown>) {
  if (typeof r.status==="string" && ["declined","permission_denied","unavailable","expired","cancelled","unknown","stale","not_found"].includes(r.status))
    return {status:r.status};
  if (r.kind!==kind||r.status!=="ok") return unavailable;
  if (kind==="city.read" && isValidId(r.city))
    return {status:"ok",city:r.city,...(isValidId(r.region)?{region:r.region}:{})};
  if(kind==="calendar.read" && Array.isArray(r.events) && typeof r.truncated==="boolean") {
    const events=[];
    for(const entry of r.events.slice(0,50)) {
      if (!isPlainObject(entry) || typeof entry.title!=="string" || !instant(entry.start) || !instant(entry.end) ||
          typeof entry.all_day!=="boolean") return unavailable;
      events.push({title:entry.title.slice(0,256),start:entry.start,end:entry.end,all_day:entry.all_day});
    }
    return {status:"ok",events,truncated:r.truncated || events.length!==r.events.length};
  }
  return unavailable;
}

export class DeviceTools {
  private origins=new Map<string,Origin>();
  private calls=new Map<string,{hash:string;value:Promise<unknown>;expires:number}>();
  constructor(private client:HyperbotClient,private bridge:DeviceBridge) {}
  bind(run:string,origin:Omit<Origin,"expires">) {
    this.prune();
    if (this.origins.size<1024) this.origins.set(run,{...origin,expires:Date.now()+600000});
  }
  private prune() {
    for(const [k,v] of this.origins) if(v.expires<Date.now()||v.session.ws.readyState!==1) this.origins.delete(k);
    for(const [k,v] of this.calls) if(v.expires<Date.now()) this.calls.delete(k);
  }
  async read(p:unknown) {
    if(!isPlainObject(p)||!isValidId(p.runId)||!isValidId(p.callId)||!isValidId(p.botId)||
        !isPlainObject(p.args)||typeof p.name!=="string") return unavailable;
    this.prune();
    const run=await this.client.getRun(p.runId);
    if(run.id!==p.runId || run.botId!==p.botId || run.state!=="running" ||
       (run.groupId??null)!==(p.groupId??null) || (run.conversationId??null)!==(p.conversationId??null)) return unavailable;
    let current=run;
    for(let i=0;i<8 && current.parentRunId && !this.origins.has(current.id);i++) {
      const parent=await this.client.getRun(current.parentRunId);
      if(!run.groupId || parent.groupId!==run.groupId || parent.id!==current.parentRunId) return unavailable;
      current=parent;
    }
    const origin=this.origins.get(current.id);
    if(!origin || current.botId!==origin.bot || origin.group!==(run.groupId??undefined) ||
        (!origin.group && origin.conversation!==run.conversationId)) return unavailable;
    const {session,source}=origin;
    const cmd=command(p.name,p.args,source);
    if(!cmd || !session.opened || session.ws.readyState!==1 || !session.deviceCapabilities.includes(cmd.kind)) return unavailable;
    const id=JSON.stringify([session.accountId,p.runId,p.callId]);
    const old=this.calls.get(id),hash=hashPayload(cmd);
    if(old) return old.hash===hash ? old.value : unavailable;
    if(this.calls.size>=1024) return unavailable;
    const value=this.bridge.dispatchDeviceRequest(session.accountId,cmd,{only:session,timeoutMs:20000})
      .then(reply=>result(cmd.kind,reply),()=>unavailable);
    this.calls.set(id,{hash,value,expires:origin.expires});
    return value;
  }
  listen(socket:string) {
    const dir=lstatSync(dirname(socket));
    if (!isAbsolute(socket) || !dir.isDirectory() || (dir.mode & 0o077)!==0 || dir.uid!==process.getuid?.())
      throw Error("A private socket directory owned by the adapter is required");
    const server=createServer(async(req,res)=>{
      try {
        if(req.method!=="POST"||req.url!=="/read") throw Error();
        let data="";
        for await(const part of req.setEncoding("utf8")) {
          data+=part;
          if(data.length>4096) throw Error();
        }
        const value=await this.read(JSON.parse(data));
        res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify(value));
      } catch {res.writeHead(400).end();}
    });
    return new Promise<()=>void>((ok,fail)=>{
      server.once("error",fail);
      server.listen(socket,()=>ok(()=>{server.close();server.closeAllConnections();this.origins.clear();this.calls.clear();}));
    });
  }
}
