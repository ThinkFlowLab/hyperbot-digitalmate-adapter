import test from "node:test";
import assert from "node:assert/strict";
import {forecast} from "../../src/hyperbot/weather.js";

const time=Date.parse("2026-03-01T22:00Z");
const seat={name:"杭州",admin1:"浙江",admin2:"杭州市",country_code:"CN",feature_code:"PPLA",
  latitude:30.2,longitude:120.1,timezone:"Asia/Shanghai"};
const data={time:["2026-03-02","2026-03-03","2026-03-04"],temperature_2m_max:[12,10,9],
  temperature_2m_min:[-1,0,2],weather_code:[3,53,0],precipitation_sum:[0,1.3,0],precipitation_probability_max:[0,40,null]};
function scenario(results:unknown[],daily:unknown=data) {
  const calls:URL[]=[];
  const request=async(url:URL, init:RequestInit)=>{
    calls.push(url);
    assert.equal(init.redirect,"error");
    assert.ok(init.signal);
    if(url.hostname==="geocoding-api.open-meteo.com")return Response.json({results});
    assert.equal(url.hostname,"api.open-meteo.com");
    return Response.json({timezone:seat.timezone,daily});
  };
  return {calls, run:async(args:unknown)=>JSON.parse((await forecast(args,new AbortController().signal,request,time)).content)};
}
test("weather selects the requested region and preserves local dates, zeroes and missing probabilities",async()=>{
  const {calls,run}=scenario([{...seat,admin1:"四川",admin2:"甘孜",feature_code:"PPL"},seat]);
  const result=await run({place:"杭州市",region:"浙江省",days:3});
  assert.equal(result.status,"ok");
  assert.equal(result.place_query,"杭州市");
  assert.equal(result.location.admin1,"浙江");
  assert.equal(result.days.length,3);
  assert.deepEqual(result.days.map((d:any)=>d.date),data.time);
  assert.deepEqual(result.days.map((d:any)=>d.rain_probability_pct),[0,40,null]);
  assert.equal(result.days[1].low_c,0);
  assert.equal(result.days[1].precipitation_mm,1.3);
  assert.ok(result.source.includes("open-meteo.com"));
  assert.equal(calls[1]?.searchParams.get("timezone"),seat.timezone);
  assert.equal(calls[1]?.searchParams.get("forecast_days"),"3");
});
test("district search preserves the given name and requires a matching parent",async()=>{
  const district={...seat,name:"示例区",admin1:"上海市",admin2:"上海市",feature_code:"PPLA3"};
  const a=scenario([district]);
  const result=await a.run({place:"示例",region:"上海"});
  assert.equal(result.place_query,"示例");
  assert.equal(a.calls[0]?.searchParams.get("name"),"示例");
  assert.equal(result.location.name,"示例区");
  const b=scenario([district]);
  assert.equal((await b.run({place:"示例区",region:"杭州"})).status,"location_not_found");
  assert.ok(b.calls.every(u=>u.hostname==="geocoding-api.open-meteo.com"));
});
test("ambiguous places need clarification, unmatched districts never fall back to their city",async()=>{
  const d={...seat,name:"新区",feature_code:"PPLA3"};
  const a=scenario([d,{...d,admin1:"其他省",admin2:"其他市"}]);
  assert.equal((await a.run({place:"新区"})).status,"ambiguous");
  assert.equal(a.calls.length,1);
  assert.equal((await scenario([seat]).run({place:"西湖区",region:"杭州"})).status,"location_not_found");
});
test("weather refuses stale or partial series, invalid inputs and outages",async()=>{
  for(const daily of [{...data,time:["2026-03-01"]},{...data,temperature_2m_max:[12]},
      {...data,precipitation_sum:[0,null,0]},{...data,temperature_2m_min:[13,0,2]}])
    assert.equal((await scenario([seat],daily).run({place:"杭州",days:3})).status,"unavailable");
  const a=scenario([seat]);
  for(const args of [{place:" "},{place:"30.2,120.1"},{place:"city",days:8},{place:"city",latitude:3},{place:"a/b"}])
    assert.equal((await a.run(args)).status,"invalid_input");
  assert.equal(a.calls.length,0);
  for(const request of [async()=>new Response("internal", {status:500}),async()=>{throw Error("offline")}]) {
    const reply=await forecast({place:"杭州"},new AbortController().signal,request,time);
    assert.equal(JSON.parse(reply.content).status,"unavailable");
    assert.ok(!reply.content.includes("internal"));
  }
});

test("a same-name island cannot displace the unique regional seat",async()=>{
  const a=scenario([seat,{...seat,feature_code:"ISL"},{...seat,feature_code:"PPL"}]);
  const result=await a.run({place:seat.name});
  assert.equal(result.status,"ok");
  assert.equal(result.days[0].condition,"overcast");
});

