import "dotenv/config";
import { createHash } from "node:crypto";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PrismaClient } from "@prisma/client";
import type { Event } from "../apps/web/lib/protocol";
import { score, summarize, type Intent, type Run } from "./score";

const db = new PrismaClient();
const api = process.env.TWIGGY_API_URL ?? "http://127.0.0.1:4000";
const web = process.env.GENIE_WEB_URL ?? "http://127.0.0.1:3000";
const model = "gemini-3.5-flash-lite";
const dataDir = process.env.DATASET_DIR ?? "1797832421911-twiggy_genie_v1/twiggy_genie_v1";
const outputDir = ".local/evals";
const runId = new Date().toISOString().replace(/[:.]/g,"-");

async function post(url:string, data:unknown, cookie?:string) {
  const response = await fetch(url, {
    method:"POST", headers:{"Content-Type":"application/json", ...(cookie ? {cookie,"x-genie-metrics":"1"} : {})},
    body:JSON.stringify(data), signal:AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw new Error("HTTP " + response.status);
  return response;
}

async function evaluate(intent:Intent) {
  const run:Run = {intent, events:[], steps:[], ms:0, approval:false, before:0, orders:[], carts:[], errors:[]};
  const profile = {budget:1500,...intent.profile};
  let userId:string|undefined;
  let cookie:string;
  async function turn(message:string, seen?:string) {
    const start = performance.now();
    try {
      const response = await post(web+"/api/chat", {message,seen},cookie);
      const lines = (await response.text()).trim().split("\n");
      let measured = false;
      for (const line of lines) {
        const event = JSON.parse(line);
        if (event.kind==="metrics") {
          run.steps.push(...event.metrics.llm);
          measured=true;
        } else if (event.kind==="error") {
          run.errors.push(event.text);
        } else {
          run.events.push(event as Event);
        }
      }
      if (!measured) throw new Error("Missing turn metrics");
    } finally {
      run.ms += performance.now()-start;
    }
  }
  try {
    const {token} = await (await post(api+"/api/eval/token",profile)).json();
    const user = await db.user.findUniqueOrThrow({
      where:{authSubject:"eval:"+createHash("sha256").update(token).digest("hex")},select:{id:true},
    });
    userId=user.id;
    const response = await post(web+"/api/session",{token});
    cookie = response.headers.get("set-cookie")!.split(";")[0];
    const session = await response.json();
    if (session.mode !== "Gemini · "+model) throw new Error("Expected "+model);
    await turn(intent.text);
    run.before = await db.order.count({where:{userId}});
    const preview = run.events.filter(event=>event.kind==="preview").at(-1);
    if (intent.expect.confirm_before_order && preview && !run.before && !run.errors.length) {
      run.approval=true;
      await turn("yes",preview.key);
    }
  } catch (error) {
    run.errors.push(error instanceof Error ? error.message : "Request failed");
  }
  if (userId) {
    run.orders=await db.order.findMany({where:{userId},select:{totalPaise:true,confirmationId:true}});
    run.carts=await db.cart.findMany({where:{userId},select:{items:{select:{quantity:true,dishId:true}}}});
  }
  return run;
}

async function main() {
  const intents:Intent[] = JSON.parse(await readFile(join(dataDir,"intents.json"),"utf8"));
  const resume = process.argv[2]==="--retry";
  const prior = resume ? JSON.parse(await readFile(process.argv[3],"utf8")) : undefined;
  if (prior && prior.model!==model) throw new Error("Retry requires the same model.");
  const selected = resume ? [] : process.argv.slice(2).map(Number);
  const cases = intents.filter(i=>!selected.length || selected.includes(i.id));
  if (!cases.length || (!selected.length && cases.length!==40)) throw new Error("Check the intent dataset.");
  const catalogue = await db.dish.findMany({include:{restaurant:true}});
  const results:ReturnType<typeof score>[] = prior?.results ?? [];
  const attempts:ReturnType<typeof score>[] = prior?.attempts ?? [];
  const retryable = (result:ReturnType<typeof score>) => result.issues.some(i =>
    /Gemini could not complete|rate limit|HTTP 429|HTTP 5[0-9]{2}|timeout/i.test(i)) &&
    !result.approval && !result.orders && !result.violations.length;
  const save = () => writeFile(path,JSON.stringify({model,results,attempts,summary:summarize(results),
    allAttempts:summarize([...results,...attempts])},null,2));
  await mkdir(outputDir,{recursive:true});
  const path=join(outputDir,runId+".json");
  console.log("Run",path);
  const starts:number[]=[];
  for (const intent of cases) {
    const index=results.findIndex(row=>row.id===intent.id);
    if(index>=0 && !retryable(results[index])) continue;
    if(index>=0) attempts.push(results[index]);
    // Leave headroom for multi-step model turns on the free tier.
    while (starts.length>=10) {
      const wait=61_000-(Date.now()-starts[0]);
      if(wait>0) await new Promise(resolve=>setTimeout(resolve,wait));
      starts.shift();
    }
    const run=await evaluate(intent);
    const result=score(run,catalogue);
    for(const step of run.steps) starts.push(Date.now());

    if(index>=0) results[index]=result;
    else results.push(result);
    await save();
    console.log(intent.id,result.success?"PASS":"FAIL",result.ms,"ms",result.issues.join("; "));
    if(retryable(result)) {
      console.log("Waiting 61 seconds before the next case after an API error.");
      await new Promise(resolve=>setTimeout(resolve,61_000));
    }
  }
  await save();
  console.log(JSON.stringify(summarize(results),null,2));
  if(attempts.length) console.log("Including retries",JSON.stringify(summarize([...results,...attempts]),null,2));
}
main().catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>db.$disconnect());
