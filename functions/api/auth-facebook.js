// POST /api/auth-facebook { accessToken } — server-verified Facebook
// Login (public_profile only; email is not in the app's use case and
// requesting it broke the dialog — see reader/auth.js). The token from the
// Facebook JS SDK is verified with Graph API debug_token using the app
// access token (FACEBOOK_APP_ID|FACEBOOK_APP_SECRET, server env only —
// the secret never reaches the browser). Checks: is_valid, app_id is
// ours, not expired. Then /me (id,name) and a session cookie
// rlb_fb -> KV web_session_fb:<token> = facebook user id, 30 days,
// same shape as Google/Telegram so reading-sync treats all alike.
// Without FACEBOOK_APP_ID/FACEBOOK_APP_SECRET in Pages env this is an
// honest 503 — the browser token alone is never trusted.
const SESSION_TTL_SECONDS=30*24*3600;
function randomHex(n){const b=new Uint8Array(n);crypto.getRandomValues(b);return[...b].map(x=>x.toString(16).padStart(2,"0")).join("");}
function json(o,s=200,cookie){const h={"content-type":"application/json; charset=utf-8","cache-control":"no-store"};if(cookie)h["set-cookie"]=cookie;return new Response(JSON.stringify(o),{status:s,headers:h});}
export async function onRequest(context){
  const {request,env}=context;
  if(request.method!=="POST")return json({ok:false,error:"POST only"},405);
  const kv=env&&env.RLIBOOK_KV;
  const appId=((env&&env.FACEBOOK_APP_ID)||"").trim();
  const appSecret=((env&&env.FACEBOOK_APP_SECRET)||"").trim();
  if(!kv||!appId||!appSecret)return json({ok:false,error:"Facebook login is not set up yet"},503);
  let body;try{body=await request.json();}catch(e){return json({ok:false,error:"bad request"},400);}
  const accessToken=String((body&&body.accessToken)||"");
  if(!accessToken)return json({ok:false,error:"missing accessToken"},400);
  const fetchImpl=(env&&env.__fetch)||fetch;
  let dbg;
  try{
    const u="https://graph.facebook.com/debug_token?input_token="+encodeURIComponent(accessToken)
      +"&access_token="+encodeURIComponent(appId+"|"+appSecret);
    const res=await fetchImpl(u);dbg=await res.json();
    if(!res.ok)throw new Error("debug_token");
  }catch(e){return json({ok:false,error:"Facebook sign-in could not be verified"},401);}
  const d=dbg&&dbg.data;
  const now=Math.floor(Date.now()/1000);
  if(!d||d.is_valid!==true||String(d.app_id)!==appId||!d.user_id
     ||(Number(d.expires_at||0)>0&&Number(d.expires_at)<=now))
    return json({ok:false,error:"Facebook sign-in could not be verified"},401);
  let me={};
  try{
    const res=await fetchImpl("https://graph.facebook.com/me?fields=id,name&access_token="+encodeURIComponent(accessToken));
    me=await res.json();if(!res.ok)me={};
  }catch(e){me={};}
  const fbId=String(d.user_id);
  const session=randomHex(32);
  try{await kv.put("web_session_fb:"+session,fbId,{expirationTtl:SESSION_TTL_SECONDS});}
  catch(e){return json({ok:false,error:"could not start your session"},503);}
  return json({ok:true,user:{provider:"facebook",id:"facebook:"+fbId,
    name:String(me.name||"Facebook user"),email:String(me.email||""),verified:true}},200,
    `rlb_fb=${session}; Path=/; Max-Age=${SESSION_TTL_SECONDS}; HttpOnly; Secure; SameSite=Lax`);
}
