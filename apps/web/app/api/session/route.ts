import { z } from "zod";
import { base,current,saveSession,sameOrigin,forgetSession } from "../../../lib/session";
import { connect } from "../../../lib/mcp";
const profile=z.object({
 city:z.enum(["Bengaluru","Mumbai","Delhi","Hyderabad","Chennai","Pune"]),
 diet:z.enum(["veg","jain","eggetarian","nonveg"]), budget:z.number().positive(),
 allergens:z.array(z.string().min(1).max(64)).max(32),
});
export async function POST(req:Request) {
  if (!sameOrigin(req)) return new Response(null,{status:403});
  const body=await req.json();
  const existing=z.strictObject({token:z.string().regex(/^[A-Za-z0-9_-]{43}$/)}).safeParse(body);
  if(existing.success) {
    try {
      const client=await connect(existing.data.token);
      await client.close();
    } catch {return Response.json({error:"Could not authenticate that MCP token."},{status:401});}
    await saveSession(existing.data.token,"Connected profile");
    return GET();
  }
  const parsed=profile.safeParse(body);
  if(!parsed.success) return Response.json({error:"Check your profile fields."},{status:400});
  const response=await fetch(base+"/api/eval/token",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(parsed.data)});
  if(!response.ok) return Response.json({error:"Could not create your profile."},{status:502});
  await saveSession((await response.json()).token,parsed.data.city);
  return GET();
}
export async function GET() {
  const s=await current();
  if(!s) return Response.json({active:false});
  const profile=await fetch(base+"/api/account/profile",{headers:{Authorization:"Bearer "+s.token},cache:"no-store"});
  if(profile.status===401){await forgetSession();return Response.json({active:false});}
  if(!profile.ok)return Response.json({error:"Could not load profile."},{status:502});
  const {city,diet,allergens,budget}=await profile.json();
  s.city=city;
  const client=await connect(s.token);
  try {
    const cart=await client.callTool({name:"view_cart",arguments:{}});
    if(cart.isError) throw new Error("Cart unavailable");
    return Response.json({active:true,cart:cart.structuredContent,city:s.city,preferences:{diet,allergens,budget},log:s.log,
      pending:s.pending?.key,voiceEnabled:Boolean(process.env.SARVAM_API_KEY?.trim()),
      mode:process.env.GOOGLE_GENERATIVE_AI_API_KEY?"Gemini · "+(process.env.GENIE_MODEL || "gemini-flash-lite-latest"):"Local"});
  } finally {await client.close();}
}
