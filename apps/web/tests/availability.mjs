import assert from "node:assert/strict";

const base = process.env.GENIE_WEB_URL ?? "http://127.0.0.1:3000";
const api = process.env.TWIGGY_API_URL ?? "http://127.0.0.1:4000";
const profile = {city:"Bengaluru",diet:"veg",allergens:[],budget:400};
const headers = {"Content-Type":"application/json"};
const session = await fetch(base+"/api/session",{method:"POST",headers,body:JSON.stringify(profile)});
assert.ok(session.ok);
const cookie = session.headers.get("set-cookie").split(";")[0];

async function chat(message) {
  const response = await fetch(base+"/api/chat",{
    method:"POST",headers:{...headers,cookie},body:JSON.stringify({message}),
  });
  assert.ok(response.ok);
  return (await response.text()).trim().split("\n").map(line=>JSON.parse(line));
}

for (const message of [
  "Order from Chaat Hub 11, whatever they recommend",
  "Order from Chaat Hub, whatever they recommend",
  "Please get me 2 Idli Sambar",
  "A dessert under ₹1",
]) {
  const events = await chat(message);
  assert.deepEqual(events.filter(e=>e.kind==="tool" && e.phase==="running").map(e=>e.name),["search_restaurants"]);
  assert.ok(events.some(e=>e.kind==="text" && e.text.includes("?")));
  assert.ok(!events.some(e=>["preview","receipt","error","cart"].includes(e.kind)));
}
const listed=await chat("Can you show me the another dishes?");
const firstPage=listed.find(e=>e.kind==="catalogue");
assert.ok(firstPage.results.total>8);
assert.ok(firstPage.results.dishes.every(d=>d.price<=profile.budget && d.veg_type==="veg"));
const secondPage=(await chat("Show me more dishes")).find(e=>e.kind==="catalogue");
assert.equal(secondPage.page.offset,8);
assert.ok(secondPage.results.dishes.every(d=>!firstPage.results.dishes.some(x=>x.dish_id===d.dish_id)));
const restaurants=(await chat("Can you show me all the restaurants?")).find(e=>e.kind==="catalogue");
assert.equal(restaurants.page.kind,"restaurants");
assert.ok(restaurants.results.total>8);
const menu=(await chat("Menu R001")).find(e=>e.kind==="catalogue");
assert.equal(menu.page.restaurant_id,"R001");
assert.ok(menu.results.dishes.length>0);
const quantityWithoutItem = await chat("Make it two");
assert.ok(quantityWithoutItem.some(e=>e.kind==="text" && e.text.includes("Which dish")));
assert.ok(!quantityWithoutItem.some(e=>e.kind==="preview" || e.kind==="receipt"));
const unclear = await chat("Suggest something tasty");
assert.ok(unclear.some(e=>e.kind==="text" && e.text.includes("?")));
assert.ok(!unclear.some(e=>e.kind==="tool" || e.kind==="preview"));
const state = await (await fetch(base+"/api/session",{headers:{cookie}})).json();
assert.deepEqual(state.cart.items,[]);
assert.equal(state.pending,undefined);

const issued = await fetch(api+"/api/eval/token",{method:"POST",headers,body:JSON.stringify(profile)});
const {token} = await issued.json();
async function call(name,args) {
  const response = await fetch(api+"/mcp",{
    method:"POST",headers:{...headers,authorization:"Bearer "+token,accept:"application/json, text/event-stream"},
    body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:args}}),
  });
  return (await response.json()).result;
}
const single = await call("search_restaurants",{query:"Chaat Hub 1",quantity:1});
const pair = await call("search_restaurants",{query:"Chaat Hub 1",quantity:2});
assert.equal(single.structuredContent.total,1);
assert.equal(pair.structuredContent.total,0);
const wrong = await call("add_to_cart",{dish_id:"D0005",restaurant_id:"R007"});
assert.ok(wrong.isError);
assert.deepEqual((await call("view_cart",{})).structuredContent.items,[]);
console.log("PASS: ambiguous or missing restaurants, quantity and price limits, no substitution, and unchanged carts.");
