'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const runner = path.resolve(__dirname, '../research/v21-offline.cjs');
const {sellResearchV21} = require('../research/v21-offline.cjs');

function snapshot() {
  const start=Date.UTC(2024,0,1);
  const rows=Array.from({length:320},(_,i)=>({
    date:new Date(start+i*86400000).toISOString().slice(0,10),
    aOpen:100+i*.05,aClose:100+i*.05,volume:1000000
  }));
  return {
    code:'0050', adjustmentBasis:'server-adjustedRows',
    history:{
      ready:true, source:'synthetic-test-data',
      validation:{priceHistoryPass:true,backtestPrecisionPass:true,dividendCoveragePass:true},
      adjustmentAnomalies:[],rows
    },
    market:{source:'synthetic-test-data',rows:rows.map(x=>({date:x.date,close:15000}))}
  };
}
test('research V21 only supports 0050 and never emits production sell gate',async()=>{
  const d=snapshot();
  assert.equal((await sellResearchV21('00919',d)).ok,false);
  const r=await sellResearchV21('0050',d);
  assert.equal(r.ok,true);
  assert.equal(r.productionSellGate,false);
  assert.equal(r.ready,true);
  assert.equal(r.candidateCount,12);
  assert.ok(r.unresolved.includes('INDEPENDENT_HOLDOUT'));
});
test('history validation fails closed',async()=>{
  const d=snapshot();d.history.validation.priceHistoryPass=false;
  const r=await sellResearchV21('0050',d);
  assert.equal(r.ready,false);
  assert.equal(r.status,'HISTORY_NOT_VALIDATED');
});
test('CLI rejects an invalid adjustment basis before writing output',()=>{
  const d=snapshot();d.adjustmentBasis='raw-unadjusted';
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'sell-v21-'));
  try{
    const input=path.join(dir,'input.json'),output=path.join(dir,'output.json');
    fs.writeFileSync(input,JSON.stringify(d));
    const r=spawnSync(process.execPath,[runner,input,output],{encoding:'utf8'});
    assert.notEqual(r.status,0);
    assert.equal(fs.existsSync(output),false);
  }finally{fs.rmSync(dir,{recursive:true,force:true})}
});
test('CLI creates result once and refuses to overwrite it',()=>{
  const d=snapshot();
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'sell-v21-'));
  try{
    const input=path.join(dir,'input.json'),output=path.join(dir,'output.json');
    fs.writeFileSync(input,JSON.stringify(d));
    const first=spawnSync(process.execPath,[runner,input,output],{encoding:'utf8'});
    assert.equal(first.status,0,first.stderr);
    const saved=fs.readFileSync(output,'utf8');
    const second=spawnSync(process.execPath,[runner,input,output],{encoding:'utf8'});
    assert.notEqual(second.status,0);
    assert.equal(fs.readFileSync(output,'utf8'),saved);
  }finally{fs.rmSync(dir,{recursive:true,force:true})}
});
