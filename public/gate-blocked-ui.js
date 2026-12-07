/* Read-only Gate-blocked live opportunity ledger. Loaded only in Model / Validation. */
(function(root){
'use strict';
let cache=null,inflight=null,lastLoad=0,tradeProvider=null;
function setTradeProvider(fn){tradeProvider=typeof fn==='function'?fn:null;}
const el=()=>document.getElementById('gateBlockedLedger');
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const pct=x=>Number.isFinite(Number(x))&&x!==null?Number(x).toFixed(2)+'%':'—';
const num=x=>Number.isFinite(Number(x))&&x!==null?String(x):'—';
function stat(x){
 if(!x?.matured)return'未到期';
 return num(x.matured)+'筆｜平均 '+pct(x.meanNetPct)+'｜勝率 '+pct(x.winRatePct)+'｜MAE '+pct(x.meanMAEPct);
}

const classificationLabel=t=>({
 DERIVED_OVERLAP:'綜合環境重複計票候選',
 INDEPENDENT_BLOCK:'至少兩項獨立急跌風險',
 UNKNOWN:'缺少足夠原始證據'
})[t]||'未分類';
function octAuditHtml(d){
 const core=root.GateAuditCore;
 if(!core?.audit)return'<div class="notice">10月稽核模組未載入，請重新整理。</div>';
 let trades=null;
 try{if(tradeProvider)trades=tradeProvider()}catch(_){}
 const a=core.audit(d.events||[],trades);
 let out='<section style="margin:12px 0"><div class="sectiontitle">2026年10月｜舊版 Gate 擋下的真實觀察（歷史封存）</div>'+
  '<div class="reading">已留存 '+num(a.observations)+' 筆真實盤中被擋觀察，分布在 '+num(a.uniqueDays)+' 個交易日、'+num(a.uniqueCodeDays)+
  ' 個 ETF／交易日。<b>重複計票候選 '+num(a.classification.DERIVED_OVERLAP)+' 筆</b>｜至少兩項獨立風險仍阻擋 '+
  num(a.classification.INDEPENDENT_BLOCK)+' 筆｜資料不足 '+num(a.classification.UNKNOWN)+' 筆。</div>';
 if(!a.observations)out+='<div class="note">10月沒有已存的真實被擋觀察；不能把事後最低價當成當時曾觸價。</div>';
 for(const [key,label] of [['DERIVED_OVERLAP','重複計票候選'],['INDEPENDENT_BLOCK','獨立風險仍阻擋']]){
  const g=a.groups[key];
  out+='<div class="reading" style="margin-top:6px"><b>'+label+'：'+num(g.observations)+'筆</b>'+
   [5,20,60].map(h=>{const m=g.horizons[h];return h+'日成熟 '+m.matured+'/'+g.observations+
    '｜平均假設淨報酬 '+pct(m.meanNetPct)+'｜MAE '+pct(m.meanMAEPct)}).join('<br>')+'</div>';
 }
 if(a.trades.available){
  const tp=a.tradePerformance||{};
  out+='<div class="reading" style="margin-top:8px"><b>本裝置／已同步實戰紀錄（2026年10月）</b>：自主買入 '+
   num(a.trades.manual)+' 筆、模型買入 '+num(a.trades.model)+' 筆、其他 '+num(a.trades.other)+
   ' 筆。交易紀錄只在本裝置對照，不上傳至本研究 API。<br>'+
   [5,20,60].map(h=>{const m=tp.manual?.[h],z=tp.model?.[h];return h+'日：自主 '+num(m?.matured??0)+'筆'+
    (m?.meanTotalReturnPct==null?'（未到期／未更新）':'、平均總報酬 '+pct(m.meanTotalReturnPct))+
    '；模型 '+num(z?.matured??0)+'筆'+
    (z?.meanTotalReturnPct==null?'（未到期／未更新）':'、平均總報酬 '+pct(z.meanTotalReturnPct));}).join('<br>')+
   '</div>';
 }else out+='<div class="note">個人交易資料未載入；僅呈現公開 Gate 前向事件，並不假設當天沒有實際買入。</div>';
 if(a.detailed.length){
  out+='<div style="overflow-x:auto;margin-top:8px"><table style="width:100%;white-space:nowrap"><thead><tr><th>觀測（台灣時間）</th>'+
   '<th>ETF / 層</th><th>觀察價</th><th>研究分類</th><th>同日正式模型買入（觀察前/後）</th><th>同日自主買入（前/後）</th><th>5日假設淨報酬</th></tr></thead><tbody>';
  for(const x of a.detailed){
   const e=x.event,t=x.sameDayTrades,o=e.outcome?.horizons||{};
   let stamp='—';try{stamp=new Date(e.observedAt).toLocaleString('zh-TW',{timeZone:'Asia/Taipei',hour12:false})}catch(_){}
   out+='<tr><td>'+esc(stamp)+'</td><td>'+esc(e.code)+' L'+num(e.layer)+'</td><td>'+num(e.price)+'</td>'+
    '<td>'+esc(classificationLabel(x.category))+'</td>'+
    '<td>'+ (a.trades.available?num(t.modelBefore)+' / '+num(t.modelAfter):'—')+'</td>'+
    '<td>'+ (a.trades.available?num(t.manualBefore)+' / '+num(t.manualAfter):'—')+'</td>'+
    '<td>'+pct(o[5]?.netReturnPct)+'</td></tr>';
  }
  out+='</tbody></table></div>';
 }
 out+='<div class="note" style="margin-top:9px"><b>驗證界線：</b>'+
  '這些是假設以當時觀測價進場的事後日K代理報酬，並非成交或正式模型放行。當日其他時段仍可能已正式確認。'+
  '未滿5／20／60交易日不得計為贏或輸。自主／模型實際成交使用含權息總報酬、研究代理使用估計往返成本，兩者口徑及樣本不同，不可用平均值直接判定誰優。'+
  '樣本只有'+num(a.observations)+'筆，不能據此證明新版 Gate 長期績效更好。現行 Gate 已改為獨立風險計票；持股與實際交易紀錄沒有因本次研究而修改。</div></section>';
 return out;
}

function dedupForwardHtml(data){
 const d=data?.dedupForward;if(!d)return'<div class="note">新版去重 Gate 前向績效尚未開放或伺服器仍是舊版。</div>';
 const n=d.eventCount||0,o=d.summary?.byHorizon||{};
 let html='<section class="reading" style="margin:12px 0"><div class="sectiontitle">新版急跌 Gate｜去重後可觀察買點（獨立前向帳簿）</div>'+
  '<div class="note">舊版會因綜合環境重複計票而阻擋；新版獨立硬 Gate 未阻擋，但<b>仍不代表止跌確認、正式模型放行或已成交</b>。</div>'+
  '<div>真實盤中首次落帶觀察 '+num(n)+'筆｜5日 '+stat(o[5])+'｜20日 '+stat(o[20])+'｜60日 '+stat(o[60])+'</div>';
 if(n){
  html+='<div style="overflow-x:auto;margin-top:8px"><table style="width:100%;white-space:nowrap"><thead><tr>'+
   '<th>時間（台灣）</th><th>ETF</th><th>層</th><th>觀察價</th><th>舊／新風險票</th>'+
   '<th>5日假設淨報酬</th><th>20日</th><th>60日</th></tr></thead><tbody>';
  for(const x of (d.events||[]).slice(0,20)){
   let stamp='—';try{stamp=new Date(x.observedAt).toLocaleString('zh-TW',{timeZone:'Asia/Taipei',hour12:false})}catch(_){}
   html+='<tr><td>'+esc(stamp)+'</td><td>'+esc(x.code)+'</td><td>L'+num(x.layer)+'</td><td>'+num(x.price)+'</td>'+
    '<td>'+num(x.legacyCount)+' / '+num(x.independentCount)+'</td><td>'+pct(x.outcome?.horizons?.[5]?.netReturnPct)+
    '</td><td>'+pct(x.outcome?.horizons?.[20]?.netReturnPct)+'</td><td>'+pct(x.outcome?.horizons?.[60]?.netReturnPct)+'</td></tr>';
  }
  html+='</tbody></table></div>';
 }else html+='<div class="note">目前沒有符合新條件的真實盤中觀測。系統不會用歷史最低價倒填假紀錄。</div>';
 return html+'</section>';
}

function recoveryHtml(d){
 const m=d.matchedRecoveryFour,b=d.recoveryForward,c=d.clearanceForward,f=d.confirmationForward;
 if(!b||!c||!f)return '<div class="note">四組急殺修復研究等待新版服務。</div>';
 let h='<section class="reading"><div class="sectiontitle">急殺後重新進場｜A／B／C1／C2 前向研究</div><div class="note">A：急殺落帶；B：止跌反彈；C1：Gate PASS代理；C2：前端正式確認觀測。全部非成交。</div>';
 h+='<div>B組 '+num(b.eventCount)+' 筆｜C1組 '+num(c.eventCount)+' 筆｜C2組 '+num(f.eventCount)+' 筆｜穿越 '+num(d.crossingForward?.eventCount)+' 筆</div>';
 if(b.error||c.error||f.error)h+='<div class="notice">'+esc(b.error||c.error||f.error)+'</div>';
 if(m){
 const labels={a:'A 急殺',b:'B 止跌',c:'C1 解禁',d:'C2 正式確認'};
 h+='<div>基礎樣本 '+num(m.cohortCount)+'｜納入比較 '+num(m.evaluatedCohortCount)+'｜完整配對 '+num(m.allMatched)+'</div>';
 h+='<div>'+Object.keys(labels).map(k=>labels[k]+'：'+num(m.observed?.[k])+'筆').join('｜')+'</div>';
 h+='<div style="overflow-x:auto"><table style="width:100%;white-space:nowrap"><thead><tr><th>期間／組別</th><th>成熟筆數</th><th>淨報酬</th><th>勝率</th><th>MAE</th><th>MFE</th></tr></thead><tbody>';
 for(const days of [5,20,60])for(const k of Object.keys(labels)){const s=m.byHorizon?.[days]?.byGroup?.[k];h+='<tr><td>'+days+'日 '+labels[k]+'</td><td>'+num(s?.matured)+'</td><td>'+pct(s?.meanNetPct)+'</td><td>'+pct(s?.winRatePct)+'</td><td>'+pct(s?.meanMAEPct)+'</td><td>'+pct(s?.meanMFEPct)+'</td></tr>';}
 h+='</tbody></table></div><div class="note">'+esc(m.limitations)+'</div>';}
 else h+='<div class="note">配對統計尚未取得。</div>';
 return h+'</section>';
}
function simulationHtml(d){
 const o=d.officialSimulationForward,s=d.simulationForward;
 if(!o||!s)return '<div class="note">自動模擬報表等待新版服務。</div>';
 const groups=[['正式確認後端模擬',o.summary,o.eventCount],...[0.5,0.8,1,1.5].map(t=>['急殺反彈 '+t+'%',s.byThreshold?.[String(t)],s.byThreshold?.[String(t)]?.events])];
 let h='<section class="reading"><div class="sectiontitle">自動模擬買入｜獨立策略績效</div><div class="note">無需實際買入；後端正式確認重播尚待一致性驗證。不同策略樣本不同，不能直接以平均報酬排名。</div>';
 if(o.error||s.error||d.scanStatus?.officialSimError)h+='<div class="notice">'+esc([o.error,s.error,d.scanStatus?.officialSimError].filter(Boolean).join('｜'))+'</div>';
 h+='<div>正式模擬 '+num(o.eventCount)+'筆｜反彈模擬 '+num(s.eventCount)+'筆</div><div style="overflow-x:auto"><table style="width:100%;white-space:nowrap"><thead><tr><th>策略／期間</th><th>成熟筆數</th><th>淨報酬</th><th>勝率</th><th>MAE</th><th>MFE</th></tr></thead><tbody>';
 for(const [name,summary] of groups)for(const days of [5,20,60]){const v=summary?.byHorizon?.[days];h+='<tr><td>'+esc(name)+'／'+days+'日</td><td>'+num(v?.matured)+'</td><td>'+pct(v?.meanNetPct)+'</td><td>'+pct(v?.winRatePct)+'</td><td>'+pct(v?.meanMAEPct)+'</td><td>'+pct(v?.meanMFEPct)+'</td></tr>'}
 h+='</tbody></table></div><div class="grid4">';
 for(const code of ['0050','0056','00878','00919']){const v=o.summary?.byCode?.[code];h+='<div class="box"><b>'+code+'</b><small>正式模擬 '+num(v?.events)+'筆｜L1 '+num(v?.byLayer?.L1?.events)+'／L2 '+num(v?.byLayer?.L2?.events)+'／L3 '+num(v?.byLayer?.L3?.events)+'</small><small>5日 '+stat(v?.byHorizon?.[5])+'</small></div>'}
 h+='</div><details><summary>最近正式模擬進場紀錄</summary>';
 for(const e of (o.events||[]).slice(0,30))h+='<div>'+esc(e.day)+'｜'+esc(e.code)+' L'+num(e.layer)+'｜'+num(e.price)+'元｜'+esc(e.quoteTime||'')+'</div>';
 h+='</details>';
 const opp=d.matchedRecoveryFour?.opportunityByHorizon;
 if(opp){h+='<details><summary>未觀測進場與現金對照</summary><div class="note">現金基準0%；未觀測不等於確定未進場。</div>';for(const days of [5,20,60]){const v=opp[days];h+='<div>'+days+'日成熟基礎樣本 '+num(v?.cohorts)+'｜'+['b','c','d'].map(k=>({b:'B',c:'C1',d:'C2'}[k])+' 未觀測 '+num(v?.byGroup?.[k]?.unobserved)+'筆').join('｜')+'</div>'}h+='</details>'}
 return h+'</section>';
}
function unifiedHtml(d){
 if(!d?.ok)return '<div class="note">整合研究暫未取得；不影響既有前向研究。</div>';
 let h='<section class="reading"><div class="sectiontitle">歷史代理回測 × 即時正式模擬</div><div class="note">歷史次日開盤代理與盤中觀測分開統計；持有期口徑不同，非實際成交。</div>';
 if(d.historicalError||d.forwardError)h+='<div class="notice">'+esc([d.historicalError,d.forwardError].filter(Boolean).join('｜'))+'</div>';
 for(const code of ['0050','0056','00878','00919']){
 const x=d.byCode?.[code]||{},p=x.historical||{},f=x.forward||{},o=f.observation;
 h+='<details><summary>'+code+'｜歷史 '+esc(p.status||'—')+'｜正式模擬 '+num(f.summary?.events)+'筆</summary><div class="note">歷史來源：'+esc(p.source||'—')+'｜'+esc(p.data?.firstEtfDay||'—')+' 至 '+esc(p.data?.lastEtfDay||'—')+'</div>';
 h+='<div>最新觀測：'+esc(o?.observedAt||'—')+'｜分數 '+num(o?.score)+'｜<span data-sim-gate-until="'+(o&&!o.stale?Math.min(Date.parse(o.quoteTime),Date.parse(o.modelTime),Date.parse(o.observedAt))+90000:0)+'">'+esc(simGateLabel(o))+'</span></div>';
 h+='<div style="overflow-x:auto"><table style="width:100%;white-space:nowrap"><thead><tr><th>策略／期間</th><th>成熟</th><th>淨報酬</th><th>勝率</th><th>MAE</th><th>MFE</th></tr></thead><tbody>';
 for(const days of [5,20,60])for(const [label,v] of [['歷史急跌',p.summary?.results?.[days]?.unfiltered],['歷史反彈',p.summary?.results?.[days]?.reboundQualified],['即時正式模擬',f.summary?.byHorizon?.[days]]])h+='<tr><td>'+label+' '+days+'日</td><td>'+num(v?.matured)+'</td><td>'+pct(v?.meanNetPct)+'</td><td>'+pct(v?.winRatePct)+'</td><td>'+pct(v?.meanMAEPct)+'</td><td>'+pct(v?.meanMFEPct)+'</td></tr>';
 h+='</tbody></table></div>';
 const core=x.priceCore||{},m=core.metrics;
 h+='<div class="note">既有價格核心回測：'+esc(core.status||'—')+'｜'+esc(core.scope||core.basis||'')+'</div>';
 if(m)h+='<div>歷史L1觸價 '+num(m.signals)+'筆｜毛報酬（5／20／60日） '+[5,20,60].map(k=>pct(m['avg'+k])).join('／')+'｜60日MAE '+pct(m.avgMAE60)+'｜60日MFE '+pct(m.avgMFE60)+'</div>';
 h+='</details>';
 }return h+'</section>';
}
function simGateLabel(observation){
 if(!observation)return '尚無觀測';
 const age=Date.now()-Math.min(...[observation.quoteTime,observation.modelTime,observation.observedAt].map(value=>Date.parse(value||'')));
 if(observation.stale||!Number.isFinite(age)||age>90000||age< -15000||typeof observation.hardVeto!=='boolean')return '觀測已過期或行情未確認';
 return observation.hardVeto?'硬Gate阻擋':'硬Gate未阻擋';
}
setInterval(()=>{
 for(const node of document.querySelectorAll('[data-sim-gate-until]')){
  const until=Number(node.dataset.simGateUntil);
  if(until>0&&Date.now()>until)node.textContent='觀測已過期或行情未確認';
 }
},5000);
let unifiedCache=null,unifiedAt=0;
async function loadUnified(){
 const dest=document.getElementById('unifiedSimulationResearch');if(!dest)return;
 if(unifiedCache&&Date.now()-unifiedAt<15000){dest.innerHTML=unifiedHtml(unifiedCache);return}
 const ctl=new AbortController(),timer=setTimeout(()=>ctl.abort(),20000);
 try{const res=await fetch('/api/unified-simulation',{signal:ctl.signal});if(!res.ok)throw Error('HTTP '+res.status);const d=await res.json();if(d.ok){unifiedCache=d;unifiedAt=Date.now()}if(dest.isConnected)dest.innerHTML=unifiedHtml(d)}catch(e){if(dest.isConnected)dest.textContent='整合研究暫時無法取得：'+e.message}finally{clearTimeout(timer)}
}
function render(data){
 const dest=el();if(!dest)return;
 if(!data?.ok){dest.textContent='紀錄暫時無法載入：'+(data?.error||'請稍後重試');return}
 if(!data.storageReady){dest.innerHTML='<div class="notice">雲端保存尚未啟用；沒有假裝背景追蹤成功。'+esc(data.error||'')+'</div>';return}
 const sm=data.summary||{},n=data.eventCount||0;
 let html=simulationHtml(data)+recoveryHtml(data)+octAuditHtml(data)+dedupForwardHtml(data)+'<div class="reading">累積觀察 '+num(n)+'筆（最近最多500筆）｜觀察日期至 '+esc(data.asOf)+
  '｜<b>僅研究、未下單、不列入持股或正式交易績效</b>。記錄限於背景真正看見的報價，無法回填已錯過的盤中最低價。</div>';
 html+='<div class="grid4" style="margin-top:12px">';
 for(const code of ['0050','0056','00878','00919']){
  const s=sm.byCode?.[code]||{};
  html+='<div class="box"><b>'+code+'</b><small>擋下觀察 '+num(s.events||0)+'筆｜L1 '+
   num(s.byLayer?.L1?.events||0)+'／L2 '+num(s.byLayer?.L2?.events||0)+
   '／L3 '+num(s.byLayer?.L3?.events||0)+'</small>'+
   '<small>5日：'+stat(s.byHorizon?.[5])+'</small><small>20日：'+stat(s.byHorizon?.[20])+
   '</small><small>60日：'+stat(s.byHorizon?.[60])+'</small></div>';
 }
 html+='</div>';
 if(n){
  html+='<div class="sectiontitle" style="margin-top:12px">最近30筆被擋觀察</div><div style="overflow-x:auto"><table style="width:100%;white-space:nowrap"><thead><tr>'+
   '<th>觀察時間</th><th>ETF</th><th>層級</th><th>當時現價</th><th>Gate</th><th>5日淨報酬</th><th>20日淨報酬</th><th>60日淨報酬</th><th>60日MAE</th></tr></thead><tbody>';
  for(const x of (data.events||[]).slice(0,30)){
   const o=x.outcome?.horizons||{};
   html+='<tr><td>'+esc(x.observedAt?.replace('T',' ').slice(0,16)||'—')+' UTC</td>'+
    '<td>'+esc(x.code)+'</td><td>L'+num(x.layer)+'</td><td>'+num(x.price)+'</td>'+
    '<td>'+esc(x.reason||'硬Gate')+'</td><td>'+pct(o[5]?.netReturnPct)+'</td>'+
    '<td>'+pct(o[20]?.netReturnPct)+'</td><td>'+pct(o[60]?.netReturnPct)+'</td>'+
    '<td>'+pct(o[60]?.maePct)+'</td></tr>';
  }
  html+='</tbody></table></div>';
 }else html+='<div class="reading">尚無符合條件且已在背景實際觀測到的Gate阻擋事件。功能啟用前的歷史觸價不會補成假紀錄。</div>';
 const st=data.scanStatus||{};
 html+='<div class="note" style="margin-top:12px">掃描：'+
  (st.lastSuccessAt?'最近成功 '+esc(st.lastSuccessAt.replace('T',' ').slice(0,19))+' UTC':'尚無成功寫入')+
  (st.error?'｜錯誤：'+esc(st.error):'')+
  '。'+esc(data.limitations||'')+'</div>';
 dest.innerHTML='<div id="unifiedSimulationResearch">整合研究讀取中…</div>'+html;
 loadUnified();
}
async function load(force=false){
 const dest=el();if(!dest)return;
 if(inflight)return inflight;
 if(!force&&cache&&Date.now()-lastLoad<60000){render(cache);return}
 dest.textContent='背景觀察摘要讀取中（不影響即時行情與買入模型）…';
 inflight=(async()=>{
  const ctl=new AbortController(),timeout=setTimeout(()=>ctl.abort(),18000);
  try{
   const response=await fetch('/api/gate-blocked-forward',{cache:'no-store',credentials:'same-origin',signal:ctl.signal});
   if(!response.ok)throw Error('HTTP '+response.status);
   const d=await response.json();if(d.ok){cache=d;lastLoad=Date.now()}render(d);
  }catch(e){dest.textContent='觀察摘要暫時無法取得：'+(e?.message||String(e))}
  finally{clearTimeout(timeout);inflight=null}
 })();
 return inflight;
}
root.GateBlockedUI={load,render,setTradeProvider};
})(window);
