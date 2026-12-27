const day=86400000,week=7*day,utf8=new TextEncoder();
const check=v=>{if(!v)throw Error('invalid snapshot')};
function encode(bytes){
 let binary='';
 for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));
 return btoa(binary);
}
const decode=s=>Uint8Array.from(atob(s),v=>v.charCodeAt(0));
export class Snapshots{
 constructor(box){
  this.box=box;
  this.rows=box.rows.bind(box);
  this.rows("CREATE TABLE IF NOT EXISTS pace(chat TEXT PRIMARY KEY,series TEXT,revision INTEGER,seen INTEGER,version INTEGER,asleep INTEGER)");
 }
 async init(storage){
  let key=await storage.get('snapshot-key-v1');
  if(!key){
   key=crypto.getRandomValues(new Uint8Array(32));
   await storage.put('snapshot-key-v1',key);
  }
  this.key=await crypto.subtle.importKey('raw',key,'AES-GCM',false,['encrypt','decrypt']);
 }
 async seal(job){
  if(!job.series)return JSON.stringify(job);
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const data=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:utf8.encode(job.id)},this.key,utf8.encode(JSON.stringify(job)));
  return JSON.stringify({iv:encode(iv),sealed:encode(new Uint8Array(data))});
 }
 async read(row){
  const v=JSON.parse(row.data);
  if(!v.sealed)return v;
  const bytes=await crypto.subtle.decrypt({name:'AES-GCM',iv:decode(v.iv),additionalData:utf8.encode(row.id)},this.key,decode(v.sealed));
  return JSON.parse(new TextDecoder().decode(bytes));
 }
 get(chat){return this.rows('SELECT * FROM pace WHERE chat=?',chat)[0]}
 forget(chat){this.rows("DELETE FROM pace WHERE ?='' OR chat=?",chat||'',chat||'')}
 start(job,now){
  this.rows('INSERT OR REPLACE INTO pace VALUES(?,?,?,?,0,0)',job.chat,job.series,job.revision||0,now);
 }
 sleep(now){
  this.rows("DELETE FROM queue WHERE kind IN ('later','deferred','acting') AND chat IN (SELECT chat FROM pace WHERE asleep=0 AND seen<=?)",now-week);
  this.rows('UPDATE pace SET asleep=1 WHERE asleep=0 AND seen<=?',now-week);
 }
 heartbeat(){
  const now=Date.now();
  this.sleep(now);
  this.rows('UPDATE pace SET seen=? WHERE asleep=0',now);
  return this.rows('SELECT chat,series,revision,version,asleep FROM pace');
 }
 async update(input,route,subscription){
  const {chat,series,version,life,sub,delay,title}=input;
  const state=this.get(chat);
  if(!state||state.series!==series||state.revision!==input.revision)return {inactive:true};
  check(Number.isSafeInteger(version)&&version>0);
  if(version<=state.version)return {stale:true,version:state.version};
  check(Number.isSafeInteger(delay)&&delay>=60000&&delay<=week);
  check(life&&Array.isArray(life.recent)&&life.recent.length<=30&&typeof life.routine==='string'&&life.routine.length<=600);
  check(typeof title==='string'&&typeof life.personaHash==='string'&&life.personaHash.length===64);
  subscription(sub);
  const row=this.rows('SELECT * FROM queue WHERE chat=?',chat)[0];
  if(row&&!['later','deferred'].includes(row.kind))return {busy:true};
  const now=Date.now();
  let job;
  if(state.asleep){
   if(row||!input.wake)return {wake:true};
   const cfg=route(input.wake);
   job={...cfg,chat,series,id:crypto.randomUUID(),revision:state.revision,round:1,thread:[],anchor:input.anchor||0,skips:0};
  }else{
   if(!row)return {inactive:true};
   job=await this.read(row);
  }
  check(job.series===series);
  if(life.persona==null){
   if(!job.life||job.life.personaHash!==life.personaHash)return {full:true};
   life.persona=job.life.persona;
  }
  check(typeof life.persona==='string'&&life.persona.length<=24000);
  const due=!row||job.delay!==delay?now+delay:row.due;
  Object.assign(job,{replyMax:input.replyMax??job.replyMax,life:{...life,sync:true,continuous:true,recheck:true},delay,title,sub,until:now+week});
  const sealed=await this.seal(job);
  // Stop, new chat or another snapshot can win during Web Crypto. Never resurrect it.
  const latest=this.get(chat);
  if(!latest||latest.series!==series)return {inactive:true};
  if(version<=latest.version)return {stale:true,version:latest.version};
  if(latest.asleep!==state.asleep)return {busy:true};
  if(row){
   const saved=this.rows("UPDATE queue SET data=?,due=? WHERE id=? AND kind IN ('later','deferred') AND data=? RETURNING id",sealed,due,row.id,row.data);
   if(!saved.length)return {busy:true};
  }else{
   if(this.rows('SELECT id FROM queue WHERE chat=?',chat).length)return {busy:true};
   if(this.rows('SELECT count(*) n FROM queue')[0].n>=30)return {busy:true};
   this.rows("INSERT INTO queue VALUES(?,?,?,'later',?)",job.id,chat,due,sealed);
  }
  this.rows('UPDATE pace SET version=?,seen=?,asleep=0 WHERE chat=?',version,now,chat);
  return {ok:true,version};
 }
}
