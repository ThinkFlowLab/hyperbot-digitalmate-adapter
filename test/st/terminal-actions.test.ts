import test from "node:test";
import assert from "node:assert/strict";
import {fixture} from "../fixture.js";
import {InteractionBridge} from "../../src/hmc1/interaction-bridge.js";
import type {HyperbotRun} from "../../src/hyperbot/client.js";

// Inject at the upstream run boundary. A prompt asking for a failure is
// insufficient evidence that a provider actually failed.
for (const error of ["model timeout","search tool unavailable","quota exhausted","session expired"]) {
  test(`terminal fault clears its own outstanding decision after ${error}`,async t=>{
    const a=fixture();
    const inbox=new InteractionBridge({gateway:a.gateway,hyperbot:a.client});
    a.bridge.setInteractionBridge(inbox);
    t.after(()=>{inbox.close();a.close();});
    let finish!:(run:HyperbotRun)=>void;
    let id="";
    a.client.streamRunEvents=async(run,options)=>{
      id=run;
      finish=options.onReconcileRun!;
    };
    const op=(await a.send()).operation_id;
    assert.ok(id);
    const question={id:"confirm",runId:id,toolName:"ask_user",kind:"clarification" as const,
      parameters:{question:"Choose",options:["A","B"]},status:"pending" as const};
    a.client.listActionsInbox=async()=>({items:[question]});
    const [card]=await inbox.syncInbox("a");
    assert.equal(card?.status,"open");
    const status=(key:string)=>a.store.getObject("a","interaction",key)?.value.status;
    a.store.upsertObject("a","interaction","other",{...card,interaction_id:"other",task_id:"other"});
    a.store.upsertObject("a","interaction","done",{...card,interaction_id:"done",status:"answered"});
    finish({id,state:"failed",error});
    assert.equal(status("confirm"),"expired");
    assert.equal(status("other"),"open");
    assert.equal(status("done"),"answered");
    assert.deepEqual(await inbox.syncInbox("a"),[]);
    const reply=()=>a.store.getObject("a","reply",op)!;
    const terminal=reply();
    assert.equal(terminal.value.status,"failed");
    assert.equal(terminal.value.message_id,undefined);
    assert.deepEqual(a.store.pendingReplies("a"),[]);
    assert.equal(a.store.listObjects("a","message").length,1);
    finish({id,state:"succeeded",output:"late"});
    assert.deepEqual(reply(),terminal);
    assert.equal(status("confirm"),"expired");
  });
}
