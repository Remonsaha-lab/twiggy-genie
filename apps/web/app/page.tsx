"use client";
import { useEffect,useRef,useState } from "react";
import type {FormEvent} from "react";
import {money,type Cart,type Dish,type Event} from "../lib/protocol";
import {AccountEntry,AccountSettings} from "./account";
import {LiveOrderCard} from "./tracking";
import {useVoice,type VoiceLang} from "./voice";
import "./style.css";

const toolLabels: Record<string,string> = {
  search_restaurants:"Searching restaurants", get_menu:"Checking menu", browse_catalog:"Browsing food",
  add_to_cart:"Updating cart", edit_cart:"Editing cart", view_cart:"Checking cart", preview_order:"Building preview",
  place_order:"Placing order", track_order:"Tracking order", cancel_order:"Cancelling order",
};

const dietLabels = {veg:"Vegetarian", nonveg:"Non-vegetarian", eggetarian:"Eggetarian", jain:"Jain"};
type SavedPreferences = {diet:keyof typeof dietLabels; allergens:string[]; budget:number};
type UsualsSummary = {
  total_orders:number;
  top_restaurant:{restaurant_id:string; name:string; cuisine:string; order_count:number}|null;
  top_dishes:(Dish & {restaurant_name:string; order_count:number})[];
};
type ContextSuggestions = {
  headline:string;
  reason:string;
  dishes:(Dish & {restaurant_name:string; eta_minutes:number; cuisine:string})[];
};

