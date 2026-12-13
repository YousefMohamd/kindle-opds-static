import test from "node:test";
import assert from "node:assert/strict";
import { onRequest as googleAuth } from "./auth-google.js";
import { verifyTelegramPayload } from "./auth-telegram.js";
import { mergeItems, verifyTurnstile } from "./reading-sync.js";
function fakeKV(){const m=new Map();return{get:async(k,t)=>{const v=m.get(k);if(v===undefined)return null;return t==="json"?JSON.parse(v):v;},put:async(k,v)=>{m.set(k,v);},delete:async(k)=>{m.delete(k);},_m:m};}
test("google: verified token sets session, wrong aud rejected",async()=>{
  const kv=fakeKV();
  const env={RLIBOOK_KV:kv,GOOGLE_CLIENT_ID:"cid",
    __fetch:async()=>({ok:true,json:async()=>({aud:"cid",sub:"123",email:"a@b.c",name:"A",exp:Math.floor(Date.now()/1000)+600})})};
  const req=new Request("https://rlibook.tech/api/auth-google",{method:"POST",body:JSON.stringify({credential:"x"})});
  const res=await googleAuth({request:req,env});
  assert.equal(res.status,200);assert.match(res.headers.get("set-cookie"),/rlb_web=/);
  env.__fetch=async()=>({ok:true,json:async()=>({aud:"other",sub:"123",exp:Math.floor(Date.now()/1000)+600})});
  const res2=await googleAuth({request:new Request("https://rlibook.tech/api/auth-google",{method:"POST",body:JSON.stringify({credential:"x"})}),env});
  assert.equal(res2.status,401);
});
test("telegram HMAC verify",async()=>{
  const token="123:test";
  const payload={id:42,first_name:"Y",auth_date:Math.floor(Date.now()/1000)};
  const check=Object.keys(payload).sort().map(k=>k+"="+payload[k]).join("\n");
  const secret=new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(token)));
  const key=await crypto.subtle.importKey("raw",secret,{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  const sig=await crypto.subtle.sign("HMAC",key,new TextEncoder().encode(check));
  payload.hash=[...new Uint8Array(sig)].map(x=>x.toString(16).padStart(2,"0")).join("");
  assert.equal(await verifyTelegramPayload(payload,token),true);
  payload.id=43;assert.equal(await verifyTelegramPayload(payload,token),false);
});
test("merge + turnstile skip when unset",async()=>{
  const m=mergeItems(null,[{type:"progress",at:2,payload:{book:"b",pct:50}},{type:"highlight",payload:{book:"b",cfi:"c1",text:"t"}}]);
  assert.equal(m.progress.b.pct,50);assert.equal(m.highlights.length,1);
  assert.deepEqual(await verifyTurnstile({},"",""),{ok:true,skipped:true});
});
