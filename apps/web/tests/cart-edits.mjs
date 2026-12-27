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
const base=process.env.GENIE_WEB_URL??"http://127.0.0.1:3000";
const yes=page.getByRole("button",{name:"Yes, confirm order"});
async function say(message){
  await page.getByLabel("Message",{exact:true}).fill(message);
  await page.getByRole("button",{name:"Send",exact:true}).click();
  await page.getByRole("status").waitFor({state:"hidden"});
  return (await page.request.get(base+"/api/session")).json();
}
try {
  await page.goto(base);
  await page.getByLabel("Budget").fill("1000");
  await page.getByLabel("Allergens",{exact:true}).fill("peanut");
  await page.getByRole("button",{name:"Start ordering"}).click();
  await page.getByLabel("Message",{exact:true}).waitFor();
  await say("Add D0005 x2");
  let state=await say("Add D0008");
  const cartId=state.cart.cart_id;
  const count=()=>db.order.count({where:{confirmation:{cartId}}});
  const preview=()=>state.log.find(e=>e.kind==="preview"&&e.key===state.pending);
  async function edit(message,items){
    const old=preview();
    state=await say(message);
    const next=preview();
    assert.ok(next && next.key!==old.key);
    assert.notEqual(next.quote.confirmation_id,old.quote.confirmation_id);
    assert.equal(next.quote.version,old.quote.version+1);
    if(items)assert.deepEqual(next.quote.items.map(x=>[x.dish_id,x.quantity]),items);
    assert.equal(next.quote.total,state.cart.total);
    await yes.waitFor();
    assert.equal(await yes.count(),1);
    const stale=await page.request.post(base+"/api/chat",{data:{message:"yes",seen:old.key}});
    assert.match(await stale.text(),/fresh preview/);
    assert.equal(await count(),0);
  }
  await edit("Reduce Idli Sambar to one",[["D0005",1],["D0008",1]]);
  await edit("Remove D0008",[["D0005",1]]);
  await edit("Swap the Idli Sambar for something less spicy");
  assert.equal(state.cart.items.length,1);
  const milder=state.cart.items[0];
  const original=await db.dish.findUniqueOrThrow({where:{id:"D0005"}});
  const replacement=await db.dish.findUniqueOrThrow({where:{id:milder.dish_id}});
  assert.equal(milder.quantity,1);
  assert.equal(replacement.restaurantId,original.restaurantId);
  assert.ok(replacement.spiceLevel<original.spiceLevel);
  await edit("Replace "+milder.dish_id+" with D0005",[["D0005",1]]);
  await page.getByLabel("Contact phone (for delivery)").fill("9876543210");
  await say("yes");
  await page.getByRole("heading",{name:"Order placed"}).waitFor();
  assert.equal(await count(),1);
  assert.equal((await db.order.findFirstOrThrow({where:{confirmation:{cartId}},include:{items:true}})).items[0].dishId,"D0005");
  await say("Add D0005");
  await say("Add D0008");
  const question=await say("Remove it");
  assert.match(question.log.at(-1).text,/Which dish/);
  assert.equal(question.cart.items.length,2);
  const clarified=await say("D0008");
  assert.equal(clarified.cart.items.length,1);
  assert.ok(clarified.pending);
  const empty=await say("Remove it");
  assert.equal(empty.cart.total,0);
  assert.equal(empty.pending,undefined);
  assert.equal(await yes.count(),0);
  console.log("PASS: four fresh previews, stale approvals blocked, one order after yes, clarification and empty cart.");
} finally {
  await browser.close();
  await db.$disconnect();
}
