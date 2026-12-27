"use client";
import {useEffect,useState,type FormEvent} from "react";
import {money} from "../lib/protocol";

type Profile={city:string,diet:string,address:string|null,allergens:string[],budget:number};
type Order={id:string,status:string,total:number};
function Preferences({profile}:{profile?:Profile}){
  return <>
    <label>City<select name="city" defaultValue={profile?.city}>{["Bengaluru","Mumbai","Delhi","Hyderabad","Chennai","Pune"].map(city=><option key={city}>{city}</option>)}</select></label>
    <label>Delivery address<input name="address" autoComplete="street-address" defaultValue={profile?.address??""} maxLength={300} required/></label>
    <label>Diet<select name="diet" defaultValue={profile?.diet??"veg"}>{["veg","jain","eggetarian","nonveg"].map(diet=><option key={diet}>{diet}</option>)}</select></label>
    <label>Allergens (comma-separated)<input name="allergens" defaultValue={profile?.allergens.join(", ")}/></label>
    <label>Default budget (₹)<input name="budget" type="number" min="0" max="21474836" step="0.01" defaultValue={profile?.budget??500} required/></label>
  </>;
}
function preferences(data:FormData){
  return {city:data.get("city"),address:data.get("address"),diet:data.get("diet"),budget:Number(data.get("budget")),
    allergens:String(data.get("allergens")).split(",").map(x=>x.trim()).filter(Boolean)};
}
async function request(action:string,method="GET",body?:unknown){
  const response=await fetch("/api/account/"+action,{method,cache:"no-store",headers:{"Content-Type":"application/json"},
    body:body===undefined?undefined:JSON.stringify(body)});
  const result=response.status===204?null:await response.json();
  if(!response.ok)throw Error(result?.error??"Could not complete the request.");
  return result;
}
export function AccountEntry(){
  const [signup,setSignup]=useState(false),[error,setError]=useState(""),[busy,setBusy]=useState(false);
  const [ready,setReady]=useState(false);
  useEffect(()=>setReady(true),[]);
  async function submit(e:FormEvent<HTMLFormElement>){
    e.preventDefault();
    const data=new FormData(e.currentTarget);
    setBusy(true);setError("");
    try{
      await request(signup?"signup":"login","POST",{email:data.get("email"),password:data.get("password"),
        ...(signup?{profile:preferences(data)}:{})});
      window.location.reload();
    }catch(e){setError((e as Error).message);setBusy(false);}
  }
  return <><h1>{signup?"Create your Genie account":"Log in to Genie"}</h1>
    <form method="post" onSubmit={submit}><label>Email<input name="email" type="email" autoComplete="email" required/></label>
      <label>Password<input name="password" type="password" autoComplete={signup?"new-password":"current-password"} minLength={signup?12:1} maxLength={256} required/></label>
      {signup&&<><small>Use at least 12 characters for your password.</small><Preferences/></>}
      <button disabled={!ready||busy}>{signup?"Create account":"Log in"}</button></form>
    <button disabled={busy} onClick={()=>{setSignup(!signup);setError("");}}>{signup?"Use an existing account":"Sign up"}</button>
    {error&&<p role="alert">{error}</p>}</>;
}
export function AccountSettings({disabled}:{disabled:boolean}){
  const [profile,setProfile]=useState<Profile>(),[orders,setOrders]=useState<Order[]>([]),[error,setError]=useState(""),[busy,setBusy]=useState(false);
  async function perform(work:()=>Promise<void>){
    setError("");setBusy(true);
    try{await work();}catch(e){setError((e as Error).message);}finally{setBusy(false);}
  }
  function toggle(){
    if(profile){setProfile(undefined);return;}
    void perform(async()=>{
      const [p,o]=await Promise.all([request("profile"),request("orders")]);
      setProfile(p);setOrders(o);
    });
  }
  function save(e:FormEvent<HTMLFormElement>){
    e.preventDefault();
    const data=new FormData(e.currentTarget);
    void perform(async()=>{
      await request("profile","PUT",{...preferences(data),clearConflictingCart:data.has("clear")});
      window.location.reload();
    });
  }
  return <section><button disabled={busy||disabled} onClick={toggle}>{profile?"Close profile":"Profile & orders"}</button>
    <button disabled={busy||disabled} onClick={()=>perform(async()=>{await request("logout","POST");window.location.reload();})}>Log out</button>
    {profile&&<><h2>Delivery profile</h2><form method="post" onSubmit={save}><Preferences profile={profile}/>
      <label><input type="checkbox" name="clear"/> Clear conflicting cart if these preferences exclude its contents</label>
      <button disabled={busy||disabled}>Save profile</button></form>
      <h2>Your orders</h2>{orders.length?orders.map(o=><p key={o.id}><code>{o.id}</code> · {o.status} · {money(o.total)}</p>):<p>No orders yet.</p>}</>}
    {error&&<p role="alert">{error}</p>}</section>;
}
