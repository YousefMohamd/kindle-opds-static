// POST /api/auth-telegram — server-verified Telegram Login Widget.
// HMAC-SHA256 per Telegram docs: secret = SHA256(bot token), check
// string = sorted "key=value" lines excluding hash. Requires the
// TELEGRAM_BOT_TOKEN secret in Pages env; without it this returns an
// honest 503 (the widget alone is never trusted). Session cookie
// rlb_tg -> KV web_session_tg:<token> = tg id, 30 days.
const SESSION_TTL_SECONDS=30*24*3600;
function randomHex(n){const b=new Uint8Array(n);crypto.getRandomValues(b);return[...b].map(x=>x.toString(16).padStart(2,"0")).join("");}
function json(o,s=200,cookie){const h={"content-type":"application/json; charset=utf-8","cache-control":"no-store"};if(cookie)h["set-cookie"]=cookie;return new Response(JSON.stringify(o),{status:s,headers:h});}
async function hmacHex(secretBytes,msg){
  const key=await crypto.subtle.importKey("raw",secretBytes,{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  const sig=await crypto.subtle.sign("HMAC",key,new TextEncoder().encode(msg));
  return[...new Uint8Array(sig)].map(x=>x.toString(16).padStart(2,"0")).join("");
}
export async function verifyTelegramPayload(payload,botToken){
  if(!payload||!payload.hash||!payload.id)return false;
  const age=Math.floor(Date.now()/1000)-Number(payload.auth_date||0);
  if(!(age>=-60&&age<=86400))return false;
  const check=Object.keys(payload).filter(k=>k!=="hash").sort()
    .map(k=>k+"="+payload[k]).join("\n");
  const secret=new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(botToken)));
  return (await hmacHex(secret,check))===String(payload.hash).toLowerCase();
}
export async function onRequest(context){
  const {request,env}=context;
  if(request.method!=="POST")return json({ok:false,error:"POST only"},405);
  const kv=env&&env.RLIBOOK_KV;
  const token=((env&&env.TELEGRAM_BOT_TOKEN)||"").trim();
  if(!kv||!token)return json({ok:false,error:"Telegram server verification is not set up yet"},503);
  let body;try{body=await request.json();}catch(e){return json({ok:false,error:"bad request"},400);}
  const payload=(body&&body.user)||body;
  if(!(await verifyTelegramPayload(payload,token)))
    return json({ok:false,error:"Telegram sign-in could not be verified"},401);
  const session=randomHex(32);
  try{await kv.put("web_session_tg:"+session,String(payload.id),{expirationTtl:SESSION_TTL_SECONDS});}
  catch(e){return json({ok:false,error:"could not start your session"},503);}
  const name=[payload.first_name,payload.last_name].filter(Boolean).join(" ")||"Telegram user";
  return json({ok:true,user:{provider:"telegram",id:"telegram:"+payload.id,name,
    username:String(payload.username||""),verified:true}},200,
    `rlb_tg=${session}; Path=/; Max-Age=${SESSION_TTL_SECONDS}; HttpOnly; Secure; SameSite=Lax`);
}
