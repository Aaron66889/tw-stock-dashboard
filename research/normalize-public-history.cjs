'use strict';
const fs=require('node:fs');
const num=x=>Number(String(x).replace(/,/g,''));
const iso=s=>{const [y,m,d]=String(s).trim().split('/');return [Number(y)+1911,m,d].join('-')};
const positive=x=>Number.isFinite(x)&&x>0;
function normalize(d,o){
 if(d.status!=='QUARANTINED_PUBLIC_SAMPLE'||o.status!=='OFFICIAL_CHECKS_ONLY')throw Error('Wrong input status');
 const stock=new Map(d.stock.rows.map(x=>[x.date,{...x}])),market=new Map(d.market.rows.map(x=>[x.date,{...x}]));
 const changes=[],unresolved=[],scales=[],volumeScales=[],adjustmentScales=[];
 for(const r of o.results.filter(x=>x.status==='SOURCE_RETURNED')){
 const rows=r.allRows||r.rows;
 if(r.type==='FMTQIK'){for(const x of rows){const date=iso(x[0]),close=num(x[4]);if(date>='2010-01-04'&&date<d.cutoffExclusive&&positive(close)&&!positive(market.get(date)?.close)){market.set(date,{date,close,source:'TWSE'});changes.push({date,type:'market-close'});}}continue;}
 const ratios=rows.map(x=>{const y=stock.get(iso(x[0]));return positive(y?.close)&&positive(num(x[6]))?y.close/num(x[6]):null}).filter(positive).sort((a,b)=>a-b);
 const vr=rows.map(x=>{const y=stock.get(iso(x[0]));return positive(y?.volume)&&positive(num(x[1]))?y.volume/num(x[1]):null}).filter(positive).sort((a,b)=>a-b);volumeScales.push({month:r.month,median:vr[Math.floor(vr.length/2)],min:vr[0],max:vr.at(-1),count:vr.length});
 const scale=ratios[Math.floor(ratios.length/2)];scales.push({month:r.month,scale,count:ratios.length});
 for(const x of rows){const date=iso(x[0]);if(date<'2010-01-04'||date>=d.cutoffExclusive)continue;const y=stock.get(date);if(!y||!positive(y.close)||!positive(y.volume)||!positive(y.open)||!positive(y.high)||!positive(y.low)||y.high<Math.max(y.open,y.close)||y.low>Math.min(y.open,y.close)){
 const expected=date<'2025-06-11'?.25:1;
 const sourceScale=date<'2014-01-01'?1:expected;
 if(ratios.length<3||!positive(scale)||Math.abs(scale/sourceScale-1)>.002){unresolved.push({date,reason:'PRICE_SCALE_UNVERIFIED'});continue;}
 const close=num(x[6])*sourceScale;
 stock.set(date,{...y,date,open:num(x[3])*sourceScale,high:num(x[4])*sourceScale,low:num(x[5])*sourceScale,close,volume:num(x[1])/expected,adjclose:positive(y?.adjclose)&&positive(y?.close)&&Math.abs(y.close/close-1)<.002?y.adjclose:null,source:'TWSE_REPAIR',volumeBasis:'post-split equivalent; provisional'});
 changes.push({date,type:'stock-OHLCV',scale:sourceScale});
 }}
 }
 for(const x of stock.values()){if(x.date>='2010-01-04'&&x.date<'2014-01-01'){for(const k of ['open','high','low','close','adjclose'])if(positive(x[k]))x[k]*=.25;x.priceScaleApplied=.25;}}
 const boundary=[...stock.values()].filter(x=>x.date>='2013-12-20'&&x.date<='2014-01-10').sort((a,b)=>a.date.localeCompare(b.date));for(const x of boundary)adjustmentScales.push({date:x.date,close:x.close,adjclose:x.adjclose,factor:positive(x.close)&&positive(x.adjclose)?x.adjclose/x.close:null});
 const rows=[...stock.values()].filter(x=>x.date>='2010-01-04'&&x.date<d.cutoffExclusive).sort((a,b)=>a.date.localeCompare(b.date));
 for(const x of rows){if(!positive(x.close)||!positive(x.adjclose)||!positive(x.volume)||!positive(market.get(x.date)?.close))unresolved.push({date:x.date,reason:'REQUIRES_REVIEW'});}
 return {status:'PROVISIONAL_REPAIR_ONLY',productionSellGate:false,rows,market:[...market.values()].sort((a,b)=>a.date.localeCompare(b.date)),changes,scales,volumeScales,adjustmentScales,unresolved,validation:{officialCalendarVerified:false,totalReturnVerified:false,volumeScaleVerified:false},note:'No inferred adjusted closes, no automatic deletion of suspect sessions, no backtest authorization.'};
}
module.exports={normalize};
if(require.main===module){const r=normalize(JSON.parse(fs.readFileSync(process.argv[2])),JSON.parse(fs.readFileSync(process.argv[3])));fs.writeFileSync(process.argv[4],JSON.stringify(r,null,2),{flag:'wx'});console.log(JSON.stringify({status:r.status,changes:r.changes,scales:r.scales,volumeScales:r.volumeScales,adjustmentScales:r.adjustmentScales,unresolved:r.unresolved}));}
