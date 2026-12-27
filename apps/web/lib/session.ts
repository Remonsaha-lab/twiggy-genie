import { cookies } from "next/headers";
import { randomUUID } from "node:crypto";
import type { Browse, Event, Quote } from "./protocol";

export const base = process.env.TWIGGY_API_URL ?? "http://127.0.0.1:4000";
export type Session = {
  token:string; until:number; busy:boolean; log:Event[]; city:string;
  pending?:{ quote:Quote; key:string; extra:boolean }; lastOrder?:string;
  editQuestion?:{ prefix:string; suffix:string; cartId:string; version:number };
  browsing?:Browse;
};
const root = globalThis as typeof globalThis & { twiggySessions?:Map<string,Session> };
const sessions = root.twiggySessions ??= new Map();
export async function current() {
  const jar = await cookies();
  const id = jar.get("twiggy_genie")?.value;
  const session = id && sessions.get(id);
  if (session && session.until > Date.now()) return session;
  if (id) sessions.delete(id);
}
export async function saveSession(token:string, city:string) {
  for (const [id,s] of sessions) if (s.until <= Date.now()) sessions.delete(id);
  await forgetSession();
  const id = randomUUID();
  sessions.set(id,{token, city, until:Date.now()+86_400_000, busy:false, log:[]});
  (await cookies()).set("twiggy_genie",id,{ httpOnly:true,sameSite:"strict", path:"/",maxAge:86400,secure:process.env.COOKIE_SECURE==="true" });
}
export function sameOrigin(req:Request) {
  const origin=req.headers.get("origin");
  return !origin || origin===new URL(req.url).origin || new URL(origin).host===req.headers.get("host");
}

export async function forgetSession() {
  const jar=await cookies();
  const id=jar.get("twiggy_genie")?.value;
  if(id)sessions.delete(id);
  jar.delete("twiggy_genie");
}
