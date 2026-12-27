import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import { PrismaClient } from "@prisma/client";
import dotenv from "dotenv";
import { fileURLToPath } from "node:url";

dotenv.config({path:fileURLToPath(new URL("../../../.env",import.meta.url))});
const db=new PrismaClient();
const executablePath=[process.env.CHROME_PATH,"C:/Program Files/Google/Chrome/Application/chrome.exe","C:/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe"].find(p=>p&&existsSync(p));
const browser=await chromium.launch({executablePath,headless:true});
const page=await browser.newPage();
page.setDefaultTimeout(60000);
async function say(message){
  await page.getByLabel("Message",{exact:true}).fill(message);
  await page.getByRole("button",{name:"Send",exact:true}).click();
}
try {
  await page.goto(process.env.GENIE_WEB_URL||"http://localhost:3000");
  await page.getByLabel("Budget").fill("3000");
  await page.getByRole("button",{name:"Start ordering"}).click();
  await page.getByRole("button",{name:"Find food",exact:true}).click();
  await page.locator(".dishes button").first().waitFor();
  await say("Add D0005");
  const yes=page.getByRole("button",{name:"Yes, confirm order"});
  await yes.waitFor();
  const session=async()=>await (await page.request.get(new URL("/api/session",page.url()).href)).json();
  const initial=await session();
  const count=()=>db.order.count({where:{confirmation:{cartId:initial.cart.cart_id}}});
  assert.equal(initial.cart.total,286);
  assert.equal(await count(),0);
  assert.ok(initial.log.some(e=>e.kind==="tool"&&e.name==="preview_order"&&e.phase==="done"));
  assert.ok(!initial.log.some(e=>e.kind==="tool"&&e.name==="place_order"));
  // A yes without the receipt for this displayed preview cannot authorize checkout.
  await page.request.post(new URL("/api/chat",page.url()).href,{data:{message:"yes"}});
  assert.equal(await count(),0);
  await page.reload();await yes.waitFor();
  await say("no");
  await page.getByText("Checkout paused.",{exact:false}).waitFor();
  assert.equal(await count(),0);
  await say("Preview cart");await yes.waitFor();
  await page.getByLabel("Contact phone (for delivery)").fill("9876543210");
  await say("yes");
  await page.getByRole("heading",{name:"Order placed"}).waitFor();
  assert.equal(await count(),1);
  assert.equal((await session()).cart.items.length,0);
  const second=await browser.newPage();
  await second.goto(page.url());await second.getByRole("button",{name:"Start ordering"}).waitFor();
  const issued=await second.request.post((process.env.TWIGGY_API_URL||"http://127.0.0.1:4000")+"/api/eval/token",{
    data:{diet:"veg",city:"Pune",allergens:[],budget:500},
  });
  const {token}=await issued.json();
  await second.getByText("Connect an existing MCP profile").click();
  await second.getByLabel("Bearer token").fill(token);
  await second.getByRole("button",{name:"Connect profile"}).click();
  await second.getByRole("heading",{name:"Your cart"}).waitFor();
  assert.equal(await second.locator("aside").getByText("Your cart is empty.").count(),1);
  await second.close();
  await say("Add D0005 x8");
  await yes.waitFor();await yes.click();
  const extra=page.getByRole("button",{name:"Yes, approve total"});
  await extra.waitFor();
  const large=await session();
  const largeCount=()=>db.order.count({where:{confirmation:{cartId:large.cart.cart_id}}});
  assert.equal(await largeCount(),0);
  await extra.click();
  await page.getByRole("heading",{name:"Order placed"}).nth(1).waitFor();
  assert.equal(await largeCount(),1);
  console.log("PASS: real browser and MCP: search trace, live cart, preview before approval, missing approval key, decline, refresh, typed yes, session isolation and separate high-value approval.");
}finally{await browser.close();await db.$disconnect();}
