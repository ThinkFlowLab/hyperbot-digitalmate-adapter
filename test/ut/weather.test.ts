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
  const district={...seat,name:"青浦区",admin1:"上海市",admin2:"上海市",feature_code:"PPLA3"};
  const a=scenario([district]);
  const result=await a.run({place:"青浦",region:"上海"});
  assert.equal(result.place_query,"青浦");
  assert.equal(a.calls[0]?.searchParams.get("name"),"青浦");
  assert.equal(result.location.name,"青浦区");
  const b=scenario([district]);
  assert.equal((await b.run({place:"青浦区",region:"杭州"})).status,"location_not_found");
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
