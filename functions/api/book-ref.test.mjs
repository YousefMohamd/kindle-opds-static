import { encodeBookRef, decodeBookRef, resolveBookRef, legacyBookRefRedirect } from "./book-ref.js";
let pass=0,fail=0; const check=(n,c)=>{c?pass++:fail++;console.log((c?"PASS ":"FAIL ")+n)};
for (const id of [1,2,7559,435208,441380,9999999]) check("roundtrip "+id, decodeBookRef(encodeBookRef(id))===id);
check("stable", encodeBookRef(435208)===encodeBookRef(435208));
check("junk null", decodeBookRef("junk")===null && decodeBookRef("r0000000x")===null);
const db={prepare(sql){return{bind(...a){this.a=a;return this},async first(){
  if(sql.includes("WHERE id")) return this.a[0]===42?{id:42,title:"T",ext:"epub",url:"https://t.me/secretchan/99",kind:"channel"}:null;
  if(sql.includes("WHERE url")) return {id:42}; return null;}}}};
const r=await resolveBookRef({TG_D1:db},encodeBookRef(42));
check("resolve tg", r.lib==="tg"&&r.h==="secretchan"&&r.p==="99");
const red=await legacyBookRefRedirect({TG_D1:db},new URL("https://rlibook.tech/kindle/get?lib=tg&h=secretchan&p=99&f=epub"));
check("legacy 302 to b", red.status===302 && red.headers.get("location").includes("b="+encodeBookRef(42)) && !red.headers.get("location").includes("secretchan"));
console.log(pass+"/"+(pass+fail)); process.exit(fail?1:0);
