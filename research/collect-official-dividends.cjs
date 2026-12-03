'use strict';
const fs=require('node:fs'),crypto=require('node:crypto');
async function main(){const records=[],events=new Map(),conflicts=[];
for(let year=2010;year<=2026;year++){
 const url='https://www.twse.com.tw/zh/ETFortune/dividendList?startDate='+year+'&endDate='+year+'&stkNo=0050';
 try{const res=await fetch(url,{signal:AbortSignal.timeout(20000)});if(!res.ok)throw Error('HTTP '+res.status);const html=await res.text();const t=html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,' ').replace(/<[^>]+>/g,' ').replace(/&nbsp;|&#160;/g,' ').replace(/\s+/g,' ');
 const re=/0050\s+[^\d]{0,80}?(\d{3})年(\d{1,2})月(\d{1,2})日\s+(\d{3})年(\d{1,2})月(\d{1,2})日\s+(\d{3})年(\d{1,2})月(\d{1,2})日\s+([0-9]+(?:\.[0-9]+)?)/g;
 const rows=[...t.matchAll(re)].map(m=>({date:[Number(m[1])+1911,m[2].padStart(2,'0'),m[3].padStart(2,'0')].join('-'),amount:Number(m[10])})).filter(e=>e.date.startsWith(String(year))&&e.amount>0);
 for(const e of rows){if(events.has(e.date)&&events.get(e.date).amount!==e.amount)conflicts.push(e);events.set(e.date,e);}
 records.push({year,url,status:rows.length?'PARSED':'UNRESOLVED',rows,sha256:crypto.createHash('sha256').update(html).digest('hex'),html});
 }catch(e){records.push({year,url,status:'UNRESOLVED',error:e.message});}
 await new Promise(r=>setTimeout(r,500));
}
const out={status:'OFFICIAL_DIVIDEND_CANDIDATE',productionSellGate:false,totalReturnVerified:false,records,events:[...events.values()].sort((a,b)=>a.date.localeCompare(b.date)),conflicts};fs.writeFileSync(process.argv[2],JSON.stringify(out),{flag:'wx'});console.log(JSON.stringify({status:out.status,years:records.map(({year,status,rows,error})=>({year,status,count:rows?.length,error})),events:out.events,conflicts}));}
main().catch(e=>{console.error(e);process.exitCode=1});
