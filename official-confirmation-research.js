'use strict';
// Research adapter: copied official confirmation logic, not production execution.
// Caller supplies explicit session ceiling, quote, freshness and prior state.
const CONFIRM_RULE_VERSION='layer-confirm-v8-all-layer-hysteresis';
const LAYER_CONFIRM_RULES=[
 {name:'L1止跌確認',minScore:50,cycles:0,mode:'rebound',minStableMs:20000,minReboundAtr:.04,minReboundAbs:.02,breakToleranceAtr:.035,breakToleranceAbs:.02,confirmDownAtr:.08,confirmDownAbs:.02},
 {name:'L2深回檔止跌確認',minScore:46,cycles:0,mode:'deep-hysteresis',minStableMs:12000,minReboundAtr:.025,minReboundAbs:.01,breakToleranceAtr:.06,breakToleranceAbs:.02,confirmDownAtr:.15,confirmDownAbs:.03},
 {name:'L3極端回檔止跌確認',minScore:42,cycles:0,mode:'deep-hysteresis',minStableMs:10000,minReboundAtr:.02,minReboundAbs:.01,breakToleranceAtr:.08,breakToleranceAbs:.02,confirmDownAtr:.18,confirmDownAbs:.03}
];
function executionUpAllowance(atr,i=0){return Math.max(.03,Number(atr||0)*([.10,.08,.06][i]??.08))}
function executionDownAllowance(atr,i=0){return Math.max(.02,Number(atr||0)*([.08,.07,.06][i]??.07))}
function ensureExecutionEnvelope(L,atr,i=0){
 const z=L?.confirmedZone||L?.zone;if(!z)return null;
 if(!Number.isFinite(L.executionHigh))L.executionHigh=z.high+executionUpAllowance(atr,i);
 // L1: maintain previously calibrated below-zone 0.08 ATR allowance after confirmation.
 // Legacy L1 snapshots at exactly zone.low are migrated once, then frozen.
 if(!Number.isFinite(L.executionLow)||(i===0&&Math.abs(L.executionLow-z.low)<1e-7))
  L.executionLow=i===0?z.low-executionDownAllowance(atr,i):z.low;
 return{low:L.executionLow,high:L.executionHigh};
}
function layerView(L,px){if(!L)return'WAIT';if(L.confirmed){if(L.gateBlocked)return'CONFIRMED_BLOCKED';const z=L.confirmedZone||L.zone,hi=Number.isFinite(L.executionHigh)?L.executionHigh:z.high,lo=Number.isFinite(L.executionLow)?L.executionLow:z.low;if(px>hi)return'CONFIRMED_ABOVE';if(px<lo)return'CONFIRMED_BELOW';return'CONFIRMED_IN'}if(L.invalid)return'INVALID';if(L.fastPass)return'FAST_PASS';if(L.forming)return'FORMING';return'WAIT'}
function maintainedScoreFloor(L,rule){return rule.minScore-(L?.confirmed&&!L?.gateBlocked?3:0)}
function normalizeLayerRuntime(L){
 if(!Array.isArray(L.samples))L.samples=[];
 if(!Array.isArray(L.priceSamples))L.priceSamples=[];
 if(!('touchedAt' in L))L.touchedAt=null;
 if(!('touchMin' in L))L.touchMin=null;
 if(!('touchMinAt' in L))L.touchMinAt=null;
 if(!('stableLowAnchor' in L))L.stableLowAnchor=null;
 if(!('confirmationReason' in L))L.confirmationReason=null;
 if(!('confirmedZone' in L))L.confirmedZone=null;
 if(!('confirmedAt' in L))L.confirmedAt=null;
 if(!('confirmedPrice' in L))L.confirmedPrice=null;
 if(!('confirmedObservationKey' in L))L.confirmedObservationKey=null;
 if(!('executionHigh' in L))L.executionHigh=null;
 if(!('executionLow' in L))L.executionLow=null;
 if(!('gateBlocked' in L))L.gateBlocked=false;
 if(!('gateBlockedReason' in L))L.gateBlockedReason=null;
 return L;
}
function initModel(code,r){
 const mk=z=>({zone:JSON.parse(JSON.stringify(z)),samples:[],priceSamples:[],confirmed:false,forming:false,fastPass:false,invalid:false,confirmCount:0,badCount:0,triggeredAt:null,touchedAt:null,touchMin:null,touchMinAt:null,stableLowAnchor:null,confirmationReason:null,confirmedZone:null,confirmedAt:null,confirmedPrice:null,confirmedObservationKey:null,executionHigh:null,executionLow:null,gateBlocked:false,gateBlockedReason:null});
 return{layers:[mk(r.raw.first),mk(r.raw.second),mk(r.raw.third)],calibrationVersion:r.firstLayerCalibration?.version||'legacy',confirmationVersion:CONFIRM_RULE_VERSION,prevEnv:r.environmentScore,prevHealth:r.health?.score??null,lastPrice:r.price,lastObservationKey:null,lastAt:new Date().toISOString()}
}
function center(z){return z?(z.low+z.high)/2:null}
function moveZone(cur,target,maxDown,maxUp,allowDown=true){if(!cur)return JSON.parse(JSON.stringify(target));const c=center(cur),t=center(target),half=(cur.high-cur.low)/2;let d=t-c;if(d<0&&!allowDown)d=Math.max(d,-maxDown*.12);else d=Math.max(-maxDown,Math.min(maxUp,d));return{low:c+d-half,high:c+d+half,center:c+d}}
function markOfficialConfirmed(code,L,z,px,nowIso,observationKey,atr,i,reason){
 L.confirmed=true;L.invalid=false;L.forming=false;L.gateBlocked=false;L.gateBlockedReason=null;L.triggeredAt=L.triggeredAt||nowIso;
 if(!L.confirmedZone)L.confirmedZone=JSON.parse(JSON.stringify(z));
 if(!L.confirmedAt)L.confirmedAt=nowIso;
 if(!Number.isFinite(L.confirmedPrice))L.confirmedPrice=px;
 if(!L.confirmedObservationKey)L.confirmedObservationKey=observationKey;
 const cz=L.confirmedZone||z;L.executionLow=i===0?cz.low-executionDownAllowance(atr,i):cz.low;L.executionHigh=cz.high+executionUpAllowance(atr,i);
 L.confirmationReason=`${reason}｜成交容許帶 ${L.executionLow.toFixed(2)}～${L.executionHigh.toFixed(2)}`;
}

