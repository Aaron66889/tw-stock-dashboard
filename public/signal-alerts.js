/* Signal alerts v1: presentation only; never mutates L1/L2/L3, TREND_BUY or model trades. */
(function(root){
 'use strict';
 const ETF=['0050','0056','00878','00919'],KEY='twstock_signal_alerts_v1',SEEN='twstock_signal_alert_seen_v1',HISTORY='twstock_signal_alert_history_v1';
 const LIMIT=240,ALERT_DAY_LIMIT=120;
 function read(key,fallback){try{const x=JSON.parse(localStorage.getItem(key)||'null');return x??fallback}catch{return fallback}}
 function write(key,value){try{localStorage.setItem(key,JSON.stringify(value))}catch(_){}}
 const settings=read(KEY,{enabled:false,sound:true});
 let enabled=settings.enabled===true,sound=settings.sound!==false,seen=read(SEEN,{}),history=read(HISTORY,[]),audio=null;
 const fmt=n=>Number.isFinite(Number(n))?Number(n).toFixed(2):'—';
 const nowDay=(d=new Date())=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Taipei'}).format(d);
 function marketOpen(d=new Date()){
  const parts=Object.fromEntries(new Intl.DateTimeFormat('en-US',{timeZone:'Asia/Taipei',weekday:'short',hour:'2-digit',minute:'2-digit',hour12:false}).formatToParts(d).map(x=>[x.type,x.value]));
  return ['Mon','Tue','Wed','Thu','Fri'].includes(parts.weekday)&&Number(parts.hour)*60+Number(parts.minute)>=540&&Number(parts.hour)*60+Number(parts.minute)<=810;
 }
 function fresh(ts,maxMs=90000){const t=Date.parse(ts||'');return Number.isFinite(t)&&Date.now()>=t-15000&&Date.now()-t<=maxMs}
 function quoteOkay(q,requiresServer=false){
  if(!q||!(Number(q.last)>0)||q.lastGoodFallback===true||q.corporateActionReferenceMissing===true||q.referenceReliable===false)return false;
  if(q.date&&q.date!==nowDay())return false;
  if(requiresServer)return q.realtime===true&&fresh(q.serverFetchedAt,105000)&&q.date===nowDay();
  return q.realtime!==false&&fresh(q.fetchTime||q.serverFetchedAt,90000);
 }
 function syncState(){write(KEY,{enabled,sound})}
 function prune(){
  const day=nowDay(),pairs=Object.entries(seen).filter(([key])=>key.startsWith(day+'|')).slice(-LIMIT);
  seen=Object.fromEntries(pairs);history=Array.isArray(history)?history.slice(-LIMIT):[];
  write(SEEN,seen);write(HISTORY,history);
 }
 function setText(id,v){const el=document.getElementById(id);if(el)el.textContent=v}
 function render(){
  const supported=typeof root.Notification==='function';
  const permission=supported?root.Notification.permission:'unsupported';
  setText('signalAlertStatus',!enabled?'提醒已關閉':permission==='granted'?'提醒已啟用｜桌面通知＋站內提醒':permission==='denied'?'提醒已啟用｜瀏覽器已封鎖桌面通知，僅站內提醒':'提醒已啟用｜站內提醒（桌面通知尚未允許）');
  const on=document.getElementById('signalAlertEnable');
  if(on)on.textContent=enabled?'關閉提醒':'啟用提醒';
  const b=document.getElementById('signalAlertSound');
  if(b)b.textContent='提示音：'+(sound?'開':'關');
  const list=document.getElementById('signalAlertRecent');
  if(list)list.textContent=history.length?'最近通知：'+history.slice(-3).reverse().map(x=>x.display).join('　｜　'):'尚無訊號提醒；不會補送啟用前已失效的訊號。';
 }
 function prepareAudio(){
  if(!audio&&typeof (root.AudioContext||root.webkitAudioContext)==='function'){
   try{audio=new (root.AudioContext||root.webkitAudioContext)()}catch(_){}
  }
  if(audio&&audio.state==='suspended')audio.resume().catch(()=>{});
 }
 function beep(){
  if(!sound||!audio)return;
  try{
   if(audio.state==='suspended')audio.resume().catch(()=>{});
   const osc=audio.createOscillator(),gain=audio.createGain(),t=audio.currentTime;
   osc.type='sine';osc.frequency.setValueAtTime(830,t);
   osc.frequency.setValueAtTime(1047,t+.12);
   gain.gain.setValueAtTime(.001,t);gain.gain.exponentialRampToValueAtTime(.09,t+.015);gain.gain.exponentialRampToValueAtTime(.001,t+.34);
   osc.connect(gain);gain.connect(audio.destination);osc.start(t);osc.stop(t+.35);
  }catch(_){}
 }
 function toast(title,body){
  const region=document.getElementById('signalAlertToasts');if(!region)return;
  const item=document.createElement('div');item.className='signal-alert-toast';
  const strong=document.createElement('strong');strong.textContent=title;
  const detail=document.createElement('div');detail.textContent=body;
  item.appendChild(strong);item.appendChild(detail);region.appendChild(item);
  while(region.children.length>4)region.removeChild(region.firstChild);
  setTimeout(()=>{try{item.remove()}catch(_){}},15000);
 }
 async function desktop(title,options){
  if(root.Notification?.permission!=='granted')throw Error('通知權限未允許');
  if(navigator.serviceWorker){
   try{
    const reg=await navigator.serviceWorker.register('/notification-worker.js',{scope:'/notification-worker/'});
    const end=Date.now()+5000;
    while(!reg.active&&Date.now()<end)await new Promise(resolve=>setTimeout(resolve,100));
    if(!reg.active)throw Error('通知Worker尚未啟動');
    await reg.showNotification(title,options);
    return 'Service Worker';
   }catch(e){console.warn('[SIGNAL-ALERT] worker fallback',e)}
  }
  const n=new root.Notification(title,options);
  n.onclick=()=>{root.focus();n.close()};
  return 'Notification API';
 }
 function emit(code,type,title,body,page){
  if(!enabled||!marketOpen())return false;
  const key=nowDay()+'|'+code+'|'+type;
  // Cross-tab refresh; dedup also survives reloads.
  seen=read(SEEN,seen);
  if(seen[key])return false;
  if(Object.keys(seen).filter(k=>k.startsWith(nowDay()+'|')).length>=ALERT_DAY_LIMIT)return false;
  const at=new Date().toISOString(),display=code+' '+title+' '+new Date(at).toLocaleTimeString('zh-TW',{timeZone:'Asia/Taipei',hour:'2-digit',minute:'2-digit',hour12:false});
  seen[key]=at;history.push({at,code,type,title,body,page,display});prune();
  toast(code+' '+title,body);beep();render();
  if(typeof root.Notification==='function'&&root.Notification.permission==='granted'){
   void desktop('台股戰情｜'+code+' '+title,{body,tag:'twstock-'+key,renotify:false,icon:'/icon.svg'}).then(method=>setText('signalAlertStatus','桌面通知已提交｜'+method)).catch(e=>setText('signalAlertStatus','桌面通知失敗：'+String(e?.message||e)));
  }
  return true;
 }
 async function enable(){
  if(enabled){enabled=false;syncState();render();return false}
  enabled=true;syncState();prepareAudio();
  // Must happen in direct click handler. A denial still permits on-page toasts.
  if(typeof root.Notification==='function'&&root.Notification.permission==='default'){
   try{await root.Notification.requestPermission()}catch(_){}
  }
  render();
  if(typeof root.loadTrendBuy==='function')void root.loadTrendBuy(false);
  return true;
 }
 function toggleSound(){sound=!sound;syncState();if(sound)prepareAudio();render();return sound}
 async function test(){
  prepareAudio();
  if(typeof root.Notification!=='function'){toast('桌面通知不可用','目前瀏覽器不支援桌面通知。');return}
  if(root.Notification.permission==='default')try{await root.Notification.requestPermission()}catch(_){}
  render();
  if(root.Notification.permission!=='granted'){toast('桌面通知未允許','請在網址列網站設定允許通知，再重新測試。');return}
  try{
   const method=await desktop('台股戰情｜桌面通知測試',{body:'四檔ETF買點提醒測試，請確認Windows通知中心。',tag:'twstock-test',requireInteraction:true});
   setText('signalAlertStatus','桌面通知已提交｜'+method+'｜請確認Windows實際顯示');
   toast('桌面通知測試','已提出桌面通知請求，請確認Windows通知中心。');beep();
  }catch(e){setText('signalAlertStatus','桌面通知發送失敗：'+String(e?.message||e));}
 }
 function observeLayers(state,buy,live){
  if(!enabled||!marketOpen()||!buy?.ok||!fresh(buy.fetchedAt,90000))return;
  for(const code of ETF){
   const m=state?.models?.[code],r=buy.models?.[code],q=live?.quotes?.[code];
   if(buy.modelFreshByCode?.[code]!==true||!m?.layers||!r||r.error||!quoteOkay(q))continue;
   for(let i=0;i<3;i++){
    const layer=m.layers[i],px=Number(q.last),z=layer?.confirmedZone||layer?.zone;
    if(!layer?.confirmed||layer.gateBlocked||r.hardVeto||r.noBuyToday||!z)continue;
    const hi=Number.isFinite(layer.executionHigh)?layer.executionHigh:z.high;
    const lo=Number.isFinite(layer.executionLow)?layer.executionLow:z.low;
    if(!(px>=lo&&px<=hi))continue;
    if(!layer.confirmedAt||String(layer.confirmedAt).slice(0,10)!==nowDay())continue;
    const name=['L1 第一層','L2 理想','L3 強力'][i];
    emit(code,'L'+(i+1),name+'正式確認','現價 '+fmt(px)+'元｜執行區 '+fmt(lo)+'～'+fmt(hi)+'元｜評分 '+fmt(r.score)+'｜硬Gate通過。到站後仍請重新確認。','buy');
   }
  }
 }
 // Repeated alerts are based on observed official permission transitions,
 // not today's one-time initial confirmation dedup key.
 function observeExecutionTransition(event){
  if(!enabled||!marketOpen()||!event||!ETF.includes(event.code)||
     ![1,2,3].includes(Number(event.layer))||
     !['PERMISSION_LOST','PERMISSION_RESTORED'].includes(event.eventType))return false;
  const time=Date.parse(event.at||'');
  if(!Number.isFinite(time)||nowDay(new Date(time))!==nowDay()||
     time>Date.now()+15000||Date.now()-time>120000)return false;
  const layer='L'+event.layer;
  const isLoss=event.eventType==='PERMISSION_LOST';
  const type=layer+'_'+(isLoss?'EXIT':'RELIT')+'_'+event.at;
  const label=isLoss?'正式買入退燈':'正式買入重新亮燈';
  const body=(isLoss?'原本允許買入，現已暫停；':'買入許可已恢復，請重新核對；')+
   '原因：'+String(event.detail||event.reason||'未提供')+
   '｜觀測價 '+fmt(event.price)+'元｜分數 '+(event.score??'—')+
   '｜僅通知，不代表下單';
  return emit(event.code,type,layer+' '+label,body,'buy');
 }
 function observePendingOrder(intent,risk){
 if(!intent||intent.orderState!=='PENDING_USER_REPORTED'||!ETF.includes(intent.code)||![1,2,3].includes(intent.layer)||intent.day!==nowDay()||!risk)return false;
 return emit(intent.code,'ORDER_RISK_L'+intent.layer+'_'+intent.orderRecordedAt+'_'+risk.kind,'L'+intent.layer+' 未成交委託風險',risk.message+'｜原限價 '+fmt(intent.limitPrice)+' 元／'+intent.shares+' 股｜請自行核對券商，網站未撤單','buy');
 }
 function observeTrend(data,live){
  if(!enabled||!marketOpen()||!data?.ok||!fresh(data.fetchedAt,90000))return;
  for(const code of ETF){
   const m=data.models?.[code],q=data.quoteSnapshots?.[code];
   if(!m?.ok||m.status!=='TREND_BUY'||!quoteOkay(q,true))continue;
   const liveQ=live?.quotes?.[code],useLive=quoteOkay(liveQ),px=useLive?Number(liveQ.last):Number(m.price),lv=m.levels||{};
   if(!(Number.isFinite(px)&&px>=Number(lv.entryLow)&&px<=Number(lv.entryHigh)&&px<=Number(lv.maxChase)))continue;
   const b=m.shadowB?.status||'未取得';
   emit(code,'TREND_A','強勢加碼A版成立','現價 '+fmt(px)+'元｜執行帶 '+fmt(lv.entryLow)+'～'+fmt(lv.entryHigh)+'元｜最高追價 '+fmt(lv.maxChase)+'元｜A版'+fmt(m.score)+'分｜B版 '+b+'。請重新確認行情。','trendBuyPage');
  }
 }
 root.SignalAlerts={enable,toggleSound,test,monitoring:()=>enabled,observeLayers,observeTrend,observeExecutionTransition,observePendingOrder,render,marketOpen};
 if(root.addEventListener)root.addEventListener('storage',e=>{if(e.key===KEY){const v=read(KEY,{enabled:false,sound:true});enabled=v.enabled===true;sound=v.sound!==false;render()}if(e.key===SEEN){seen=read(SEEN,{})}});
 prune();
 if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',render);else render();
})(window);
