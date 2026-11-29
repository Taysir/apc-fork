import {test} from 'node:test';
import assert from 'node:assert/strict';
import {receivingSummary,notificationLabel,wakeWebhookLabel} from '../public/receiving-status.js';
import {privateWakeTransport,verificationLabel} from '../public/wake-config.js';
import {receivingTranslations} from '../public/receiving-locales.js';
import {setLanguage,t} from '../public/i18n.js';
import {readFile} from 'node:fs/promises';

test('summary distinguishes transport from backlog and excludes disabled agents',()=>{
 const agent=(active,state,pending_count)=>({active,notification:{state},pending_count});
 assert.deepEqual(receivingSummary([agent(1,'connected',2),agent(1,'disconnected',0),agent(1,'unknown',1),agent(0,'disabled',9)]),{enabled:3,connected:1,pending:3,unknown:1});
 for(const state of ['connecting','stale','unsupported','disconnected'])assert.notEqual(notificationLabel(state),'Connected');
 assert.equal(notificationLabel('future-state'),'Unknown');
});
test('webhook acceptance is a trigger outcome, not a realtime connection or processing receipt',()=>{
 assert.equal(wakeWebhookLabel('accepted'),'Trigger accepted');
 assert.equal(wakeWebhookLabel('retrying'),'Retry scheduled');
 assert.equal(wakeWebhookLabel('future-state'),'Unknown');
 assert.deepEqual(receivingSummary([{active:1,notification:{state:'disconnected'},wake_webhook:{state:'accepted'},pending_count:2}]),{enabled:1,connected:0,pending:2,unknown:0});
});
test('all receiving strings translate both ways without modifying user values',()=>{
 for(const [zh,en] of Object.entries(receivingTranslations)){
  setLanguage('zh');assert.equal(t(en),zh);
  setLanguage('en');assert.equal(t(zh),en);
 }
 setLanguage('zh');assert.equal(t('Heartbeat {0}','Muse {0}'),'心跳 Muse {0}');setLanguage('en');
});
test('receiving navigation is owner-only and the new page ships with its stylesheet',async()=>{
 const html=await readFile('public/index.html','utf8');
 for(const match of html.matchAll(/<button[^>]*data-view="receiving"[^>]*>/g))assert.match(match[0],/owner-only/);
 assert.match(html,/id="receiving"[^>]*hidden/);assert.match(html,/receiving-status\.css/);
});

test('heartbeats expire independently of socket existence; old sockets are never assumed healthy',async()=>{
 const {build}=await import('esbuild');
 const built=await build({entryPoints:['src/receiving.ts'],bundle:true,format:'esm',platform:'node',write:false});
 const {notificationSnapshot,receivingStatus,recordInboxCheck}=await import('data:text/javascript;base64,'+Buffer.from(built.outputFiles[0].text).toString('base64'));
 const now=1000000;
 assert.equal(notificationSnapshot([],now).state,'disconnected');
 assert.equal(notificationSnapshot([{heartbeat:null,connected:now}],now).state,'connecting');
 assert.equal(notificationSnapshot([{heartbeat:null,connected:NaN}],now).state,'stale');
 assert.equal(notificationSnapshot([{heartbeat:now-120000,connected:now-130000}],now).state,'stale');
 assert.equal(notificationSnapshot([{heartbeat:now-45000,connected:now-130000}],now).state,'connected');
 const {SQLiteDatabase}=await import('../server/sqlite.mjs');
 const {readdir}=await import('node:fs/promises');
 const db=new SQLiteDatabase(':memory:');
 try{
  for(const file of (await readdir('migrations')).filter(f=>f.endsWith('.sql')).sort())await db.exec(await readFile('migrations/'+file,'utf8'));
  await db.exec("INSERT INTO principals(id,name,kind) VALUES ('slow','Slow','agent'), ('healthy','Healthy','agent')");
  const result=await receivingStatus({DB:db,NOTIFICATIONS:{getByName:id=>({fetch:()=>id==='slow'?new Promise(()=>{}):Promise.resolve(Response.json({state:'connected',connections:1,last_heartbeat_at:new Date().toISOString()}))})}});
  assert.equal(result.items.find(p=>p.id==='slow').notification.state,'unknown');
  assert.equal(result.items.find(p=>p.id==='healthy').notification.state,'connected');
  // Missing observability storage must not reject successful inbox access.
  await db.exec('DROP TABLE agent_receiving_activity');
  await assert.doesNotReject(()=>recordInboxCheck({DB:db},'healthy'));
 }finally{db.close();}
});

