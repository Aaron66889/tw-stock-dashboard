'use strict';
const fs=require('node:fs');
const a=JSON.parse(fs.readFileSync(process.argv[2])),p=JSON.parse(fs.readFileSync(process.argv[3]));
const y=new Map(p.stock.rows.map(r=>[r.date,r]));
const events=Object.values(p.stock.events.dividends||{}).map(e=>({date:new Date(e.date*1000+28800000).toISOString().slice(0,10),amount:e.amount})).sort((a,b)=>a.date.localeCompare(b.date));
const rows=a.stock.map(r=>{const q=y.get(r.date),scale=r.date<'2014-01-01'?.25:1;return {date:r.date,close:r.close,factor:q?.close>0&&q?.adjclose>0?q.adjclose/q.close:null,priceError:q?.close>0?Math.abs(q.close*scale/r.close-1):null};});
const mismatches=rows.filter(r=>r.priceError!==null&&r.priceError>.001);
const jumps=[];let prev=null;for(const r of rows){if(r.factor===null)continue;if(prev&&Math.abs(r.factor/prev.factor-1)>.0005){const es=events.filter(e=>e.date>prev.date&&e.date<=r.date);jumps.push({from:prev.date,to:r.date,ratio:r.factor/prev.factor,events:es,impliedDividend:prev.close*(1-prev.factor/r.factor)});}prev=r;}
const out={status:'DIVIDEND_FACTOR_AUDIT_ONLY',productionSellGate:false,totalReturnVerified:false,events,jumps,missingFactors:rows.filter(r=>r.factor===null).map(r=>r.date),priceMismatches:mismatches,first:rows[0],last:rows.at(-1),note:'Yahoo factors are diagnostic only; independent issuer dividend coverage still required.'};
fs.writeFileSync(process.argv[4],JSON.stringify(out,null,2),{flag:'wx'});console.log(JSON.stringify(out));
