'use strict';
function evaluate({code,etf,market,asOf,verified=false}) {
 const base={code,asOf,mode:'SHADOW_ONLY',tradeAllowed:false};
 const stop=reason=>({...base,status:'BLOCKED',reason});
 if(code!=='0050')return stop('ETF_NOT_ENABLED');
 if(verified!==true)return stop('DATA_NOT_INDEPENDENTLY_VERIFIED');
 if(!/^\d{4}-\d{2}-\d{2}$/.test(asOf||''))return stop('INVALID_DATE');
 const valid=a=>Array.isArray(a)&&a.every((r,i)=>r&&typeof r.date==='string'&&(!i||r.date>a[i-1].date)&&r.date<=asOf);
 if(!valid(etf)||!valid(market))return stop('INVALID_OR_FUTURE_HISTORY');
 const m=market.slice(-65),e=etf.slice(-60);if(m.length<60||e.length<60)return stop('INSUFFICIENT_HISTORY');
 if(m.at(-1).date!==asOf||e.at(-1).date!==asOf)return stop('STALE_HISTORY');
 const map=new Map(market.map(r=>[r.date,r.close]));
 if(e.some(r=>!map.has(r.date))||m.slice(-21).some(r=>!e.some(x=>x.date===r.date)))return stop('CALENDAR_MISMATCH');
 const c=e.map(r=>r.adjclose??r.close),v=e.slice(-21).map(r=>r.volume),mc=m.map(r=>r.close),positive=x=>Number.isFinite(x)&&x>0;
 if(![...c,...v,...mc].every(positive))return stop('INVALID_PRICE_OR_VOLUME');
 const mean=a=>a.reduce((s,x)=>s+x,0)/a.length,last=c.at(-1),ml=mc.at(-1),ma20=mean(mc.slice(-20)),prev=mean(mc.slice(-25,-5)),ma60=mean(mc.slice(-60)),dd=1-ml/Math.max(...mc.slice(-20));
 const regime=ml>=ma60?(ma20>=prev?'BULL':'PULLBACK'):dd>=.15?'PANIC':ml>ma20&&ma20>=prev?'RECOVERY':'BEAR';
 const rs=(last/c.at(-21))/(ml/map.get(e.at(-21).date))-1,vr=v.at(-1)/mean(v.slice(0,-1)),daily=last/c.at(-2)-1;
 const gates={bear:regime==='BEAR',relativeWeak:rs<=-.01,volume:vr>=1.5,decline:daily<=-.02,belowMA60:last<mean(c)};
 return {...base,status:Object.values(gates).every(Boolean)?'SHADOW_CANDIDATE':'NO_SIGNAL',regime,rs,vr,daily,gates};
}
module.exports={evaluate};
