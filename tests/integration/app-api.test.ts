import {test,before,beforeEach,after} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {MongoClient} from "mongodb";
import {db,closeDatabase,readRoom} from "../../lib/db";
import {visit,mutate,move} from "../../lib/store";
import {assertRoom} from "../../lib/poker";
import {openPosition} from "../../lib/finance";
import type {Identity} from "../../lib/types";
import {appIndexes,applications,credentials,grants,links,transactions,usage} from "../../lib/app-model";
import {registerApp,manageApp,createCredential,revokeCredential,reduceGrant,editApp} from "../../lib/app-management";
import {authenticateApp,currentClient} from "../../lib/app-auth";
import {createLink,previewLink,authorizeLink,pollLink,appThrottle} from "../../lib/app-linking";
import {moveAppMoney,readTransaction} from "../../lib/app-money";
import {DEFAULT_LIMITS,DEFAULT_LIMITS as L,SCOPES,generateAppCode} from "../../lib/app-policy";
import {externalAppRoute} from "../../lib/app-http";
if(!process.env.MONGODB_DB?.startsWith("fakebucks_test_app_"))throw new Error("Refusing non-test database");
process.env.APP_API_ENABLED="true";process.env.APP_LINK_HASH_KEY="isolated-app-api-test-pepper-not-for-production";
process.env.APP_ORIGIN="https://ssg.example.test";
const alice:Identity={id:"a",name:"Alice",email:"a@example.test",admin:false},bob={...alice,id:"b",name:"Bob"},admin={...alice,id:"admin",admin:true};
const input=(amount=10000)=>({amount_cents:amount,description:"Item purchase",external_reference:"purchase-42"});
const key=()=>randomUUID();
before(async()=>{assert.ok((await(await db()).admin().command({hello:1})).setName,"Replica set required");await appIndexes(await db());});
beforeEach(async()=>{const d=await db();for(const name of ["rooms","app_applications","app_credentials","app_grants","app_link_codes","app_previews","app_transactions","app_usage","app_throttles","app_audit","app_owners"])await d.collection(name).deleteMany({});await visit(alice);await visit(bob);});
after(async()=>{await(await db()).dropDatabase();await closeDatabase();});
async function setup(scopes:typeof SCOPES[number][]=["profile","balance:read","balance:debit"],who=alice,mint=false){
 const d=await db(),reg=await registerApp(d,{...alice,admin:true},{name:"Test app",description:"Trusted game server",website:"https://example.test"});
 await manageApp(d,admin,reg.app.app_id,{status:"approved",approved_scopes:scopes,limits:L,app_daily_cents:5_000_000,...(mint?{credit_mode:"mint",mint_limits:L}:{})});
 const c=await createCredential(d,alice,reg.app.app_id,{}),request=new Request("https://ssg.example.test/api/v1/users",{headers:{authorization:"Bearer "+c.secret,"x-client-id":reg.app.client_id}}),client=await authenticateApp(request,d);
 const link=await createLink(d,client,{scopes,external_subject:"steam:"+who.id}),preview=await previewLink(d,who,{user_code:link.user_code}),grant=await authorizeLink(d,who,{confirmation_token:preview.confirmation_token,scopes,limits:L});
 return {d,client,request,reg,c,link,g:grant.grant};
}
test("non-admin app registration is forbidden with no writes, even for malformed input",async()=>{
 const d=await db();
 for(const body of [{name:"Forbidden app",website:"https://example.test"},{}])await assert.rejects(()=>registerApp(d,alice,body),{code:"forbidden",status:403});
 assert.equal(await applications(d).countDocuments({}),0);
 assert.equal(await d.collection("app_owners").countDocuments({}),0);
 assert.equal(await d.collection("app_audit").countDocuments({event:"app_registered"}),0);
});
test("admin registration succeeds and existing owner management survives losing admin access",async()=>{
 const d=await db(),reg=await registerApp(d,{...alice,admin:true},{name:"Admin app",description:"Owned app",website:"https://example.test"});
 assert.equal((await applications(d).findOne({_id:reg.app.app_id}))!.ownerUserId,alice.id);
 assert.equal(await d.collection("app_audit").countDocuments({event:"app_registered",actor:alice.id}),1);
 const c=await createCredential(d,alice,reg.app.app_id,{});assert.ok(c.secret);
 assert.equal((await editApp(d,alice,reg.app.app_id,{description:"Still mine"})).app.description,"Still mine");
 await assert.rejects(()=>createCredential(d,bob,reg.app.app_id,{}),{status:404});
 await assert.rejects(()=>editApp(d,bob,reg.app.app_id,{description:"Not mine"}),{status:404});
 await revokeCredential(d,alice,reg.app.app_id,c.credential.credential_id);
 await assert.rejects(()=>registerApp(d,alice,{name:"Another app",website:"https://example.test"}),{status:403});
});
async function conserved(){const r=await readRoom();assertRoom(r);const sum=await transactions(await db()).aggregate([{$group:{_id:null,total:{$sum:"$signedDelta"}}}]).next();assert.equal(r.issuance??0,sum?.total??0);return r;}
test("durable debit burns issuance, adjusts member, never exposes secret/internal identity",async()=>{const x=await setup(),result=await moveAppMoney(x.d,x.client,x.g.app_user_id,"debit",key(),input(70000));assert.equal(result.body.amount_cents,70000);assert.equal(result.body.available_cents,30000);const room=await conserved();assert.equal(room.members[0].adjustments,-70000);assert.equal(await x.d.collection("app_audit").countDocuments({event:"money_committed"}),1);const raw=JSON.stringify(result);for(const field of ["userId","email","secretHash","issuanceBefore","before","authorizationVersion"])assert.equal(raw.includes('"'+field+'"'),false);assert.equal((await transactions(x.d).findOne({}))!.roomVersion,room.version);});
test("100 simultaneous identical keys commit exactly one immutable ledger/counter increment",async()=>{const x=await setup(),k=key(),out=await Promise.all(Array.from({length:100},()=>moveAppMoney(x.d,x.client,x.g.app_user_id,"debit",k,input())));assert.equal(new Set(out.map(r=>r.body.transaction_id)).size,1);assert.equal(out.filter(r=>!r.replayed).length,1);assert.equal(await transactions(x.d).countDocuments({}),1);assert.equal((await conserved()).members[0].wallet,90000);const counters=await usage(x.d).find({}).toArray();assert.ok(counters.length>=5);assert.ok(counters.every(c=>c.count===1&&c.amount===10000));await assert.rejects(()=>moveAppMoney(x.d,x.client,x.g.app_user_id,"debit",k,input(9999)),{code:"idempotency_conflict"});});
test("simultaneous distinct debits never overdraw cash",async()=>{const x=await setup(),out=await Promise.allSettled([moveAppMoney(x.d,x.client,x.g.app_user_id,"debit",key(),input(70000)),moveAppMoney(x.d,x.client,x.g.app_user_id,"debit",key(),input(70000))]);assert.equal(out.filter(r=>r.status==="fulfilled").length,1);assert.equal((await conserved()).members[0].wallet,30000);});
test("ordinary trade and poker room CAS cannot overwrite transactional debit",async()=>{for(const kind of ["margin","poker"]){const x=await setup();await mutate(r=>{r.quotes={BTC:{micro:100_000_000,at:Date.now()}};});const other=kind==="margin"?mutate(r=>openPosition(r,alice,"BTC","long",75000,1)):move(alice,{type:"join",seat:0,buyIn:75000},key(),0,null,Date.now());const out=await Promise.allSettled([moveAppMoney(x.d,x.client,x.g.app_user_id,"debit",key(),input(75000)),other]);assert.equal(out.filter(r=>r.status==="fulfilled").length,1);assertRoom(await readRoom());assert.equal((await readRoom()).members[0].wallet,25000);if(kind==="margin"){for(const n of ["rooms","app_applications","app_credentials","app_grants","app_link_codes","app_previews","app_transactions","app_usage","app_throttles","app_audit","app_owners"])await x.d.collection(n).deleteMany({});await visit(alice);await visit(bob);}}});
test("partial refunds serialize, bounded by own original debit even after revoke",async()=>{const x=await setup(["balance:debit"]),debit=await moveAppMoney(x.d,x.client,x.g.app_user_id,"debit",key(),input(70000));await reduceGrant(x.d,alice,x.g.grant_id,{},true);const refund={...input(40000),credit_reason:"refund",original_transaction_id:debit.body.transaction_id},out=await Promise.allSettled([moveAppMoney(x.d,x.client,x.g.app_user_id,"credit",key(),refund),moveAppMoney(x.d,x.client,x.g.app_user_id,"credit",key(),refund)]);assert.equal(out.filter(r=>r.status==="fulfilled").length,1);await moveAppMoney(x.d,x.client,x.g.app_user_id,"credit",key(),{...refund,amount_cents:30000});assert.equal((await conserved()).members[0].wallet,100000);await assert.rejects(()=>moveAppMoney(x.d,x.client,x.g.app_user_id,"credit",key(),{...refund,amount_cents:1}),{code:"limit_exceeded"});await assert.rejects(()=>moveAppMoney(x.d,x.client,x.g.app_user_id,"debit",key(),input()),{code:"unavailable"});});
test("two app IDs cannot share user association or refund another app",async()=>{const a=await setup(),b=await setup(),t=await moveAppMoney(a.d,a.client,a.g.app_user_id,"debit",key(),input());assert.notEqual(a.g.app_user_id,b.g.app_user_id);await assert.rejects(()=>moveAppMoney(b.d,b.client,a.g.app_user_id,"debit",key(),input()),{code:"unavailable"});await assert.rejects(()=>readTransaction(b.d,b.client,t.body.transaction_id),{code:"unavailable"});await assert.rejects(()=>moveAppMoney(b.d,b.client,b.g.app_user_id,"credit",key(),{...input(),credit_reason:"refund",original_transaction_id:t.body.transaction_id}),{code:"unavailable"});await conserved();});
test("debit-only gets no cash and read scope removal redacts replay and reconciliation",async()=>{const x=await setup(),k=key(),t=await moveAppMoney(x.d,x.client,x.g.app_user_id,"debit",k,input());assert.equal(t.body.available_cents,90000);await reduceGrant(x.d,alice,x.g.grant_id,{scopes:["balance:debit"],limits:L});assert.equal("available_cents" in (await moveAppMoney(x.d,x.client,x.g.app_user_id,"debit",k,input())).body,false);await reduceGrant(x.d,alice,x.g.grant_id,{},true);assert.equal("available_cents" in await readTransaction(x.d,x.client,k,true),false);await manageApp(x.d,admin,x.reg.app.app_id,{status:"suspended"});assert.equal("available_cents" in await readTransaction(x.d,x.client,k,true),false);await assert.rejects(()=>moveAppMoney(x.d,x.client,x.g.app_user_id,"debit",key(),input()),{code:"app_suspended"});await conserved();});
test("grant reconsent binds a new generation and stale key cannot become a new debit",async()=>{const x=await setup(),k=key();await moveAppMoney(x.d,x.client,x.g.app_user_id,"debit",k,input());const link=await createLink(x.d,x.client,{scopes:["balance:debit"],external_subject:"steam:a"}),p=await previewLink(x.d,alice,{user_code:link.user_code});await authorizeLink(x.d,alice,{confirmation_token:p.confirmation_token,scopes:["balance:debit"],limits:L});await assert.rejects(()=>moveAppMoney(x.d,x.client,x.g.app_user_id,"debit",k,input()),{code:"idempotency_conflict"});assert.equal((await conserved()).members[0].wallet,90000);assert.ok(await readTransaction(x.d,x.client,k,true));});
test("user limits and app global daily volume enforced atomically",async()=>{const x=await setup();await reduceGrant(x.d,alice,x.g.grant_id,{limits:{...L,daily_cents:15000}});const out=await Promise.allSettled(Array.from({length:3},()=>moveAppMoney(x.d,x.client,x.g.app_user_id,"debit",key(),input(10000))));assert.equal(out.filter(r=>r.status==="fulfilled").length,1);assert.equal((await conserved()).members[0].wallet,90000);});
test("mint requires explicit reviewed caps and does not reset on reconsent",async()=>{const x=await setup(["balance:credit"],alice,true);await applications(x.d).updateOne({_id:x.reg.app.app_id},{$set:{mintLimits:{per_operation_cents:10000,daily_cents:15000,lifetime_cents:15000},appDailyCents:15000}});const out=await Promise.allSettled([moveAppMoney(x.d,x.client,x.g.app_user_id,"credit",key(),{...input(),credit_reason:"mint"}),moveAppMoney(x.d,x.client,x.g.app_user_id,"credit",key(),{...input(),credit_reason:"mint"})]);assert.equal(out.filter(r=>r.status==="fulfilled").length,1);assert.equal((await conserved()).members[0].wallet,110000);});
test("suspension and grant revocation race serialize on write fences",async()=>{for(const kind of ["suspend","revoke"]){const x=await setup();const pending=moveAppMoney(x.d,x.client,x.g.app_user_id,"debit",key(),input());await(kind==="suspend"?manageApp(x.d,admin,x.reg.app.app_id,{status:"suspended"}):reduceGrant(x.d,alice,x.g.grant_id,{},true));await Promise.allSettled([pending]);await assert.rejects(()=>moveAppMoney(x.d,x.client,x.g.app_user_id,"debit",key(),input()));assert.ok((await conserved()).members[0].wallet>=90000);if(kind==="suspend"){for(const n of ["rooms","app_applications","app_credentials","app_grants","app_link_codes","app_previews","app_transactions","app_usage","app_throttles","app_audit","app_owners"])await x.d.collection(n).deleteMany({});await visit(alice);await visit(bob);}}});
test("credential rotation overlap is bounded, revoked/expired credentials never authenticate",async()=>{const x=await setup(),old=await credentials(x.d).findOne({_id:x.c.credential.credential_id});const rotated=await createCredential(x.d,alice,x.reg.app.app_id,{overlap_credential_id:old!._id,overlap_seconds:0});await assert.rejects(()=>authenticateApp(x.request,x.d),{code:"invalid_client"});const newReq=new Request(x.request,{headers:{authorization:"Bearer "+rotated.secret,"x-client-id":x.reg.app.client_id}}),newClient=await authenticateApp(newReq,x.d);await revokeCredential(x.d,alice,x.reg.app.app_id,rotated.credential.credential_id);await assert.rejects(()=>currentClient(x.d,newClient),{code:"invalid_client"});await assert.rejects(()=>createCredential(x.d,alice,x.reg.app.app_id,{overlap_credential_id:rotated.credential.credential_id,overlap_seconds:3600}),{code:"unavailable"});const row=await credentials(x.d).findOne({_id:old!._id});assert.ok(row!.expiresAt<=old!.expiresAt);});
test("two signed-in users racing one pending code produce only one grant",async()=>{const x=await setup(),link=await createLink(x.d,x.client,{scopes:["balance:debit"],external_subject:"steam:other"}),a=await previewLink(x.d,alice,{user_code:link.user_code}),b=await previewLink(x.d,bob,{user_code:link.user_code}),out=await Promise.allSettled([authorizeLink(x.d,alice,{confirmation_token:a.confirmation_token,scopes:["balance:debit"],limits:L}),authorizeLink(x.d,bob,{confirmation_token:b.confirmation_token,scopes:["balance:debit"],limits:L})]);assert.equal(out.filter(r=>r.status==="fulfilled").length,1);const row=await links(x.d).findOne({_id:link.request_id});assert.equal(row!.state,"approved");assert.equal(await grants(x.d).countDocuments({externalSubject:"steam:other"}),1);await assert.rejects(()=>createLink(x.d,x.client,{user_code:link.user_code,scopes:["balance:debit"]}),{code:"invalid_request"});});
test("expiry checked without TTL cleanup, poll throttle, hashed link/device storage",async()=>{const x=await setup(),stored=await links(x.d).findOne({_id:x.link.request_id});assert.equal(JSON.stringify(stored).includes(x.link.user_code),false);assert.equal(JSON.stringify(stored).includes(x.link.device_token),false);assert.equal((await pollLink(x.d,x.client,x.link.request_id,{device_token:x.link.device_token})).state,"approved");await assert.rejects(()=>pollLink(x.d,x.client,x.link.request_id,{device_token:x.link.device_token}),{code:"slow_down"});await links(x.d).updateOne({_id:x.link.request_id},{$set:{expiresAt:new Date(0)}});assert.equal((await pollLink(x.d,x.client,x.link.request_id,{device_token:x.link.device_token})).state,"expired");await grants(x.d).updateOne({_id:x.g.grant_id},{$set:{expiresAt:new Date(0)}});await assert.rejects(()=>moveAppMoney(x.d,x.client,x.g.app_user_id,"debit",key(),input()),{code:"unavailable"});});
test("distributed throttles across separate Mongo clients never exceed cap",async()=>{const d=await db(),client=await new MongoClient(process.env.MONGODB_URI!).connect();try{const other=client.db(process.env.MONGODB_DB),out=await Promise.allSettled(Array.from({length:40},(_,i)=>appThrottle(i%2?d:other,"atomic-test",10)));assert.equal(out.filter(r=>r.status==="fulfilled").length,10);}finally{await client.close();}});
test("failed ledger insert atomically rolls back wallet, budgets and audit",async()=>{const x=await setup();await x.d.command({collMod:"app_transactions",validator:{amountCents:{$lt:0}},validationLevel:"strict"});try{await assert.rejects(()=>moveAppMoney(x.d,x.client,x.g.app_user_id,"debit",key(),input()));assert.equal((await conserved()).members[0].wallet,100000);assert.equal(await usage(x.d).countDocuments({}),0);assert.equal(await x.d.collection("app_audit").countDocuments({event:"money_committed"}),0);}finally{await x.d.command({collMod:"app_transactions",validator:{}});}});
test("HTTP independent auth rejects cookies, disabled API, wrong client, CORS and redacts errors",async()=>{const x=await setup();const anonymous=await externalAppRoute(new Request(x.request.url,{headers:{cookie:"pretend-session=admin"}}));assert.equal(anonymous.status,401);const origin=await externalAppRoute(new Request(x.request.url,{headers:{...Object.fromEntries(x.request.headers),origin:"https://evil.test"}}));assert.equal(origin.status,403);assert.equal(origin.headers.get("access-control-allow-origin"),null);const before=process.env.APP_API_ENABLED;process.env.APP_API_ENABLED="false";try{assert.equal((await externalAppRoute(x.request)).status,503);}finally{process.env.APP_API_ENABLED=before;}assert.equal((await externalAppRoute(x.request)).status,200);const wrong=await externalAppRoute(new Request(x.request.url,{headers:{authorization:"Bearer "+x.c.secret,"x-client-id":"wrong"}}));assert.equal(wrong.status,401);const text=await wrong.text();assert.ok(text.includes("request_id"));assert.equal(text.includes(x.c.secret),false);});
test("unknown commit connection result resolves once by durable key", {skip:process.env.APP_TEST_FAILPOINTS!=="true"},async()=>{const x=await setup(),k=key();await x.d.admin().command({configureFailPoint:"failCommand",mode:{times:1},data:{failCommands:["commitTransaction"],closeConnection:true}});try{await moveAppMoney(x.d,x.client,x.g.app_user_id,"debit",k,input());}catch{}finally{await x.d.admin().command({configureFailPoint:"failCommand",mode:"off"});}const t=await readTransaction(x.d,x.client,k,true);assert.equal(t.amount_cents,10000);assert.equal((await conserved()).members[0].wallet,90000);assert.equal(await transactions(x.d).countDocuments({}),1);});

