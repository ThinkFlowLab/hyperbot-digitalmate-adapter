import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {join,resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {setTimeout as sleep} from "node:timers/promises";

test("invalid private sends and file requests have no effect before explicit correction",async t=>{
  const packages=resolve(process.env.HYPERBOT_TEST_ROOT,"packages");
  const load=(pkg,file="index")=>import(pathToFileURL(join(packages,pkg,"dist",file+".js")).href);
  const {KeywordMemories,RecentTurns}=await load("core");
  const {FeatureSwitches}=await load("persistence","features");
  const {Store}=await load("persistence","store");
  const {createApi}=await load("http","api");
  const {HyperbotClient}=await load("sdk");
  const store=new Store(":memory:",new FeatureSwitches("group-chat",true));
  const token=randomUUID();
  const role={name:"Reviewer",description:"Review notes",instructions:"Check notes",capabilities:["review"]};
  const calls=[];
  const api=createApi({store,token,memories:store,logger:false,retriever:new KeywordMemories(),compressor:new RecentTurns(),
    runtime:{
      async execute({runId,input,bot,tools}) {
        if(bot.name!=="Host"){calls.push(runId);return {protocol:1,runId,output:"confirmed"};}
        const file=input.startsWith("file");
        const name=file?"save_text_artifact":"send_bot_message";
        assert.ok(tools.some(t=>t.name===name));
        const parameters=file?{format:"text",text:"sample",...(input==="file valid" && {name:"sample.txt"})}
          :{bot_id:"new",role,message:"Review notes",project:"notes",artifact_ids:[],...(input==="peer invalid" && {unexpected:"unsupported"})};
        return {protocol:1,runId,continuation:"tool",tools:[{name,parameters,callId:"one",interruptId:"one"}]};
      },
      async resume(runId,step,[response]) {
        return {protocol:1,runId,output:response.content};
      }
    }});
  t.after(()=>api.close());
  const client=new HyperbotClient(await api.listen({host:"127.0.0.1",port:0}),token);
  const host=await client.createBot("Host","Coordinate",{enabledTools:["save_text_artifact"]});
  const chat=await client.createConversation(host.id);
  const send=(input,key=randomUUID())=>client.sendMessage(chat.id,input,key);
  const finish=id=>client.waitForRun(id,undefined,AbortSignal.timeout(6000));
  for (const kind of ["peer","file"]){
    const bad=await send(kind+" invalid");
    const result=await finish(bad.id);
    assert.equal(result.output,"Tool unavailable or arguments invalid.");
    assert.deepEqual(await client.listActions(bad.id),[]);
    assert.deepEqual(await client.listArtifacts(bad.id),[]);
    assert.equal(calls.length,0);
    assert.equal((await client.listBots()).length,1);
  }

  const peerKey=randomUUID(), fileKey=randomUUID();
  const task=await send("peer valid",peerKey);
  const completed=await finish(task.id);
  const receipt=JSON.parse(completed.output);
  assert.equal(receipt.reply,"confirmed");
  assert.deepEqual(calls,[receipt.receipt]);
  assert.equal((await send("peer valid",peerKey)).id,task.id);
  assert.deepEqual(calls,[receipt.receipt]);

  const file=await send("file valid",fileKey);
  const deadline=AbortSignal.timeout(6000);
  let approval;
  while(!approval) {
    [approval]=await client.listActions(file.id);
    if(!approval)await sleep(25,undefined,{signal:deadline});
  }
  assert.deepEqual(await client.listArtifacts(file.id),[]);
  await client.resolveAction(approval.id,{decision:"approve"});
  assert.equal((await finish(file.id)).state,"succeeded");
  assert.equal((await send("file valid",fileKey)).id,file.id);
  const files=await client.listArtifacts(file.id);
  assert.deepEqual(files.map(item=>item.name),["sample.txt"]);
  assert.deepEqual(await client.listActions(file.id),[]);
});
