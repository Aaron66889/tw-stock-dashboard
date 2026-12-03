'use strict';
const fs=require('node:fs');
const crypto=require('node:crypto');
function buildSnapshot(h,m){
 if(h.code!=='0050'||h.ready!==true||h.normalizationVersion!=='scale-v2'||!h.validation?.backtestReadyPass||!h.validation.priceHistoryPass||!h.validation.backtestPrecisionPass||!h.validation.dividendCoveragePass||!Array.isArray(h.adjustmentAnomalies)||h.adjustmentAnomalies.length)throw Error('Unvalidated 0050 history');
 if(!Array.isArray(h.rows)||h.rows.length<300||!Array.isArray(m.rows)||m.rows.length<1000||m.ok!==true)throw Error('Insufficient history');
 const rows=h.rows.map(x=>{const ac=x.adjclose??x.close,f=x.close>0&&ac>0?ac/x.close:1;return {...x,aOpen:x.adjopen??(x.open!=null?x.open*f:null),aHigh:x.adjhigh??(x.high!=null?x.high*f:null),aLow:x.adjlow??(x.low!=null?x.low*f:null),aClose:ac,precision:x.high!=null&&x.low!=null?'ohlc':'close'}}).filter(x=>x.aClose>0);
 for(const [a,k] of [[rows,'aClose'],[m.rows,'close']])if(a.some((x,i)=>!/^\d{4}-\d{2}-\d{2}$/.test(x.date)||!Number.isFinite(x[k])||x[k]<=0||(i&&x.date<=a[i-1].date)))throw Error('Invalid or unordered rows');
 if(rows.length!==h.rows.length)throw Error('Adjustment discarded rows');
 const marketDates=new Set(m.rows.map(x=>x.date));const coverage=rows.filter(x=>marketDates.has(x.date)).length/rows.length;
 if(coverage<.95)throw Error('Market overlap below 95%');
 return {code:'0050',adjustmentBasis:'server-adjustedRows',history:{...h,rows},market:m,manifest:{schema:1,coverage,historySource:h.source??null,marketSource:m.source??null,historyFetchedAt:h.fetchedAt??null,marketFetchedAt:m.fetchedAt??null}};
}
module.exports={buildSnapshot};
if(require.main===module){try{const [hp,mp,out]=process.argv.slice(2);if(!hp||!mp||!out)throw Error('Usage: node research/build-snapshot.cjs official.json market.json snapshot.json');const hb=fs.readFileSync(hp),mb=fs.readFileSync(mp),s=buildSnapshot(JSON.parse(hb),JSON.parse(mb));s.manifest.inputSha256={history:crypto.createHash('sha256').update(hb).digest('hex'),market:crypto.createHash('sha256').update(mb).digest('hex')};fs.writeFileSync(out,JSON.stringify(s,null,2),{flag:'wx'});}catch(e){console.error(e.message);process.exitCode=1;}}
