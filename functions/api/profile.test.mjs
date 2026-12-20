import test from "node:test";
import assert from "node:assert/strict";
import { onRequest, cleanList, cleanFirstName, aggregateCells, PURPOSES } from "./profile.js";
function fakeKV(){const m=new Map();return{get:async(k,t)=>{const v=m.get(k);if(v===undefined)return null;return t==="json"?JSON.parse(v):v;},put:async(k,v)=>{m.set(k,v);},delete:async(k)=>{m.delete(k);},_m:m};}
async function setup(){
  const kv=fakeKV();
  await kv.put("web_session:sess1","sub-123");
  const env={RLIBOOK_KV:kv,PROFILE_HMAC_KEY:"test-key"};
  const call=(body,cookie="rlb_web=sess1")=>onRequest({env,request:new Request("https://rlibook.tech/api/profile",
    {method:body?"POST":"GET",headers:{cookie,"content-type":"application/json"},
     body:body?JSON.stringify(body):undefined})});
  return {kv,env,call};
}
test("no sign-in is 401, no sell_data purpose exists",async()=>{
  const {call}=await setup();
  assert.equal((await call(null,"")).status,401);
  assert.ok(!PURPOSES.includes("sell_data"));
  const res=await call({action:"consent",purpose:"sell_data",granted:true});
  assert.equal(res.status,400);
});
test("prefs require consent; consent then prefs saved under pseudonym",async()=>{
  const {kv,call}=await setup();
  assert.equal((await call({action:"prefs",topics:["history"]})).status,403);
  assert.equal((await call({action:"consent",purpose:"preferences",granted:true})).status,200);
  const res=await call({action:"prefs",topics:["history","history","x".repeat(60)],authors:["Ibn Khaldun"],languages:["ar"]});
  assert.equal(res.status,200);
  const data=await res.json();
  assert.deepEqual(data.profile.prefs.topics,["history","x".repeat(40)]);
  const keys=[...kv._m.keys()].filter(k=>k.startsWith("profile:"));
  assert.equal(keys.length,1);
  assert.ok(!keys[0].includes("sub-123")); // pseudonym, no raw identity
  // withdrawing consent clears preferences
  await call({action:"consent",purpose:"preferences",granted:false});
  const after=await (await call(null)).json();
  assert.deepEqual(after.profile.prefs.topics,[]);
});
test("website never stores a typed phone; email raw only with newsletter consent",async()=>{
  const {kv,call}=await setup();
  await call({action:"contact",phone:"+201012345678",email:"A@B.com"});
  const raw=[...kv._m.values()].join(" ");
  assert.ok(!raw.includes("201012345678"));
  assert.ok(!raw.includes("a@b.com"));
  await call({action:"consent",purpose:"newsletter",granted:true});
  await call({action:"contact",email:"a@b.com"});
  const view=await (await call(null)).json();
  assert.equal(view.profile.contact.email,"a@b.com");
  assert.equal(view.profile.contact.has_phone_hash,false); // typed phone ignored (2026-12-20)
  // Phone-only contact saves nothing.
  assert.equal((await call({action:"contact",phone:"+201012345678"})).status,400);
  await call({action:"consent",purpose:"newsletter",granted:false});
  const view2=await (await call(null)).json();
  assert.equal(view2.profile.contact.email,null);
});
test("export and delete cover profile + reading",async()=>{
  const {kv,call}=await setup();
  await call({action:"consent",purpose:"preferences",granted:true});
  await kv.put("reading:google:sub-123",JSON.stringify({progress:{b:{pct:10}},highlights:[]}));
  const exp=await (await call({action:"export"})).json();
  assert.equal(exp.export.reading.progress.b.pct,10);
  assert.match(exp.export.note,/No data is sold/);
  assert.equal((await call({action:"delete"})).status,200);
  assert.equal(await kv.get("reading:google:sub-123"),null);
  const after=await (await call(null)).json();
  assert.equal(after.profile,null);
});
test("export and GET include the bot-captured first name (name), cleaned",async()=>{
  const {kv,call}=await setup();
  // No name stored yet: export reports name:null, never omits the key.
  const exp0=await (await call({action:"export"})).json();
  assert.equal(exp0.export.profile,null);
  await call({action:"consent",purpose:"preferences",granted:true});
  const exp1=await (await call({action:"export"})).json();
  assert.equal(exp1.export.profile.name,null);
  // Simulate the bot's captureTelegramFirstName writing `name` on the
  // same shared record (with control chars / extra spaces to clean).
  const pkey=[...kv._m.keys()].find(k=>k.startsWith("profile:"));
  const rec=JSON.parse(kv._m.get(pkey));
  rec.name="  أحمد\u0007  علي  ";
  await kv.put(pkey,JSON.stringify(rec));
  const exp2=await (await call({action:"export"})).json();
  assert.equal(exp2.export.profile.name,"أحمد علي");
  const view=await (await call(null)).json();
  assert.equal(view.profile.name,"أحمد علي");
  // A later website write (prefs) must not drop the stored name.
  await call({action:"prefs",topics:["history"]});
  const exp3=await (await call({action:"export"})).json();
  assert.equal(exp3.export.profile.name,"أحمد علي");
  // cleanFirstName mirrors the bot: cap 64 code points, non-string -> "".
  assert.equal(cleanFirstName("x".repeat(100)).length,64);
  assert.equal(cleanFirstName(42),"");
  assert.equal(cleanFirstName(undefined),"");
});
test("cleanList caps and aggregate suppresses small cells",()=>{
  assert.equal(cleanList(Array.from({length:50},(_,i)=>"t"+i)).length,30);
  assert.deepEqual(aggregateCells({a:49,b:50,c:500}),{b:50,c:500});
});
