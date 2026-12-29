import test from 'node:test';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {passwordHash,equal,digest,eventNames,accountAPI} from '../packages/accounts/api.mjs';
import {workspaceHTML} from '../apps/web/public/offline.js';
import {provisionLearnerShells,poolCount,seedDemoLearner,resetDemoShowcase,reapLearnerShells,claimLearnerShell} from '../packages/accounts/tenants.mjs';
import {LearnerDatabase} from '../adapters/cloudflare/database.mjs';
if(!globalThis.crypto)globalThis.crypto=webcrypto;
test('password hashing is salted and compares correctly',async()=>{const a=await passwordHash('a sufficiently long password','00'.repeat(32));const b=await passwordHash('a sufficiently long password','01'.repeat(32));assert.equal(a.length,64);assert.notEqual(a,b);assert.ok(equal(a,a));assert.ok(!equal(a,b));assert.notEqual(await digest('token1'),await digest('token2'))});
test('learning analytics are constrained to named non-content events',()=>{assert.ok(eventNames.has('lesson_completed'));assert.ok(!eventNames.has('keystroke'));assert.ok(!eventNames.has('prompt'))});
test('offline exports escape script-breaking content and include no network dependencies',async()=>{const courses=JSON.parse(await readFile(new URL('../apps/web/public/courses.json',import.meta.url)));const html=workspaceHTML(courses[0],{done:[],notes:{0:'</script><script>alert(1)</script>'},quiz:false});assert.ok(!html.includes('<script>alert(1)'));assert.ok(html.includes('Download updated HTML'));assert.ok(!html.includes('fetch('));assert.ok(!html.includes('<script src='));new Function(html.match(/<script>([\s\S]*)<\/script>/)[1])});
test('library files exist and news has source URLs',async()=>{const root=new URL('../apps/web/public/',import.meta.url);const items=JSON.parse(await readFile(new URL('resources.json',root)));assert.equal(items.length,39);for(const item of items){assert.ok((await readFile(new URL(item.url.slice(1),root))).length>20);assert.equal(item.licence,'CC BY 4.0')}const drops=JSON.parse(await readFile(new URL('news.json',root)));assert.equal(drops.length,3);for(const d of drops)assert.ok(d.sources.every(s=>s.url.startsWith('https://')))});
test('account API requires storage and same-origin writes',async()=>{assert.equal((await accountAPI(new Request('https://practice.test/api/account/me'),{})).status,503);assert.equal((await accountAPI(new Request('https://practice.test/api/account/login',{method:'POST'}),{DB:{}})).status,403)});
test('native SQLite account registration, persistence, export and deletion',{skip:Number(process.versions.node.split('.')[0])<22},async()=>{
 const dir=await mkdtemp(join(tmpdir(),'practice-account-test-'));const {openDatabase}=await import('../adapters/node/database.mjs');const DB=openDatabase(join(dir,'test.sqlite'));const limiter={limit:async()=>({success:true})};const env={DB,AUTH_LIMITER:limiter,LEARNING_LIMITER:limiter};let cookie='';
 async function call(path,body,method='POST'){const req=new Request('https://practice.test'+path,{method,headers:{origin:'https://practice.test','Content-Type':'application/json',cookie},...(body?{body:JSON.stringify(body)}:{})});const res=await accountAPI(req,env);if(res.headers.get('set-cookie'))cookie=res.headers.get('set-cookie').split(';')[0];return {status:res.status,data:await res.json()}}
 try{let r=await call('/api/account/register',{username:'test_learner',password:'a long unique test password',consent:true,adult:true});assert.equal(r.status,201);assert.ok(r.data.recoveryCode);r=await call('/api/workspaces',{course:'prompt',workspace:{notes:{0:'Test note'},done:[0]},expectedVersion:null},'PUT');assert.equal(r.status,200);r=await call('/api/workspaces',undefined,'GET');assert.equal(JSON.parse(r.data.workspaces[0].content).notes[0],'Test note');r=await call('/api/account/rotate-recovery',{password:'a long unique test password'});assert.equal(r.status,200);assert.ok(r.data.recoveryCode);const recoveryRow=await DB.prepare('SELECT recovery_hash FROM learners WHERE username = ?').bind('test_learner').first();assert.equal(recoveryRow.recovery_hash,await digest(r.data.recoveryCode));r=await call('/api/account/delete',{password:'a long unique test password'});assert.equal(r.status,200);assert.equal((await DB.prepare('SELECT COUNT(*) AS count FROM learners').first()).count,0)}finally{DB.close();await rm(dir,{recursive:true,force:true})}
});

