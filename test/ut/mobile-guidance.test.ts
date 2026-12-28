import test from "node:test";
import assert from "node:assert/strict";
import {deviceToolResult,mobileGuidance} from "../../src/hyperbot/mobile-guidance.js";

test("mobile instructions reflect only the active device and document offers",()=>{
  assert.equal(mobileGuidance(["ask_user"]),undefined);
  const city=mobileGuidance(["read_device_city"])!.guidance.join(" ");
  assert.match(city,/without reading phone location/);
  assert.match(city,/provider is unavailable/);
  assert.doesNotMatch(city,/calendar|report\.md/);
  const calendar=mobileGuidance(["read_device_calendar","save_text_artifact"])!.guidance.join(" ");
  assert.match(calendar,/empty calendar/);
  assert.match(calendar,/report\.md/);
  assert.doesNotMatch(calendar,/phone location/);
  assert.equal(mobileGuidance(["save_text_artifact"])!.guidance.length,1);
});

test("device prerequisites stay with the granted turn across delegation", () => {
  const full = mobileGuidance(["send_bot_message","read_device_city","read_device_calendar","save_text_artifact"])!.guidance;
  const text = full.join(" ");
  assert.ok(text.includes("before any handoff"));
  assert.ok(text.includes("read_device_city"));
  assert.ok(text.includes("current request"));
  assert.ok(text.includes("read_device_calendar"));
  assert.ok(text.includes("do not forward"));
  assert.equal(full.length,4);
  assert.ok(full.every(item=>item.length<=600));
  assert.equal(mobileGuidance(["send_bot_message"]),undefined);
  const direct = mobileGuidance(["read_device_city"])!.guidance.join(" ");
  assert.ok(!direct.includes("handoff") && !direct.includes("read_device_calendar"));
  const calendar = mobileGuidance(["send_bot_message","read_device_calendar"])!.guidance.join(" ");
  assert.ok(calendar.includes("before any handoff") && !calendar.includes("read_device_city"));
});

test("an unresolved location needs a city even after a successful read in a prior turn", () => {
  const ok = JSON.stringify({status:"ok",city:"A"});
  const result = (data: string) => deviceToolResult("read_device_city",data).content;
  assert.equal(result(ok),ok);
  for (const data of ["", "null", '{"status":"ok"}', '{"status":"ok","city":" "}', '{"status":"unavailable"}']) {
    const value = JSON.parse(result(data));
    assert.equal(value.location_resolved, false);
    assert.equal(value.required_input, "city");
    assert.equal(value.status, "unavailable");
    assert.equal(value.city, undefined);
  }
  const denied = JSON.stringify({status:"permission_denied"});
  assert.equal(JSON.parse(result(denied)).status, "permission_denied");
  assert.equal(deviceToolResult("read_device_calendar",denied).content,denied);
});

test("a mobile choice should unblock the requested work without inventing new prerequisites",()=>{
  const offered=["ask_user","read_device_city","read_device_calendar","send_bot_message","save_text_artifact"];
  const full=mobileGuidance(offered)!.guidance;
  assert.ok(full.length<=8 && full.every(s=>s.length<=600));
  const policy=full.find(s=>s.includes("ask_user"));
  assert.ok(policy && policy.includes("required decision"));
  assert.ok(policy.includes("optional preferences"));
  assert.ok(policy.includes("user requested") && policy.includes("one per card"));
  assert.ok(policy.includes("reversible draft") && policy.includes("without extra cards"));
  assert.ok(policy.includes("Never infer consent"));
  assert.ok(!mobileGuidance(offered.slice(1))!.guidance.some(s=>s.includes("ask_user")));
  assert.equal(mobileGuidance(["ask_user"]),undefined);
});

test("mobile explanations distinguish a tool offer from permission and a copy from the original",()=>{
  const explain=(tools:string[])=>mobileGuidance(tools)!.guidance.join(" ");
  const phone=explain(["read_device_city","send_bot_message"]);
  assert.ok(phone.includes("DigitalMate") && phone.includes("authorization"));
  assert.ok(!phone.includes("calendar"));
  const cal=explain(["read_device_calendar"]);
  assert.ok(cal.includes("read-only") && cal.includes("permission"));
  const files=explain(["save_text_artifact"]);
  assert.ok(files.includes("copies") && files.includes("originals"));
  const all=mobileGuidance(["read_device_city","send_bot_message","read_device_calendar","ask_user","save_text_artifact"])!.guidance;
  assert.ok(all.every(part=>part.length<=600));
});

test("every mobile tool combination leaves room for the four document plugins",()=>{
  const tools=["read_device_city","read_device_calendar","ask_user","send_bot_message","save_text_artifact"];
  for (let mask=0;mask<1<<tools.length;mask++) {
    const selected=tools.filter((_,i)=>mask & (1<<i));
    const parts=mobileGuidance(selected)?.guidance??[];
    assert.ok(parts.length<=4,selected.join(","));
    assert.ok(parts.every(p=>p.length<=600));
  }
});

test("check execution capability before collecting personal data or clarifying",()=>{
  for (const device of ["read_device_city","read_device_calendar"]) {
    for (const peers of [[],["send_bot_message"]]) {
      const policy=mobileGuidance([device,"ask_user",...peers])!.guidance.find(s=>s.includes("ask_user"))!;
      assert.ok(policy.includes("verify an execution tool exists"));
      assert.ok(policy.includes("decline immediately without asking for personal data"));
      assert.ok(policy.indexOf("decline immediately") < policy.indexOf("ask_user"));
    }
  }
});

test("setup questions need no decision card even when interactive choices are available",()=>{
  const text=mobileGuidance(["ask_user","read_device_calendar"])!.guidance.join(" ");
  assert.ok(text.includes("distinguish read from write permissions"));
  assert.ok(text.includes("without tools, decision cards"));
  assert.ok(text.includes("required decision"));
  assert.ok(!text.includes("read_device_city"));
});

test("denied city reads finish with a text question and leave safety decisions interactive",()=>{
  const policy=mobileGuidance(["read_device_city","ask_user"])!.guidance.join(" ");
  assert.ok(policy.includes("plain text question"));
  assert.ok(policy.includes("only for a required decision"));
  const value=JSON.parse(deviceToolResult("read_device_city",'{"status":"permission_denied"}').content);
  assert.equal(value.status,"permission_denied");
  assert.ok(value.next.includes("plain text reply"));
  assert.ok(value.next.includes("Do not open a decision card"));
});

test("mobile identity explanations rely on the current session without searching private history",()=>{
  const text=mobileGuidance(["read_device_city","ask_user"])!.guidance.join(" ");
  assert.ok(text.includes("never history for account or login status"));
  assert.ok(text.includes("Honor text-only requests"));
});
