const test=require('node:test');
const assert=require('node:assert/strict');
const {sellResearchV21}=require('../research/v21-offline.cjs');
const {sellResearchV22}=require('../research/v22-offline.cjs');
function fixture(){const rows=Array.from({length:800},(_,i)=>{const p=100+i*.04+8*Math.sin(i/13)-(i%41===0?6:0);return {date:new Date(Date.UTC(2020,0,1+i)).toISOString().slice(0,10),aClose:p,aOpen:p+.1,volume:i%41===0?3000000:1000000}});return {code:'0050',adjustmentBasis:'server-adjustedRows',history:{ready:true,validation:{priceHistoryPass:true,backtestPrecisionPass:true,dividendCoveragePass:true},adjustmentAnomalies:[],rows},market:{rows:rows.map((x,i)=>({date:x.date,close:15000+i*2+400*Math.sin(i/30)}))}};}
test('84 unique candidates and no production gate',async()=>{const r=await sellResearchV22('0050',fixture());assert.equal(r.ready,true);assert.equal(r.productionSellGate,false);assert.equal(r.candidateCount,84);assert.equal(new Set(r.candidates.map(x=>[x.fraction,x.policy,x.overlay].join(':'))).size,84);});
test('all 12 baseline results match V21 exactly',async()=>{const d=fixture(),a=await sellResearchV21('0050',d),b=await sellResearchV22('0050',d);assert.ok(a.candidates.some(x=>x.continuous.sales>0),'fixture must exercise sales');assert.deepEqual(b.candidates.filter(x=>x.overlay==='baseline').map(({overlay,...x})=>x),a.candidates);});
test('reject unvalidated history',async()=>{const d=fixture();d.history.validation.priceHistoryPass=false;assert.equal((await sellResearchV22('0050',d)).ready,false);});
