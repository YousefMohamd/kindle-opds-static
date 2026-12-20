// /api/profile — consent-based user data + reading preferences foundation.
// Design rules (owner-approved, Aider-reviewed 2026-12-14):
// - Explicit consent per separate purpose; there is NO sell_data purpose
//   and unknown purposes are rejected — its absence is the prevention.
// - Minimum data: preferences are topics/authors/languages the user
//   types or picks; no raw search text, no IP, no event tracking is
//   wired here, and nothing is collected before consent.
// - No manual phone field on the website (owner decision
//   2026-12-20): an unverified typed number is never accepted or
//   stored here. Phone registration is bot-only (Telegram
//   request_contact proves ownership; the bot stores only an HMAC
//   hash on this same record, shown as has_phone_hash). Email is
//   stored raw only under newsletter consent (needed to send);
//   otherwise only its HMAC hash.
// - Records live under a pseudonym: HMAC(server key,
//   "rlibook-profile-v1:"+identity). Identity comes only from the
//   session cookie; any user id in the body is ignored.
// - Export and delete from day one. Delete removes the profile record
//   and the reading-sync record for the same identity.
// - Display name (2026-12-18, owner-approved): the bot captures the
//   Telegram FIRST name only on this same record under `name` (for
//   the owner-only monitor name+ID table). It is not a consent
//   purpose, is shown back only to the user themself (publicView,
//   so GET and export include it), and delete removes it with the
//   record. Mirrors bot src/profile-prefs.ts publicView exactly.
// Storage: KV profile:<pseudonym> (one record per user; a dedicated
// D1 is the documented next step when volume justifies it).
function json(o,s=200){return new Response(JSON.stringify(o),{status:s,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store"}});}
function parseCookies(h){const o={};for(const p of String(h||"").split(";")){const i=p.indexOf("=");if(i>0)o[p.slice(0,i).trim()]=decodeURIComponent(p.slice(i+1).trim());}return o;}
export const PURPOSES=["preferences","analytics","newsletter"];
async function hmacHex(key,msg){
  const k=await crypto.subtle.importKey("raw",new TextEncoder().encode(key),
    {name:"HMAC",hash:"SHA-256"},false,["sign"]);
  const sig=await crypto.subtle.sign("HMAC",k,new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)].map(x=>x.toString(16).padStart(2,"0")).join("");
}
function serverKey(env){
  return ((env&&env.PROFILE_HMAC_KEY)||(env&&env.PROXY_SIGNING_KEY)||"").trim();
}
async function identity(env,request){
  const kv=env&&env.RLIBOOK_KV;if(!kv)return null;
  const c=parseCookies(request.headers.get("cookie"));
  if(c.rlb_web){const sub=await kv.get("web_session:"+c.rlb_web).catch(()=>null);if(sub)return "google:"+sub;}
  if(c.rlb_tg){const id=await kv.get("web_session_tg:"+c.rlb_tg).catch(()=>null);if(id)return "telegram:"+id;}
  if(c.rlb_fb){const id=await kv.get("web_session_fb:"+c.rlb_fb).catch(()=>null);if(id)return "facebook:"+id;}
  return null;
}
export function cleanList(v){
  if(!Array.isArray(v))return [];
  const out=[];
  for(const x of v){
    const s=String(x||"").trim().slice(0,40);
    if(s&&!out.includes(s))out.push(s);
    if(out.length>=30)break;
  }
  return out;
}
// Aggregate helper for any future analytics: cells smaller than the
// minimum are suppressed, never reported. Not wired to any tracking
// endpoint — analytics consent alone collects nothing by itself.
export function aggregateCells(counts,min=50){
  const out={};
  for(const [k,n] of Object.entries(counts||{}))
    if(Number(n)>=min)out[k]=Number(n);
  return out;
}
function blankProfile(){
  return {consent:{},prefs:{topics:[],authors:[],languages:[]},
    contact:{},created_at:new Date().toISOString()};
}
// Same cleaning as the bot's cleanFirstName (profile-prefs.ts):
// control characters stripped, whitespace collapsed, capped at 64
// code points. Returns "" for anything empty/non-string.
export function cleanFirstName(v){
  if(typeof v!=="string")return "";
  const s=v.replace(/[\u0000-\u001f\u007f]/g," ").replace(/\s+/g," ").trim();
  return [...s].slice(0,64).join("").trim();
}
function publicView(p){
  return {name:cleanFirstName(p.name)||null,
    consent:p.consent||{},prefs:p.prefs||{topics:[],authors:[],languages:[]},
    contact:{email:(p.contact&&p.contact.email)||null,
      has_email_hash:!!(p.contact&&p.contact.email_hash),
      has_phone_hash:!!(p.contact&&p.contact.phone_hash)},
    created_at:p.created_at||null,updated_at:p.updated_at||null};
}
export async function onRequest(context){
  const {request,env}=context;
  const kv=env&&env.RLIBOOK_KV;
  if(!kv)return json({ok:false,error:"profile unavailable"},503);
  const key=serverKey(env);
  if(!key)return json({ok:false,error:"profile not set up yet"},503);
  const who=await identity(env,request);
  if(!who)return json({ok:false,error:"sign in first"},401);
  const pseudo=(await hmacHex(key,"rlibook-profile-v1:"+who)).slice(0,32);
  const pkey="profile:"+pseudo;
  const load=async()=>(await kv.get(pkey,"json").catch(()=>null))||blankProfile();
  if(request.method==="GET"){
    const p=await kv.get(pkey,"json").catch(()=>null);
    return json({ok:true,profile:p?publicView(p):null,purposes:PURPOSES});
  }
  if(request.method!=="POST")return json({ok:false,error:"POST or GET"},405);
  let body;try{body=await request.json();}catch(e){return json({ok:false,error:"bad request"},400);}
  const action=body&&body.action;
  if(action==="export"){
    const p=await kv.get(pkey,"json").catch(()=>null);
    const reading=await kv.get("reading:"+who,"json").catch(()=>null);
    return json({ok:true,export:{profile:p?publicView(p):null,
      reading:reading||{progress:{},highlights:[]},
      note:"Phone is stored only as a secure hash and cannot be shown. No data is sold, ever."}});
  }
  if(action==="delete"){
    await kv.delete(pkey).catch(()=>{});
    await kv.delete("reading:"+who).catch(()=>{});
    return json({ok:true,deleted:true});
  }
  const p=await load();
  if(action==="consent"){
    const purpose=String(body.purpose||"");
    if(!PURPOSES.includes(purpose))
      return json({ok:false,error:"unknown purpose"},400);
    p.consent[purpose]={granted:!!body.granted,at:new Date().toISOString()};
    if(purpose==="newsletter"&&!body.granted&&p.contact)
      delete p.contact.email; // raw email exists only to send the newsletter
    if(purpose==="preferences"&&!body.granted)
      p.prefs={topics:[],authors:[],languages:[]};
  }else if(action==="prefs"){
    if(!(p.consent.preferences&&p.consent.preferences.granted))
      return json({ok:false,error:"preferences consent required first"},403);
    p.prefs={topics:cleanList(body.topics),authors:cleanList(body.authors),
      languages:cleanList(body.languages)};
  }else if(action==="contact"){
    const email=String(body.email||"").trim().toLowerCase();
    // body.phone is deliberately ignored: no unverified phone write
    // path on the website (2026-12-20). Bot registration untouched.
    if(email){
      if(!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))
        return json({ok:false,error:"invalid email"},400);
      p.contact.email_hash=await hmacHex(key,"rlibook-email-v1:"+email);
      if(p.consent.newsletter&&p.consent.newsletter.granted)p.contact.email=email;
      else delete p.contact.email;
    }
    if(!email)return json({ok:false,error:"nothing to save"},400);
  }else{
    return json({ok:false,error:"unknown action"},400);
  }
  p.updated_at=new Date().toISOString();
  try{await kv.put(pkey,JSON.stringify(p));}
  catch(e){return json({ok:false,error:"could not save"},503);}
  return json({ok:true,profile:publicView(p)});
}
