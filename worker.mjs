// Independent wire protocol. No upstream proxy, subscription store or shared API keys.
import {DurableObject} from 'cloudflare:workers';
import {buildPushPayload} from '@block65/webcrypto-web-push';
import {Snapshots} from './snapshots.mjs';
import rhythm from './rhythm.cjs';
const base='https://cc4-cn.ikun.party/v1';
const json=(data,status=200)=>Response.json(data,{status});
const valid=v=>{if(!v)throw Error('invalid')};
// Back off only on explicit provider rejection. A timeout has unknown delivery status.
function retryAt(response,now){
 if(response.status!==429&&![500,502,503,504].includes(response.status))return;
 const value=response.headers.get('Retry-After');
 const after=value&&/^\d+$/.test(value)?now+Number(value)*1000:Date.parse(value||'');
 const due=Math.max(now+30000,Number.isFinite(after)?after:0);
 if(due<=now+600000)return due;
}
// Keep each queued job bound to the API selected when it was submitted.
function isMainBase(value){
 return typeof value==='string' && /^https:\/\/cc[0-9]+(-cn)?\.ikun\.party\/v1$/.test(value);
}
function mainBase(value){
 valid(isMainBase(value));
 return value;
}
function secondaryBase(value){
 valid(typeof value==='string'&&value.length<=2048);
 const u=new URL(value);
 valid(u.protocol==='https:'&&!u.username&&!u.password&&!u.search&&!u.hash);
 valid(/^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/.test(u.hostname)&&!/(^|\.)(localhost|local|internal|lan|home|arpa)$/.test(u.hostname));
 return u.origin+u.pathname.replace(/\/+$/,'');
}
function subscription(s){
 const u=new URL(s.endpoint);
 valid(u.protocol==='https:'&&!u.username&&!u.password&&!u.port&&/^(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|(?:[a-z0-9-]+\.)*push\.apple\.com|(?:[a-z0-9-]+\.)+notify\.windows\.com)$/.test(u.hostname));
 valid(s.keys?.auth&&s.keys.p256dh&&s.endpoint.length<2048);
}
const b64=buf=>btoa(String.fromCharCode(...new Uint8Array(buf))).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
function wakeRoute(cfg){
 valid(typeof cfg.key==='string'&&cfg.key.length>0&&cfg.key.length<=512&&typeof cfg.model==='string'&&cfg.model.length>0);
 return {key:cfg.key,payload:{model:cfg.model},mainBase:cfg.secondary?null:mainBase(cfg.endpoint),
  secondaryBase:cfg.secondary?secondaryBase(cfg.endpoint):null};
}
export default {
 async fetch(req,env){
  const origin=req.headers.get('Origin')||'';
  if(!origin.startsWith('https://'))return new Response('JiuMi Phone · 请回到通知设置连接',{status:200});
  const headers={'Access-Control-Allow-Origin':origin,'Access-Control-Allow-Headers':'Authorization, Content-Type, X-JM-Pair','Access-Control-Allow-Methods':'POST, OPTIONS','Cache-Control':'no-store','Vary':'Origin'};
  if(req.method==='OPTIONS')return new Response(null,{headers});
  const respond=r=>new Response(r.body,{status:r.status,headers:{...headers,'Content-Type':'application/json'}});
  if(!env.JM_PAIR||!/^[a-f0-9]{64}$/.test(env.JM_PAIR)||req.headers.get('X-JM-Pair')!==env.JM_PAIR)return respond(json({error:'pair'},403));
  const token=req.headers.get('Authorization')||'';
  if(req.method!=='POST'||!/^Bearer [a-f0-9]{64}$/.test(token))return respond(json({},401));
  if(Number(req.headers.get('Content-Length'))>1500000)return respond(json({},413));
  const id=env.BOX.idFromName(b64(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(origin+token))));
  try{return respond(await env.BOX.get(id).fetch(req))}catch{return respond(json({},500))}
 }
};
export class PhoneBox extends DurableObject{
 constructor(ctx,env){
  super(ctx,env);this.db=ctx.storage.sql;
  this.db.exec('CREATE TABLE IF NOT EXISTS queue(id TEXT PRIMARY KEY,chat TEXT,due INTEGER,kind TEXT,data TEXT)');
  this.db.exec('CREATE TABLE IF NOT EXISTS inbox(id TEXT PRIMARY KEY,expires INTEGER,data TEXT)');
  this.db.exec('CREATE TABLE IF NOT EXISTS push_retry(id TEXT PRIMARY KEY,chat TEXT,due INTEGER,data TEXT)');
  this.db.exec('CREATE TABLE IF NOT EXISTS receipts(id TEXT PRIMARY KEY,expires INTEGER)');
  this.db.exec('CREATE INDEX IF NOT EXISTS receipts_expiry ON receipts(expires)');
  this.db.exec('CREATE INDEX IF NOT EXISTS inbox_expiry ON inbox(expires)');
  this.sending=new Map();this.snapshots=new Snapshots(this);
  ctx.blockConcurrencyWhile(async()=>{
   await this.snapshots.init(ctx.storage);
   this.vapid=await ctx.storage.get('push');
   if(!this.vapid){
    const k=await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign','verify']);
    this.vapid={publicKey:b64(await crypto.subtle.exportKey('raw',k.publicKey)),privateKey:(await crypto.subtle.exportKey('jwk',k.privateKey)).d};
    await ctx.storage.put('push',this.vapid);
   }
  });
 }
 rows(q,...args){return this.db.exec(q,...args).toArray()}
 async schedule(){
  const time=this.rows("SELECT min(t) t FROM (SELECT min(due) t FROM queue UNION ALL SELECT min(expires) t FROM inbox UNION ALL SELECT min(expires) t FROM receipts UNION ALL SELECT min(due) t FROM push_retry UNION ALL SELECT min(seen)+604800000 t FROM pace WHERE asleep=0)")[0]?.t;
  if(time)await this.ctx.storage.setAlarm(Math.max(Date.now()+10,time));
  else await this.ctx.storage.deleteAlarm();
 }
 async push(sub,message){
  subscription(sub);
  const opts=await buildPushPayload({data:JSON.stringify(message),options:{ttl:3600,urgency:message.follow?'normal':'high'}},sub,{...this.vapid,subject:'https://github.com/xiaowen-xx'});
  return fetch(sub.endpoint,{...opts,redirect:'manual',signal:AbortSignal.timeout(12000)});
 }
 async deliver(sub,message){
  const {id,chat}=message;
  this.sending.set(id,{chat,follow:message.follow});
  try{
   const response=await this.push(sub,message);
   const due=retryAt(response,Date.now());
   if(!due||!this.sending.has(id)||!this.rows('SELECT 1 FROM inbox WHERE id=?',id).length)return;
   // Never copy the model key or prompt into a notification retry.
   const target={endpoint:sub.endpoint,keys:{auth:sub.keys.auth,p256dh:sub.keys.p256dh}};
   this.rows('INSERT OR REPLACE INTO push_retry VALUES(?,?,?,?)',id,chat,due,JSON.stringify({sub:target,message}));
   await this.schedule();
  }finally{this.sending.delete(id)}
 }
 async fetch(req){
  try{
   const path=new URL(req.url).pathname,b=await req.json();
   if(path==='/config')return json({publicKey:this.vapid.publicKey,base,version:2,secondary:true,mainRouting:true,continuous:true,recheck:true,snapshots:1,inboxDays:28,receiptDays:7});
   if(path==='/heartbeat'){
    const roles=this.snapshots.heartbeat();
    if(roles.length)await this.schedule();
    return json({roles});
   }
   if(path==='/snapshot'){
    const result=await this.snapshots.update(b,wakeRoute,subscription);
    if(result.ok)await this.schedule();
    return json(result);
   }
   if(path==='/test'){
    const r=await this.push(b.sub,{test:true,id:crypto.randomUUID()});
    if(r.status===404||r.status===410)return json({error:'expired'},410);
    return r.ok?json({ok:true}):json({error:'push'},502);
   }
   this.rows('DELETE FROM inbox WHERE expires<=?',Date.now());
   if(path==='/inbox'){
    const rows=this.rows('SELECT id,chat,kind FROM queue');
    const after=Number.isSafeInteger(b.after)&&b.after>0?b.after:0;
    const page=this.rows('SELECT rowid AS seq,data FROM inbox WHERE rowid>? ORDER BY rowid LIMIT 11',after);
    const next=page.length>10?page[9].seq:null;
    const records=page.slice(0,10).map(r=>JSON.parse(r.data));
    return json({running:rows.filter(x=>!['later','deferred'].includes(x.kind)).map(x=>x.id),planned:rows.filter(x=>['later','deferred','acting'].includes(x.kind)).map(x=>x.chat),records,next});
   }
   if(path==='/ack'){
    // Acknowledge only once. Retain no answer, chat or key in the receipt.
    this.rows('INSERT OR IGNORE INTO receipts SELECT id,min(expires,?) FROM inbox WHERE id=?',Date.now()+604800000,b.id);
    this.rows('DELETE FROM inbox WHERE id=?',b.id);
    this.rows('DELETE FROM push_retry WHERE id=?',b.id);
    await this.schedule();
    return json({ok:true});
   }
   if(path==='/stop'){
    if(b.series&&this.snapshots.get(b.chat)?.series!==b.series)return json({inactive:true});
    this.snapshots.forget(b.chat);
    for(const [id,p] of this.sending)
     if((!b.chat||p.chat===b.chat)&&(!b.onlyLater||p.follow))this.sending.delete(id);
    this.rows("DELETE FROM push_retry WHERE (?='' OR chat=?) AND (?=0 OR json_extract(data,'$.message.follow')=1)",b.chat||'',b.chat||'',b.onlyLater?1:0);
    this.rows("DELETE FROM queue WHERE (?='' OR chat=?) AND (kind IN ('later','deferred','acting') OR ?=1)",b.chat||'',b.chat||'',b.abort?1:0);
    for(const row of this.rows("SELECT id,data FROM queue WHERE (?='' OR chat=?)",b.chat||'',b.chat||'')){
     const job=JSON.parse(row.data);job.delay=0;if(!b.onlyLater)job.silent=true;
     this.rows('UPDATE queue SET data=? WHERE id=?',JSON.stringify(job),row.id);
    }
    await this.schedule();return json({ok:true});
   }
   if(path==='/result'){
    const row=this.rows('SELECT data FROM inbox WHERE id=?',b.id)[0];
    if(row){const data=JSON.parse(row.data);return json({...data,planned:this.rows("SELECT 1 FROM queue WHERE chat=? AND kind IN ('later','deferred','acting')",data.chat).length>0})}
    return json({pending:this.rows('SELECT 1 FROM queue WHERE id=?',b.id).length>0});
   }
   b.series=b.life?.sync===true&&b.delay?b.id:null;
   b.round=0;b.thread=[];b.until=Date.now()+604800000;
   const secondary=path==='/reply-secondary';
   const routed=path==='/reply-main';
   if(routed && !isMainBase(b.mainBase))return json({error:'main-route'},422);
   b.mainBase=secondary?null:routed?b.mainBase:base;
   b.secondaryBase=secondary?secondaryBase(b.secondaryBase):null;
   valid((secondary||routed||path==='/reply')&&typeof b.chat==='string'&&/^[\w-]{1,80}$/.test(b.chat)&&/^[a-f0-9-]{36}$/.test(b.id)&&typeof b.key==='string'&&b.key.length<=512&&Array.isArray(b.payload.messages));
   subscription(b.sub);
   if(this.rows('SELECT id FROM receipts WHERE id=? AND expires>?',b.id,Date.now()).length)return json({received:true},409);
   const existing=this.rows('SELECT chat FROM queue WHERE id=?',b.id)[0];
   const saved=this.rows('SELECT data FROM inbox WHERE id=?',b.id)[0];
   if(existing||saved){
    const chat=existing?existing.chat:JSON.parse(saved.data).chat;
    return chat===b.chat?json({pending:true},202):json({},409);
   }
   if(this.rows("SELECT 1 FROM queue WHERE chat=? AND kind IN ('instant','working')",b.chat).length)return json({},409);
   valid(this.rows('SELECT count(*) n FROM queue WHERE chat<>?',b.chat)[0].n<30);
   this.snapshots.forget(b.chat);
   this.rows('DELETE FROM queue WHERE chat=?',b.chat);
   this.rows("INSERT INTO queue VALUES(?,?,?,'instant',?)",b.id,b.chat,Date.now(),JSON.stringify(b));
   await this.schedule();return json({pending:true},202);
  }catch{return json({},400)}
 }
 async alarm(){
  const now=Date.now();
  this.rows('DELETE FROM inbox WHERE expires<=?',now);
  this.rows('DELETE FROM receipts WHERE expires<=?',now);
  this.snapshots.sleep(now);
  const retry=this.rows('SELECT * FROM push_retry WHERE due<=? ORDER BY due LIMIT 1',now)[0];
  if(retry){
   this.rows('DELETE FROM push_retry WHERE id=?',retry.id);
   if(now-retry.due<600000&&this.rows('SELECT 1 FROM inbox WHERE id=?',retry.id).length){
    const {sub,message}=JSON.parse(retry.data);
    try{await this.push(sub,message)}catch{} // One retry only. The inbox remains available.
   }
   return this.schedule();
  }
  const row=this.rows('SELECT * FROM queue WHERE due<=? ORDER BY due LIMIT 1',now)[0];
  if(!row)return this.schedule();
  const follow=['later','deferred'].includes(row.kind);
  const discard=()=>{
   this.rows('DELETE FROM queue WHERE id=?',row.id);
   this.snapshots.forget(row.chat);
   return this.schedule();
  };
  if(['working','acting'].includes(row.kind))return discard();
  let b;
  try{b=follow?await this.snapshots.read(row):JSON.parse(row.data)}
  catch{
   if(!this.rows('SELECT id FROM queue WHERE id=? AND data=?',row.id,row.data).length)return this.schedule();
   return discard();
  }
  if(!this.rows('SELECT id FROM queue WHERE id=? AND data=? AND kind=?',row.id,row.data,row.kind).length)return this.schedule();
  const state=follow&&b.series?this.snapshots.get(row.chat):null;
  if(!state&&(now-row.due>3600000||follow&&now>=b.until))return discard();
  if(state)b.until=state.seen+604800000;
  if(follow){
   const wait=rhythm.quiet(b.life||{},now);
   const idle=state&&now-state.seen>=86400000;
   let due=Math.max(now+wait*60000,idle?(b.lastEval||state.seen)+21600000:0);
   // Give a work period one chance to defer, never an unbounded lottery.
   if(due===now&&row.kind==='later'&&rhythm.activity(b.life||{},now).work&&Math.random()<0.65){
    const deferred=this.rows("UPDATE queue SET kind='deferred',due=? WHERE id=? AND kind='later' RETURNING id",now+3600000,row.id);
    if(deferred.length)return this.schedule();
   }
   if(due>now){
    if(!state&&due>=b.until)return discard();
    this.rows('UPDATE queue SET due=? WHERE id=?',due,row.id);return this.schedule();
   }
  }
  this.rows('UPDATE queue SET kind=?,due=? WHERE id=?',follow?'acting':'working',now+240000,row.id);
  await this.schedule();
  let answer,failed=false;
  try{
   const {model,temperature,max_tokens,messages}=follow?rhythm.payload(b):b.payload;
   const endpoint=b.secondaryBase?secondaryBase(b.secondaryBase):mainBase(b.mainBase??base);
   const response=await fetch(endpoint+'/chat/completions',{method:'POST',headers:{Authorization:'Bearer '+b.key,'Content-Type':'application/json'},body:JSON.stringify({model,temperature,max_tokens,messages,stream:false}),redirect:'manual',signal:AbortSignal.timeout(195000)});
   valid(response.ok);answer=(await response.json()).choices?.[0]?.message?.content;
   valid(typeof answer==='string'&&answer.trim()&&answer.length<400000);
  }catch{failed=true}
  const current=this.rows('SELECT data FROM queue WHERE id=?',row.id)[0];
  if(!current)return this.schedule();
  if(!follow)Object.assign(b,JSON.parse(current.data));
  const created=Date.now();
  const decision=follow&&!failed?rhythm.parse(answer):null;
  const skipped=follow&&b.life?.continuous===true&&b.life?.recheck===true&&
   Array.isArray(decision?.replies)&&decision.replies.length===0;
  if(follow&&(failed||created>=b.until||decision.stopContact===true||
    (!skipped&&(!rhythm.followText(answer)||rhythm.quiet(b.life||{},created)))))return discard();
  let next=!failed&&rhythm.next(b,answer,created),packed,job;
  if(next){
   job={...next.job,id:crypto.randomUUID(),payload:{model:b.payload.model}};
   try{packed=await this.snapshots.seal(job)}catch{next=null}
   const latest=this.rows('SELECT data FROM queue WHERE id=?',row.id)[0];
   if(!latest)return this.schedule();
   if(latest.data!==current.data){
    if(follow)return this.schedule();
    Object.assign(b,JSON.parse(latest.data));next=null;
   }
  }
  this.rows('DELETE FROM queue WHERE id=?',row.id);
  if(!skipped){
   const record={id:b.id,chat:b.chat,revision:b.revision,anchor:b.anchor,created,answer:failed?'':answer,failed,follow};
   this.rows('INSERT INTO inbox VALUES(?,?,?)',b.id,created+28*86400000,JSON.stringify(record));
  }
  if(next){
   if(job.series&&!follow)this.snapshots.start(job,created);
   this.rows("INSERT INTO queue VALUES(?,?,?,'later',?)",job.id,b.chat,next.time,packed);
  }else this.snapshots.forget(row.chat);
  await this.schedule();
  if(skipped)return;
  if(!b.silent)try{
   const message=rhythm.notices(b,answer,follow,failed);
   if(message.count)await this.deliver(b.sub,message);
  }catch{}
 }
}

