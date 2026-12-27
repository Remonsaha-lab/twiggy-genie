import { z } from "zod";
import { runTurn } from "../../../lib/agent";
import { acquire,current,release,sameOrigin } from "../../../lib/session";
import { connect } from "../../../lib/mcp";
import type { Event } from "../../../lib/protocol";
export const runtime="nodejs";
// A read-only catalogue request can run while the agent is waiting for the model.
export async function GET(req: Request) {
  if (!sameOrigin(req)) return new Response(null, {status:403});
  const session = await current();
  if (!session) return new Response(null, {status:401});
  const client = await connect(session.token);
  try {
    const result = await client.callTool({name:"search_restaurants", arguments:{limit:6}});
    if (result.isError || !result.structuredContent) return new Response(null, {status:502});
    const {restaurants} = result.structuredContent as {restaurants: {top_dish: unknown}[]};
    return Response.json(restaurants.map(r => r.top_dish), {headers:{"Cache-Control":"no-store"}});
  } finally {
    await client.close();
  }
}

export async function POST(req:Request) {
  if(!sameOrigin(req)) return new Response(null,{status:403});
  const s=await current();
  if(!s) return new Response("Session expired. Reload to start again.",{status:401});
  const body=z.strictObject({
    message:z.string().trim().min(1).max(2000),
    seen:z.string().uuid().optional(),
    phone:z.string().trim().max(32).optional(),
    requirePhone:z.boolean().optional(),
  }).safeParse(await req.json());
  if(!body.success) return new Response("Invalid message.",{status:400});
  if(!await acquire(s)) return new Response("Wait for the current turn.",{status:409});

  const encoder=new TextEncoder();
  let disconnected=false;
  const stream=new ReadableStream({
    async start(controller){
      function send(e:Event){
        const last=s!.log.at(-1);
        if(e.kind==="text" && last?.kind==="text") last.text+=e.text;
        else s!.log.push({...e});
        if(!disconnected) controller.enqueue(encoder.encode(JSON.stringify(e)+"\n"));
      }
      let client;
      try {
        send({kind:"user",text:body.data.message});
        client=await connect(s.token);
        const report = req.headers.get("x-genie-metrics")==="1" ? (metrics:import("../../../lib/agent").TurnMetrics) => {
          if(!disconnected) controller.enqueue(encoder.encode(JSON.stringify({kind:"metrics",metrics})+"\n"));
        } : undefined;
        await runTurn(s,client,body.data.message,body.data.seen,send,report,{
          phone:body.data.phone,requirePhone:body.data.requirePhone,
        });
      } catch(e) {send({kind:"error",text:e instanceof Error?e.message:"The request failed."});}
      finally {await release(s);await client?.close();if(!disconnected)controller.close();}
    },
    cancel(){disconnected=true;},
  });
  return new Response(stream,{headers:{"Content-Type":"application/x-ndjson; charset=utf-8","Cache-Control":"no-store","X-Accel-Buffering":"no"}});
}
