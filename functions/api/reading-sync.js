// /api/reading-sync — progress/highlights sync for signed-in readers.
// Identity comes ONLY from the session cookie (rlb_web = Google sub,
// rlb_tg = Telegram id); any user id in the body is ignored. Storage:
// KV reading:<identity> (batched queue flushes from the reader; a
// dedicated D1 is the documented next step — KV write quota is the
// known ceiling, so writes are one per flush, never per highlight).
// Turnstile: enforced only when TURNSTILE_SECRET_KEY is set in Pages
// env; until the widget exists in the Cloudflare dashboard the code
// is ready and the check is skipped, never faked.
function json(o,s=200){return new Response(JSON.stringify(o),{status:s,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store"}});}
function parseCookies(h){const o={};for(const p of String(h||"").split(";")){const i=p.indexOf("=");if(i>0)o[p.slice(0,i).trim()]=decodeURIComponent(p.slice(i+1).trim());}return o;}
export async function verifyTurnstile(env,token,ip){
  const secret=((env&&env.TURNSTILE_SECRET_KEY)||"").trim();
  if(!secret)return {ok:true,skipped:true};
  if(!token)return {ok:false};
  const fetchImpl=(env&&env.__fetch)||fetch;
  try{
    const res=await fetchImpl("https://challenges.cloudflare.com/turnstile/v0/siteverify",{
      method:"POST",headers:{"content-type":"application/x-www-form-urlencoded"},
      body:new URLSearchParams({secret,response:token,remoteip:ip||""}).toString()});
    const data=await res.json();
    return {ok:!!(data&&data.success)};
  }catch(e){return {ok:false};}
}
async function identity(env,request){
  const kv=env&&env.RLIBOOK_KV;if(!kv)return null;
  const c=parseCookies(request.headers.get("cookie"));
  if(c.rlb_web){const sub=await kv.get("web_session:"+c.rlb_web).catch(()=>null);if(sub)return "google:"+sub;}
  if(c.rlb_tg){const id=await kv.get("web_session_tg:"+c.rlb_tg).catch(()=>null);if(id)return "telegram:"+id;}
  if(c.rlb_fb){const id=await kv.get("web_session_fb:"+c.rlb_fb).catch(()=>null);if(id)return "facebook:"+id;}
  return null;
}
export function mergeItems(prev,items){
  const out=Object.assign({progress:{},highlights:[]},prev||{});
  out.progress=Object.assign({},out.progress);
  const seen=new Set(out.highlights.map(h=>JSON.stringify([h.book,h.cfi_range||h.cfi,h.text])));
  for(const it of Array.isArray(items)?items:[]){
    if(!it||!it.payload)continue;
    if(it.type==="progress"&&it.payload.book){
      const cur=out.progress[it.payload.book];
      if(!cur||Number(it.at||0)>=Number(cur.at||0))
        out.progress[it.payload.book]=Object.assign({},it.payload,{at:it.at||Date.now()});
    }else if(it.type==="highlight"){
      const k=JSON.stringify([it.payload.book,it.payload.cfi_range||it.payload.cfi,it.payload.text]);
      if(!seen.has(k)){seen.add(k);out.highlights.push(it.payload);}
    }
  }
  out.updated_at=new Date().toISOString();
  return out;
}
export async function onRequest(context){
  const {request,env}=context;
  const kv=env&&env.RLIBOOK_KV;
  if(!kv)return json({ok:false,error:"sync unavailable"},503);
  const who=await identity(env,request);
  if(!who)return json({ok:false,error:"sign in first"},401);
  const key="reading:"+who;
  if(request.method==="GET"){
    const data=await kv.get(key,"json").catch(()=>null);
    return json({ok:true,data:data||{progress:{},highlights:[]}});
  }
  if(request.method!=="POST")return json({ok:false,error:"POST or GET"},405);
  let body;try{body=await request.json();}catch(e){return json({ok:false,error:"bad request"},400);}
  const ts=await verifyTurnstile(env,body&&body.turnstile_token,
    request.headers.get("cf-connecting-ip")||"");
  if(!ts.ok)return json({ok:false,error:"bot check failed — try again"},403);
  const prev=await kv.get(key,"json").catch(()=>null);
  const merged=mergeItems(prev,body&&body.items);
  try{await kv.put(key,JSON.stringify(merged));}
  catch(e){return json({ok:false,error:"could not save — kept on your device"},503);}
  return json({ok:true,saved:(body.items||[]).length});
}