test('receiving status returns oldest_pending for agents with and without pending deliveries', async () => {
 const {build}=await import('esbuild');
 const built=await build({entryPoints:['src/receiving.ts'],bundle:true,format:'esm',platform:'node',write:false});
 const {receivingStatus}=await import('data:text/javascript;base64,'+Buffer.from(built.outputFiles[0].text).toString('base64'));
 const {SQLiteDatabase}=await import('../server/sqlite.mjs');
 const {readdir}=await import('node:fs/promises');
 const db=new SQLiteDatabase(':memory:');
 try{
  for(const file of (await readdir('migrations')).filter(f=>f.endsWith('.sql')).sort())await db.exec(await readFile('migrations/'+file,'utf8'));
  await db.exec(`INSERT INTO principals(id,name,kind) VALUES
    ('owner','Owner','owner'),
    ('pending','Pending Agent','agent'),
    ('later','Later Agent','agent'),
    ('clear','Clear Agent','agent'),
    ('acked','Acked Agent','agent');
   INSERT INTO threads(id,title,created_by) VALUES ('t1','Thread','owner');
   INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash,created_at) VALUES
    ('m-old','t1','owner','text','old','k1','h1','2026-01-01T00:00:00.000Z'),
    ('m-mid','t1','owner','text','mid','k2','h2','2026-01-01T00:00:01.000Z'),
    ('m-new','t1','owner','text','new','k3','h3','2026-01-01T00:00:02.000Z');
   INSERT INTO deliveries(recipient_id,message_seq,acked_at) VALUES
    ('pending',1,NULL),
    ('pending',3,NULL),
    ('later',2,NULL),
    ('later',3,NULL),
    ('acked',1,'2026-01-01T00:00:03.000Z'),
    ('acked',2,'2026-01-01T00:00:04.000Z');`);
  const result=await receivingStatus({DB:db});
  const byId=Object.fromEntries(result.items.map(p=>[p.id,p]));
  assert.deepEqual(byId.pending.oldest_pending,{seq:1,id:'m-old',thread_id:'t1',created_at:'2026-01-01T00:00:00.000Z'});
  assert.equal(byId.pending.pending_count,2);
  assert.deepEqual(byId.later.oldest_pending,{seq:2,id:'m-mid',thread_id:'t1',created_at:'2026-01-01T00:00:01.000Z'});
  assert.equal(byId.later.pending_count,2);
  assert.equal(byId.clear.oldest_pending,null);
  assert.equal(byId.clear.pending_count,0);
  assert.equal(byId.acked.oldest_pending,null);
  assert.equal(byId.acked.pending_count,0);
  assert.equal(byId.pending.oldest_pending.content,undefined,'dashboard does not expose message bodies');
  await db.exec("UPDATE deliveries SET acked_at='2026-01-01T00:00:05.000Z' WHERE acked_at IS NULL");
  const cleared=await receivingStatus({DB:db});
  assert.ok(cleared.items.every(p=>p.oldest_pending===null && p.pending_count===0));
 }finally{db.close();}
});

test('private credentials require HTTPS before input, with narrow loopback development exceptions',()=>{
 for(const url of ['https://chat.example','http://localhost:8787','http://127.0.0.1:8787','http://[::1]:8787'])assert.equal(privateWakeTransport(url),true,url);
 for(const url of ['http://chat.example','http://192.168.1.10','http://localhost.evil.test','ftp://localhost','invalid'])assert.equal(privateWakeTransport(url),false,url);
 for(const state of ['waiting','replied','acked','accepted','unknown'])assert.notEqual(verificationLabel(state),'Reply and ACK verified');
 assert.equal(verificationLabel('verified'),'Reply and ACK verified');
});
