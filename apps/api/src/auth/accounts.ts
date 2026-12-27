import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { Router } from "express";
import type { Profile } from "@prisma/client";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { db } from "../db.js";
import { authenticate, evalProfile, normalizeAllergens, tokenDigest } from "./eval.js";
import { cartInclude, CartRejection, lockProfile, validateCartLines } from "../commerce/cart.js";
import { getUsuals, listOrders } from "../commerce/orders.js";
import { getContextSuggestions } from "../commerce/suggestions.js";

const credentials = z.strictObject({
  email: z.string().trim().email().max(254).toLowerCase(),
  password: z.string().min(12).max(256),
});
const preferences = evalProfile.extend({
  city: z.enum(["Bengaluru","Mumbai","Delhi","Hyderabad","Chennai","Pune"]),
  address: z.string().trim().min(1).max(300),
});
const signup = credentials.extend({profile:preferences});
const update = preferences.extend({clearConflictingCart:z.boolean().default(false)});
function fields(p:z.infer<typeof preferences>) {
  return {city:p.city, address:p.address, diet:p.diet, allergens:normalizeAllergens(p.allergens),
    defaultBudgetPaise:Math.round(p.budget*100)};
}
function publicProfile(p:Profile) {
  return {city:p.city,address:p.address,diet:p.diet,allergens:p.allergens,budget:(p.defaultBudgetPaise ?? 0)/100};
}
function derive(password:string,salt:string) {
  return new Promise<Buffer>((resolve,reject)=>scrypt(password,salt,64,{N:131072,r:8,p:1,maxmem:160*1024*1024},
    (error,key)=>error?reject(error):resolve(key)));
}
function ticket() {
  const token=randomBytes(32).toString("base64url");
  return {token,data:{digest:tokenDigest(token),expiresAt:new Date(Date.now()+86400000)}};
}

export const accounts=Router();
accounts.use((_req,res,next)=>{res.set("Cache-Control","no-store");next();});
accounts.post("/signup",async(req,res)=>{
  const parsed=signup.safeParse(req.body);
  if(!parsed.success){res.status(400).json({error:"Check your email, password (12–256 characters), and delivery profile."});return;}
  const {email,password,profile}=parsed.data;
  const salt=randomBytes(16).toString("hex");
  const hash=await derive(password,salt);
  const session=ticket();
  try {
    await db.user.create({data:{authSubject:"email:"+email,passwordHash:salt+":"+hash.toString("hex"),
      profile:{create:fields(profile)},sessions:{create:session.data}}});
  } catch(error) {
    if(error instanceof Prisma.PrismaClientKnownRequestError && error.code==="P2002"){
      res.status(409).json({error:"An account with this email already exists."});return;
    }
    throw error;
  }
  res.status(201).json({token:session.token,city:profile.city});
});
accounts.post("/login",async(req,res)=>{
  const parsed=credentials.safeParse(req.body);
  if(!parsed.success){res.status(401).json({error:"Invalid email or password."});return;}
  const user=await db.user.findUnique({where:{authSubject:"email:"+parsed.data.email},include:{profile:true}});
  const [salt,expected]=user?.passwordHash?.split(":") ?? ["0".repeat(32),"0".repeat(128)];
  const hash=await derive(parsed.data.password,salt);
  if(!timingSafeEqual(hash,Buffer.from(expected,"hex")) || !user?.profile){
    res.status(401).json({error:"Invalid email or password."});return;
  }
  const session=ticket();
  await db.$transaction([db.accountSession.deleteMany({where:{userId:user.id,expiresAt:{lte:new Date()}}}),
    db.accountSession.create({data:{...session.data,userId:user.id}})]);
  res.json({token:session.token,city:user.profile.city});
});
accounts.use(async(req,res,next)=>{
  const profile=await authenticate(req.get("Authorization"));
  if(!profile){res.status(401).json({error:"Please sign in."});return;}
  res.locals.profile=profile;
  next();
});
accounts.get("/profile",(_req,res)=>{res.json(publicProfile(res.locals.profile));});
accounts.put("/profile",async(req,res)=>{
  const parsed=update.safeParse(req.body);
  if(!parsed.success){res.status(400).json({error:"Check your delivery profile."});return;}
  const userId:string=res.locals.profile.userId;
  try {
    const saved=await db.$transaction(async tx=>{
      await lockProfile(tx,userId);
      const profile=await tx.profile.update({where:{userId},data:{...fields(parsed.data),lat:null,lng:null}});
      const cart=await tx.cart.findFirst({where:{userId,status:"ACTIVE"},include:cartInclude});
      if(cart){
        try { validateCartLines(profile,cart.constraints,cart.items); }
        catch(error){
          if(!(error instanceof CartRejection) || !parsed.data.clearConflictingCart)throw error;
          await tx.cartItem.deleteMany({where:{cartId:cart.id}});
          await tx.cart.update({where:{id:cart.id},data:{constraints:{}}});
        }
        await tx.cart.update({where:{id:cart.id},data:{version:{increment:1}}});
      }
      return profile;
    });
    res.json(publicProfile(saved));
  }catch(error){
    if(error instanceof CartRejection){res.status(409).json({error:error.message+" Select Clear conflicting cart to save these changes."});return;}
    throw error;
  }
});
accounts.get("/orders",async(_req,res)=>{
  res.json(await listOrders(res.locals.profile.userId));
});
accounts.get("/usuals",async(_req,res)=>{
  res.json(await getUsuals(res.locals.profile.userId));
});
accounts.get("/suggestions",async(_req,res)=>{
  res.json(await getContextSuggestions(res.locals.profile));
});
accounts.post("/logout",async(req,res)=>{
  const token=req.get("Authorization")!.slice(7);
  await db.accountSession.deleteMany({where:{digest:tokenDigest(token),userId:res.locals.profile.userId}});
  res.status(204).end();
});
