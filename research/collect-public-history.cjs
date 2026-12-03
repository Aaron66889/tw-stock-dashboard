'use strict';
const fs=require('node:fs');
const crypto=require('node:crypto');
const hash=x=>crypto.createHash('sha256').update(x).digest('hex');
async function collect(symbol,end){
 const errors=[];
 for(const host of ['query1.finance.yahoo.com','query2.finance.yahoo.com']){
  const url='https://'+host+'/v8/finance/chart/'+encodeURIComponent(symbol)+'?period1=0&period2='+end+'&interval=1d&events=div%2Csplits&includeAdjustedClose=true';
  try{
   const res=await fetch(url,{headers:{'User-Agent':'Mozilla/5.0'},signal:AbortSignal.timeout(30000)});
   if(!res.ok)throw Error('HTTP '+res.status);
   const raw=await res.text(),r=JSON.parse(raw).chart.result[0],q=r.indicators.quote[0],adj=r.indicators.adjclose?.[0]?.adjclose;
   const rows=r.timestamp.map((t,i)=>({date:new Date(t*1000+8*3600000).toISOString().slice(0,10),open:q.open[i],high:q.high[i],low:q.low[i],close:q.close[i],volume:q.volume[i],adjclose:adj?.[i]??null}));
   const invalid=rows.filter(x=>!Number.isFinite(x.close)||x.close<=0),unordered=rows.filter((x,i)=>i&&x.date<=rows[i-1].date);console.log(JSON.stringify({symbol,host,rows:rows.length,first:rows[0]?.date,last:rows.at(-1)?.date,invalidCount:invalid.length,invalidDates:invalid.slice(0,30).map(x=>x.date),unorderedCount:unordered.length,unorderedDates:unordered.slice(0,30).map(x=>x.date)}));if(rows.length<1000||unordered.length)throw Error('Invalid historical series: rows='+rows.length+', invalid='+invalid.length+', unordered='+unordered.length);
   return {symbol,url,fetchedAt:new Date().toISOString(),rawSha256:hash(raw),rows,invalidDates:invalid.map(x=>x.date),events:r.events??{},raw:JSON.parse(raw)};
  }catch(e){errors.push(host+': '+e.message);}
 }
 throw Error(symbol+': '+errors.join('; '));
}
async function main(){
 const out=process.argv[2];if(!out)throw Error('Output path required');
 const today=new Date(Date.now()+8*3600000).toISOString().slice(0,10);
 const end=Math.floor(Date.parse(today+'T00:00:00+08:00')/1000);
 const stock=await collect('0050.TW',end),market=await collect('^TWII',end);
 const dates=new Set(market.rows.map(x=>x.date));
 const overlap=stock.rows.filter(x=>dates.has(x.date)).length/stock.rows.length; console.log(JSON.stringify({stockRows:stock.rows.length,marketRows:market.rows.length,overlap,stockInvalid:stock.invalidDates,marketInvalid:market.invalidDates,stockLastValid:stock.rows.findLast(x=>Number.isFinite(x.close)&&x.close>0)?.date,marketLastValid:market.rows.findLast(x=>Number.isFinite(x.close)&&x.close>0)?.date}));
 if(overlap<.95)throw Error('Insufficient market overlap');
 fs.writeFileSync(out,JSON.stringify({status:'QUARANTINED_PUBLIC_SAMPLE',productionSellGate:false,cutoffExclusive:today,overlap,stock,market,validation:{officialCalendarVerified:false,totalReturnVerified:false,volumeScaleVerified:false},note:'Independent Yahoo collection; not the original official snapshot and not eligible for V21/V22 until independently validated.'},null,2),{flag:'wx'});
}
if(require.main===module)main().catch(e=>{console.error(e.message);process.exitCode=1});
