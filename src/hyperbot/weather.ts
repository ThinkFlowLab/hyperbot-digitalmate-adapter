import districtData from "./districts.json" with {type:"json"};

// GeoNames CC BY 4.0, derived by scripts/index-districts.py. See README for attribution.
const districts: Record<string,Record<string,number>> = districtData;

// Named places only. Device access and location consent stay on the phone.
export const weatherTool = {
  name:"weather", effect:"read", version:"2", discovery:"eager",
  description:"Use for live weather and daily forecasts before web search unless a different source was requested. "
    +"Name the resolved place, local dates and Open-Meteo source. Distinguish current temperature from daily extremes. For multi-day forecasts pass the local start date. Use short bullets on mobile, one per day with date, conditions, high/low and precipitation, avoiding wide tables. Flag missing values. "
    +"Clarify ambiguous places. Never substitute a nearby city for an unresolved district.",
  parameters:{type:"object",additionalProperties:false,required:["place","place_origin"],properties:{
    place:{type:"string",minLength:1,maxLength:80,description:"City or district name only, without parent. Never send addresses, personal information or coordinates. For current location first obtain a permitted phone city."},
    place_origin:{type:"string",enum:["user","device"],description:"user for a named place or destination from the conversation, device only for the city from a permitted phone read. This declaration never grants location access."},
    region:{type:"string",minLength:1,maxLength:80,description:"Parent city for a district, province for a city, in the same language as place."},
    country:{type:"string",minLength:2,maxLength:2,description:"Optional two-letter country code."},
    date:{type:"string",minLength:10,maxLength:10,description:"Local start YYYY-MM-DD. Include for multi-day queries. Defaults to today at the destination. Never guess a date."},
    days:{type:"integer",minimum:1,maximum:7,description:"Consecutive days from date, default 1. Stay within today and the next six local dates."},
  }},
};

type Request = (url:URL, init:RequestInit)=>Promise<Response>;
type Json = Record<string,unknown>;
const object=(x:unknown):x is Json=>!!x && typeof x==="object" && !Array.isArray(x);
const finite=(x:unknown):x is number=>typeof x==="number" && Number.isFinite(x);
const word=(x:unknown):x is string=>typeof x==="string" && x.trim().length>0 && x.length<=80 &&
  !Array.from(x).some(c=>c<" " || "0123456789/@:?=&\\#".includes(c));
const reply=(result:Json)=>({content:JSON.stringify(result)});
const unavailable=()=>reply({status:"unavailable",next:"No verified forecast. Disclose missing data."});

async function read(url:URL,request:Request,signal:AbortSignal):Promise<Json> {
  const response=await request(url,{signal,redirect:"error"});
  if(!response.ok || !response.body) {
    await response.body?.cancel();
    throw Error("Weather unavailable");
  }
  const reader=response.body.getReader();
  const chunks:Uint8Array[]=[];
  let size=0;
  for(;;){
    const {value,done}=await reader.read();
    if(done)break;
    size+=value.byteLength;
    if(size>256*1024){await reader.cancel();throw Error("Oversized response");}
    chunks.push(value);
  }
  const data:unknown=JSON.parse(Buffer.concat(chunks).toString());
  if(!object(data)||data.error)throw Error("Invalid weather response");
  return data;
}

function localDay(time:number, timeZone:string) {
  return new Intl.DateTimeFormat("sv-SE",{timeZone,year:"numeric",month:"2-digit",day:"2-digit"}).format(time);
}
// WMO weather interpretation codes from the Open-Meteo forecast contract.
const conditions:Record<number,string>={
  0:"clear",1:"mainly clear",2:"partly cloudy",3:"overcast",45:"fog",48:"rime fog",
  51:"light drizzle",53:"moderate drizzle",55:"dense drizzle",56:"light freezing drizzle",57:"dense freezing drizzle",
  61:"slight rain",63:"moderate rain",65:"heavy rain",66:"light freezing rain",67:"heavy freezing rain",
  71:"slight snow",73:"moderate snow",75:"heavy snow",77:"snow grains",80:"slight showers",81:"moderate showers",
  82:"violent showers",85:"slight snow showers",86:"heavy snow showers",95:"thunderstorm",
  96:"thunderstorm with slight hail",99:"thunderstorm with heavy hail",
};
function series(daily:Json,count:number,first:string) {
  const rows=[];
  const item=(key:string,i:number)=>Array.isArray(daily[key]) ? daily[key][i] : undefined;
  for(let i=0;i<count;i++){
    const date=new Date(Date.parse(first+"T00:00:00Z")+i*86400000).toISOString().slice(0,10);
    const high=item("temperature_2m_max",i),low=item("temperature_2m_min",i);
    const rain=item("precipitation_sum",i),prob=item("precipitation_probability_max",i);
    const code=item("weather_code",i);
    if(item("time",i)!==date || !finite(high)|| !finite(low)||low>high||
       !finite(rain)||rain<0||!Number.isInteger(code)||!Object.hasOwn(conditions,code))return;
    const probability=finite(prob)&&prob>=0&&prob<=100?prob:null;
    rows.push({date,wmo_code:code,condition:conditions[code],high_c:high,low_c:low,precipitation_mm:rain,
      precipitation_probability_percent:probability,
      rain_probability_pct:probability});
  }
  return rows;
}

