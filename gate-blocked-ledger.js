'use strict';
/*
 * Separate forward-only ledger of LIVE observed reasonable-buy zones blocked by
 * the existing official hard Gate.  A blocked price is hypothetical, never an
 * order, confirmation or fill. Historical prices are used only after maturity.
 */
const TREND=require('./trend-forward-ledger');
const CODES=['0050','0056','00878','00919'];
const VERSION='gate-blocked-forward-v1';
const RECORD_CODE='__GATE_BLOCKED__';
const LEASE_ID='__GATE_BLOCKED_SCAN_LEASE__';
const finite=x=>x!==null&&x!==undefined&&x!==''&&Number.isFinite(Number(x));
const positive=x=>finite(x)&&Number(x)>0;
const round=x=>finite(x)?Number(Number(x).toFixed(4)):null;
const validDay=d=>/^20\d{2}-\d{2}-\d{2}$/.test(String(d||''));
function observationCandidates(code,model,quote,data,{day,nowMs=Date.now()}={}){
 if(!CODES.includes(code)||!validDay(day)||!Number.isFinite(nowMs))return[];
 if(data?.modelFreshByCode?.[code]!==true||!TREND.quoteValid(quote,day,nowMs))return[];
 if(!model||model.modelVariant!=='official'||model.hardVeto!==true||
   !/至少兩項(?:獨立)?急殺/.test(String(model.hardVetoReason||''))||
   model.referenceReliable===false||model.corporateActionReferenceMissing===true)return[];
 const generated=Date.parse(data?.fetchedAt||'');
 if(!Number.isFinite(generated)||generated>nowMs+15000||nowMs-generated>110000)return[];
 const current=Number(quote.last);
 // Recheck the actual quote and official model calculated from this observation.
 if(!positive(model.price)||Math.abs(Number(model.price)-current)>Math.max(.02,current*.0006))return[];
 const zones=[model.raw?.first,model.raw?.second,model.raw?.third];
 const independent=data?.researchGateAudit?.[code],out=[];
 for(let j=0;j<3;j++){
  const z=zones[j];
  if(!positive(z?.low)||!positive(z?.high)||z.high<z.low||current<z.low||current>z.high)continue;
  const layer=j+1;
  out.push({
   id:eventId(code,day,layer),version:VERSION,code,day,layer,
   observedAt:new Date(nowMs).toISOString(),quoteFetchedAt:quote.serverFetchedAt,
   quoteTime:quote.time||null,source:String(quote.source||'').slice(0,100),
   price:round(current),zone:{low:round(z.low),high:round(z.high)},
   initialDecision:'BLOCKED_HARD_GATE',observationType:'INSIDE_ZONE',comparisonEligible:true,officialScore:finite(model.score)?Number(model.score):null,
   officialHardGate:true,reason:String(model.hardVetoReason).slice(0,180),
   environmentScore:finite(model.environmentScore)?Number(model.environmentScore):null,
   healthScore:finite(model.health?.score)?Number(model.health.score):null,
   healthUsable:model.health?.usable===true,chaseRisk:finite(model.chaseRisk)?Number(model.chaseRisk):null,
   officialModelVariant:'official',independentGateAudit:independent?{
    originalCount:independent.existing?.flagCount??null,
    independentCount:independent.independent?.flagCount??null,
    hits:(independent.flags||[]).filter(x=>x.hit).map(x=>x.id)
   }:null,
   // This is LIVE observed quote in a zone, NOT the user browser's two-cycle
   // CONFIRMED_IN, and NOT a guaranteed executable market price.
   evidence:'LIVE_QUOTE_INSIDE_ZONE_NOT_CONFIRMED',
   entryBasis:'hypothetical-observed-live-quote-no-execution',
   classification:'FORWARD_SHADOW_ONLY'
  });
 }
 return out;
}
// Research-only crossing detector. Requires two distinct, verified live snapshots.
function crossingCandidates(code,previous,current,{day,nowMs=Date.now()}={}){
 const p=previous?.quotes?.[code],q=current?.quotes?.[code],m=current?.models?.[code],old=previous?.models?.[code];
 if(!CODES.includes(code)||!validDay(day)||!TREND.quoteValid(p,day,nowMs)||!TREND.quoteValid(q,day,nowMs))return[];
 const t0=Date.parse(p.time||''),t1=Date.parse(q.time||'');
 if(!(t1>t0&&t1-t0<=90000)||previous?.modelFreshByCode?.[code]!==true||current?.modelFreshByCode?.[code]!==true||m?.modelVariant!=='official'||old?.modelVariant!=='official'||m?.hardVeto!==true||!/至少兩項(?:獨立)?急殺/.test(String(m.hardVetoReason||''))||m.referenceReliable===false||m.corporateActionReferenceMissing===true||old.referenceReliable===false||old.corporateActionReferenceMissing===true)return[];
 if(!positive(m.price)||!positive(old.price)||Math.abs(Number(m.price)-Number(q.last))>Math.max(.02,Number(q.last)*.0006)||Math.abs(Number(old.price)-Number(p.last))>Math.max(.02,Number(p.last)*.0006))return[];
 return ['first','second','third'].flatMap((key,j)=>{
  const z=old.raw?.[key],next=m.raw?.[key];
  if(!positive(z?.low)||!positive(z?.high)||z.high<z.low||!positive(next?.low)||!positive(next?.high)||next.high<next.low||!(Number(p.last)>Math.max(z.high,next.high)&&Number(q.last)<Math.min(z.low,next.low)))return[];
  return [{id:eventId(code,day,j+1)+'_CROSS',version:VERSION,code,day,layer:j+1,observedAt:new Date(nowMs).toISOString(),observationType:'CROSSED_ZONE',comparisonEligible:false,previousPrice:round(p.last),price:round(q.last),previousQuoteTime:p.time,quoteTime:q.time,zone:{low:round(z.low),high:round(z.high)},currentZone:{low:round(next.low),high:round(next.high)},evidence:'TWO_LIVE_QUOTES_BRACKET_ZONE_NO_FILL',classification:'FORWARD_SHADOW_ONLY'}];
 });
}
// Experimental B cohort: forward-only observed recovery, not an execution signal.
function recoveryObservation(code,data,state,{day,nowMs=Date.now()}={},minRebound=0.8){
 const q=data?.quotes?.[code],m=data?.models?.[code],t=Date.parse(q?.time||''),generated=Date.parse(data?.fetchedAt||'');
 if(!CODES.includes(code)||!validDay(day)||!TREND.quoteValid(q,day,nowMs)||data?.modelFreshByCode?.[code]!==true||m?.modelVariant!=='official'||m.referenceReliable===false||m.corporateActionReferenceMissing===true||!positive(m.price)||Math.abs(Number(m.price)-Number(q.last))>Math.max(.02,Number(q.last)*.0006)||!Number.isFinite(t)||!Number.isFinite(generated)||generated>nowMs+15000||nowMs-generated>110000)return {state,event:null};
 const blocked=m.hardVeto===true&&/至少兩項(?:獨立)?急殺/.test(String(m.hardVetoReason||''));
 const price=Number(q.last);
 const pct=v=>positive(v?.last)&&positive(v?.prevClose)?round((v.last/v.prevClose-1)*100):null;
 const b=data?.context?.breadth;
 const market={marketPct:data.marketFresh===true?pct(data.market):null,tsmcPct:data.marketFresh===true?pct(data.tsmc):null,breadthRatio:b?.usableForModel===true&&finite(b.ratio)?Number(b.ratio):null,gateCount:finite(m.riskGate?.independent?.count)?Number(m.riskGate.independent.count):null};
 let s=state?.day===day?{...state}:null;
 if(!blocked)return {state:null,event:null};
 if(!s||t-s.lastTime>90000)s={day,firstTime:t,firstPrice:price,low:price,lowTime:t,lastTime:t,count:1,emitted:false,initialMarket:market,lowMarket:market};
 else if(t<=s.lastTime)return {state:s,event:null};
 else {s.lastTime=t;s.count++;if(price<=s.low){s.low=price;s.lowTime=t;s.lowMarket=market;}}
 const rebound=(price/s.low-1)*100;
 if(s.emitted||s.count<3||t-s.lowTime<120000||rebound<minRebound)return {state:s,event:null};
 s.emitted=true;
 return {state:s,event:{id:'__GATE_RECOVERY_B_'+code+'_'+day.replaceAll('-',''),version:'gate-recovery-shadow-v1',code,day,observedAt:new Date(nowMs).toISOString(),quoteTime:q.time,price:round(price),observedLow:round(s.low),lowTime:new Date(s.lowTime).toISOString(),reboundPct:round(rebound),firstBlockedPrice:round(s.firstPrice),sampleCount:s.count,marketAtStart:s.initialMarket,marketAtLow:s.lowMarket,marketAtRecovery:market,marketRepair:Object.fromEntries(Object.keys(market).map(k=>[k,finite(market[k])&&finite(s.lowMarket?.[k])?round(market[k]-s.lowMarket[k]):null])),observationType:'RECOVERY_B',classification:'FORWARD_SHADOW_ONLY',thresholds:{minReboundPct:minRebound,minSinceLowMs:120000,maxGapMs:90000},evidence:'OBSERVED_ETF_REBOUND_WHILE_CRASH_GATE_ACTIVE_NOT_FILL'}};
}
// C precursor: first observed hard-Gate clearance after a verified crash episode.
// Parallel forward-only rebound experiments; reuse existing verified observation logic.
function parallelRecovery(code,data,state,opts){
 const thresholds=[0.5,0.8,1,1.5],next={},events=[];
 for(const threshold of thresholds){
  const key=String(threshold),result=recoveryObservation(code,data,state?.[key],opts,threshold);
  next[key]=result.state;
  if(result.event)events.push({...result.event,id:'__GATE_SIM_REBOUND_'+code+'_'+opts.day.replaceAll('-','')+'_'+Math.round(threshold*100),observationType:'SIM_REBOUND',thresholdPct:threshold,version:'gate-simulation-v1'});
 }
 return {state:next,events};
}
function clearanceObservation(code,data,state,{day,nowMs=Date.now()}={}){
 const q=data?.quotes?.[code],m=data?.models?.[code],t=Date.parse(q?.time||''),g=Date.parse(data?.fetchedAt||'');
 if(!CODES.includes(code)||!validDay(day)||!TREND.quoteValid(q,day,nowMs)||data?.modelFreshByCode?.[code]!==true||m?.modelVariant!=='official'||m.referenceReliable===false||m.corporateActionReferenceMissing===true||!positive(m.price)||Math.abs(Number(m.price)-Number(q.last))>Math.max(.02,Number(q.last)*.0006)||!Number.isFinite(t)||!Number.isFinite(g)||g>nowMs+15000||nowMs-g>110000)return {state,event:null};
 let s=state?.day===day?state:null;
 if(s&&t<=s.lastTime)return {state:s,event:null};
 const crash=m.hardVeto===true&&/至少兩項(?:獨立)?急殺/.test(String(m.hardVetoReason||''));
 if(crash)return {state:{day,lastTime:t,blockedAt:s?.blockedAt||q.time,blockedPrice:s?.blockedPrice||Number(q.last)},event:null};
 if(!s||t-s.lastTime>90000)return {state:null,event:null};
 if(m.hardVeto!==false||m.decisionGate?.status!=='PASS')return {state:{...s,lastTime:t},event:null};
 return {state:null,event:{id:'__GATE_RECOVERY_C_CLEAR_'+code+'_'+day.replaceAll('-',''),version:'gate-recovery-shadow-v1',code,day,observedAt:new Date(nowMs).toISOString(),quoteTime:q.time,price:round(q.last),blockedAt:s.blockedAt,blockedPrice:round(s.blockedPrice),observationType:'RECOVERY_C_CLEAR',classification:'FORWARD_SHADOW_ONLY',evidence:'GATE_PASS_NOT_FORMAL_CONFIRMATION'}};
}
function eventId(code,day,layer){return'__GATE_BLOCKED_EVT_'+code+'_'+day.replaceAll('-','')+'_L'+layer}
function evaluate(record,rows,today){
 if(!record||!validDay(today))return null;
 const result=TREND.outcome(record.price,record.day,null,rows,today);
 return{...record,outcome:result};
}
const mean=rows=>rows.length?rows.reduce((sum,x)=>sum+x,0)/rows.length:null;
function metrics(events,h){
 const x=events.map(e=>e.outcome?.horizons?.[h]).filter(x=>finite(x?.netReturnPct));
 return{matured:x.length,meanNetPct:round(mean(x.map(v=>Number(v.netReturnPct)))),
  winRatePct:x.length?round(x.filter(v=>v.netReturnPct>0).length/x.length*100):null,
  meanMAEPct:round(mean(x.filter(v=>finite(v.maePct)).map(v=>Number(v.maePct)))),
  meanMFEPct:round(mean(x.filter(v=>finite(v.mfePct)).map(v=>Number(v.mfePct))))};
}
function summarize(events){
 const all=events.filter(e=>CODES.includes(e.code)),byCode={};
 for(const code of CODES){
  const subset=all.filter(e=>e.code===code),byLayer={};
  for(const layer of [1,2,3]){
   const layerRows=subset.filter(e=>e.layer===layer);
   byLayer['L'+layer]={events:layerRows.length,byHorizon:Object.fromEntries([5,20,60].map(h=>[h,metrics(layerRows,h)]))};
  }
  byCode[code]={events:subset.length,byLayer,
   byHorizon:Object.fromEntries([5,20,60].map(h=>[h,metrics(subset,h)]))};
 }
 return{events:all.length,byCode,
  byHorizon:Object.fromEntries([5,20,60].map(h=>[h,metrics(all,h)]))};
}
// Same-day matched cohort, first A observation only; C is clearance proxy.
function matchedRecovery(raw,bRows,cRows,hist,today,includeAll=false){
 const groups=new Map();
 for(const e of raw||[]){if(!CODES.includes(e.code)||!validDay(e.day)||!positive(e.price))continue;const k=e.code+'|'+e.day,old=groups.get(k);if(!old||Date.parse(e.observedAt)<Date.parse(old.observedAt))groups.set(k,e);}
 const events=Array.from(groups.values(),a=>{
  const match=rows=>(rows||[]).filter(e=>e.code===a.code&&e.day===a.day&&positive(e.price)&&Date.parse(e.quoteTime||e.observedAt)>Date.parse(a.quoteTime||a.observedAt)).sort((x,y)=>Date.parse(x.observedAt)-Date.parse(y.observedAt))[0]||null;
  const b=match(bRows),c=match(cRows),rows=hist[a.code];
  const outcomes=Object.fromEntries(Object.entries({a,b,c}).map(([k,e])=>[k,e&&rows?TREND.outcome(e.price,a.day,null,rows,today):null]));
  return {code:a.code,day:a.day,a,b,c,outcomes};
 });
 const byHorizon={};
 for(const h of [5,20,60]){
  const matched=events.filter(e=>['a','b','c'].every(k=>finite(e.outcomes[k]?.horizons?.[h]?.netReturnPct))&&new Set(['a','b','c'].map(k=>e.outcomes[k].horizons[h].maturedOn)).size===1);
  byHorizon[h]={matched:matched.length,byGroup:Object.fromEntries(['a','b','c'].map(k=>[k,metrics(matched.map(e=>({outcome:e.outcomes[k]})),h)])),meanBMinusA:round(mean(matched.map(e=>e.outcomes.b.horizons[h].netReturnPct-e.outcomes.a.horizons[h].netReturnPct))),meanCMinusA:round(mean(matched.map(e=>e.outcomes.c.horizons[h].netReturnPct-e.outcomes.a.horizons[h].netReturnPct)))};
 }
 return {cohortCount:events.length,bMatched:events.filter(e=>e.b).length,cMatched:events.filter(e=>e.c).length,allMatched:events.filter(e=>e.b&&e.c).length,byHorizon,events:includeAll?events:events.slice(0,80),limitations:'同檔同日首筆A，B/C須在A之後；C僅Gate PASS代理。未配對樣本保留計數，完整配對績效有選擇偏誤，不代表全策略績效。'};
}
function matchedRecoveryFour(raw,bRows,cRows,dRows,hist,today){
 const base=matchedRecovery(raw,bRows,cRows,hist,today,true);
 const events=base.events.map(e=>{
  const d=(dRows||[]).filter(v=>v.code===e.code&&v.day===e.day&&positive(v.price)&&Date.parse(v.quoteTime||v.observedAt)>Date.parse(e.a.quoteTime||e.a.observedAt)).sort((x,y)=>Date.parse(x.observedAt)-Date.parse(y.observedAt))[0]||null;
  return {...e,d,outcomes:{...e.outcomes,d:d&&hist[e.code]?TREND.outcome(d.price,e.day,null,hist[e.code],today):null}};
 });
 const keys=['a','b','c','d'],byHorizon={},opportunityByHorizon={};
 for(const h of [5,20,60]){
  const matched=events.filter(e=>keys.every(k=>Number.isFinite(e.outcomes[k]?.horizons?.[h]?.netReturnPct))&&new Set(keys.map(k=>e.outcomes[k].horizons[h].maturedOn)).size===1);
  byHorizon[h]={matched:matched.length,byGroup:Object.fromEntries(keys.map(k=>[k,metrics(matched.map(e=>({outcome:e.outcomes[k]})),h)]))};
  const mature=events.filter(e=>finite(e.outcomes.a?.horizons?.[h]?.netReturnPct));
  opportunityByHorizon[h]={cohorts:mature.length,cashNetPct:0,byGroup:Object.fromEntries(keys.map(k=>{const entered=mature.filter(e=>finite(e.outcomes[k]?.horizons?.[h]?.netReturnPct)&&e.outcomes[k].horizons[h].maturedOn===e.outcomes.a.horizons[h].maturedOn);const missing=mature.filter(e=>!e[k]);return [k,{observed:entered.length,unobserved:missing.length,outcomeUnavailable:mature.length-entered.length-missing.length,observedMeanNetPct:round(mean(entered.map(e=>Number(e.outcomes[k].horizons[h].netReturnPct)))),unobservedAPositive:missing.filter(e=>e.outcomes.a.horizons[h].netReturnPct>0).length,unobservedANonPositive:missing.filter(e=>e.outcomes.a.horizons[h].netReturnPct<=0).length,unobservedAMeanNetPct:round(mean(missing.map(e=>Number(e.outcomes.a.horizons[h].netReturnPct))))}]}))};
 }
 return {cohortCount:base.cohortCount,evaluatedCohortCount:events.length,truncated:base.cohortCount>events.length,observed:Object.fromEntries(keys.map(k=>[k,events.filter(e=>e[k]).length])),allMatched:events.filter(e=>keys.every(k=>e[k])).length,byHorizon,opportunityByHorizon,events:events.slice(0,80),limitations:'同檔同日首筆A；B/C1/C2均須晚於A。C2為經部分核對的前端觀測。明細最多80組，統計使用全部載入樣本；未觀測與現金分開，完整配對有選擇偏誤；未觀測不等於未進場，不代表全策略績效。'};
}
module.exports={CODES,VERSION,RECORD_CODE,LEASE_ID,observationCandidates,crossingCandidates,recoveryObservation,parallelRecovery,clearanceObservation,matchedRecovery,matchedRecoveryFour,eventId,evaluate,metrics,summarize};
