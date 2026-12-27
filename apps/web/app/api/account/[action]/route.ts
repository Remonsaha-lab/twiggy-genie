import { acquire,base,current,forgetSession,release,sameOrigin,saveSession } from "../../../../lib/session";

type Context={params:Promise<{action:string}>};
const methods:Record<string,string[]>={signup:["POST"],login:["POST"],profile:["GET","PUT"],orders:["GET"],usuals:["GET"],suggestions:["GET"],logout:["POST"]};
async function handle(req:Request,ctx:Context){
  const {action}=await ctx.params;
  if (!Object.hasOwn(methods,action)||!methods[action].includes(req.method)) return new Response(null,{status:404});
  if (req.method!=="GET" && !sameOrigin(req)) return new Response(null,{status:403});
  const entering=action==="signup"||action==="login";
  const session=await current();
  if(!entering&&!session)return Response.json({error:"Please sign in."},{status:401});
  const body=req.method==="GET"||action==="logout"?undefined:await req.text();
  const updatingProfile=action==="profile"&&req.method==="PUT";
  if(updatingProfile&&!(await acquire(session!))) return Response.json({error:"Wait for the current turn."},{status:409});
  try{
    const upstream=await fetch(base+"/api/account/"+action,{
      method:req.method,cache:"no-store",headers:{"Content-Type":"application/json",
        ...(session&&!entering?{Authorization:"Bearer "+session.token}:{})},
      body,
    });
    if(action==="logout"&&(upstream.ok||upstream.status===401)){
      await forgetSession();
      return new Response(null,{status:204});
    }
    const data=await upstream.json();
    if(upstream.ok&&entering){
      await saveSession(data.token,data.city);
      return Response.json({active:true});
    }
    if(upstream.ok&&action==="profile"&&session){
      session.city=data.city;
      if(req.method==="PUT")delete session.pending;
    }
    return Response.json(data,{status:upstream.status,headers:{"Cache-Control":"no-store"}});
  }finally{
    if(updatingProfile)await release(session!);
  }
}
export { handle as GET, handle as POST, handle as PUT };
