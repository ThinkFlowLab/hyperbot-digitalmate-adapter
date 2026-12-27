import test from "node:test";
import assert from "node:assert/strict";
import {mobileGuidance} from "../../src/hyperbot/mobile-guidance.js";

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
