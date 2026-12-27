import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { PrismaClient } from "@prisma/client";
import dotenv from "dotenv";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

dotenv.config({path:fileURLToPath(new URL("../../../.env",import.meta.url))});
const db=new PrismaClient();
const executablePath=[process.env.CHROME_PATH,"C:/Program Files/Google/Chrome/Application/chrome.exe","C:/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe"].find(p=>p&&existsSync(p));
const browser=await chromium.launch({executablePath});
try {
  const page=await browser.newPage();
  const base=process.env.GENIE_WEB_URL||"http://127.0.0.1:3000";
  await page.goto(base);
  await page.getByLabel("Budget").fill("1500");
  await page.getByRole("button",{name:"Start ordering"}).click();
  await page.getByText(/Gemini .*mode/).waitFor(); console.log(await page.locator("header small").innerText());
  const state=async()=>(await page.request.get(base+"/api/session")).json();
  async function say(text){
    const start=performance.now();
    const wait=page.waitForResponse(r=>r.url()===base+"/api/chat",{timeout:120000});
    await page.getByLabel("Message",{exact:true}).fill(text);
    await page.getByRole("button",{name:"Send",exact:true}).click();
    const response=await wait;await response.finished();
    const events=(await response.text()).trim().split("\n").map(row=>JSON.parse(row));
    const errors=events.filter(e=>e.kind==="error");
    assert.equal(errors.length,0,errors.map(e=>e.text).join(" "));
    console.log("Turn seconds:", ((performance.now()-start)/1000).toFixed(2), "Tools:",events.filter(e=>e.kind==="tool"&&e.phase==="done").map(e=>e.name).join(", "));
    return state();
  }
  const a=await say("Please find a vegetarian dish at Chaat Hub 1 in Bengaluru under 400 rupees per serving. Pick one and add one serving to my cart.");
  assert.ok(a.pending,"Expected preview after initial Gemini turn");
  await page.getByRole("button",{name:"Yes, confirm order"}).waitFor();
  const count=()=>db.order.count({where:{confirmation:{cartId:a.cart.cart_id}}});
  assert.equal(a.cart.items.length,1); assert.equal(a.cart.items[0].quantity,1);assert.equal(await count(),0);
  const b=await say("Make it two servings of that same dish in total, please.");
  assert.ok(b.pending && b.pending!==a.pending);
  assert.equal(b.cart.items.length,1);assert.equal(b.cart.items[0].dish_id,a.cart.items[0].dish_id);
  assert.equal(b.cart.items[0].quantity,2);assert.equal(b.cart.total,2*a.cart.total);assert.equal(await count(),0);
  console.log("Revised preview:",b.cart.items[0].name,b.cart.total,"INR; zero orders");
  await say("yes");await page.getByRole("heading",{name:"Order placed"}).waitFor();
  assert.equal(await count(),1);
  const order=await db.order.findFirstOrThrow({where:{confirmation:{cartId:a.cart.cart_id}},include:{items:true}});
  assert.equal(order.totalPaise,Math.round(b.cart.total*100));assert.equal(order.items[0].quantity,2);
  console.log("PASS: one order after explicit yes.",order.id);
} finally { await browser.close();await db.$disconnect(); }