test('dashboard has an explicit empty state and no blocking cloud-load confirmation',async()=>{const js=await readFile(new URL('../apps/web/public/dashboard.js',import.meta.url),'utf8');assert.ok(js.includes('No cloud saves yet'));assert.ok(js.includes('finally{button.disabled=false}'));const learner=await readFile(new URL('../apps/web/public/learner.js',import.meta.url),'utf8');assert.ok(learner.includes("function loadCloud(){location.assign('/dashboard.html')}"));assert.ok(learner.includes('AbortSignal.timeout(15000)'))});

// ---- tenant pool (flow 08) ----
const poolSkip={skip:Number(process.versions.node.split('.')[0])<22};
async function poolEnv(){
 const dir=await mkdtemp(join(tmpdir(),'practice-pool-test-'));
 const {openDatabase}=await import('../adapters/node/database.mjs');
 const DB=openDatabase(join(dir,'test.sqlite'));
 const limiter={limit:async()=>({success:true})};
 const env={DB,AUTH_LIMITER:limiter,LEARNING_LIMITER:limiter,GROWTH_ADMIN_KEY:'pool-test-key'};
 let cookie='';
 async function call(path,body,method='POST',headers={}){
  const req=new Request('https://practice.test'+path,{method,headers:{origin:'https://practice.test','Content-Type':'application/json',cookie,...headers},...(body?{body:JSON.stringify(body)}:{})});
  const res=await accountAPI(req,env);
  if(res.headers.get('set-cookie'))cookie=res.headers.get('set-cookie').split(';')[0];
  return {status:res.status,data:await res.json()};
 }
 return {DB,env,call,close:async()=>{DB.close();await rm(dir,{recursive:true,force:true})}};
}
test('tenant pool: registration claims provisioned shells (delete+insert), then falls back',poolSkip,async()=>{
 const h=await poolEnv();
 try{
  const prov=await provisionLearnerShells(h.DB,{count:2});
  assert.equal(prov.pool,2);assert.equal(prov.made.length,2);
  let r=await h.call('/api/account/register',{username:'pool_user_a',password:'a long unique test password',consent:true,adult:true});
  assert.equal(r.status,201);assert.ok(r.data.learner.id);assert.ok(!prov.made.includes(r.data.learner.id));
  assert.equal(await poolCount(h.DB),1);
  assert.equal((await h.DB.prepare('SELECT COUNT(*) AS n FROM learners WHERE id = ?').bind(prov.made[0]).first()).n,0);
  const regId=r.data.learner.id;
  const row=await h.DB.prepare('SELECT id,pool_state,created_at FROM learners WHERE id = ?').bind(regId).first();
  assert.equal(row.id,regId);assert.equal(row.pool_state,'claimed');assert.ok(row.created_at>0);
  r=await h.call('/api/account/login',{username:'pool_user_a',password:'a long unique test password'});
  assert.equal(r.status,200);assert.equal(r.data.learner.id,regId);
  r=await h.call('/api/account/register',{username:'pool_user_b',password:'a long unique test password',consent:true,adult:true});
  assert.equal(r.status,201);assert.equal(await poolCount(h.DB),0);
  r=await h.call('/api/account/register',{username:'pool_user_c',password:'a long unique test password',consent:true,adult:true});
  assert.equal(r.status,201);assert.equal(await poolCount(h.DB),0);
  r=await h.call('/api/account/register',{username:'pool_user_a',password:'a long unique test password',consent:true,adult:true});
  assert.equal(r.status,409);
  const direct=await claimLearnerShell(h.DB,{learnerId:'direct-claim-id',username:'pool_user_b',salt:'ab'.repeat(32),passwordHash:'x'.repeat(64),recoveryHash:'y'.repeat(64)});
  assert.equal(direct.ok,false);assert.equal(direct.reason,'username_taken');
 }finally{await h.close()}
});
test('tenant pool: admin routes require the growth admin key',poolSkip,async()=>{
 const h=await poolEnv();
 try{
  let r=await h.call('/api/account/admin/tenant-pool/provision',{count:3});
  assert.equal(r.status,401);
  r=await h.call('/api/account/admin/tenant-pool/provision',{count:3},'POST',{Authorization:'Bearer wrong-key'});
  assert.equal(r.status,401);
  r=await h.call('/api/account/admin/tenant-pool/provision',{count:3},'POST',{Authorization:'Bearer pool-test-key'});
  assert.equal(r.status,200);assert.equal(r.data.pool,3);assert.equal(r.data.made.length,3);
  r=await h.call('/api/account/admin/tenant-pool/counts',undefined,'GET',{Authorization:'Bearer pool-test-key'});
  assert.equal(r.status,200);assert.equal(r.data.pool,3);assert.equal(r.data.learners,0);assert.equal(r.data.demoSeed,0);
 }finally{await h.close()}
});
test('tenant pool: demo-seed is never claimable, reset wipes it, reap spares it',poolSkip,async()=>{
 const h=await poolEnv();
 try{
  const salt='cd'.repeat(32);
  await seedDemoLearner(h.DB,{id:'demo-probe-id',username:'demo_showcase',salt,passwordHash:await passwordHash('demo password 1234',salt),recoveryHash:await digest('discarded-token')});
  let r=await h.call('/api/account/register',{username:'real_new_user',password:'a long unique test password',consent:true,adult:true});
  assert.equal(r.status,201);assert.notEqual(r.data.learner.id,'demo-probe-id');
  r=await h.call('/api/account/login',{username:'demo_showcase',password:'demo password 1234'});
  assert.equal(r.status,200);assert.equal(r.data.learner.id,'demo-probe-id');
  r=await h.call('/api/workspaces',{course:'prompt',workspace:{notes:{0:'visitor mess'}},expectedVersion:null},'PUT');
  assert.equal(r.status,200);
  assert.equal((await resetDemoShowcase(h.DB,{learnerId:'demo-probe-id'})).ok,true);
  assert.equal((await h.DB.prepare('SELECT COUNT(*) AS n FROM workspaces WHERE learner_id = ?').bind('demo-probe-id').first()).n,0);
  const rep=await reapLearnerShells(h.DB,{});
  assert.equal(rep.reaped,0);
  assert.equal((await h.DB.prepare("SELECT pool_state FROM learners WHERE id='demo-probe-id'").first()).pool_state,'demo-seed');
  const wrong=await resetDemoShowcase(h.DB,{learnerId:'nope'});
  assert.equal(wrong.ok,false);
 }finally{await h.close()}
});
test('tenant pool: LearnerDatabase constructor applies the pool migration idempotently',poolSkip,async()=>{
 const {DatabaseSync}=await import('node:sqlite');
 const raw=new DatabaseSync(':memory:');
 const sql={exec(s,...p){const t=String(s).trim();if(t.toUpperCase().startsWith('PRAGMA')){const rows=raw.prepare(s).all(...p);return {toArray:()=>rows}}raw.exec(s);return {toArray:()=>[]}}};
 const ctx={storage:{sql,transactionSync:fn=>fn()}};
 new LearnerDatabase(ctx);new LearnerDatabase(ctx);
 const cols=raw.prepare('PRAGMA table_info(learners)').all().map(r=>r.name);
 assert.ok(cols.includes('pool_state')&&cols.includes('pool_tier')&&cols.includes('pool_precreated_at'));
 const idx=raw.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_learners_pool'").all();
 assert.equal(idx.length,1);
});
