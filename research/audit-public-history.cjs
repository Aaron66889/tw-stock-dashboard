'use strict';
const fs=require('node:fs');
const valid=x=>Number.isFinite(x?.close)&&x.close>0;
function audit(d){
 if(d.status!=='QUARANTINED_PUBLIC_SAMPLE')throw Error('Unexpected sample status');
 const m=new Map(d.market.rows.map(x=>[x.date,x])),s=new Map(d.stock.rows.map(x=>[x.date,x]));
 const jointInvalid=d.stock.rows.filter(x=>!valid(x)&&!valid(m.get(x.date))).map(x=>x.date);
 const stockOnlyInvalid=d.stock.rows.filter(x=>!valid(x)&&valid(m.get(x.date))).map(x=>x.date);
 const marketOnlyInvalid=d.stock.rows.filter(x=>valid(x)&&!valid(m.get(x.date))).map(x=>x.date);
 const missingStock=d.market.rows.filter(x=>valid(x)&&x.date>=d.stock.rows[0].date&&x.date<=d.stock.rows.at(-1).date&&!s.has(x.date)).map(x=>x.date);
 const joint=d.stock.rows.filter(x=>valid(x)&&valid(m.get(x.date)));
 const invalidOHLC=joint.filter(x=>![x.open,x.high,x.low].every(y=>Number.isFinite(y)&&y>0)||x.high<Math.max(x.open,x.close)||x.low>Math.min(x.open,x.close)).map(x=>x.date);
 const invalidAdjusted=joint.filter(x=>!Number.isFinite(x.adjclose)||x.adjclose<=0).map(x=>x.date);
 const invalidVolume=joint.filter(x=>!Number.isFinite(x.volume)||x.volume<=0).map(x=>x.date);
 const factorJumps=[];for(let i=1;i<joint.length;i++){const a=joint[i-1],b=joint[i],ratio=(b.adjclose/b.close)/(a.adjclose/a.close);if(Number.isFinite(ratio)&&Math.abs(ratio-1)>.005)factorJumps.push({date:b.date,ratio});}
 return {status:'AUDIT_ONLY',productionSellGate:false,sourceHashes:[d.stock.rawSha256,d.market.rawSha256],jointValidRows:joint.length,first:joint[0]?.date,last:joint.at(-1)?.date,jointInvalid,stockOnlyInvalid,marketOnlyInvalid,missingStock,invalidOHLC,invalidAdjusted,invalidVolume,factorJumps,events:d.stock.events,unresolved:['OFFICIAL_CALENDAR','TOTAL_RETURN_BASIS','VOLUME_SCALE','INDEPENDENT_HOLDOUT']};
}
module.exports={audit};
if(require.main===module){const r=audit(JSON.parse(fs.readFileSync(process.argv[2],'utf8')));fs.writeFileSync(process.argv[3],JSON.stringify(r,null,2),{flag:'wx'});console.log(JSON.stringify(r));}
