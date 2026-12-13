// POST /api/auth-google { credential } — server-verified Google sign-in
// for the reader, using the SAME OAuth client as Drive linking
// (GOOGLE_CLIENT_ID). The ID token is verified with Google's tokeninfo
// endpoint (signature, audience, expiry); the client secret never
// leaves the server and is not needed for this check. On success a
// session cookie (rlb_web, same as /api/google-auth) is set, so the
// reader login and the Drive link share one identity: signing in here
// and then linking Drive (or the reverse) is the same account.
// Env: RLIBOOK_KV, GOOGLE_CLIENT_ID.
const SESSION_TTL_SECONDS = 30 * 24 * 3600;
function randomHex(bytes){const b=new Uint8Array(bytes);crypto.getRandomValues(b);return[...b].map(x=>x.toString(16).padStart(2,"0")).join("");}
function json(o,s=200,cookie){const h={"content-type":"application/json; charset=utf-8","cache-control":"no-store"};if(cookie)h["set-cookie"]=cookie;return new Response(JSON.stringify(o),{status:s,headers:h});}
export async function onRequest(context){
  const {request,env}=context;
  if(request.method!=="POST")return json({ok:false,error:"POST only"},405);
  const kv=env&&env.RLIBOOK_KV;
  const clientId=((env&&env.GOOGLE_CLIENT_ID)||"").trim();
  if(!kv||!clientId)return json({ok:false,error:"Google login is not set up yet"},503);
  let body;try{body=await request.json();}catch(e){return json({ok:false,error:"bad request"},400);}
  const credential=String((body&&body.credential)||"");
  if(!credential)return json({ok:false,error:"missing credential"},400);
  const fetchImpl=(env&&env.__fetch)||fetch;
  let info;
  try{
    const res=await fetchImpl("https://oauth2.googleapis.com/tokeninfo?id_token="+encodeURIComponent(credential));
    info=await res.json();
    if(!res.ok)throw new Error("tokeninfo");
  }catch(e){return json({ok:false,error:"Google sign-in could not be verified"},401);}
  const now=Math.floor(Date.now()/1000);
  if(!info||info.aud!==clientId||!info.sub||Number(info.exp||0)<=now)
    return json({ok:false,error:"Google sign-in could not be verified"},401);
  const sub=String(info.sub);
  // Merge into web_user:<sub> without clobbering the Drive refresh token.
  try{
    const prev=await kv.get("web_user:"+sub,"json").catch(()=>null);
    await kv.put("web_user:"+sub,JSON.stringify(Object.assign({},prev||{},{
      email:String(info.email||(prev&&prev.email)||""),
      name:String(info.name||(prev&&prev.name)||""),
      reader_login_at:new Date().toISOString(),
    })));
  }catch(e){/* session below is what matters */}
  const session=randomHex(32);
  try{await kv.put("web_session:"+session,sub,{expirationTtl:SESSION_TTL_SECONDS});}
  catch(e){return json({ok:false,error:"could not start your session"},503);}
  return json({ok:true,user:{provider:"google",id:"google:"+sub,
    name:String(info.name||info.email||"Google user"),email:String(info.email||""),
    drive_linked:undefined}},200,
    `rlb_web=${session}; Path=/; Max-Age=${SESSION_TTL_SECONDS}; HttpOnly; Secure; SameSite=Lax`);
}
