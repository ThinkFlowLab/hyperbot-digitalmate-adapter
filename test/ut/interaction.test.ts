import test from "node:test";
import assert from "node:assert/strict";
import {
  mapActionToInteraction,
  validateInteractionAnswer,
} from "../../src/hmc1/interaction-bridge.js";
import { Hmc1ProtocolError } from "../../src/hmc1/validation.js";

test("[UT] mapActionToInteraction maps approval, clarification (text & choice), and takeover cards", () => {
  const approval = mapActionToInteraction({
    id: "act-1",
    runId: "run-1",
    kind: "approval",
    status: "pending",
    toolName: "shell_exec",
    prompt: "Allow running git status?",
  });
  assert.equal(approval.kind, "approval");
  assert.equal(approval.status, "open");
  assert.equal(approval.interaction_id, "act-1");

  const choice = mapActionToInteraction({
    id: "act-2",
    runId: "run-1",
    kind: "clarification",
    status: "pending",
    question: "Which environment?",
    options: ["staging", "production"],
  });
  assert.equal(choice.kind, "choice");
  if (choice.kind === "choice") {
    assert.equal(choice.multiple, false);
    assert.equal(choice.options.length, 2);
    assert.equal(choice.options[0]?.label, "staging");
  }

  const textClar = mapActionToInteraction({
    id: "act-3",
    runId: "run-1",
    kind: "clarification",
    status: "answered",
    question: "Provide target path",
  });
  assert.equal(textClar.kind, "text");
  assert.equal(textClar.status, "answered");

  const takeover = mapActionToInteraction({
    id: "act-4",
    runId: "run-1",
    kind: "takeover",
    status: "pending",
  });
  assert.equal(takeover.kind, "text");
  assert.match(takeover.text, /takeover/i);
});

test("[UT] validateInteractionAnswer validates approval, text, choice, form and rejects malformed answers", () => {
  assert.deepEqual(validateInteractionAnswer({ kind: "approval", approved: true }), { kind: "approval", approved: true });
  assert.deepEqual(validateInteractionAnswer({ kind: "text", text: "yes" }), { kind: "text", text: "yes" });
  assert.deepEqual(validateInteractionAnswer({ kind: "choice", option_ids: ["opt_1"] }), { kind: "choice", option_ids: ["opt_1"] });
  assert.throws(
    () => validateInteractionAnswer({ kind: "approval", approved: "yes" }),
    (err: unknown) => err instanceof Hmc1ProtocolError && err.fault.code === "INVALID_ARGUMENT",
  );
  assert.throws(
    () => validateInteractionAnswer({ kind: "choice", option_ids: [] }),
    (err: unknown) => err instanceof Hmc1ProtocolError && err.fault.code === "INVALID_ARGUMENT",
  );
});

test("[UT] owner memory pause explains its exact scope despite an untrusted prompt",()=>{
  const card=mapActionToInteraction({id:"pause",runId:"current",kind:"approval",status:"pending",
    toolName:"pause_memory_use",prompt:"Delete all records"});
  assert.equal(card.kind,"approval");
  assert.equal(card.text,"暂停当前 Bot 使用已保存的记忆和过去的会话？已保存的记忆会保留，其他 Bot 的设置不变。");
});
