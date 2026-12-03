'use strict';
const fs=require('node:fs');
const num=x=>Number(String(x).replace(/,/g,''));
const iso=s=>{const [y,m,d]=String(s).trim().split('/');return [Number(y)+1911,m,d].join('-')};
function build(o,cutoff){
 if(o.status!=='OFFICIAL_CHECKS_ONLY')throw Error('Unexpected source');
 const stock=[],market=[],issues=[],seen=new Set();
 for(const r of o.results){
 if(r.status!=='SOURCE_RETURNED'){issues.push({month:r.month,type:r.type,reason:r.error});continue;}
 for(const x of r.allRows||[]){const date=iso(x[0]);if(date<'2010-01-04'||date>=cutoff)continue;
 const key=r.type+date;if(seen.has(key)){issues.push({date,reason:'DUPLICATE'});continue;}seen.add(key);
 if(r.type==='STOCK_DAY'){const f=date<'2025-06-11'?.25:1;const row={date,open:num(x[3])*f,high:num(x[4])*f,low:num(x[5])*f,close:num(x[6])*f,volume:num(x[1])/f,rawClose:num(x[6]),rawVolume:num(x[1]),source:'TWSE'};
 if(![row.open,row.high,row.low,row.close,row.volume].every(v=>Number.isFinite(v)&&v>0)||row.high<Math.max(row.open,row.close)||row.low>Math.min(row.open,row.close))issues.push({date,reason:'INVALID_OHLCV'});stock.push(row);
 }else{const close=num(x[4]);if(!Number.isFinite(close)||close<=0)issues.push({date,reason:'INVALID_INDEX'});market.push({date,close,source:'TWSE'});}
 }}
 stock.sort((a,b)=>a.date.localeCompare(b.date));market.sort((a,b)=>a.date.localeCompare(b.date));
 const sd=new Set(stock.map(x=>x.date)),md=new Set(market.map(x=>x.date));
 const missingStock=market.filter(x=>x.date>=stock[0]?.date&&x.date<=stock.at(-1)?.date&&!sd.has(x.date)).map(x=>x.date);
 const missingMarket=stock.filter(x=>!md.has(x.date)).map(x=>x.date);
 const expectedMonths=[];for(let y=2010;y<=Number(cutoff.slice(0,4));y++)for(let m=1;m<=12;m++){const k=y+'-'+String(m).padStart(2,'0');if(k<=cutoff.slice(0,7))expectedMonths.push(k);}
 for(const month of expectedMonths)for(const type of ['STOCK_DAY','FMTQIK'])if(!o.results.some(r=>r.month===month&&r.type===type&&r.status==='SOURCE_RETURNED'&&r.allRows?.length))issues.push({month,type,reason:'MONTH_NOT_VERIFIED'});
 return {status:'OFFICIAL_PRICE_CANDIDATE_ONLY',productionSellGate:false,stock,market,missingStock,missingMarket,issues,validation:{officialCalendarVerified:false,totalReturnVerified:false,volumeScaleVerified:false},note:'Split-equivalent OHLCV only; no dividend-adjusted prices or backtest authorization.'};
}
module.exports={build};
if(require.main===module){const o=JSON.parse(fs.readFileSync(process.argv[2])),d=JSON.parse(fs.readFileSync(process.argv[3]));const r=build(o,d.cutoffExclusive);fs.writeFileSync(process.argv[4],JSON.stringify(r,null,2),{flag:'wx'});console.log(JSON.stringify({status:r.status,stockRows:r.stock.length,marketRows:r.market.length,missingStock:r.missingStock,missingMarket:r.missingMarket,issues:r.issues}));}
