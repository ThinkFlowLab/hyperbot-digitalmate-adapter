#!/usr/bin/env node
// Local adapter startup and resume against a loopback readiness fixture.
import {spawn} from "node:child_process";
import {once} from "node:events";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import WebSocket from "ws";
import {mobileRpc} from "./mobile-rpc.mjs";

const iterations = Number(process.env.BENCH_ITERATIONS ?? 10);
if (!Number.isSafeInteger(iterations) || iterations < 1) throw Error("Invalid BENCH_ITERATIONS");
const pause = process.platform === "linux";
const samples = {spawn:[], firstFrame:[], resume:[]};
async function listen(server) {
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  return server.address().port;
}

async function sync(port, resume) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/digitalmate/ws`, {
    perMessageDeflate:false,handshakeTimeout:5000,
  });
  try {
    await once(ws,"open");
    const start = performance.now();
    await mobileRpc(ws,"session.open",{device_capabilities:[]});
    let cursor = resume;
    for (let i=0;i<100;i++) {
      const page = await mobileRpc(ws,"state.sync",{limit:100,cursor});
      if (!page.cursor || !Array.isArray(page.changes) || typeof page.has_more !== "boolean")
        throw Error("Incomplete sync response");
      if (resume && page.mode !== "delta") throw Error("Lost cursor after resume");
      if (!page.has_more) return {cursor:page.cursor,elapsed:performance.now()-start};
      if (cursor === page.cursor) throw Error("Sync cursor did not advance");
      cursor = page.cursor;
    }
    throw Error("Exceeded sync page budget");
  } finally { ws.terminate(); }
}

async function measure(hbPort) {
  const reserve = http.createServer();
  const port = await listen(reserve);
  await new Promise(resolve=>reserve.close(resolve));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(),"dm-bench-"));
  const start = performance.now();
  const child = spawn(process.execPath,[path.resolve("dist/src/index.js")],{
    env:{HOST:"127.0.0.1",PORT:String(port),DIGITALMATE_WORKSPACE:workspace,
      API_BASE:"http://127.0.0.1:4000/v1",API_KEY:"local-fixture",
      HYPERBOT_API_URL:`http://127.0.0.1:${hbPort}`},
    stdio:"ignore",
  });
  const exit = once(child,"exit");
  try {
    for (;;) {
      if (performance.now()-start>15000 || child.exitCode!==null || child.signalCode)
        throw Error("Adapter did not become ready");
      const res = await fetch(`http://127.0.0.1:${port}/health/ready`,{signal:AbortSignal.timeout(1000)}).catch(()=>null);
      await res?.body?.cancel();
      if (res?.ok) break;
      await delay(15);
    }
    const first = await sync(port);
    samples.spawn.push(performance.now()-start);
    samples.firstFrame.push(first.elapsed);
    if (pause) {
      child.kill("SIGSTOP");
      const deadline = performance.now()+3000;
      while (!fs.readFileSync(`/proc/${child.pid}/status`,"utf8").includes("State:\tT")) {
        if (performance.now()>deadline) throw Error("Pause not observed");
        await delay(10);
      }
      const resumed = performance.now();
      child.kill("SIGCONT");
      await sync(port,first.cursor);
      samples.resume.push(performance.now()-resumed);
    }
  } finally {
    if (pause) child.kill("SIGCONT");
    child.kill("SIGTERM");
    const timer=setTimeout(()=>child.kill("SIGKILL"),5000);
    const [code]=await exit;
    clearTimeout(timer);
    fs.rmSync(workspace,{recursive:true,force:true});
    if (code!==0) throw Error("Adapter did not drain normally");
  }
}

function stats(values) {
  if (!values.length) return null;
  const sorted=[...values].sort((a,b)=>a-b);
  const p=q=>Number(sorted[Math.ceil(sorted.length*q)-1].toFixed(1));
  return {min:p(1/sorted.length),p50:p(.5),p95:p(.95),max:p(1)};
}
const mock = http.createServer((req,res)=>res.writeHead(req.url==="/health/ready"?200:404).end("{}"));
const hbPort=await listen(mock);
try {
  for (let i=0;i<iterations;i++) await measure(hbPort);
} finally {
  mock.closeAllConnections();
  mock.close();
}
const report={iterations,fixture:"loopback readiness",processSpawnToFirstStateSyncMs:stats(samples.spawn),
  firstWsFrameToFirstStateSyncMs:stats(samples.firstFrame),localResumeToDeltaSyncMs:stats(samples.resume),
  targetP50Ms:6000,pass:stats(samples.firstFrame).p50<=6000};
console.log(JSON.stringify(report,null,2));
if (!report.pass) process.exitCode=1;
