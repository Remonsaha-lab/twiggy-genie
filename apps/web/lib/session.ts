import { PrismaClient } from "@prisma/client";
import { cookies } from "next/headers";
import { randomUUID } from "node:crypto";
import type { Browse, Event, Quote } from "./protocol";

export const base = process.env.TWIGGY_API_URL ?? "http://127.0.0.1:4000";
export type Session = {
  token:string; until:number; busy:boolean; log:Event[]; city:string;
  pending?:{ quote:Quote; key:string; extra:boolean }; lastOrder?:string;
  phone?:string; awaitingPhone?:boolean;
  editQuestion?:{ prefix:string; suffix:string; cartId:string; version:number };
  browsing?:Browse;
};
const root = globalThis as typeof globalThis & { twiggySessions?:Map<string,Session> };
export type SessionDb = {
  $queryRaw<T = unknown>(query: TemplateStringsArray, ...values: unknown[]): Promise<T>;
  $executeRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<number>;
};
export type SessionCookieStore = {
  get(name: string): { value: string } | undefined;
  set(
    name: string,
    value: string,
    options?: {
      httpOnly?: boolean;
      sameSite?: true | false | "lax" | "strict" | "none";
      path?: string;
      maxAge?: number;
      secure?: boolean;
    },
  ): unknown;
  delete(name: string): unknown;
};
export type SessionStoreTestOverrides = {
  db?: SessionDb | null;
  cookies?: (() => Promise<SessionCookieStore>) | null;
};

let cachedDb: PrismaClient | undefined;
let testOverrides: SessionStoreTestOverrides | null = null;
export function setSessionStoreForTest(overrides: SessionStoreTestOverrides | null) {
  testOverrides = overrides;
}
function getDb(): SessionDb | undefined {
  if (testOverrides && "db" in testOverrides) return testOverrides.db ?? undefined;
  if (!process.env.VERCEL) return undefined;
  return (cachedDb ??= new PrismaClient());
}
function getCookies(): Promise<SessionCookieStore> {
  return testOverrides?.cookies ? testOverrides.cookies() : cookies();
}

const leases = new WeakMap<Session,{id:string;lease:string}>();
export async function acquire(s:Session) {
  const db = getDb();
  if (!db) { if(s.busy)return false; s.busy=true;return true; }
  const id=(await getCookies()).get("twiggy_genie")?.value;
  if(!id || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id))return false;
  const lease=randomUUID();
  const rows=await db.$queryRaw<{state:Session}[]>`UPDATE "WebSession" SET lease=${lease}::uuid,"leaseUntil"=now()+interval '6 minutes'
    WHERE id=${id}::uuid AND "expiresAt">now() AND (lease IS NULL OR "leaseUntil"<now()) RETURNING state`;
  if(!rows.length)return false;
  for(const key of ["pending","editQuestion","browsing","lastOrder","phone","awaitingPhone"] as const)delete s[key];
  Object.assign(s,rows[0].state);
  leases.set(s,{id,lease});
  return true;
}
export async function release(s:Session){
  s.busy=false;
  const held=leases.get(s);
  const db=getDb();
  try{
    if(db && held)await db.$executeRaw`UPDATE "WebSession" SET state=${JSON.stringify(s)}::jsonb, lease=NULL, "leaseUntil"=NULL WHERE id=${held.id}::uuid AND lease=${held.lease}::uuid`;
  }finally{
    leases.delete(s);
  }
}
const sessions = root.twiggySessions ??= new Map();
export async function current() {
  const jar = await getCookies();
  const id = jar.get("twiggy_genie")?.value;
  const db = getDb();
  if(db){
    if(!id || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id))return;
    const rows=await db.$queryRaw<{state:Session}[]>`SELECT state FROM "WebSession" WHERE id=${id}::uuid AND "expiresAt">now()`;
    return rows[0]?.state;
  }
  const session = id && sessions.get(id);
  if (session && session.until > Date.now()) return session;
  if (id) sessions.delete(id);
}
export async function saveSession(token:string, city:string) {
  for (const [id,s] of sessions) if (s.until <= Date.now()) sessions.delete(id);
  await forgetSession();
  const id = randomUUID();
  const state:Session={token,city,until:Date.now()+86_400_000,busy:false,log:[]};
  const db = getDb();
  if(db){
    await db.$executeRaw`DELETE FROM "WebSession" WHERE "expiresAt"<now()`;
    await db.$executeRaw`INSERT INTO "WebSession" (id,state,"expiresAt") VALUES (${id}::uuid,${JSON.stringify(state)}::jsonb,${new Date(state.until)})`;
  } else sessions.set(id,state);
  (await getCookies()).set("twiggy_genie",id,{ httpOnly:true,sameSite:"strict", path:"/",maxAge:86400,secure:Boolean(process.env.VERCEL)||process.env.COOKIE_SECURE==="true" });
}
export function sameOrigin(req:Request) {
  const origin=req.headers.get("origin");
  return !origin || origin===new URL(req.url).origin || new URL(origin).host===req.headers.get("host");
}

export async function forgetSession() {
  const jar=await getCookies();
  const id=jar.get("twiggy_genie")?.value;
  const db=getDb();
  if(id && db && /^[0-9a-f-]{36}$/i.test(id))await db.$executeRaw`DELETE FROM "WebSession" WHERE id::text=${id}`;
  if(id)sessions.delete(id);
  jar.delete("twiggy_genie");
}