// Open-Meteo timestamps use the requested place's local clock. Validate
// freshness against the same zone, independent of the server timezone.
function currentConditions(data:Json, now:number, zone:string, date:string) {
  const local=new Intl.DateTimeFormat("sv-SE",{timeZone:zone,year:"numeric",month:"2-digit",day:"2-digit",
    hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"}).format(now).replace(" ","T");
  const current=data.current;
  const missing={current_status:"unavailable",checked_at:local};
  if(!object(current) || !object(data.current_units) || data.current_units.temperature_2m!=="°C")return missing;
  const {time,temperature_2m:temp,weather_code:code}=current;
  if(typeof time!=="string" || time.length!==16 || !time.startsWith(date+"T") ||
     !finite(temp)||temp< -120||temp>80||!finite(code)||!Object.hasOwn(conditions,code))return missing;
  const stamp=Date.parse(time+":00Z"),age=Date.parse(local+"Z")-stamp;
  if(!finite(age)||age<0||age>30*60*1000||new Date(stamp).toISOString().slice(0,16)!==time)return missing;
  return {current_status:"ok",checked_at:local,observed_at:time,temperature_c:temp,weather:conditions[code],weather_code:code};
}

function label(s:string) {
  const key=s.normalize("NFKC").trim().toLowerCase();
  return key.length>2 && ["省","市","区","县"].includes(key.at(-1)!) ? key.slice(0,-1):key;
}
function location(x:Json) {
  return {name:x.name,admin1:x.admin1,admin2:x.admin2,country:word(x.country)?x.country:x.country_code,
    country_code:x.country_code,timezone:x.timezone};
}

export async function forecast(args:unknown,parent:AbortSignal,request:Request=fetch,now=Date.now()) {
  const invalid=()=>reply({status:"invalid_input",next:"Provide a city or district and optional parent region."});
  if(!object(args)||Object.keys(args).some(k=>!Object.hasOwn(weatherTool.parameters.properties,k)))return invalid();
  const {place,region,country,days=1,place_origin,date}=args;
  if(date!==undefined){
    const stamp=typeof date==="string"&&date.length===10 ? Date.parse(date+"T00:00:00Z") : NaN;
    if(!finite(stamp)||new Date(stamp).toISOString().slice(0,10)!==date)
      return reply({status:"invalid_input",next:"Use a valid local calendar date in YYYY-MM-DD form."});
  }
  if(place_origin!==undefined && place_origin!=="user" && place_origin!=="device")return invalid();
  if(!word(place)||(region!==undefined&&!word(region)) ||
     (country!==undefined && (typeof country!=="string"||country.length!==2||
       !Array.from(country.toUpperCase()).every(c=>c>="A"&&c<="Z")))||
     !finite(days)||!Number.isInteger(days)||days<1||days>7)return invalid();
  const query=place.trim(),code=country?.toUpperCase();
  const signal=AbortSignal.any([parent,AbortSignal.timeout(8000)]);
  try{
    const chinese=Array.from(query).some(c=>c>="一"&&c<="鿿");
    const names=[query.endsWith("市") && query.length>2?query.slice(0,-1):query];
    if(chinese && region && !query.endsWith("区") && !query.endsWith("市") && !query.endsWith("县"))names.push(query+"区");
    let matches:Json[]=[];
    // Search omits some administrative divisions. Resolve a qualified district
    // by public ID, then require a fresh exact name and parent before forecasting.
    const district=query.endsWith("区") ? query : query+"区";
    const parents=(!code || code==="CN") && Object.hasOwn(districts,district)
      ? Object.entries(districts[district]!) : [];
    if(query===district && !region && parents.length>1)
      return reply({status:"ambiguous",place_query:query,
        candidates:parents.slice(0,5).map(([admin2])=>({name:district,admin2,country:"CN"}))});
    const selected=region && parents.find(([city])=>label(city)===label(region));
    if(selected){
      const [city,id]=selected;
      const url=new URL("https://geocoding-api.open-meteo.com/v1/get");
      url.search=new URLSearchParams({id:String(id),language:"zh"}).toString();
      const place=await read(url,request,signal);
      if(place.id!==id || place.name!==district || place.country_code!=="CN" ||
         place.feature_code!=="ADM3" || !word(place.admin2) || label(place.admin2)!==label(city))
        return reply({status:"location_not_found",place_query:query,next:"Could not verify the district and its city."});
      matches=[place];
    }
    for(const name of matches.length ? [] : names){
      const url=new URL("https://geocoding-api.open-meteo.com/v1/search");
      url.search=new URLSearchParams({name,language:chinese?"zh":"en",count:"25",...(code?{countryCode:code}:{})}).toString();
      const {results}=await read(url,request,signal);
      if(results===undefined)continue;
      if(!Array.isArray(results))return unavailable();
      // Restrict candidates to populated places and administrative divisions.
      matches=results.filter(object).filter(x=>typeof x.feature_code==="string" &&
        (x.feature_code.startsWith("PPL")||x.feature_code.startsWith("ADM"))&&word(x.name)&&label(x.name)===label(query)&&
        (!code||x.country_code===code)&&(!region||[x.admin1,x.admin2].some(v=>word(v)&&label(v)===label(region)))&&
        (!query.endsWith("区")||x.name===query)&&(!query.endsWith("县")||x.name===query));
      if(matches.length)break;
    }
    if(!matches.length)return reply({status:"location_not_found",place_query:query,next:"Ask for the locality and its parent. Do not guess."});
    if(matches.length>1 && matches.every(x=>x.country_code==="CN")){
      const seats=matches.filter(x=>["PPLC","PPLA","PPLA2"].includes(String(x.feature_code)));
      if(seats.length===1 && matches.every(x=>x===seats[0] || x.feature_code==="PPL"))matches=seats;
    }
    if(matches.length!==1)return reply({status:"ambiguous",place_query:query,candidates:matches.slice(0,5).map(location)});
    const x=matches[0]!;
    if(!finite(x.latitude)||Math.abs(x.latitude)>90||!finite(x.longitude)||Math.abs(x.longitude)>180||
       typeof x.timezone!=="string")return unavailable();
    const today=localDay(now,x.timezone);
    const first=typeof date==="string" ? date : today;
    // Use calendar-day arithmetic so daylight-saving changes do not shift the requested range.
    const offset=(Date.parse(first)-Date.parse(today))/86400000;
    if(offset<0 || offset+days>7)
      return reply({status:"invalid_input",local_today:today,next:"Request dates within seven days starting on local_today."});
    const url=new URL("https://api.open-meteo.com/v1/forecast");
    url.search=new URLSearchParams({latitude:String(x.latitude),longitude:String(x.longitude),timezone:x.timezone,
      forecast_days:String(offset+days),...(offset===0?{current:"weather_code,temperature_2m"}:{}),daily:"weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max"}).toString();
    const data=await read(url,request,signal);
    if(data.timezone!==x.timezone||!object(data.daily))return unavailable();
    const rows=series(data.daily,offset+days,today)?.slice(offset);
    return rows ? reply({status:"ok",place_query:query,place_origin:place_origin??"unknown",region,
      location:{...location(x),latitude:x.latitude,longitude:x.longitude},date:first,
      ...(offset===0?currentConditions(data,now,x.timezone,today):{}),
      dates:rows.map(row=>row.date),days:rows,
      source:"https://open-meteo.com/",attribution:"Weather by Open-Meteo, locations by GeoNames"}) : unavailable();
  } catch {
    return unavailable();
  }
}
