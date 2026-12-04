'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const codes=['0050','0056','00878','00919'];
const source=process.argv[2];
if(!source)throw Error('Usage: node research-import.js <snapshot-directory>');
const dest=path.join(__dirname,'research-data');
const names=[...codes.map(c=>'twse_'+c+'_official_ready.json'),'taiex_frozen.json'];
const files=names.map((name,i)=>{
 const bytes=fs.readFileSync(path.join(source,name)),h=JSON.parse(bytes);
 const rows=h.rows;
 if(!Array.isArray(rows)||rows.length<(i===4?1000:300)||!h.source)throw Error(name+': insufficient rows or provenance');
 if(rows.some((r,j)=>!/^\d{4}-\d{2}-\d{2}$/.test(r.date)||!Number.isFinite(r.close)||r.close<=0||(j>0&&r.date<=rows[j-1].date)))throw Error(name+': invalid dates or closes');
 if(i<4){const v=h.validation;if(!h.ready||!v?.backtestReadyPass||!v.priceHistoryPass||!v.backtestPrecisionPass||!v.dividendCoveragePass||h.adjustmentAnomalies?.length||(i===0&&h.normalizationVersion!=='scale-v2'))throw Error(name+': historical validation failed');}
 return {name,bytes,meta:{name,source:h.source,rows:rows.length,first:rows[0].date,last:rows.at(-1).date,sha256:crypto.createHash('sha256').update(bytes).digest('hex')}};
});
const marketDates=new Set(JSON.parse(files[4].bytes).rows.map(r=>r.date));
for(const f of files.slice(0,4)){const rows=JSON.parse(f.bytes).rows.slice(60);const coverage=rows.filter(r=>marketDates.has(r.date)).length/rows.length;if(coverage<.95)throw Error(f.name+': market date coverage below 95%');f.meta.marketCoverage=coverage;}
if(fs.existsSync(dest)&&fs.readdirSync(dest).length)throw Error('Research directory not empty; preserve previous frozen dataset before importing');
const stage=fs.mkdtempSync(path.join(__dirname,'.research-import-'));
try{for(const f of files)fs.writeFileSync(path.join(stage,f.name),f.bytes,{flag:'wx'});fs.writeFileSync(path.join(stage,'manifest.json'),JSON.stringify({createdAt:new Date().toISOString(),files:files.map(f=>f.meta)},null,2));if(fs.existsSync(dest))fs.rmdirSync(dest);fs.renameSync(stage,dest);}catch(e){fs.rmSync(stage,{recursive:true,force:true});throw e;}
console.log(JSON.stringify({ok:true,files:files.map(f=>f.meta)},null,2));