test("homonymous districts use distinct GeoNames IDs and verify their city before forecasting",async()=>{
  for(const [region, id] of [["北京市",1815402],["长春市",6587793]] as const) {
    const run=async (parent:string, place:string)=>{
      let forecasts=0;
      const result=await forecast({place,region:region.slice(0,-1)},new AbortController().signal,async url=>{
        if(url.pathname==="/v1/get"){
          assert.equal(url.searchParams.get("id"),String(id));
          return Response.json({...seat,id,name:"朝阳区",feature_code:"ADM3",admin2:parent});
        }
        assert.equal(url.hostname,"api.open-meteo.com");
        forecasts++;
        return Response.json({timezone:seat.timezone,daily:data});
      },time);
      return [JSON.parse(result.content).status,forecasts];
    };
    assert.deepEqual(await run(region,"朝阳区"),["ok",1]);
    assert.deepEqual(await run(region,"朝阳"),["ok",1]);
    assert.deepEqual(await run("其他市","朝阳区"),["location_not_found",0]);
  }
  const a=scenario([]);
  const ambiguous=await a.run({place:"朝阳区"});
  assert.equal(ambiguous.status,"ambiguous");
  assert.deepEqual(ambiguous.candidates.map((x:any)=>x.admin2),["北京市","长春市"]);
  assert.equal(a.calls.length,0);
  assert.equal((await a.run({place:"朝阳区",country:"JP",region:"北京"})).status,"location_not_found");
  assert.ok(a.calls.every(url=>url.pathname==="/v1/search"));
});

test("a bare district name with its city keeps the user query and verifies the full name",async()=>{
  const result=await forecast({place:"青浦",region:"上海"},new AbortController().signal,async url=>{
    if(url.pathname==="/v1/get"){
      assert.equal(url.searchParams.get("id"),"1797797");
      return Response.json({...seat,id:1797797,name:"青浦区",admin1:"上海市",admin2:"上海市",feature_code:"ADM3"});
    }
    assert.equal(url.hostname,"api.open-meteo.com");
    return Response.json({timezone:seat.timezone,daily:data});
  },time);
  const value=JSON.parse(result.content);
  assert.equal(value.place_query,"青浦");
  assert.equal(value.location.name,"青浦区");
  assert.equal(value.location.admin2,"上海市");
});

test("weather receipts distinguish current observations, daily values and declared place source",async()=>{
  const read=async (current:unknown,place_origin?:string,unit="°C")=>{
    const reply=await forecast({place:"杭州",place_origin},new AbortController().signal,async url=>{
      if(url.pathname==="/v1/search")return Response.json({results:[{...seat,country:"中国"}]});
      assert.equal(url.searchParams.get("current"),"weather_code,temperature_2m");
      return Response.json({timezone:seat.timezone,current,current_units:{temperature_2m:unit},daily:data});
    },time);
    return JSON.parse(reply.content);
  };
  const current={time:"2026-03-02T05:45",temperature_2m:0,weather_code:0};
  for(const origin of ["user","device",undefined]){
    const value=await read(current,origin);
    assert.equal(value.place_origin,origin??"unknown");
    assert.equal(value.date,"2026-03-02");
    assert.equal(value.checked_at,"2026-03-02T06:00:00");
    assert.equal(value.observed_at,current.time);
    assert.equal(value.weather,"clear");
    assert.equal(value.temperature_c,0);
    assert.equal(value.location.country,"中国");
    assert.equal(value.location.country_code,"CN");
    assert.equal(value.location.latitude,seat.latitude);
    assert.equal(value.days[0].precipitation_probability_percent,0);
    assert.equal(value.days[0].high_c,12);
  }
  for(const bad of [{time:"2026-03-02T05:00"},{time:"2026-03-02T06:15"},{temperature_2m:null},{weather_code:999}]){
    const value=await read({...current,...bad},"user");
    assert.equal(value.current_status,"unavailable");
    assert.equal(value.temperature_c,undefined);
    assert.equal(value.days.length,1);
  }
  assert.equal((await read(current,"user","°F")).current_status,"unavailable");
  assert.equal((await read(current,"guess")).status,"invalid_input");
});

test("forecast windows start on a real local calendar date and omit today's observation for future dates",async()=>{
  const {run,calls}=scenario([seat]);
  const next=await run({place:"杭州",date:"2026-03-03",days:2});
  assert.equal(next.status,"ok");
  assert.deepEqual(next.dates,["2026-03-03","2026-03-04"]);
  assert.deepEqual(next.days.map((row:any)=>row.high_c),[10,9]);
  assert.equal(next.date,next.days[0].date);
  assert.equal(next.current_status,undefined);
  assert.equal(calls[1]?.searchParams.get("forecast_days"),"3");
  assert.equal(calls[1]?.searchParams.has("current"),false);
  const today=await run({place:"杭州",date:"2026-03-02",days:3});
  assert.deepEqual(today.dates,data.time);
  for(const date of ["2026-02-29","2026-2-1",null,20260302,"2026-03-01","2026-03-08"])
    assert.equal((await run({place:"杭州",date,days:2})).status,"invalid_input");
  assert.equal(calls.filter(u=>u.pathname==="/v1/forecast").length,2);
});