const unlimited={per_operation_cents:-1,daily_cents:-1,lifetime_cents:-1};
const debitLimits={...L};
async function reconsentUnlimited(x:Awaited<ReturnType<typeof setup>>,mint=true,debitCaps=debitLimits,mintLimits=unlimited,appDaily=-1){
 const scopes=mint?["balance:debit","balance:credit"] as const:["balance:debit"] as const;
 await manageApp(x.d,admin,x.reg.app.app_id,{status:"approved",approved_scopes:[...scopes],credit_mode:mint?"mint":"refunds",limits:debitCaps,app_daily_cents:appDaily,...(mint?{mint_limits:mintLimits}:{})});
 const link=await createLink(x.d,x.client,{scopes:[...scopes],external_subject:"steam:a"}),p=await previewLink(x.d,alice,{user_code:link.user_code});
 const g=await authorizeLink(x.d,alice,{confirmation_token:p.confirmation_token,scopes:[...scopes],limits:debitCaps,...(mint?{mint_limits:mintLimits}:{})});
 return {p,g:g.grant};
}
test("explicit unlimited mint pays above legacy caps once, debit ceilings are unchanged",async()=>{
 const x=await setup(),{p,g}=await reconsentUnlimited(x);
 assert.deepEqual(p.mint_limits,unlimited);assert.deepEqual(p.limits,debitLimits);
 const k=key(),body={...input(1_500_000),credit_reason:"mint"};
 const first=await moveAppMoney(x.d,x.client,g.app_user_id,"credit",k,body);
 assert.equal(first.replayed,false);assert.equal((await moveAppMoney(x.d,x.client,g.app_user_id,"credit",k,body)).replayed,true);
 assert.equal((await conserved()).members[0].wallet,1_600_000);
 assert.equal(await transactions(x.d).countDocuments({}),1);
 assert.deepEqual((await transactions(x.d).findOne({}))!.limits,unlimited);
 // Mint approval never widens debit consent or platform ceilings.
 await assert.rejects(()=>moveAppMoney(x.d,x.client,g.app_user_id,"debit",key(),input(500_001)),{code:"limit_exceeded"});
 await moveAppMoney(x.d,x.client,g.app_user_id,"debit",key(),input(100_000));
 assert.equal((await conserved()).members[0].wallet,1_500_000);
 const counters=await usage(x.d).find({}).toArray();assert.ok(counters.some(c=>c.amount===1_500_000));assert.ok(counters.every(c=>c.amount>=0));
});
test("a finite grant or app or combined volume still constrains unlimited mint",async()=>{
 for(const fence of ["grant","app","volume"]){
  const x=await setup(),{g}=await reconsentUnlimited(x,true,debitLimits,unlimited,fence==="volume"?10000:-1);
  if(fence==="grant")await reduceGrant(x.d,alice,g.grant_id,{limits:debitLimits,mint_limits:{...unlimited,per_operation_cents:10000}});
  if(fence==="app")await applications(x.d).updateOne({_id:x.reg.app.app_id},{$set:{mintLimits:{...unlimited,per_operation_cents:10000}}});
  await assert.rejects(()=>moveAppMoney(x.d,x.client,g.app_user_id,"credit",key(),{...input(10001),credit_reason:"mint"}),{code:"limit_exceeded"});
  assert.equal(await transactions(x.d).countDocuments({}),0);assert.equal(await usage(x.d).countDocuments({}),0);
  assert.equal((await conserved()).members[0].wallet,100000);
  // Keep the same per-test DB clean for the next independent application.
  for(const name of ["rooms","app_applications","app_credentials","app_grants","app_link_codes","app_previews","app_transactions","app_usage","app_throttles","app_audit","app_owners"])await x.d.collection(name).deleteMany({});
  await visit(alice);await visit(bob);
 }
});
test("unlimited approval and consent reductions stay explicit and generation-fenced",async()=>{
 const x=await setup(),{g}=await reconsentUnlimited(x);
 await reduceGrant(x.d,alice,g.grant_id,{limits:debitLimits,mint_limits:L});
 await assert.rejects(()=>reduceGrant(x.d,alice,g.grant_id,{limits:debitLimits,mint_limits:unlimited}),{code:"invalid_request"});
 await assert.rejects(()=>moveAppMoney(x.d,x.client,g.app_user_id,"credit",key(),{...input(100001),credit_reason:"mint"}),{code:"limit_exceeded"});
 const link=await createLink(x.d,x.client,{scopes:["balance:credit"]}),p=await previewLink(x.d,alice,{user_code:link.user_code});
 await manageApp(x.d,admin,x.reg.app.app_id,{status:"approved",approved_scopes:["balance:credit"],credit_mode:"mint",limits:L,mint_limits:L,app_daily_cents:5000000});
 await assert.rejects(()=>authorizeLink(x.d,alice,{confirmation_token:p.confirmation_token,scopes:["balance:credit"],limits:L,mint_limits:unlimited}),{code:"unavailable"});
});
test("other application registration and legacy consent stay finite and refund-only",async()=>{
 const x=await setup(),other=await registerApp(x.d,admin,{name:"Other app",description:"Unrelated",website:"https://example.test"});
 assert.equal(other.app.credit_mode,"refunds");assert.deepEqual(other.app.limits,L);
 assert.deepEqual(other.app.mint_limits,{per_operation_cents:0,daily_cents:0,lifetime_cents:0});assert.equal(other.app.app_daily_cents,5000000);
 await assert.rejects(()=>moveAppMoney(x.d,x.client,x.g.app_user_id,"credit",key(),{...input(),credit_reason:"mint"}));
 await assert.rejects(()=>reduceGrant(x.d,alice,x.g.grant_id,{limits:{...L,per_operation_cents:-1}}),{code:"invalid_request"});
 // Admin-only review cannot be replaced by app-owner edits.
 await assert.rejects(()=>manageApp(x.d,alice,x.reg.app.app_id,{status:"approved",approved_scopes:["balance:credit"],limits:debitLimits,mint_limits:unlimited,credit_mode:"mint",app_daily_cents:-1}),{code:"unavailable"});
 await assert.rejects(()=>editApp(x.d,alice,x.reg.app.app_id,{mint_limits:unlimited}));
});
test("review rejects zero mint or invalid debit sentinel and allows -1 unlimited debit caps",async()=>{
 const x=await setup();
 const body={status:"approved" as const,approved_scopes:["balance:credit","balance:debit"] as const,credit_mode:"mint" as const,limits:unlimited,app_daily_cents:-1,mint_limits:unlimited};
 for(const bad of [{...body,mint_limits:{...unlimited,daily_cents:0}},{...body,limits:{...L,daily_cents:-2}}])await assert.rejects(()=>manageApp(x.d,admin,x.reg.app.app_id,bad));
 const managed=await manageApp(x.d,admin,x.reg.app.app_id,body);
 assert.deepEqual(managed.app.limits,unlimited);
 await assert.rejects(()=>manageApp(x.d,admin,x.reg.app.app_id,{status:"approved",approved_scopes:["balance:credit"],limits:L,app_daily_cents:-1}),{code:"invalid_request"});
});
test("finite mint approval rejects unlimited preview consent and refunds remain debit-bounded",async()=>{
 const x=await setup(["balance:credit","balance:debit"],alice,true),link=await createLink(x.d,x.client,{scopes:["balance:credit"]}),p=await previewLink(x.d,alice,{user_code:link.user_code});
 assert.deepEqual(p.mint_limits,L);
 await assert.rejects(()=>authorizeLink(x.d,alice,{confirmation_token:p.confirmation_token,scopes:["balance:credit"],limits:L,mint_limits:unlimited}),{code:"invalid_request"});
 const debit=await moveAppMoney(x.d,x.client,x.g.app_user_id,"debit",key(),input(1000));
 const {g}=await reconsentUnlimited(x);
 await assert.rejects(()=>moveAppMoney(x.d,x.client,g.app_user_id,"credit",key(),{...input(1001),credit_reason:"refund",original_transaction_id:debit.body.transaction_id}),{code:"limit_exceeded"});
 await moveAppMoney(x.d,x.client,g.app_user_id,"credit",key(),{...input(1000),credit_reason:"refund",original_transaction_id:debit.body.transaction_id});
 await conserved();
});
test("repeated legacy shared-limit reductions also reduce mint authority",async()=>{
 const x=await setup(["balance:credit","balance:debit"],alice,true);
 assert.equal((await grants(x.d).findOne({_id:x.g.grant_id}))!.mintLimits,undefined);
 for(const cap of [5000,1000]){
  const reduced={per_operation_cents:cap,daily_cents:cap,lifetime_cents:cap};
  await reduceGrant(x.d,alice,x.g.grant_id,{limits:reduced});
  assert.equal((await grants(x.d).findOne({_id:x.g.grant_id}))!.mintLimits,undefined);
 }
 await assert.rejects(()=>moveAppMoney(x.d,x.client,x.g.app_user_id,"credit",key(),{...input(1001),credit_reason:"mint"}),{code:"limit_exceeded"});
 await moveAppMoney(x.d,x.client,x.g.app_user_id,"credit",key(),{...input(1000),credit_reason:"mint"});
 await conserved();
});
test("finite mint daily and lifetime budgets survive unlimited per-operation approval",async()=>{
 for(const field of ["daily_cents","lifetime_cents"] as const){
  const x=await setup(),caps={...unlimited,[field]:1500},{g}=await reconsentUnlimited(x,true,debitLimits,caps);
  await moveAppMoney(x.d,x.client,g.app_user_id,"credit",key(),{...input(1000),credit_reason:"mint"});
  await assert.rejects(()=>moveAppMoney(x.d,x.client,g.app_user_id,"credit",key(),{...input(501),credit_reason:"mint"}),{code:"limit_exceeded"});
  assert.equal(await transactions(x.d).countDocuments({}),1);await conserved();
  for(const name of ["rooms","app_applications","app_credentials","app_grants","app_link_codes","app_previews","app_transactions","app_usage","app_throttles","app_audit","app_owners"])await x.d.collection(name).deleteMany({});
  await visit(alice);await visit(bob);
 }
});
test("finite combined app daily budget counts debit and unlimited mint together",async()=>{
 const x=await setup(),{g}=await reconsentUnlimited(x,true,debitLimits,unlimited,1500);
 await moveAppMoney(x.d,x.client,g.app_user_id,"debit",key(),input(1000));
 await assert.rejects(()=>moveAppMoney(x.d,x.client,g.app_user_id,"credit",key(),{...input(501),credit_reason:"mint"}),{code:"limit_exceeded"});
 await moveAppMoney(x.d,x.client,g.app_user_id,"credit",key(),{...input(500),credit_reason:"mint"});
 assert.equal((await conserved()).members[0].wallet,99500);
});
test("unlimited mint still requires credit consent and live credential scope",async()=>{
 const x=await setup(),{g}=await reconsentUnlimited(x);
 await reduceGrant(x.d,alice,g.grant_id,{limits:L,scopes:["balance:debit"]});
 await assert.rejects(()=>moveAppMoney(x.d,x.client,g.app_user_id,"credit",key(),{...input(1000),credit_reason:"mint"}),{code:"insufficient_scope"});
 const fresh=await reconsentUnlimited(x);
 await credentials(x.d).updateOne({_id:x.c.credential.credential_id},{$set:{scopes:["balance:debit"]}});
 await assert.rejects(()=>moveAppMoney(x.d,x.client,fresh.g.app_user_id,"credit",key(),{...input(1000),credit_reason:"mint"}),{code:"insufficient_scope"});
 assert.equal(await transactions(x.d).countDocuments({}),0);
});
test("unlimited mint revocation blocks new issuance but preserves exact replay and generation conflicts",async()=>{
 const x=await setup(),{g}=await reconsentUnlimited(x),k=key(),body={...input(1_500_000),credit_reason:"mint"};
 await moveAppMoney(x.d,x.client,g.app_user_id,"credit",k,body);
 await reduceGrant(x.d,alice,g.grant_id,{},true);
 await reduceGrant(x.d,alice,g.grant_id,{},true);
 assert.equal((await moveAppMoney(x.d,x.client,g.app_user_id,"credit",k,body)).replayed,true);
 await assert.rejects(()=>moveAppMoney(x.d,x.client,g.app_user_id,"credit",key(),body),{code:"unavailable"});
 await reconsentUnlimited(x);
 await assert.rejects(()=>moveAppMoney(x.d,x.client,g.app_user_id,"credit",k,body),{code:"idempotency_conflict"});
 assert.equal(await transactions(x.d).countDocuments({}),1);
 assert.equal((await conserved()).members[0].wallet,1_600_000);
});
test("legacy consent without mint_limits stays finite even under unlimited app approval",async()=>{
 const x=await setup();await reconsentUnlimited(x);
 const link=await createLink(x.d,x.client,{scopes:["balance:credit"],external_subject:"steam:a"}),p=await previewLink(x.d,alice,{user_code:link.user_code});
 const {grant:g}=await authorizeLink(x.d,alice,{confirmation_token:p.confirmation_token,scopes:["balance:credit"],limits:L});
 assert.equal(g.mint_limits,undefined);
 await assert.rejects(()=>moveAppMoney(x.d,x.client,g.app_user_id,"credit",key(),{...input(100001),credit_reason:"mint"}),{code:"limit_exceeded"});
 await moveAppMoney(x.d,x.client,g.app_user_id,"credit",key(),{...input(100000),credit_reason:"mint"});
 assert.equal((await conserved()).members[0].wallet,200000);
});
test("only explicit admin registration can opt into unlimited mint and app volume",async()=>{
 const d=await db(),body={name:"Mint rewards",description:"Explicit opt-in",website:"https://example.test",approved_scopes:["balance:credit"],credit_mode:"mint",mint_limits:unlimited,app_daily_cents:-1};
 await assert.rejects(()=>registerApp(d,alice,body),{code:"forbidden"});
 for(const bad of [{...body,approved_scopes:["balance:debit"]},{...body,mint_limits:undefined},{...body,mint_limits:{...unlimited,lifetime_cents:0}}])await assert.rejects(()=>registerApp(d,admin,bad));
 const {app}=await registerApp(d,admin,body);
 assert.deepEqual(app.mint_limits,unlimited);assert.equal(app.app_daily_cents,-1);assert.deepEqual(app.limits,L);
});
