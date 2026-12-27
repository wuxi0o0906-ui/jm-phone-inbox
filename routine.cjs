'use strict';
// Shared by the page and the Worker. Ambiguous prose stays available to the model.
(function(root){
 const digits='零一二三四五六七八九';
 const num=s=>{
  if(!s)return 0;
  if(s.length>1&&s.startsWith('零'))s=s.slice(1);
  if(/^\d+$/.test(s))return Number(s);
  if(s==='两')return 2;
  const parts=s.split('十');
  if(parts.length===2)return (parts[0]?digits.indexOf(parts[0]):1)*10+(parts[1]?digits.indexOf(parts[1]):0);
  return digits.indexOf(s);
 };
 const clock=/(凌晨|清晨|早上|早晨|早|上午|中午|下午|傍晚|晚上|晚间|晚|夜里)?\s*([0-9零一二三四五六七八九十两]{1,3})(?:[:：]([0-9]{1,2})|[点时](半|[0-9零一二三四五六七八九十]{1,3}分?)?)/g;
 function parse(text){
  const src=String(text||'').slice(0,600).replace(/星期|礼拜/g,'周').replace(/[–—]/g,'-');
  const result={ranges:[],weekendOff:/双休|周末(?:不上班|休息|放假)/.test(src)};
  const marks=[...src.matchAll(clock)],points={};
  const kinds=[['sleep',/睡觉|入睡|睡眠|就寝|睡下|上床|睡$/],['wake',/起床|起身|醒来|睡醒|起$/],
   ['end',/下班|收工|放学|结束工作/],['start',/上班|工作|开工|上课|学习/],
   ['break',/午休|午饭|午餐/],['resume',/复工|继续工作|下午上班/]];
  let days='all';
  for(let i=0;i<marks.length;i++){
   const m=marks[i],prior=marks[i-1],from=m.index+m[0].length;
   const prefix=src.slice(prior?prior.index+prior[0].length:0,m.index);
   const label=prefix.split(/[，,。；;\n]/).at(-1).trim();
   if(/周末|周六日/.test(label))days='weekend';
   else if(/工作日|周一(?:到|至|[-~])周?五/.test(label))days='weekday';
   else if(/每天|每日/.test(label))days='all';
   else if(/周[一二三四五六日天]/.test(label))days='unknown';
   const between=src.slice(from,marks[i+1]?.index??src.length).trim();
   const after=between.split(/[，,。；;\n]/)[0];
   let h=num(m[2]),min=m[4]==='半'?30:num(m[3]||m[4]?.replace('分',''));
   if(h<0||h>24||min<0||min>=60||h===24&&min!==0)continue;
   const range=/^\s*(?:至|到|[-~—～])\s*$/.test(prefix);
   const period=m[1]||(range&&prior?.[1]&&(/下午|中午/.test(prior[1])||(/晚上|傍晚|晚间|晚/.test(prior[1])&&h>=6))?prior[1]:'');
   if((h<12&&(/下午|晚上|傍晚|晚间|晚/.test(period)||period==='中午'&&h<=5))||(period==='夜里'&&h>=6&&h<12))h+=12;
   if(h===12&&/凌晨|晚上|夜里/.test(period))h=0;
   const t=(h%24)*60+min;
   m.t=t;m.label=label;
   if(days==='unknown'||/不固定|不一定|不睡|不上班|不工作|随机|轮班/.test(label+after))continue;
   if(range&&prior?.t!=null){
    const kind=/午休|午餐|午饭/.test(after+prior.label)?'break':/睡|就寝/.test(after+prior.label)?'sleep':/工作|上班|上课|学习/.test(after+prior.label)?'work':null;
    if(kind)add(kind,prior.t,t,days);
    continue;
   }
   if(/^(?:至|到|[-~—～])$/.test(between))continue;
   const kind=kinds.find(([k,r])=>r.test(after))?.[0]||kinds.find(([k,r])=>r.test(label))?.[0];
   if(!kind)continue;
   const group=points[days]??={};
   if(kind==='start'&&group.break!=null&&group.start!=null)group.resume=t;
   else group[kind]=t;
  }
  function add(kind,a,b,days){
   if(a==null||b==null||a===b)return;
   const duration=(b-a+1440)%1440;
   if(duration>(kind==='sleep'?840:960))return;
   result.ranges.push({kind,a,b,days});
  }
  for(const [days,p] of Object.entries(points)){
   add('sleep',p.sleep,p.wake,days);
   add('work',p.start,p.end,days);
   if(p.break!=null)add('break',p.break,p.resume??(p.break+60)%1440,days);
  }
  return result;
 }
 const cache=new Map();
 function inspect(text,time,day,now=Date.now()){
  if(!text||!time)return {sleep:0,work:false};
  let hit=cache.get(text);
  if(!hit||hit.until<=now){
   if(cache.size>=64)cache.delete(cache.keys().next().value);
   hit={plan:parse(text),until:now+600000};cache.set(text,hit);
  }
  const {ranges,weekendOff}=hit.plan;
  const [h,m]=time.split(':').map(Number),t=h*60+m;
  let sleep=0,work=false,rest=false;
  for(const {kind,a,b,days} of ranges){
   if(!(a<b?t>=a&&t<b:t>=a||t<b))continue;
   const dow=(day+(a>b&&t<b?6:7))%7,weekend=dow===0||dow===6;
   if(days==='weekday'&&weekend||days==='weekend'&&!weekend)continue;
   if(kind==='sleep')sleep=Math.max(sleep,(b-t+1440)%1440);
   if(kind==='break')rest=true;
   if(kind==='work'&&!(weekendOff&&weekend&&days!=='weekend'))work=true;
  }
  return {sleep,work:work&&!rest};
 }
 const api={parse,inspect};
 if(typeof module==='object'&&module.exports)module.exports=api;
 else root.JmRoutine=api;
})(globalThis);
