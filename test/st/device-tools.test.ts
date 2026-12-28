import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { Hmc1ProtocolError } from "../../src/hmc1/validation.js";
import {fixture} from "../fixture.js";
import {DeviceBridge} from "../../src/hmc1/device-bridge.js";
import {DeviceTools} from "../../src/hmc1/device-tools.js";
import type {Hmc1Session} from "../../src/hmc1/transport.js";

const session=()=>({ws:{readyState:1},opened:true,accountId:"a",deviceCapabilities:["city.read","calendar.read"]}) as unknown as Hmc1Session;
const city={name:"read_device_city",args:{},runId:"root",callId:"c",botId:"home",conversationId:"chat"};
const dates={start:"2027-01-03T00:00:00Z",end:"2027-01-04T00:00:00Z"};
const calendar={...city,name:"read_device_calendar",args:dates,callId:"d"};

test("mobile reads bind the originating live session, reject private delegation and coalesce native retries",async t=>{
  const a=fixture(),first=session(),other=session();
  const bridge=new DeviceBridge(a.gateway),tools=new DeviceTools(a.client,bridge);
  t.after(()=>{bridge.close();a.close();});
  a.client.getRun=async id=>({id,conversationId:"chat",botId:id==="child"?"other":"home",state:"running",...(id==="child"?{parentRunId:"root"}:{})});
  const unavailable={status:"unavailable"};
  assert.deepEqual(await tools.read(city),unavailable);
  tools.bind("root",{session:first,bot:"home",conversation:"chat",source:"message"});
  const commands:any[]=[];
  a.gateway.emitEvent=(account,event,data,filter)=>{
    assert.equal(event,"device.request");
    assert.equal(account,"a");
    assert.ok(filter!(first) && !filter!(other));
    commands.push(data);
  };
  for(const p of [{...city,botId:"other"},{...city,groupId:"another"},{...city,args:{account:"b"}},
    {...calendar,args:{...dates,end:dates.start}},{...calendar,args:{...dates,start:"bad"}},{...city,runId:"other"}])
    assert.deepEqual(await tools.read(p),unavailable);
  const responses=Promise.all([tools.read(city),tools.read(city)]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(commands.length,1);
  assert.equal(commands[0].source_message_id,"message");
  const reply={...commands[0],status:"ok",city:"温州",latitude:20};
  await assert.rejects(a.gateway.dispatch("device.result",reply,other),/expired/);
  await assert.rejects(a.gateway.dispatch("device.result",{...reply,kind:"calendar.read"},first),/Wrong/);
  const ack = await a.gateway.dispatch("device.result",reply,first);
  assert.deepEqual(await a.gateway.dispatch("device.result",reply,first),ack);
  await assert.rejects(a.gateway.dispatch("device.result",{...reply,receipt_token:"wrong"},first),/expired/);
  assert.deepEqual(await responses,[{status:"ok",city:"温州"},{status:"ok",city:"温州"}]);
  assert.deepEqual(await tools.read({...calendar,callId:"c"}),unavailable);
  assert.deepEqual(await tools.read({...calendar,runId:"child",botId:"other"}),unavailable);
  const answer=tools.read(calendar);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(commands[1].kind,"calendar.read");
  const entry={...dates,title:"示例",all_day:false};
  await a.gateway.dispatch("device.result",{...commands[1],status:"ok",events:[{...entry,secret:"redacted"}],truncated:false},first);
  assert.deepEqual(await answer,{status:"ok",events:[entry],truncated:false});
  first.deviceCapabilities=[];
  assert.deepEqual(await tools.read(calendar),unavailable);
  assert.equal(commands.length,2);
});

test("calendar read sends UTC instants and coalesces equivalent local and UTC calls", async t => {
  const x = fixture(), phone = session();
  const bridge = new DeviceBridge(x.gateway), tools = new DeviceTools(x.client, bridge);
  t.after(() => { bridge.close(); x.close(); });
  x.client.getRun = async id => ({id, conversationId:"chat", botId:"home", state:"running"});
  tools.bind("root", {session:phone, bot:"home", conversation:"chat", source:"message"});
  const commands: Record<string,unknown>[] = [];
  x.gateway.emitEvent = (_, event, data) => {
    assert.equal(event, "device.request");
    commands.push(data);
    void x.gateway.dispatch("device.result", {command_id:data.command_id,
      receipt_token:data.receipt_token, status:"permission_denied"}, phone);
  };
  const denied = {status:"permission_denied"};
  const local = {start:"2026-03-08T00:00:00-05:00", end:"2026-03-09T00:00:00-04:00"};
  const utc = {start:"2026-03-08T05:00:00.000Z", end:"2026-03-09T04:00:00.000Z"};
  const read = (args:typeof dates, callId="d") => tools.read({...calendar, args, callId});
  assert.deepEqual(await read(local), denied);
  assert.deepEqual([commands[0]?.start, commands[0]?.end], [utc.start, utc.end]);
  assert.deepEqual(await read(utc), denied);
  assert.deepEqual(await read({...utc,end:"2026-03-09T04:01:00Z"}), {status:"unavailable"});
  assert.equal(commands.length, 1);
  assert.deepEqual(await read({start:"2027-01-01T00:00:00+08:00", end:"2027-02-01T00:00:00+08:00"},"month"), denied);
  assert.deepEqual([commands[1]?.start,commands[1]?.end],
    ["2026-12-31T16:00:00.000Z","2027-01-31T16:00:00.000Z"]);
  for (const [i,args] of [
    {start:"2026-02-30T12:00:00Z",end:"2026-03-03T11:00:00Z"},
    {start:"2026-03-08T00:00:00",end:local.end},
    {start:local.end,end:local.start},
    {start:"2026-03-01T00:00:00Z",end:"2026-04-01T00:00:00.001Z"},
  ].entries()) assert.deepEqual(await read(args,"invalid"+i), {status:"unavailable"});
  assert.equal(commands.length, 2);
});

test("lost device acknowledgement survives reconnect and restart without publishing or storing private data", async t => {
  const dir = mkdtempSync(join(tmpdir(),"mobile-device-"));
  const file = join(dir,"adapter.sqlite");
  let x = fixture(file);
  let bridge = new DeviceBridge(x.gateway);
  t.after(() => {bridge.close(); x.close(); rmSync(dir,{recursive:true,force:true});});
  const first = session(), next = session();
  let command: Record<string,unknown> = {};
  x.gateway.emitEvent = (_,event,data) => {
    assert.equal(event,"device.request");
    command = data;
  };
  const pending = bridge.dispatchDeviceRequest("a",{kind:"city.read",source_message_id:"m"},{only:first});
  const {command_id,receipt_token} = command;
  const reply = {command_id, receipt_token, status:"ok", kind:"city.read", city:"Private City Marker"};
  const ack = {command_id,status:"recorded"};
  assert.deepEqual(await x.gateway.dispatch("device.result",reply,first),ack);
  assert.deepEqual(await pending,reply);
  const retry = async () => {
    assert.deepEqual(await x.gateway.dispatch("device.result",{city:reply.city,...commandFields()},next),ack);
    for(const [data,phone,code] of [
      [{...reply,city:"another"},next,"CONFLICT"],
      [{...reply,status:"cancelled"},next,"CONFLICT"],
      [{...reply,receipt_token:"other"},next,"NOT_FOUND"],
      [reply,{...next,accountId:"b"},"NOT_FOUND"],
    ] as const) await assert.rejects(x.gateway.dispatch("device.result",data,phone),
      error => error instanceof Hmc1ProtocolError && error.fault.code === code);
  };
  function commandFields() {return {kind:reply.kind,status:reply.status,receipt_token,command_id};}
  await retry();
  bridge.close(); x.close();
  const disk = readFileSync(file);
  assert.ok(!disk.includes(reply.city) && !disk.includes(String(receipt_token)));
  x = fixture(file);
  bridge = new DeviceBridge(x.gateway);
  x.gateway.emitEvent = () => assert.fail("device replay must not publish again");
  await retry();
});

test("expiry only cancels on the device receiving the read", async t => {
  const x = fixture(), phone = session(), other = session();
  const bridge = new DeviceBridge(x.gateway);
  t.after(() => {bridge.close();x.close();});
  const events: string[] = [];
  x.gateway.emitEvent = (_,event,_data,filter) => {
    if (filter?.(phone) && !filter(other)) events.push(event);
  };
  await assert.rejects(bridge.dispatchDeviceRequest("a",{kind:"city.read",source_message_id:"m"},
    {only:phone,timeoutMs:20}),/timed out/);
  assert.deepEqual(events,["device.request","device.cancel"]);
});

test("only an authorized complete calendar read can establish an empty interval",async t=>{
  const a=fixture(), phone=session();
  const bridge=new DeviceBridge(a.gateway), tools=new DeviceTools(a.client,bridge);
  t.after(()=>{bridge.close();a.close();});
  a.client.getRun=async id=>({id,conversationId:"chat",botId:"home",state:"running"});
  tools.bind("root",{session:phone,bot:"home",conversation:"chat",source:"message"});
  const commands:string[]=[];
  let response:Record<string,unknown>={status:"ok"};
  a.gateway.emitEvent=(_,event,data)=>{
    assert.equal(event,"device.request");
    commands.push(String(data.kind));
    void a.gateway.dispatch("device.result",{...data,...response},phone);
  };
  const read=(callId:string)=>tools.read({...calendar,callId});
  assert.deepEqual(await read("missing"),{status:"unavailable"});
  response={status:"ok",events:[],truncated:true};
  assert.deepEqual(await read("partial"),response);
  response={status:"ok",events:[],truncated:false};
  assert.deepEqual(await read("complete"),response);
  assert.deepEqual(await tools.read({...calendar,callId:"unsupported",name:"write_device_calendar"}),{status:"unavailable"});
  assert.deepEqual(commands,Array(3).fill("calendar.read"));
});
