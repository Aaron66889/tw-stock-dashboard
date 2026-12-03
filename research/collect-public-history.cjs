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
   if(rows.length<1000||rows.some((x,i)=>!Number.isFinite(x.close)||x.close<=0||(i&&x.date<=rows[i-1].date)))throw Error('Invalid historical series');
   return {symbol,url,fetchedAt:new Date().toISOString(),rawSha256:hash(raw),rows,events:r.events??{},raw:JSON.parse(raw)};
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
 const overlap=stock.rows.filter(x=>dates.has(x.date)).length/stock.rows.length;
 if(overlap<.95)throw Error('Insufficient market overlap');
 fs.writeFileSync(out,JSON.stringify({status:'UNVALIDATED_PUBLIC_SAMPLE',productionSellGate:false,cutoffExclusive:today,overlap,stock,market,validation:{officialCalendarVerified:false,totalReturnVerified:false,volumeScaleVerified:false},note:'Independent Yahoo collection; not the original official snapshot and not eligible for V21/V22 until independently validated.'},null,2),{flag:'wx'});
}
if(require.main===module)main().catch(e=>{console.error(e.message);process.exitCode=1});