export default function Home(){
  const [active,setActive]=useState(false),[busy,setBusy]=useState(true),[mode,setMode]=useState(""),[city,setCity]=useState("Bengaluru");
  const [log,setLog]=useState<Event[]>([]),[cart,setCart]=useState<Cart|null>(null),[key,setKey]=useState<string>(),[message,setMessage]=useState(""),[error,setError]=useState("");
  const [preferences,setPreferences]=useState<SavedPreferences>();
  const [browsing,setBrowsing]=useState(false);
  const [suggestions,setSuggestions]=useState<Dish[]>();
  const [voiceEnabled,setVoiceEnabled]=useState(false);
  const [usuals,setUsuals]=useState<UsualsSummary>();
  const [contextPicks,setContextPicks]=useState<ContextSuggestions>();
  const [phone,setPhone]=useState("");
  const phoneRef=useRef("");
  const keyRef=useRef<string|undefined>(undefined);
  const busyRef=useRef(true);
  useEffect(()=>{keyRef.current=key;},[key]);
  useEffect(()=>{busyRef.current=busy;},[busy]);
  useEffect(()=>{phoneRef.current=phone;},[phone]);
  async function browse(){
    setBrowsing(true);
    try {
      const response=await fetch("/api/chat",{cache:"no-store"});
      if(!response.ok)throw Error("Could not load eligible dishes.");
      setSuggestions(await response.json());
    }catch(e){setError((e as Error).message);}
    finally{setBrowsing(false);}
  }
  function loadUsuals(){
    void fetch("/api/account/usuals",{cache:"no-store"})
      .then(r=>r.ok?r.json():undefined)
      .then(data=>{if(data)setUsuals(data);})
      .catch(()=>{});
  }
  function loadContext(){
    void fetch("/api/account/suggestions",{cache:"no-store"})
      .then(r=>r.ok?r.json():undefined)
      .then(data=>{if(data)setContextPicks(data);})
      .catch(()=>{});
  }
  useEffect(()=>{if(active){loadUsuals();loadContext();}},[active]);
  const end=useRef<HTMLDivElement>(null);
  async function hydrate(r:Response){
    if(!r.ok)throw Error((await r.json().catch(()=>({}))).error || "Could not connect to Genie. Check that the commerce API is running.");
    const data=await r.json();setActive(data.active);setPreferences(data.preferences);
    if(data.active){setCart(data.cart);setKey(data.pending);setLog(data.log);setMode(data.mode);setCity(data.city);setVoiceEnabled(Boolean(data.voiceEnabled));}
  }
  useEffect(()=>{fetch("/api/session",{cache:"no-store"}).then(hydrate).catch(e=>setError(e.message)).finally(()=>setBusy(false));},[]);
  useEffect(()=>{if(log.length)end.current?.scrollIntoView({block:"nearest"});},[log]);
  async function start(e:FormEvent<HTMLFormElement>){
    e.preventDefault();const f=new FormData(e.currentTarget);setBusy(true);setError("");
    try{await hydrate(await fetch("/api/session",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(f.has("token")?{token:String(f.get("token")).trim()}:{
      city:f.get("city"),diet:f.get("diet"),budget:Number(f.get("budget")),allergens:String(f.get("allergens")).split(",").map(x=>x.trim()).filter(Boolean),
    })}));}catch(e){setError((e as Error).message);}finally{setBusy(false);}
  }
  function accept(e:Event){
    if(e.kind==="cart")setCart(e.cart);
    if(e.kind==="clear")setKey(undefined);
    if(e.kind==="preview"){setKey(e.key);if(e.phone)setPhone(e.phone);}
    if(e.kind==="receipt"&&e.phone)setPhone(e.phone);
    if(e.kind==="receipt")loadUsuals();
    setLog(prev=>{
      const last=prev.at(-1);
      if(last?.kind==="text" && e.kind==="text")return [...prev.slice(0,-1),{kind:"text",text:last.text+e.text}];
      return [...prev,e];
    });
  }
  async function chat(text:string):Promise<string>{
    if(!text.trim()||busyRef.current)return "";
    setBusy(true);busyRef.current=true;setError("");setMessage("");setSuggestions(undefined);
    let spoken="";
    try{
      const res=await fetch("/api/chat",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({message:text.trim(),seen:keyRef.current,phone:phoneRef.current.trim()||undefined,requirePhone:true})});
      if(!res.ok||!res.body)throw Error(await res.text());
      const reader=res.body.pipeThrough(new TextDecoderStream()).getReader();let buffer="";
      while(true){const {value,done}=await reader.read();if(done)break;buffer+=value;
        const parts=buffer.split("\n");buffer=parts.pop()??"";
        for(const part of parts)if(part){
          const ev=JSON.parse(part) as Event;
          accept(ev);
          if(ev.kind==="text")spoken+=ev.text;
          else if(ev.kind==="preview")spoken+=` Total ${ev.quote.total} rupees, about ${ev.quote.eta_minutes} minutes.`;
          else if(ev.kind==="receipt")spoken+=` Order placed for ${ev.total} rupees.`;
          else if(ev.kind==="error")spoken+=` ${ev.text}`;
        }}
    }catch(e){setError((e as Error).message);}finally{setBusy(false);busyRef.current=false;}
    return spoken.trim();
  }
  const voice=useVoice({enabled:voiceEnabled,onTranscript:chat,onError:setError});
  const toggleMicRef=useRef(voice.toggleMic);
  useEffect(()=>{toggleMicRef.current=voice.toggleMic;},[voice.toggleMic]);
  useEffect(()=>{
    if(!active)return;
    const onKey=(e:KeyboardEvent)=>{
      if((e.ctrlKey||e.metaKey)&&!e.altKey&&!e.shiftKey&&e.key.toLowerCase()==="m"){
        e.preventDefault();
        toggleMicRef.current();
      }
    };
    window.addEventListener("keydown",onKey);
    return ()=>window.removeEventListener("keydown",onKey);
  },[active]);
  const voiceLabel=voice.state==="listening"?"Listening… speak now":voice.state==="transcribing"?"Transcribing…":voice.state==="speaking"?"Speaking…":"";
  return <main><header><span className="mark" aria-hidden="true">tg</span><strong>Twiggy Genie</strong>{active&&<small>{city} · {mode} mode</small>}</header>
    {!active?<section className="setup"><div className="signin"><span className="plate" aria-hidden="true"/><AccountEntry/></div><div className="guest"><details open><summary>Start a guest session</summary><p>Choose a delivery city and the limits Genie should use for your order.</p>
      <form method="post" onSubmit={start}><label>City<select name="city">{["Bengaluru","Mumbai","Delhi","Hyderabad","Chennai","Pune"].map(x=><option key={x}>{x}</option>)}</select></label>
      <label>Diet<select name="diet"><option value="veg">Vegetarian</option><option value="jain">Jain</option><option value="eggetarian">Eggetarian</option><option value="nonveg">Non-vegetarian</option></select></label>
      <label>Budget (₹)<input name="budget" type="number" defaultValue="500" min="1" max="21474836" required/></label>
      <label>Allergens<input name="allergens" placeholder="e.g. peanut, dairy"/></label>
      <button disabled={busy}>Start ordering</button></form>
      </details><details><summary>Connect an existing MCP profile</summary><form method="post" onSubmit={start}><label>Bearer token<input name="token" type="password" autoComplete="off" required/></label><button disabled={busy}>Connect profile</button></form></details></div></section>:
      <div className="layout"><section className="chat"><h1>Order with Genie</h1>
      {preferences&&<ul className="preferences" aria-label="Saved food preferences">
        <li className="diet"><b>Diet</b> {dietLabels[preferences.diet]}</li>
        <li className="allergens"><b>Allergens</b> {preferences.allergens.length
          ? preferences.allergens.map(name=>name.replaceAll("_"," ")).join(", ") : "None listed"}</li>
        <li className="budget"><b>Budget</b> {money(preferences.budget)}</li>
      </ul>}
      <div className="messages" aria-label="Conversation">
      {!log.length&&<div className="welcome"><span className="plate" aria-hidden="true"/>
        <p>{mode==="Local"?"Browse eligible dishes or enter a dish ID to start.":"What would you like to eat?"}</p>
        {usuals && usuals.top_dishes.length>0 && <div className="usuals-box">
          <small>{usuals.top_restaurant?`Your usual from ${usuals.top_restaurant.name}?`:"Order your usual again?"}</small>
          <div className="dishes">{usuals.top_dishes.map(d=><button disabled={busy} key={d.dish_id} onClick={()=>chat("Add "+d.dish_id)}>{d.name} · {money(d.price)} <b>＋</b></button>)}</div>
        </div>}
        {contextPicks && contextPicks.dishes.length>0 && <div className="context-box">
          <small className="context-head">{contextPicks.headline}</small>
          <small>{contextPicks.reason}</small>
          <div className="dishes">{contextPicks.dishes.map(d=><button disabled={busy} key={d.dish_id} onClick={()=>chat("Add "+d.dish_id)}>{d.name} · {money(d.price)} · {d.eta_minutes}m <b>＋</b></button>)}</div>
        </div>}
      </div>}
      {log.map((e,i)=>{
        if(e.kind==="tool")return e.phase==="running"?<div className="trace" key={i}>↗ {toolLabels[e.name] ?? e.name}… <code>{e.name}</code></div>:<div className="trace" key={i}>{e.phase==="done"?"✓":"×"} <code>{e.name}</code> · {e.phase}</div>;
        if(e.kind==="cart"||e.kind==="clear")return null;
        if(e.kind==="catalogue"){
          const {results,page}=e;
          const end=page.offset+results.restaurants.length+results.dishes.length;
          return <section key={i} className="catalogue" aria-label={page.kind}>
            <small>{page.offset+1}–{end} of {results.total} {page.kind}</small>
            {results.restaurants.map(r=><button key={r.restaurant_id} disabled={busy||!r.matching_dish_count} onClick={()=>chat("Menu "+r.restaurant_id)}>
              <span>{r.name}<small>{r.cuisine} · ★ {r.rating}</small></span>
              <b>{r.matching_dish_count ? r.matching_dish_count+" dishes →" : "No matches"}</b>
            </button>)}
            {results.dishes.map(d=><button key={d.dish_id} disabled={busy} onClick={()=>chat("Add "+d.dish_id)}>
              <span>{d.name}<small>{d.restaurant_name} · {d.eta_minutes} min</small></span>
              <b>{money(d.price)} ＋</b>
            </button>)}
            {i===log.length-1&&<div className="actions">
              {page.offset>0&&<button disabled={busy} onClick={()=>chat("Previous page")}>Previous page</button>}
              {end<results.total&&<button disabled={busy} onClick={()=>chat("More "+page.kind)}>More {page.kind}</button>}
            </div>}
          </section>;
        }
        if(e.kind==="dishes")return <div className="dishes" key={i}>{e.dishes.map(d=><button disabled={busy} key={d.dish_id} onClick={()=>chat("Add "+d.dish_id)}>{d.name} · {money(d.price)} <b>＋</b></button>)}</div>;
        if(e.kind==="receipt")return <article key={i}><h3>Order placed</h3><p>{money(e.total)} · <code>{e.id}</code>{e.phone&&<small>Contact: {e.phone}</small>}</p><LiveOrderCard orderId={e.id}/></article>;
        if(e.kind==="preview")return <article key={i}><h3>{e.extra?"Confirm high-value order":"Order preview"}</h3>{e.quote.items.map(x=><div className="row" key={x.dish_id}><span>{x.quantity} × {x.name}</span><span>{money(x.line_total)}</span></div>)}<div className="row"><b>Total {money(e.quote.total)}</b><span>~{e.quote.eta_minutes} min</span></div>
          {key===e.key&&<label className="phone-field">Contact phone (for delivery)<input type="tel" inputMode="tel" placeholder="10-digit mobile e.g. 9876543210" value={phone} onChange={ev=>setPhone(ev.target.value)}/></label>}
          <small>Expires {new Date(e.quote.expires_at).toLocaleTimeString()}</small>{key===e.key&&<button disabled={busy} onClick={()=>chat("yes")}>{e.extra?"Yes, approve total":"Yes, confirm order"}</button>}</article>;
        return <p className={e.kind} key={i}>{e.text}{e.kind==="text"&&voiceEnabled&&<button type="button" className="speak" aria-label="Read aloud" disabled={voice.state==="speaking"} onClick={()=>void voice.speak(e.text)}>🔊</button>}</p>;
      })}<div ref={end}/></div>
      {(busy || voiceLabel) && <small role="status">{voiceLabel || "Working on your request…"}</small>}
      <div className="toolbar">
        <div className="actions">{["Find food",...(usuals&&usuals.top_dishes.length?["My usual"]:[]),"Show cart","Preview cart",...(log.some(e=>e.kind==="receipt")?["Track order"]:[])].map(x=><button disabled={x==="Find food" ? browsing : busy} key={x} onClick={()=>x==="Find food" && busy ? browse() : chat(x)}>{x}</button>)}</div>
        <div className="voice-bar" aria-label="Voice ordering controls">
          <select aria-label="Voice language" value={voice.lang} onChange={e=>voice.setLang(e.target.value as VoiceLang)} disabled={!voiceEnabled||voice.state!=="idle"}>
            <option value="hinglish">Hinglish</option>
            <option value="hindi">Hindi</option>
            <option value="english">English</option>
          </select>
          <button type="button" className={voice.handsFree?"voice-on":"voice-off"} disabled={!voiceEnabled} onClick={voice.toggleHandsFree}
            title={voiceEnabled?"Auto-listen and speak Genie replies":"Add SARVAM_API_KEY to Vercel web env vars and redeploy"}>
            {voice.handsFree?"Voice: On":"Voice: Off"}
          </button>
          {voice.state!=="idle"&&<button type="button" className="voice-stop" onClick={voice.stopAll}>Stop</button>}
        </div>
      </div>
      {!voiceEnabled&&<small className="voice-hint">Voice disabled — add <code>SARVAM_API_KEY</code> to this web app&apos;s environment variables and redeploy.</small>}
      {suggestions && <div className="suggestions">
        <small>search_restaurants · Profile matches</small>
        <div className="dishes">{suggestions.length ? suggestions.map(d=>
          <button key={d.dish_id} disabled={busy} onClick={()=>chat("Add "+d.dish_id)}>
            {d.name} · {money(d.price)}
          </button>) : <p>No eligible dishes found.</p>}</div>
      </div>}
      <form className="composer" onSubmit={e=>{e.preventDefault();chat(message);}}><input aria-label="Message" placeholder={voiceEnabled?"Speak (Ctrl+M) or message Genie…":"Message Genie…"} value={message} onChange={e=>setMessage(e.target.value)}/><button type="button" className={voice.state==="listening"?"mic active":"mic"} aria-label={voice.state==="listening"?"Stop listening (Ctrl+M)":"Speak to Genie (Ctrl+M)"} title={voiceEnabled?"Speak in Hinglish, Hindi or English (Ctrl+M)":"Add SARVAM_API_KEY to enable voice ordering"} disabled={!voiceEnabled||(busy&&voice.state==="idle")} onClick={voice.toggleMic}>{voice.state==="listening"?"■":"🎤"}</button><button disabled={busy||!message.trim()}>Send</button></form>
      </section><aside><h2>Your cart</h2>{cart?.items.length?cart.items.map(x=><div className="row" key={x.dish_id}><span>{x.quantity} × {x.name}</span><b>{money(x.line_total)}</b></div>):<p>Your cart is empty.</p>}
      <div className="row total"><b>Total</b><b>{money(cart?.total??0)}</b></div><AccountSettings disabled={busy}/></aside></div>}
      {error&&<p role="alert" className="error">{error}</p>}</main>;
}
