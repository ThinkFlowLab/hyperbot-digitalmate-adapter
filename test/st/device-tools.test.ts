import test from "node:test";
import assert from "node:assert/strict";
import {fixture} from "../fixture.js";
import {DeviceBridge} from "../../src/hmc1/device-bridge.js";
import {DeviceTools} from "../../src/hmc1/device-tools.js";
import type {Hmc1Session} from "../../src/hmc1/transport.js";

const session=()=>({ws:{readyState:1},opened:true,accountId:"a",deviceCapabilities:["city.read","calendar.read"]}) as unknown as Hmc1Session;
const city={name:"read_device_city",args:{},runId:"root",callId:"c",botId:"home",groupId:"room"};
const dates={start:"2027-01-03T00:00:00Z",end:"2027-01-04T00:00:00Z"};
const calendar={...city,name:"read_device_calendar",args:dates,callId:"d"};

test("mobile reads bind the originating live session, authorize delegation and coalesce native retries",async t=>{
  const a=fixture(),first=session(),other=session();
  const bridge=new DeviceBridge(a.gateway),tools=new DeviceTools(a.client,bridge);
  t.after(()=>{bridge.close();a.close();});
  a.client.getRun=async id=>({id,groupId:"room",botId:id==="child"?"other":"home",state:"running",...(id==="child"?{parentRunId:"root"}:{})});
  const unavailable={status:"unavailable"};
  assert.deepEqual(await tools.read(city),unavailable);
  tools.bind("root",{session:first,bot:"home",group:"room",source:"message"});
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
  await a.gateway.dispatch("device.result",reply,first);
  await assert.rejects(a.gateway.dispatch("device.result",reply,first),/expired/);
  assert.deepEqual(await responses,[{status:"ok",city:"温州"},{status:"ok",city:"温州"}]);
  assert.deepEqual(await tools.read({...calendar,callId:"c"}),unavailable);
  const answer=tools.read({...calendar,runId:"child",botId:"other"});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(commands[1].kind,"calendar.read");
  const entry={...dates,title:"示例",all_day:false};
  await a.gateway.dispatch("device.result",{...commands[1],status:"ok",events:[{...entry,secret:"redacted"}],truncated:false},first);
  assert.deepEqual(await answer,{status:"ok",events:[entry],truncated:false});
  first.deviceCapabilities=[];
  assert.deepEqual(await tools.read(calendar),unavailable);
  assert.equal(commands.length,2);
});
