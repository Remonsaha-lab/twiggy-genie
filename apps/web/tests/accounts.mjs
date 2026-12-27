import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";

const web=process.env.GENIE_WEB_URL??"http://127.0.0.1:3000";
const api=process.env.TWIGGY_API_URL??"http://127.0.0.1:4000";
const executablePath=[process.env.CHROME_PATH,"C:/Program Files/Google/Chrome/Application/chrome.exe","C:/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe"].find(p=>p&&existsSync(p));
const browser=await chromium.launch({headless:true,executablePath});
const makeUser=()=>({email:randomUUID()+"@example.test",password:randomUUID()});
const alice=makeUser(),bob=makeUser();
const profile={city:"Bengaluru",address:"12 Market Road",allergens:[],diet:"veg",budget:1000};
async function account(action,method,body,token){
  return fetch(api+"/api/account/"+action,{method,headers:{"Content-Type":"application/json",...(token?{authorization:"Bearer "+token}:{})},
    body:body===undefined?undefined:JSON.stringify(body)});
}
async function tool(token,name,args={}){
  const response=await fetch(api+"/mcp",{method:"POST",headers:{"Content-Type":"application/json",accept:"application/json, text/event-stream",authorization:"Bearer "+token},
    body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:args}})});
  assert.equal(response.status,200);
  return (await response.json()).result;
}
async function success(token,name,args){
  const result=await tool(token,name,args);
  assert.ok(!result.isError,JSON.stringify(result.content));
  return result.structuredContent;
}
try{
  const page=await browser.newPage();
  const credentialInUrl=[];
  page.on("request",req=>{
    if(new URL(req.url()).searchParams.has("password"))credentialInUrl.push(true);
  });
  await page.goto(web);
  await page.getByRole("button",{name:"Sign up",exact:true}).click();
  await page.getByLabel("Email",{exact:true}).fill(alice.email);
  await page.getByLabel("Password",{exact:true}).fill(alice.password);
  await page.getByLabel("Delivery address").fill(profile.address);
  await page.getByRole("button",{name:"Create account",exact:true}).click();
  const settings=page.getByRole("button",{name:"Profile & orders"});
  const chips=page.getByRole("list",{name:"Saved food preferences"}).getByRole("listitem");
  await chips.first().waitFor();
  assert.deepEqual(await chips.allTextContents(),["Diet Vegetarian","Allergens None listed","Budget ₹500"]);
  await settings.click();
  await page.getByLabel("Delivery address").fill("21 Lake Road");
  await page.getByRole("combobox",{name:/^Diet/}).selectOption("nonveg");
  await page.getByLabel("Allergens (comma-separated)").fill("hazelnut, sesame seed");
  await page.getByLabel("Default budget").fill("750.25");
  await page.getByRole("button",{name:"Save profile"}).click();
  await settings.waitFor();
  assert.deepEqual(await chips.allTextContents(),["Diet Non-vegetarian","Allergens hazelnut, sesame seed","Budget ₹750.25"]);
  assert.equal((await (await page.request.get(web+"/api/account/profile")).json()).address,"21 Lake Road");
  assert.equal((await account("profile","GET")).status,401);
  assert.equal((await account("login","POST",{...alice,password:randomUUID()})).status,401);
  assert.equal((await account("signup","POST",{...alice,email:alice.email.toUpperCase(),profile})).status,409);
  const aLogin=await account("login","POST",{...alice,email:alice.email.toUpperCase()});
  assert.equal(aLogin.status,200);
  const a=(await aLogin.json()).token;
  const bSignup=await account("signup","POST",{...bob,profile});
  assert.equal(bSignup.status,201);
  const b=(await bSignup.json()).token;
  await success(a,"add_to_cart",{dish_id:"D0005"});
  assert.deepEqual((await success(b,"view_cart")).items,[]);
  await success(b,"add_to_cart",{dish_id:"D0005",quantity:2});
  assert.equal((await success(a,"view_cart")).items[0].quantity,1);
  const preview=await success(a,"preview_order");
  assert.ok((await tool(b,"place_order",{confirmation_id:preview.confirmation_id})).isError);
  assert.equal((await account("profile","PUT",{...profile,budget:1},a)).status,409);
  const changed=await account("profile","PUT",{...profile,address:"22 Lake Road"},a);
  assert.equal(changed.status,200);
  assert.ok((await tool(a,"place_order",{confirmation_id:preview.confirmation_id})).isError);
  assert.equal((await (await account("profile","GET",undefined,b)).json()).address,profile.address);
  const quote=await success(a,"preview_order");
  const {order_id}=await success(a,"place_order",{confirmation_id:quote.confirmation_id});
  for(const name of ["track_order","cancel_order"])assert.ok((await tool(b,name,{order_id})).isError);
  assert.equal((await success(a,"track_order",{order_id})).order_id,order_id);
  assert.equal((await success(b,"view_cart")).items[0].quantity,2);
  assert.deepEqual(await (await account("orders","GET",undefined,b)).json(),[]);
  assert.equal((await account("profile","PUT",{...profile,budget:1,clearConflictingCart:true},b)).status,200);
  assert.deepEqual((await success(b,"view_cart")).items,[]);
  assert.deepEqual((await (await page.request.get(web+"/api/account/orders")).json()).map(o=>o.id),[order_id]);
  await page.getByRole("button",{name:"Log out"}).click();
  await page.getByRole("heading",{name:"Log in to Genie"}).waitFor();
  assert.equal((await page.request.get(web+"/api/account/orders")).status(),401);
  await page.getByLabel("Email",{exact:true}).fill(alice.email);
  await page.getByLabel("Password",{exact:true}).fill(alice.password);
  await page.getByRole("button",{name:"Log in",exact:true}).click();
  await settings.click();
  await page.getByText(order_id,{exact:true}).waitFor();
  assert.equal(await page.getByLabel("Delivery address").inputValue(),"22 Lake Road");
  assert.equal((await account("logout","POST",undefined,a)).status,204);
  assert.equal((await account("orders","GET",undefined,a)).status,401);
  assert.deepEqual(credentialInUrl,[]);
  console.log("PASS: signup, login, profile persistence, logout, independent carts, preview ownership, revision invalidation, and order history/tracking/cancellation isolation.");
}finally{await browser.close();}