function step({code,r,quote,prior=null,nowMs,sessionOpen,executionFresh,ceiling,noSignalDays=0,recheck=false}){
 if(!r||r.error||!quote||!Number.isFinite(nowMs)||!Number.isFinite(Number(quote.last))||Number(quote.last)<=0||!Number.isFinite(ceiling)||ceiling<=0)return null;
 const STATE={models:{[code]:prior?JSON.parse(JSON.stringify(prior)):null},noSignalDays:{[code]:noSignalDays}};
 const lastLive={quotes:{[code]:quote}};
 const officialExecutionSnapshotReady=()=>executionFresh===true;
 const cashSessionIsOpenForNewConfirmation=()=>sessionOpen===true;
 const liveObservationKey=(code,r,px)=>['LIVE',quote.date||'',quote.time||'',px,...['high','low','volume'].map(k=>Number.isFinite(Number(quote[k]))?Number(quote[k]):'')].join('|');
 const appendHistory=()=>{};
 const enforceCashOpenCeiling=(code,zones,atr)=>{const o=ceiling,out=zones.map(z=>JSON.parse(JSON.stringify(z)));if(out[0].high>o){const w=out[0].high-out[0].low;out[0]={low:o-w,high:o,center:o-w/2}}const prev=Number(quote.prevClose)||o,g12=Math.max(atr*.35,prev*.004),g23=Math.max(atr*.45,prev*.006);const shift=(z,c)=>({low:c-(z.high-z.low)/2,high:c+(z.high-z.low)/2,center:c});let c0=center(out[0]),c1=center(out[1]),c2=center(out[2]);if(c1>c0-g12){c1=c0-g12;out[1]=shift(out[1],c1)}if(c2>c1-g23)out[2]=shift(out[2],c1-g23);return out;};
 function updateOne(code,r){
 if(r.error)return;
 const calibrationVersion=r.firstLayerCalibration?.version||'legacy';let m=STATE.models[code];
 if(!m||m.calibrationVersion!==calibrationVersion||m.confirmationVersion!==CONFIRM_RULE_VERSION)m=initModel(code,r);
 m.confirmationVersion=CONFIRM_RULE_VERSION;m.layers.forEach(normalizeLayerRuntime);
 let atr=r.history.atr14||r.price*.012,envWorse=r.environmentScore<(m.prevEnv??r.environmentScore)-3,healthNow=r.health?.score,healthWorse=Number.isFinite(healthNow)&&Number.isFinite(m.prevHealth)&&healthNow<m.prevHealth-3,allowDown=envWorse||healthWorse||r.hardVeto;
 let targets=[r.raw.first,r.raw.second,r.raw.third].map(x=>JSON.parse(JSON.stringify(x))),days=Number(STATE.noSignalDays?.[code]||0);
 if(days>=15&&r.history.bullStructure){const bump=Math.min(atr*.18,atr*.015*(days-14));targets=targets.map((z,i)=>({low:z.low+bump*(1-i*.2),high:z.high+bump*(1-i*.2),center:z.center+bump*(1-i*.2)}))}
 targets=enforceCashOpenCeiling(code,targets,atr);
 const downCap=Math.max(.018,atr*.055),layerUpCap=Math.max(.018,atr*.055);
 m.layers.forEach((L,i)=>{L.zone=moveZone(L.zone,targets[i],downCap,layerUpCap,allowDown)});
 const cappedNow=enforceCashOpenCeiling(code,m.layers.map(L=>L.zone),atr);m.layers.forEach((L,i)=>{L.zone=cappedNow[i];L.samples.push(center(L.zone));L.samples=L.samples.slice(-6)});
 const px=Number(lastLive?.quotes?.[code]?.last??r.price),rapid=m.lastPrice&&px<m.lastPrice-atr*.75&&px<m.layers[0].zone.low,nowIso=new Date(nowMs).toISOString();
 const observationKey=liveObservationKey(code,r,px),newObservation=!!observationKey&&observationKey!==m.lastObservationKey;
 m.layers.forEach((L,i)=>{
  const z=L.zone,priceReached=px<=z.high,sd=L.samples.length>=4?Math.sqrt(L.samples.reduce((s,v)=>s+(v-L.samples.reduce((a,b)=>a+b,0)/L.samples.length)**2,0)/L.samples.length):999,zoneStable=sd<=atr*.08,rule=LAYER_CONFIRM_RULES[i]||LAYER_CONFIRM_RULES[0];
  if(priceReached){
   L.touchedAt=L.touchedAt||nowIso;
   if(!Number.isFinite(L.touchMin)){L.touchMin=px;L.stableLowAnchor=px;L.touchMinAt=nowIso;}
   else{
    const breakTol=Math.max(Number(rule.breakToleranceAbs||.02),atr*Number(rule.breakToleranceAtr||.035));
    if(!Number.isFinite(L.stableLowAnchor))L.stableLowAnchor=L.touchMin;
    if(px<L.touchMin)L.touchMin=px;
    // All three layers use hysteresis: only a meaningful break of the stabilized low restarts the clock.
    // Normal 1~2 tick noise must not wash L2/L3 confirmation back to zero.
    if(px<L.stableLowAnchor-breakTol){L.stableLowAnchor=px;L.touchMinAt=nowIso;L.confirmCount=0;}
    else if(!L.touchMinAt)L.touchMinAt=L.touchedAt||nowIso;
   }
  }
  const upAllow=executionUpAllowance(atr,i),downAllow=executionDownAllowance(atr,i),confirmDownAllow=Math.max(Number(rule.confirmDownAbs||downAllow),atr*Number(rule.confirmDownAtr||([.08,.15,.18][i]??.10))),wasTouched=!!L.touchedAt,inConfirmEnvelope=wasTouched&&px<=z.high+upAllow&&px>=z.low-confirmDownAllow;
  if(wasTouched&&newObservation){L.priceSamples.push(px);L.priceSamples=L.priceSamples.slice(-10)}
  const executionFresh=officialExecutionSnapshotReady(code);
  const gatePass=executionFresh&&!r.hardVeto&&!r.noBuyToday&&r.score>=rule.minScore;
  // Confirmation is latched for the day. Gate/score changes pause execution but never erase the historical confirmation snapshot.
  if(L.confirmed){
   ensureExecutionEnvelope(L,atr,i);const maintainPass=executionFresh&&!r.hardVeto&&!r.noBuyToday&&r.score>=maintainedScoreFloor(L,rule);L.invalid=false;L.gateBlocked=!maintainPass;L.gateBlockedReason=!maintainPass?(!executionFresh?'模型或即時報價逾時，等待新有效行情':(r.hardVetoReason||r.noBuyReason||`分數低於 ${rule.minScore}`)):null;
   return;
  }
  if(r.hardVeto){L.invalid=true;L.forming=false;L.fastPass=false;L.confirmCount=0;L.gateBlocked=true;L.gateBlockedReason=r.hardVetoReason||'Hard Gate';return}
  L.invalid=false;L.gateBlocked=false;L.gateBlockedReason=null;
  if(rapid&&i===0){L.fastPass=true;L.forming=false;L.confirmCount=0;return}else L.fastPass=false;
  const ps=L.priceSamples,prevPx=ps.length>=2?ps[ps.length-2]:null,rebound=Number.isFinite(L.touchMin)?px-L.touchMin:0;
  if(i===0){
   const stableMs=L.touchMinAt?Math.max(0,nowMs-Date.parse(L.touchMinAt)):0,stableSec=Math.floor(stableMs/1000),needSec=Math.ceil((rule.minStableMs||0)/1000),reboundNeed=Math.max(Number(rule.minReboundAbs||.02),atr*Number(rule.minReboundAtr||.04)),breakTol=Math.max(Number(rule.breakToleranceAbs||.02),atr*Number(rule.breakToleranceAtr||.035));
   // L1 confirmation intentionally does NOT depend on N consecutive browser samples. That was too sensitive to normal ETF tick noise.
   // We confirm from market structure instead: time since last meaningful low break + rebound magnitude + Gate/score + execution envelope.
   const confirmable=inConfirmEnvelope&&zoneStable&&gatePass&&stableMs>=Number(rule.minStableMs||0)&&rebound>=reboundNeed;
   if(wasTouched||Math.abs(px-center(z))<=atr*.28){
    L.forming=zoneStable&&inConfirmEnvelope;
    L.confirmationReason=`${rule.name}｜低點後 ${stableSec}/${needSec}秒｜反彈 ${rebound.toFixed(2)}/${reboundNeed.toFixed(2)}｜有效破低容忍 ${breakTol.toFixed(2)}｜確認容許至 ${(z.high+upAllow).toFixed(2)}｜${gatePass?'Gate PASS':`需分數≥${rule.minScore}/Gate PASS`}`;
   }else L.forming=false;
   if(confirmable&&newObservation&&officialExecutionSnapshotReady(code)&&cashSessionIsOpenForNewConfirmation())markOfficialConfirmed(code,L,z,px,nowIso,observationKey,atr,i,L.confirmationReason);
   return;
  }
  // L2/L3 no longer depend on two consecutive browser samples or a razor-thin envelope.
  // Confirm from market structure: time since last meaningful low break + a small rebound + Gate/score.
  const stableMs=L.touchMinAt?Math.max(0,nowMs-Date.parse(L.touchMinAt)):0,stableSec=Math.floor(stableMs/1000),needSec=Math.ceil(Number(rule.minStableMs||0)/1000),reboundNeed=Math.max(Number(rule.minReboundAbs||.01),atr*Number(rule.minReboundAtr||.025)),breakTol=Math.max(Number(rule.breakToleranceAbs||.02),atr*Number(rule.breakToleranceAtr||.06));
  const confirmable=inConfirmEnvelope&&zoneStable&&gatePass&&stableMs>=Number(rule.minStableMs||0)&&rebound>=reboundNeed;
  if(wasTouched||Math.abs(px-center(z))<=atr*.35){
   L.forming=zoneStable&&inConfirmEnvelope;
   L.confirmationReason=`${rule.name}｜低點後 ${stableSec}/${needSec}秒｜反彈 ${rebound.toFixed(2)}/${reboundNeed.toFixed(2)}｜有效破低容忍 ${breakTol.toFixed(2)}｜下穿容忍 ${confirmDownAllow.toFixed(2)}｜${gatePass?'Gate PASS':`需分數≥${rule.minScore}/Gate PASS`}`;
  }else L.forming=false;
  if(confirmable&&newObservation&&officialExecutionSnapshotReady(code)&&cashSessionIsOpenForNewConfirmation())markOfficialConfirmed(code,L,z,px,nowIso,observationKey,atr,i,L.confirmationReason);
 });
 m.prevEnv=r.environmentScore;m.prevHealth=healthNow;m.lastPrice=px;if(observationKey)m.lastObservationKey=observationKey;m.lastAt=nowIso;STATE.models[code]=m;appendHistory(code,r,m,px)
}

 if(recheck){
  if(!prior)return null;
  STATE.models[code].layers.forEach((L,i)=>{
   if(L.confirmed)L.gateBlocked=!(executionFresh===true&&!r.hardVeto&&!r.noBuyToday&&r.score>=maintainedScoreFloor(L,LAYER_CONFIRM_RULES[i]));
  });
 }else updateOne(code,r);
 const model=STATE.models[code],px=Number(quote.last);
 return {model,permissions:model.layers.map((L,i)=>executionFresh===true&&sessionOpen===true&&!r.hardVeto&&!r.noBuyToday&&r.score>=maintainedScoreFloor(L,LAYER_CONFIRM_RULES[i])&&layerView(L,px)==='CONFIRMED_IN')};
}
module.exports={step,LAYER_CONFIRM_RULES,CONFIRM_RULE_VERSION};
