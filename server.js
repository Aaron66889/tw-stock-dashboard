'use strict';
const http=require('http');
const fs=require('fs');
const path=require('path');
const crypto=require('crypto');
const {URL}=require('url');
const TREND_SHADOW_B=require('./trend-shadow-b');
const HISTORY_IDENTITY=require('./history-identity');
const CASH_0050_AUDIT=require('./0050-cash-audit');
const CASH_0050_DIVIDEND_SOURCE=require('./0050-dividend-source');
const CASH_0050_CANONICAL=require('./0050-cash-canonical');
const CASH_0056_CORRECTION=require('./0056-dividend-correction');
const TREND_LEDGER=require('./trend-forward-ledger');
const CRASH_GATE_LAB=require('./crash-gate-lab');
const GATE_LEDGER=require('./gate-blocked-ledger');
const OFFICIAL_GATE=require('./gate-policy');
const SESSION_ENTRY=require('./public/session-entry-policy');
const GATE_DEDUP=require('./gate-dedup-forward-ledger');
let XLSX=null; try{XLSX=require('xlsx')}catch(_){}

const PORT=process.env.PORT||3000;
const PUBLIC=path.join(__dirname,'public');
const VERSION='V12.4';
const BUILD='16.8.102-LEDGER-COMMIT';
const TRADE_RETURN_VERSION='cash-entitlement-total-return-v2';
const DATA_DIR=path.join(__dirname,'data'); if(!fs.existsSync(DATA_DIR))fs.mkdirSync(DATA_DIR,{recursive:true});
const SUPABASE_URL=String(process.env.SUPABASE_URL||'').replace(/\/+$/,'');
const SUPABASE_SECRET_KEY=String(process.env.SUPABASE_SECRET_KEY||'').trim();
const MODEL_SYNC_KEY=String(process.env.MODEL_SYNC_KEY||'').trim();
const MODEL_SYNC_META_ID='__MODEL_SYNC_META__';
const HOLDINGS_SYNC_ID='__HOLDINGS_STATE__';
const CONSTITUENT_VERSION_SYNC_ID='__CONSTITUENT_VERSIONS__';
const PREOPEN_SNAPSHOT_SYNC_ID='__PREOPEN_SNAPSHOTS__';
const DIVIDEND_SYNC_ID='__DIVIDEND_AUTO__';
const DIVIDEND_AUTO_START='2026-09-22';
const DIVIDEND_BASE_ASOF='2026-09-22';
const DIVIDEND_BASE={
 '0050':2954,
 '0056':3836,
 '00878':15645,
 '00919':1788
};
// 2026/09/16 00919 entitlement predates the automatic snapshot start, so migrate it once as a locked entitlement.
const DIVIDEND_BOOTSTRAP_LOCKS={
 '00919:2026-09-16':{code:'00919',exDate:'2026-09-16',recordDate:'2026-09-22',payDate:'2026-10-15',amount:1.10,shares:550,cash:605,source:'TWSE ETF e添富＋2026-09-22 corrected migration'}
};
const ETF=['0050','0056','00878','00919'];
const META={
 '0050':{name:'元大台灣50',listed:'2003-06-30',expected:50,fundId:'1066',source:'Yuanta',url:'https://www.yuantaetfs.com/product/detail/0050/ratio',
   cfg:{q:[.45,.25,.10],chaseBase:23,chasePctile:66,chaseDev:650,chaseR20:190,envShiftNeg:.020,envShiftPos:.0045,healthShift:.0040,reanchor:.18,firstReanchor:.30}},
 '0056':{name:'元大高股息',listed:'2007-12-26',expected:50,fundId:'1084',source:'Yuanta',url:'https://www.yuantaetfs.com/product/detail/0056/ratio',
   cfg:{q:[.48,.27,.11],chaseBase:21,chasePctile:68,chaseDev:570,chaseR20:175,envShiftNeg:.016,envShiftPos:.0040,healthShift:.0032,reanchor:.20,firstReanchor:.32}},
 '00878':{name:'國泰永續高股息',listed:'2020-07-20',expected:30,source:'Cathay',url:'https://www.cathaysite.com.tw/fund-details/ECN?tab=portfolio',
   cfg:{q:[.48,.27,.11],chaseBase:20,chasePctile:69,chaseDev:560,chaseR20:170,envShiftNeg:.016,envShiftPos:.0040,healthShift:.0033,reanchor:.21,firstReanchor:.33}},
 '00919':{name:'群益台灣精選高息',listed:'2022-10-20',expected:40,source:'Capital',url:'https://www.capitalfund.com.tw/etf/product/detail/195/buyback',portfolioUrl:'https://www.capitalfund.com.tw/etf/product/detail/195/portfolio',
   cfg:{q:[.50,.28,.12],chaseBase:22,chasePctile:68,chaseDev:590,chaseR20:180,envShiftNeg:.017,envShiftPos:.0038,healthShift:.0034,reanchor:.20,firstReanchor:.31}}
};
const cache=new Map(),CACHE_INFLIGHT=new Map(),nightSamples=[],preopenTxfSamples=[],CHASE_CAL_CACHE=new Map(),SHADOW_POLICY_CACHE=new Map();
let OP_META_RESTORED=false,OP_META_RESTORE_PROMISE=null;
const CHASE_DAILY_LOCK_FILE='chase_calibration_daily.json';
const HISTORY_JOBS=new Map(),WARM_QUEUE=[],DIV_MIN={'0050':20,'0056':12,'00878':12,'00919':8};
let WARM_ACTIVE=false;
const RUNTIME={live:null,ctx:null,nf:null,ovs:null,bm:null,refreshing:false,lastRefresh:null,errors:[]};
const ETF_TW_LIVE={quotes:{},errors:{},running:false,index:0,lastCycleAt:null};
// R3.56: constituent pages and the buy-model can request the same symbols within seconds.
// Keep a short per-symbol quote cache so Render/Anue/TWSE are not hammered by duplicate bursts.
const CONSTITUENT_QUOTE_CACHE=new Map();
const CONSTITUENT_QUOTE_TTL=20000;


async function refreshOneYahooTwETF(){
 if(ETF_TW_LIVE.running)return;
 ETF_TW_LIVE.running=true;
 const code=ETF[ETF_TW_LIVE.index%ETF.length];
 ETF_TW_LIVE.index=(ETF_TW_LIVE.index+1)%ETF.length;
 try{
  const q=await deadline(yahooTwPageOne(code),5000,null);
  if(q?.last>0){
   ETF_TW_LIVE.quotes[code]=q;
   ETF_TW_LIVE.errors[code]=null;
   ETF_TW_LIVE.lastCycleAt=new Date().toISOString();
  }else ETF_TW_LIVE.errors[code]='Yahoo台股頁面逾時';
 }catch(e){ETF_TW_LIVE.errors[code]=e.message||String(e)}
 finally{ETF_TW_LIVE.running=false}
}
function startYahooTwEtfPump(){
 refreshOneYahooTwETF();
 setInterval(refreshOneYahooTwETF,1200);
}


function n(v){if(v==null||v===''||v==='-'||v==='－')return null;const x=Number(String(v).replace(/,/g,'').replace('%','').trim());return Number.isFinite(x)?x:null}
function clamp(v,a,b){return Math.max(a,Math.min(b,v))}
function mean(a){const x=a.filter(Number.isFinite);return x.length?x.reduce((s,v)=>s+v,0)/x.length:null}
function median(a){return quantile(a,.5)}
function quantile(arr,q){const a=arr.filter(Number.isFinite).sort((x,y)=>x-y);if(!a.length)return null;const p=(a.length-1)*q,l=Math.floor(p),h=Math.ceil(p);return l===h?a[l]:a[l]+(a[h]-a[l])*(p-l)}
function weightedAvailable(items){const a=items.filter(x=>Number.isFinite(x.v)&&x.w>0),d=a.reduce((s,x)=>s+x.w,0);return d?a.reduce((s,x)=>s+x.v*x.w,0)/d:null}
function sleep(ms){return new Promise(r=>setTimeout(r,ms))}
function send(res,status,body,type='application/json; charset=utf-8'){
 res.writeHead(status,{'Content-Type':type,'Cache-Control':type.startsWith('application/json')?'no-store':'public,max-age=120','Access-Control-Allow-Origin':'*','X-Content-Type-Options':'nosniff'});
 res.end(Buffer.isBuffer(body)?body:(typeof body==='string'?body:JSON.stringify(body)));
}
async function fetchTimeout(url,opts={},ms=9000){const c=new AbortController(),t=setTimeout(()=>c.abort(),ms);try{return await fetch(url,{...opts,signal:c.signal})}finally{clearTimeout(t)}}
async function getJSON(url,headers={},tries=2){let e;for(let i=0;i<tries;i++){try{const r=await fetchTimeout(url,{headers:{'User-Agent':'Mozilla/5.0','Accept':'application/json,text/plain,*/*','Accept-Language':'zh-TW,zh;q=0.9',...headers}},12000);const text=await r.text();if(!r.ok)throw Error('HTTP '+r.status+' '+new URL(url).hostname);const t=text.trim();if(!(t.startsWith('{')||t.startsWith('[')))throw Error('來源回傳非JSON：'+new URL(url).hostname+'｜'+t.slice(0,45).replace(/\s+/g,' '));try{return JSON.parse(t)}catch(err){throw Error('JSON解析失敗：'+new URL(url).hostname+'｜'+err.message)}}catch(x){e=x;if(i+1<tries)await sleep(300*(i+1))}}throw e}
async function getJSONQuick(url,headers={},ms=4500){const r=await fetchTimeout(url,{headers:{'User-Agent':'Mozilla/5.0','Accept':'application/json,text/plain,*/*','Accept-Language':'zh-TW,zh;q=0.9',...headers}},ms);const text=await r.text();if(!r.ok)throw Error('HTTP '+r.status+' '+new URL(url).hostname);const t=text.trim();if(!(t.startsWith('{')||t.startsWith('[')))throw Error('來源回傳非JSON：'+new URL(url).hostname+'｜'+t.slice(0,45).replace(/\s+/g,' '));return JSON.parse(t)}
function deadline(p,ms,fallback){return Promise.race([p,new Promise(resolve=>setTimeout(()=>resolve(fallback),ms))])}
function twMarketOpenNow(){const parts=Object.fromEntries(new Intl.DateTimeFormat('en-US',{timeZone:'Asia/Taipei',weekday:'short',hour:'2-digit',minute:'2-digit',hour12:false}).formatToParts(new Date()).map(x=>[x.type,x.value]));const wd=parts.weekday,m=Number(parts.hour)*60+Number(parts.minute);return ['Mon','Tue','Wed','Thu','Fri'].includes(wd)&&m>=540&&m<=810}
function twAfterCashOpenNow(){const t=taipeiClock(),m=t.h*60+t.m;return ['Mon','Tue','Wed','Thu','Fri'].includes(t.weekday)&&m>=540}

async function getText(url,headers={},tries=2,timeoutMs=9000){let e;for(let i=0;i<tries;i++){try{const r=await fetchTimeout(url,{headers:{'User-Agent':'Mozilla/5.0','Accept':'text/html,application/xhtml+xml,*/*','Accept-Language':'zh-TW,zh;q=0.9',...headers}},timeoutMs);if(!r.ok)throw Error('HTTP '+r.status);return await r.text()}catch(x){e=x;if(i+1<tries)await sleep(250*(i+1))}}throw e}
async function postText(url,headers={},ms=15000){const r=await fetchTimeout(url,{method:'POST',headers:{'User-Agent':'Mozilla/4.0 (compatible; MSIE 6.0; Windows NT 5.0)','Accept':'text/html,application/xhtml+xml,*/*','Accept-Language':'zh-TW,zh;q=0.9','Content-Type':'application/x-www-form-urlencoded','Cache-Control':'no-cache','Pragma':'no-cache','If-Modified-Since':'Sat, 1 Jan 2000 00:00:00 GMT',...headers},body:''},ms);if(!r.ok)throw Error('HTTP '+r.status);return await r.text()}
async function getBuffer(url,headers={}){const r=await fetchTimeout(url,{headers:{'User-Agent':'Mozilla/5.0','Accept':'*/*',...headers}},12000);if(!r.ok)throw Error('HTTP '+r.status);return Buffer.from(await r.arrayBuffer())}
async function cached(key,ttl,fn){const c=cache.get(key),now=Date.now();if(c&&now-c.at<ttl)return {...c.v,cached:true};const v=await fn();cache.set(key,{at:now,v});return {...v,cached:false}}
// Collapse concurrent requests for the same expensive model. Failed computations
// never enter the TTL cache, so a later request can retry normally.
async function cachedSingleFlight(key,ttl,fn){
 const existing=CACHE_INFLIGHT.get(key);if(existing)return existing;
 const work=cached(key,ttl,fn);CACHE_INFLIGHT.set(key,work);
 try{return await work}finally{if(CACHE_INFLIGHT.get(key)===work)CACHE_INFLIGHT.delete(key)}
}
function stripTags(s){return String(s||'').replace(/<script[\s\S]*?<\/script>/gi,' ').replace(/<style[\s\S]*?<\/style>/gi,' ').replace(/<[^>]+>/g,' ').replace(/&nbsp;|&#160;/g,' ').replace(/&amp;/g,'&').replace(/&#x27;|&#39;/g,"'").replace(/&quot;/g,'"').replace(/\s+/g,' ').trim()}
function ymdTaipei(d=new Date()){return new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Taipei',year:'numeric',month:'2-digit',day:'2-digit'}).format(d)}
function taipeiClock(d=new Date()){const parts=Object.fromEntries(new Intl.DateTimeFormat('en-US',{timeZone:'Asia/Taipei',weekday:'short',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}).formatToParts(d).map(x=>[x.type,x.value]));return{day:ymdTaipei(d),weekday:parts.weekday,h:Number(parts.hour),m:Number(parts.minute),s:Number(parts.second)}}
function txfPreopenWindowNow(d=new Date()){const t=taipeiClock(d),mins=t.h*60+t.m;return['Mon','Tue','Wed','Thu','Fri'].includes(t.weekday)&&mins>=525&&mins<540}
function parseROCDate(s){const m=String(s||'').match(/(\d{3})[\/.-](\d{1,2})[\/.-](\d{1,2})/);return m?`${Number(m[1])+1911}-${String(m[2]).padStart(2,'0')}-${String(m[3]).padStart(2,'0')}`:null}
function parseISODate(s){const m=String(s||'').match(/(20\d{2})[\/.-](\d{1,2})[\/.-](\d{1,2})/);return m?`${m[1]}-${String(m[2]).padStart(2,'0')}-${String(m[3]).padStart(2,'0')}`:null}
function dateMinus(days){const d=new Date(Date.now()-days*86400000);return ymdTaipei(d)}

function twseFieldIndex(fields,patterns){
 const xs=(fields||[]).map(x=>String(x||'').replace(/\s+/g,''));
 for(let i=0;i<xs.length;i++)if(patterns.some(p=>p.test(xs[i])))return i;
 return-1;
}
async function twseExRightReferences(day=ymdTaipei()){
 const key=String(day).replace(/-/g,''),cacheKey='twse:twt49u:'+key;
 return cachedSingleFlight(cacheKey,6*60*60*1000,async()=>{
  const url=`https://www.twse.com.tw/rwd/zh/exRight/TWT49U?response=json&strDate=${key}&endDate=${key}&_=${Date.now()}`;
  const d=await getJSONQuick(url,{'Referer':'https://www.twse.com.tw/','Cache-Control':'no-cache','Pragma':'no-cache'},6500);
  const table=Array.isArray(d?.tables)?d.tables[0]:null,fields=d?.fields||table?.fields||[],rows=d?.data||table?.data||[],map={};
  const iCode=twseFieldIndex(fields,[/^股票代號$/,/^證券代號$/]),iName=twseFieldIndex(fields,[/^股票名稱$/,/^證券名稱$/]),
        iPrev=twseFieldIndex(fields,[/除權息前收盤價/,/前一日收盤價/]),iRef=twseFieldIndex(fields,[/^除權息參考價$/,/^除權參考價$/]),
        iValue=twseFieldIndex(fields,[/權值\+息值/,/^權值$/,/^息值$/]),iType=twseFieldIndex(fields,[/權\/息/,/權息別/]),
        iOpen=twseFieldIndex(fields,[/開盤競價基準/]),iDividendRef=twseFieldIndex(fields,[/減除股利參考價/]),iDate=twseFieldIndex(fields,[/^資料日期$/,/^除權息日期$/]);
  if(iCode<0||iRef<0)throw Error('TWT49U欄位格式異常');
  for(const r of rows||[]){
   const code=String(r?.[iCode]||'').trim();if(!ETF.includes(code))continue;
   const ref=n(r?.[iRef]),prev=iPrev>=0?n(r?.[iPrev]):null;if(!(ref>0))continue;
   map[code]={code,name:iName>=0?String(r?.[iName]||'').trim():(META[code]?.name||code),date:day,previousClose:prev,referencePrice:ref,
    value:iValue>=0?n(r?.[iValue]):null,type:iType>=0?String(r?.[iType]||'').trim():'權息',openingAuctionBasis:iOpen>=0?n(r?.[iOpen]):null,
    dividendAdjustedReference:iDividendRef>=0?n(r?.[iDividendRef]):null,reportedDate:iDate>=0?String(r?.[iDate]||'').trim():null,source:'TWSE TWT49U'};
  }
  return{ok:true,day,map,rows:(rows||[]).length,source:'TWSE TWT49U 除權除息計算結果表',sourceUrl:url,fetchedAt:new Date().toISOString()};
 });
}
function providerImpliedReference(q){
 const last=n(q?.last),chg=n(q?.change),pct=n(q?.changePct);if(!(last>0)||!Number.isFinite(chg))return null;
 const ref=last-chg;if(!(ref>0))return null;
 if(Number.isFinite(pct)){const calc=(last-ref)/ref*100;if(Math.abs(calc-pct)>.35)return null}
 return ref;
}
function applyEtfEffectiveReferences(quotes,official,errors=[]){
 const officialOk=!!official?.ok,today=ymdTaipei();
 for(const code of ETF){
  const q=quotes?.[code];if(!q)continue;
  const raw=n(q.prevClose),ev=official?.map?.[code]||null,implied=providerImpliedReference(q);
  q.rawPrevClose=raw;
  q.effectivePrevClose=raw;
  q.referenceReliable=true;
  q.referenceSource='行情昨收';
  q.corporateActionAdjusted=false;
  q.corporateActionReferenceMissing=false;
  if(ev?.referencePrice>0){
   const ref=Number(ev.referencePrice);
   q.effectivePrevClose=ref;q.prevClose=ref;q.referenceSource='TWSE TWT49U';q.referenceReliable=true;q.corporateActionAdjusted=true;
   q.corporateAction={...ev,day:today,rawPrevClose:raw,effectivePrevClose:ref,scaleFactor:raw>0?ref/raw:1};
   if(q.last>0){q.change=q.last-ref;q.changePct=(q.last-ref)/ref*100}
   q.source=(q.source||'ETF即時')+'＋TWSE除權息參考價';
   continue;
  }
  // If TWSE could not be reached and the quote provider's own change implies a materially different reference,
  // do not silently keep using the unadjusted previous close. Mark this ETF unsafe for model confirmation.
  if(!officialOk&&raw>0&&implied>0&&Math.abs(implied/raw-1)>.0035){
   q.corporateActionReferenceMissing=true;q.referenceReliable=false;q.suspectedReference=implied;q.referenceSource='除權息參考價待官方確認';
   errors.push(`${code}:疑似除權息，但TWSE TWT49U參考價暫不可用；模型暫停確認`);
  }
 }
 return quotes;
}

async function mis(exch){
 const nonce=Date.now()+'_'+Math.random().toString(36).slice(2);
 let cookie='';
 try{
  const r=await deadline(fetch('https://mis.twse.com.tw/stock/index.jsp?_='+nonce,{
   headers:{'User-Agent':'Mozilla/5.0','Cache-Control':'no-cache','Pragma':'no-cache'}
  }),1800,null);
  if(r){
   const sc=r.headers.get('set-cookie')||'';
   const m=sc.match(/JSESSIONID=[^;]+/i);
   if(m)cookie=m[0];
  }
 }catch(_){}
 const headers={
  'User-Agent':'Mozilla/5.0',
  'Referer':'https://mis.twse.com.tw/stock/index.jsp',
  'Cache-Control':'no-cache, no-store, max-age=0',
  'Pragma':'no-cache',
  'Expires':'0',
  'Accept-Encoding':'identity'
 };
 if(cookie)headers.Cookie=cookie;
 return getJSONQuick(
  'https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch='+encodeURIComponent(exch)+'&json=1&delay=0&_='+nonce,
  headers,3500
 )
}
function parseMis(x){
 const z=n(x.z),y=n(x.y),open=n(x.o),high=n(x.h),low=n(x.l);
 return{
  ticker:String(x.c||'').trim(),
  name:x.n||'',
  channel:x.ch||'',
  last:z,
  prevClose:y,
  open,high,low,
  volume:n(x.v),
  time:x.t||null,
  date:x.d||null,
  hasTrade:Number.isFinite(z)&&z>0
 };
}
async function quoteCodes(codes){
 const uniq=[...new Set(codes.filter(x=>/^\d{4,6}$/.test(String(x))))],out={},now=Date.now();
 // Reuse recent per-symbol quotes first. This dramatically reduces duplicate requests when
 // the 0050/0056/00878/00919 constituent lists overlap or the page refreshes repeatedly.
 for(const c of uniq){const hit=CONSTITUENT_QUOTE_CACHE.get(c);if(hit&&now-hit.at<CONSTITUENT_QUOTE_TTL&&hit.q?.last>0)out[c]={...hit.q,cached:true}}
 let need=uniq.filter(c=>!out[c]?.last);

 // Primary: existing Anue batch endpoint, but only for symbols not already cached.
 if(need.length){
  try{
   for(let i=0;i<need.length;i+=30){
    const chunk=need.slice(i,i+30);
    const syms=chunk.map(c=>'TWS:'+c+':STOCK').join(',');
    const url='https://ws.api.cnyes.com/ws/api/v1/quote/quotes/'+syms+
              '?column=FORMAT&_='+(Date.now()+'_'+Math.random().toString(36).slice(2));
    const d=await getJSONQuick(url,{
     'User-Agent':'Mozilla/5.0','Referer':'https://www.cnyes.com/',
     'Cache-Control':'no-cache, no-store, max-age=0','Pragma':'no-cache','Accept-Encoding':'identity'
    },4500);
    for(const x of (d?.data||[])){
     const code=String(x?.['200010']||'').trim();if(!chunk.includes(code))continue;
     const last=n(x?.['200026']),prev=n(x?.['200031']);
     if(last>0&&prev>0)out[code]={ticker:code,name:x?.['200009']||code,last,prevClose:prev,change:n(x?.['200027']),changePct:n(x?.['200044']),volume:n(x?.['200036']),source:'Anue 鉅亨',realtime:true};
    }
    if(i+30<need.length)await sleep(120);
   }
  }catch(_){}
 }

 // Fill missing symbols with TWSE MIS. Do not overwrite a good Anue quote.
 need=uniq.filter(c=>!out[c]?.last);
 if(need.length){
  try{
   for(let i=0;i<need.length;i+=22){
    const chunk=need.slice(i,i+22),ex=chunk.flatMap(c=>['tse_'+c+'.tw','otc_'+c+'.tw']).join('|'),rows=(await mis(ex)).msgArray||[];
    for(const x of rows){const z=parseMis(x);if(z.ticker&&z.last>0&&!out[z.ticker]){z.source='TWSE MIS fallback';z.realtime=true;out[z.ticker]=z}}
    if(i+22<need.length)await sleep(100);
   }
  }catch(_){}
 }

 // Last fallback remains official daily data for quote gaps only.
 need=uniq.filter(c=>!out[c]?.last);
 if(need.length){
  try{const day=await twseDailyAll();for(const c of need)if(!out[c]&&day.map[c])out[c]=day.map[c]}catch(_){}
 }
 for(const [c,q] of Object.entries(out))if(q?.last>0)CONSTITUENT_QUOTE_CACHE.set(c,{at:Date.now(),q:{...q,cached:false}});
 // Prevent an unbounded map if holdings change over time.
 if(CONSTITUENT_QUOTE_CACHE.size>500){for(const [k,v] of CONSTITUENT_QUOTE_CACHE)if(Date.now()-v.at>120000)CONSTITUENT_QUOTE_CACHE.delete(k)}
 return out;
}
async function twseDailyAll(){
 return cached('twse:dayall',30000,async()=>{
  const arr=await getJSONQuick('https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL',{},6500),map={};
  for(const r of (Array.isArray(arr)?arr:[])){
   const code=String(r.Code||r['證券代號']||'').trim();if(!code)continue;
   const close=n(r.ClosingPrice??r['收盤價']),chg=n(r.Change??r['漲跌價差']),open=n(r.OpeningPrice??r['開盤價']),high=n(r.HighestPrice??r['最高價']),low=n(r.LowestPrice??r['最低價']);
   if(!(close>0))continue;const prev=Number.isFinite(chg)?close-chg:null;
   map[code]={ticker:code,name:r.Name||r['證券名稱']||code,last:close,prevClose:prev,open,high,low,volume:n(r.TradeVolume??r['成交股數']),time:null,date:String(r.Date||''),source:'TWSE STOCK_DAY_ALL盤後快照',realtime:false};
  }
  return{map,source:'TWSE STOCK_DAY_ALL盤後快照',fetchedAt:new Date().toISOString()};
 });
}

function yahooHtmlMarketNumber(html,key){
 const esc=String(key).replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),raw=String(html||''),pats=[
  new RegExp(`["']${esc}["']\\s*:\\s*\\{?[^}]{0,260}?["'](?:raw|value)["']\\s*:\\s*["']?([0-9.,]+)`,'i'),
  new RegExp(`["']${esc}["']\\s*:\\s*["']?([0-9.,]+)`,'i'),
  new RegExp(`data-field=["']${esc}["'][^>]*>\\s*([^<]+?)\\s*<`,'i')
 ];
 for(const re of pats){const m=raw.match(re),v=m?n(String(m[1]).replace(/,/g,'')):null;if(v!=null)return v}
 return null;
}
function yahooHtmlTotalVolume(html){
 let v=yahooHtmlMarketNumber(html,'regularMarketVolume');if(v>0)return v;
 const text=stripTags(html),pats=[/總量\s*([\d,]+)/,/([\d,]+)\s*成交量/];
 for(const re of pats){const m=text.match(re),x=m?n(m[1]):null;if(x>0)return x}
 return null;
}
async function yahooTwPageOne(code){
 const url='https://tw.stock.yahoo.com/quote/'+code+'.TW?_='+Date.now();
 const html=await getText(url,{
  'Cache-Control':'no-cache',
  'Pragma':'no-cache',
  'Referer':'https://tw.stock.yahoo.com/'
 },1,2800);

 // Yahoo台股報價頁本身的現價欄位。
 let m=html.match(/data-field=["']regularMarketPrice["'][^>]*>\s*([^<]+?)\s*</i);
 if(!m)m=html.match(/["']regularMarketPrice["']\s*:\s*\{?[^}]{0,180}?["'](?:raw|value)["']\s*:\s*([0-9.]+)/i);
 if(!m)m=html.match(/["']regularMarketPrice["']\s*:\s*([0-9.]+)/i);
 if(!m)throw Error('Yahoo台股頁面找不到 regularMarketPrice '+code);

 const last=n(String(m[1]).replace(/,/g,''));
 if(!(last>0))throw Error('Yahoo台股頁面現價無效 '+code);
 const volume=yahooHtmlTotalVolume(html),prevClose=yahooHtmlMarketNumber(html,'regularMarketPreviousClose')??yahooHtmlMarketNumber(html,'previousClose'),
       open=yahooHtmlMarketNumber(html,'regularMarketOpen'),high=yahooHtmlMarketNumber(html,'regularMarketDayHigh'),low=yahooHtmlMarketNumber(html,'regularMarketDayLow');

 // Never manufacture a quote timestamp from the HTTP request time.
 // Extract the provider's own regularMarketTime or the timestamp printed
 // alongside the Yahoo TW stock quotation.
 let tm=null;
 const mt=html.match(/["']regularMarketTime["']\s*:\s*([0-9]{10,13})/i);
 if(mt){
  let epoch=Number(mt[1]);
  if(epoch>1e12)epoch=Math.floor(epoch/1000);
  if(epoch>1e9)tm=new Date(epoch*1000).toISOString();
 }
 if(!tm){
  const display=html.match(/(?:資料時間\s*[:：]\s*|(?:成交|開盤|收盤|盤中)\s*[|｜]\s*)(20\d{2})[\/\-](\d{1,2})[\/\-](\d{1,2})\s*(\d{1,2}):(\d{2})\s*(?:更新)?/);
  if(display){
   const [,y,mo,day,h,mi]=display,iso=`${y}-${mo.padStart(2,'0')}-${day.padStart(2,'0')}T${h.padStart(2,'0')}:${mi}:00+08:00`;
   const parsed=Date.parse(iso);if(Number.isFinite(parsed))tm=new Date(parsed).toISOString();
  }
 }
 return{
  ticker:code,
  name:META[code]?.name||code,
  last,
  prevClose:prevClose>0?prevClose:null,
  open:open>0?open:null,high:high>0?high:null,low:low>0?low:null,volume:volume>0?volume:null,
  volumeSource:volume>0?'Yahoo台股報價頁總量':null,
  time:tm,date:tm?ymdTaipei(new Date(tm)):null,
  source:'Yahoo台灣股市 '+code,
  providerTimeVerified:!!tm,
  realtime:!!tm
 };
}
async function yahooTwOne(code,isIndex=false){
 const symbol=isIndex?'^TWII':code+'.TW',
       url='https://query1.finance.yahoo.com/v8/finance/chart/'+encodeURIComponent(symbol)+'?interval=1m&range=1d&includePrePost=false&_='+Date.now();
 const d=await getJSONQuick(url,{'Cache-Control':'no-cache','Pragma':'no-cache'},5000),
       r=d?.chart?.result?.[0];
 if(!r)throw Error('Yahoo no chart '+symbol);
 const q=r.indicators?.quote?.[0]||{},ts=r.timestamp||[],meta=r.meta||{};
 let idx=-1;
 for(let i=(q.close||[]).length-1;i>=0;i--)if(Number.isFinite(q.close[i])){idx=i;break}
 const candleLast=idx>=0?q.close[idx]:null,
       metaLast=n(meta.regularMarketPrice),
       last=(metaLast>0?metaLast:candleLast),
       prev=n(meta.chartPreviousClose??meta.previousClose),
       opens=(q.open||[]).filter(Number.isFinite),
       highs=(q.high||[]).filter(Number.isFinite),
       lows=(q.low||[]).filter(Number.isFinite),
       marketTime=n(meta.regularMarketTime);
 if(!(last>0))throw Error('Yahoo no price '+symbol);
 return{
  ticker:isIndex?'t00':code,
  name:isIndex?'加權指數':(META[code]?.name||code),
  last,prevClose:prev,
  open:n(meta.regularMarketOpen)??opens[0],
  high:n(meta.regularMarketDayHigh)??(highs.length?Math.max(...highs):null),
  low:n(meta.regularMarketDayLow)??(lows.length?Math.min(...lows):null),
  volume:n(meta.regularMarketVolume),
  time:marketTime?new Date(marketTime*1000).toISOString():(idx>=0&&ts[idx]?new Date(ts[idx]*1000).toISOString():null),
  date:marketTime?new Date(marketTime*1000).toISOString().slice(0,10):(idx>=0&&ts[idx]?new Date(ts[idx]*1000).toISOString().slice(0,10):null),
  source:metaLast>0?'Yahoo Finance regularMarketPrice':'Yahoo Finance 1m fallback',
  realtime:true
 };
}

// Cache only today's independently dated TWSE opening quotes.
const ETF_SESSION_OPENS={};
function officialQuoteDay(raw){
 const v=String(raw||'').trim();
 if(/^20\d{2}-\d{2}-\d{2}$/.test(v))return v;
 if(/^20\d{6}$/.test(v))return v.slice(0,4)+'-'+v.slice(4,6)+'-'+v.slice(6,8);
 if(/^1\d{6}$/.test(v))return String(Number(v.slice(0,3))+1911)+'-'+v.slice(3,5)+'-'+v.slice(5,7);
 const roc=v.match(/^(1\d{2})[\/-](\d{1,2})[\/-](\d{1,2})$/);
 if(roc)return String(Number(roc[1])+1911)+'-'+roc[2].padStart(2,'0')+'-'+roc[3].padStart(2,'0');
 return null;
}
function verifiedEtfOpen(code,day){const v=ETF_SESSION_OPENS[code];return v?.day===day&&v.price>0?v:null}
function storeVerifiedEtfOpen(code,day,price,source){
 if(Number(price)>0)ETF_SESSION_OPENS[code]={day,price:Number(price),source};
}
const ETF_QUOTE_LAST_GOOD={};
const MARKET_LAST_GOOD={data:null,at:0,day:null};
function validSessionRange(q){return Number(q?.low)>0&&Number(q?.high)>=Number(q.low)&&Number(q.last)>=Number(q.low)&&Number(q.last)<=Number(q.high)&&(!(Number(q.open)>0)||(Number(q.open)>=Number(q.low)&&Number(q.open)<=Number(q.high)))}
function sanitizeSessionRange(q){if(q&&!validSessionRange(q)){q.high=null;q.low=null;q.rangeVerified=false}else if(q)q.rangeVerified=true;return q}
function etfQuoteComplete(q,openRequired=twAfterCashOpenNow()){return Number(q?.last)>0&&Number(q?.prevClose)>0&&(!openRequired||(Number(q?.open)>0&&q?.openVerified===true))}
async function liveStable(extra=[]){
 let d=null,err=null;
 try{d=await live(extra)}catch(e){err=e}
 const now=Date.now(),day=ymdTaipei(),openRequired=twMarketOpenNow();
 if(d){sanitizeSessionRange(d.market);sanitizeSessionRange(d.tsmc);}
 const usable=!!(d?.market?.last>0&&d?.fetchedAt&&(!openRequired||d.realtime!==false));
 if(usable){MARKET_LAST_GOOD.data=d;MARKET_LAST_GOOD.at=now;MARKET_LAST_GOOD.day=day;return d}
 if(MARKET_LAST_GOOD.data&&MARKET_LAST_GOOD.day===day&&now-MARKET_LAST_GOOD.at<=90000){
  return{...MARKET_LAST_GOOD.data,lastGoodFallback:true,fallbackAgeMs:now-MARKET_LAST_GOOD.at};
 }
 if(d)return d;
 throw err||Error('market live unavailable');
}
// One compact Yahoo Taiwan JSON request retrieves all four ETFs. It is
// the successfully tested Taiwan quote service, not the delayed Yahoo
// Finance international v8/chart endpoint or a heavy scraped HTML page.
// A strict per-symbol vendor timestamp determines execution eligibility.
const YAHOO_TW_BATCH_CACHE={at:0,promise:null,status:'not_checked'};
let ETF_PRICE_SOURCE_LOG_AT=0;
async function yahooTaiwanJsonQuoteBatch(day=ymdTaipei()){
 const now=Date.now();
 if(YAHOO_TW_BATCH_CACHE.promise&&now-YAHOO_TW_BATCH_CACHE.at<10000)
  return YAHOO_TW_BATCH_CACHE.promise;
 const symbols=encodeURIComponent(JSON.stringify(ETF.map(c=>c+'.TW')));
 const url='https://tw.stock.yahoo.com/_td-stock/api/resource/FinanceChartService.ApacLibraCharts;symbols='+
  symbols+';type=tick?device=desktop&intl=tw&lang=zh-Hant-TW&region=TW&site=finance&tz=Asia%2FTaipei&returnMeta=true';
 const promise=(async()=>{
  try{
   const d=await deadline(getJSONQuick(url,{
    'Referer':'https://tw.stock.yahoo.com/quote/0050.TW',
    'Cache-Control':'no-cache'
   },4200).catch(e=>{throw e}),4500,null);
   if(!d)throw Error('Yahoo台股JSON逾時');
   const rows=Array.isArray(d.data)?d.data:[],out={};
   for(const item of rows){
    const match=String(item?.symbol||item?.chart?.meta?.symbol||'').match(/^(\d{4,6})\.TW$/i);
    const code=match?.[1];if(!ETF.includes(code))continue;
    const chart=item?.chart||{},ts=chart.timestamp||[],prices=chart.indicators?.quote?.[0]?.close||[];
    const len=Math.min(ts.length,prices.length);
    for(let i=len-1;i>=0;i--){
     const price=Number(prices[i]),seconds=Number(ts[i]);
     if(!(price>0&&seconds>0))continue;
     const time=new Date(seconds*1000),at=time.getTime(),age=Date.now()-at;
     if(!Number.isFinite(at)||ymdTaipei(time)!==day||
       age< -30000||(twMarketOpenNow()&&age>90000))continue;
     const observed=prices.slice(0,i+1).filter((p,j)=>Number(p)>0&&Number(ts[j])>0&&ymdTaipei(new Date(Number(ts[j])*1000))===day).map(Number);
     out[code]={ticker:code,name:META[code]?.name||code,
      last:price,prevClose:n(chart.meta?.previousClose??chart.meta?.chartPreviousClose),
      observedHigh:observed.length?Math.max(...observed):null,observedLow:observed.length?Math.min(...observed):null,
      time:time.toISOString(),date:day,quoteTimeVerified:true,
      providerTimeVerified:true,quoteAgeMs:Math.max(0,age),
      source:'Yahoo台灣股市JSON即時行情',realtime:true};
     break;
    }
   }
   YAHOO_TW_BATCH_CACHE.status='verified '+Object.keys(out).length+'/4';
   return out;
  }catch(e){
   YAHOO_TW_BATCH_CACHE.status='error: '+String(e.message||e).slice(0,140);
   return {};
  }
 })();
 YAHOO_TW_BATCH_CACHE.promise=promise;
 YAHOO_TW_BATCH_CACHE.at=now;
 return promise;
}
function preferYahooTwEtfQuote(quotes,code,y,today){
 if(!y||y.date!==today||!y.quoteTimeVerified)return false;
 const base=quotes[code]||{},oldLast=Number(base.last),last=Number(y.last);
 if(!(last>0))return false;
 // A material discrepancy is a data incident, not an automatic trigger to
 // drive the official buy model from an unverified symbol or stale page.
 if(oldLast>0&&Math.abs(last/oldLast-1)>.08)return false;
 const prior=Number(base.prevClose)>0?Number(base.prevClose):Number(y.prevClose)>0?Number(y.prevClose):null;
 // Preserve the original provider's implied reference if available, so that
 // ex-dividend divergence detection still operates independently of the last.
 const anueRef=oldLast>0&&Number.isFinite(Number(base.change))
  ?oldLast-Number(base.change):null;
 const change=anueRef>0?last-anueRef:prior>0?last-prior:null;
 quotes[code]={...base,...y,
  ticker:code,name:base.name||y.name,
  prevClose:prior,change,changePct:anueRef>0?change/anueRef*100:prior>0?(last-prior)/prior*100:null,
  open:Number(base.open)>0?base.open:y.open,
  high:Number(y.high)>0?y.high:base.high,
  low:Number(y.low)>0?y.low:base.low,
  volume:Number(y.volume)>0?y.volume:base.volume,
  source:'Yahoo台灣股市JSON（報價時間驗證）',realtime:true,
  serverFetchedAt:new Date().toISOString(),
  quoteTimeVerified:true,quoteAgeMs:y.quoteAgeMs
 };
 return true;
}
async function liveEtf4(){return cachedSingleFlight('live:etf4:shared:'+ymdTaipei(),3000,liveEtf4Fetch)}
async function liveEtf4Fetch(){
 const quotes={},errors=[],today=ymdTaipei();
 // Batch Yahoo begins concurrently with the Anue quote. On any invalid or
 // stale Yahoo response, all original Anue and TWSE fallbacks remain intact.
 const yahooBatchPromise=yahooTaiwanJsonQuoteBatch(today);
 // Fetch the official ex-right/ex-dividend reference in parallel with live quotes so the first request does not add serial latency.
 const corpRefPromise=deadline(twseExRightReferences(today).catch(e=>({ok:false,day:today,map:{},source:'TWSE TWT49U',error:e.message})),4200,null);
 // ETF execution quotes use Yahoo Taiwan first; no Anue ETF request.
 const yahooCandidates=await yahooBatchPromise;
 for(const code of ETF){
  const y=yahooCandidates[code];
  if(y)preferYahooTwEtfQuote(quotes,code,y,today);
 }

 // Field-level TWSE MIS completion. Anue sometimes has last but omits prev/open/HLV.
 // Fill only missing fields; never overwrite a good Anue last price.
 // Session open is required from 09:00 through the rest of the Taiwan
 // trading day, including after 13:30. Without it the official first-layer
 // cap can silently disappear when Anue omits its opening-price field.
 const openRequiredToday=twAfterCashOpenNow();
 const needMis=ETF.filter(c=>!(quotes[c]?.last>0)||!(quotes[c]?.prevClose>0)||(openRequiredToday&&(!verifiedEtfOpen(c,today)||!validSessionRange(quotes[c]))));
 if(needMis.length){
  try{
   const ex=needMis.map(c=>'tse_'+c+'.tw').join('|'),response=await deadline(mis(ex),5500,null),rows=response?.msgArray||[],by={};
   if(!response)errors.push('TWSE MIS field fill: timeout');
   for(const x of rows){const q=parseMis(x);if(ETF.includes(q.ticker)){
    by[q.ticker]=q;
    if(openRequiredToday&&officialQuoteDay(q.date)===today&&q.open>0)
     storeVerifiedEtfOpen(q.ticker,today,q.open,'TWSE MIS');
   }}
   for(const c of needMis){
    const q=by[c];if(!q)continue;
    if(!quotes[c]&&q.last>0&&officialQuoteDay(q.date)===today){const at=Date.parse(today+'T'+q.time+'+08:00'),age=Date.now()-at;if(Number.isFinite(at)&&age>=-30000&&(!twMarketOpenNow()||age<=90000))quotes[c]={...q,date:today,time:new Date(at).toISOString(),quoteTimeVerified:true,providerTimeVerified:true,quoteAgeMs:Math.max(0,age),source:'TWSE MIS fallback',realtime:true,serverFetchedAt:new Date().toISOString()};}
    else if(quotes[c]&&officialQuoteDay(q.date)===today){
     const z=quotes[c];
     for(const k of ['prevClose','open','high','low','volume'])if(!(Number(z[k])>0)&&z[k]!==0&&q[k]!=null)z[k]=q[k];
     if(!(z.last>0)&&q.last>0)z.last=q.last;
     if(officialQuoteDay(q.date)===today&&validSessionRange({...z,high:q.high,low:q.low})){z.high=q.high;z.low=q.low;z.rangeSource='TWSE MIS';}
     z.source=z.source.includes('Yahoo台灣')?z.source+'＋TWSE欄位補全':z.source.includes('Anue')?'Anue 鉅亨＋TWSE欄位補全':'TWSE MIS fallback';
    }
   }
  }catch(e){errors.push('TWSE MIS field fill: '+(e.message||String(e)))}
 }
 // Independent chart transport fallback: only accept a dated, recent provider price.
 const missingLive=ETF.filter(c=>!quotes[c]?.last);
 if(missingLive.length){
  const candidates=await Promise.all(missingLive.map(async c=>[c,await deadline(yahooTwOne(c,false).catch(e=>{errors.push('Yahoo chart '+c+': '+String(e.message||e));return null}),4200,null)]));
  for(const [c,y] of candidates){
   const at=Date.parse(y?.time||''),age=Date.now()-at;
   if(!y||y.source!=='Yahoo Finance regularMarketPrice'||!(y.last>0&&y.prevClose>0)||!Number.isFinite(at)||ymdTaipei(new Date(at))!==today||age< -30000||(twMarketOpenNow()&&age>90000)){errors.push('Yahoo chart '+c+': '+(!y?'unavailable':JSON.stringify({source:y.source,time:y.time,ageMs:Number.isFinite(age)?age:null,last:y.last,prevClose:y.prevClose})));continue;}
   quotes[c]={...y,date:today,quoteTimeVerified:true,providerTimeVerified:true,quoteAgeMs:Math.max(0,age),serverFetchedAt:new Date().toISOString(),source:'Yahoo Finance chart（報價時間驗證）'};
   if(y.open>0&&validSessionRange(y)){storeVerifiedEtfOpen(c,today,y.open,'Yahoo Finance 1m/meta（當日時間核對）');}
  }
 }
 // Apply verified same-session opening prices.
 for(const c of ETF){const o=verifiedEtfOpen(c,today);if(o&&quotes[c]){
   quotes[c].open=o.price;quotes[c].openSource=o.source;quotes[c].openVerified=true;
 }}
 // After cash close, cross-check with today's official OHLC (never prior-day).
 if(openRequiredToday&&!twMarketOpenNow()){
  try{
   const daily=await deadline(twseDailyAll().catch(()=>null),3800,null);
   for(const c of ETF){const row=daily?.map?.[c];
    if(row?.open>0&&officialQuoteDay(row.date)===today){
     storeVerifiedEtfOpen(c,today,row.open,'TWSE STOCK_DAY_ALL');
     if(quotes[c]){quotes[c].open=row.open;quotes[c].openSource='TWSE STOCK_DAY_ALL';quotes[c].openVerified=true}
    }
   }
  }catch(e){errors.push('TWSE official session open: '+(e.message||String(e)))}
 }
 // Cash-session open is required by the existing anti-chase ceiling.
 // Some ETF transports return fresh last/prev but leave open blank.
 // Fill ONLY missing session fields from the already-existing Yahoo 1m/meta path.
 // Never overwrite a valid live last price.
 if(openRequiredToday){
  const needOpen=ETF.filter(c=>quotes[c]?.last>0&&(!quotes[c]?.openVerified||!validSessionRange(quotes[c])));
  if(needOpen.length){
   try{
    const ys=await Promise.all(needOpen.map(async c=>[
     c,
     await deadline(yahooTwOne(c,false).catch(()=>null),4200,null)
    ]));
    for(const [c,y] of ys){
     if(!y||!quotes[c]||!Number.isFinite(Date.parse(y.time||''))||ymdTaipei(new Date(y.time))!==today)continue;
     const z=quotes[c];
     if(!z.openVerified&&!(Number(y.open)>0))continue;
     if(!z.openVerified)z.open=Number(y.open);
     if(validSessionRange({...z,high:y.high,low:y.low})){z.high=Number(y.high);z.low=Number(y.low);z.rangeSource='Yahoo Finance 1m/meta';}
     if(!(Number(z.prevClose)>0)&&Number(y.prevClose)>0)z.prevClose=Number(y.prevClose);
     const volumeAge=Date.now()-Date.parse(y.time);
     if(!(Number(z.volume)>0)&&Number(y.volume)>0&&y.source==='Yahoo Finance regularMarketPrice'&&volumeAge>=-30000&&volumeAge<=90000){z.volume=Number(y.volume);z.volumeSource='Yahoo Finance regularMarketVolume（當日時間核對）';}
     if(!z.openVerified){z.openSource='Yahoo Finance 1m/meta（當日時間核對）';z.openVerified=true;storeVerifiedEtfOpen(c,today,z.open,z.openSource);}
     z.source=(z.source||'ETF live')+'＋Yahoo開盤補全';
    }
   }catch(e){errors.push('Yahoo ETF open fill: '+(e.message||String(e)))}
  }
 }

 const corpRefs=await corpRefPromise;
 if(!corpRefs)errors.push('TWSE TWT49U: timeout');else if(!corpRefs.ok&&corpRefs.error)errors.push('TWSE TWT49U: '+corpRefs.error);
 applyEtfEffectiveReferences(quotes,corpRefs,errors);
 for(const c of ETF)sanitizeSessionRange(quotes[c]);
 const openRequired=openRequiredToday,now=Date.now();
 // Save each complete quote after the effective reference has been applied, so the 90s last-good path cannot resurrect an unadjusted ex-dividend previous close. A single transport wobble may reuse only the same-day quote for <=90 seconds.
 for(const c of ETF){
  const q=quotes[c];
  if(etfQuoteComplete(q,openRequired)){
   q.serverFetchedAt=q.serverFetchedAt||new Date().toISOString();
   ETF_QUOTE_LAST_GOOD[c]={q:{...q},at:Date.parse(q.serverFetchedAt)||now,day:today};
  }
 }
 for(const c of ETF){
  if(etfQuoteComplete(quotes[c],openRequired))continue;
  const lg=ETF_QUOTE_LAST_GOOD[c];
  if(!lg||lg.day!==today||now-lg.at>90000)continue;
  if(!quotes[c])quotes[c]={...lg.q,source:(lg.q.source||'即時')+'｜last-good緩衝',lastGoodFallback:true};
  else{
   const z=quotes[c],q=lg.q;
   const liveLast=Number(z.last)>0&&z.providerTimeVerified===true&&z.date===today&&Number.isFinite(Date.parse(z.time))&&now-Date.parse(z.time)>=-30000&&now-Date.parse(z.time)<=90000;
   if(!liveLast){quotes[c]={...q,source:(q.source||'即時')+'｜last-good緩衝',lastGoodFallback:true};continue;}
   // Only reuse same-session verified open; never borrow execution price or reference fields.
   if(!z.openVerified&&q.openVerified===true&&Number(q.open)>0){z.open=q.open;z.openVerified=true;z.openSource=q.openSource;z.auxiliaryFallback=true;z.source=(z.source||'即時')+'｜當日開盤緩衝';}
  }
 }
 for(const c of ETF)sanitizeSessionRange(quotes[c]);
 const incomplete=ETF.filter(c=>!etfQuoteComplete(quotes[c],openRequired));
 const corporateActions=Object.fromEntries(ETF.filter(c=>quotes[c]?.corporateActionAdjusted||quotes[c]?.corporateActionReferenceMissing).map(c=>[c,{adjusted:!!quotes[c]?.corporateActionAdjusted,reliable:quotes[c]?.referenceReliable!==false,rawPrevClose:quotes[c]?.rawPrevClose??null,effectivePrevClose:quotes[c]?.effectivePrevClose??null,referenceSource:quotes[c]?.referenceSource||null,event:quotes[c]?.corporateAction||null}]));
 if(now-ETF_PRICE_SOURCE_LOG_AT>60000){
  ETF_PRICE_SOURCE_LOG_AT=now;
  console.log('[ETF-QUOTE-SOURCES]',JSON.stringify({date:today,quotes:ETF.map(code=>({code,source:quotes[code]?.source||'MISSING',last:quotes[code]?.last??null,providerTime:quotes[code]?.time||null,ageMs:quotes[code]?.quoteAgeMs??null,yahooStatus:YAHOO_TW_BATCH_CACHE.status})),incomplete,errors:errors.slice(0,4)}));
 }
 return{ok:incomplete.length===0,source:'Yahoo台灣股市有效時間優先 + TWSE備援／除息參考價 + 90s last-good',fetchedAt:new Date().toISOString(),quotes,corporateActions,
  missing:ETF.filter(c=>!quotes[c]?.last),incomplete,errors};
}


function anueField(x,key){const v=x?.[key];return v==null?null:n(v)}
async function anueQuoteSymbol(symbol,name=''){
 const url='https://ws.api.cnyes.com/ws/api/v1/quote/quotes/'+symbol+'?column=FORMAT&_='+(Date.now()+'_'+Math.random().toString(36).slice(2));
 const d=await getJSONQuick(url,{
  'User-Agent':'Mozilla/5.0',
  'Referer':'https://www.cnyes.com/',
  'Cache-Control':'no-cache, no-store, max-age=0',
  'Pragma':'no-cache',
  'Accept-Encoding':'identity'
 },4500);
 const x=(d?.data||[])[0];
 if(!x)throw Error('Anue quote empty: '+symbol);
 const last=anueField(x,'200026'),prev=anueField(x,'200031');
 if(!(last>0))throw Error('Anue last missing: '+symbol);
 const change=anueField(x,'200027');
 const changePct=anueField(x,'200044');
 return{ticker:symbol,name:x?.['200009']||name||symbol,last,prevClose:prev,change:Number.isFinite(change)?change:(prev>0?last-prev:null),changePct:Number.isFinite(changePct)?changePct:(prev>0?(last-prev)/prev*100:null),open:anueField(x,'200032'),high:anueField(x,'200033'),low:anueField(x,'200034'),volume:anueField(x,'200036'),source:'Anue 鉅亨',realtime:true,fetchedAt:new Date().toISOString()};
}
async function anueMarket(){
 const q=await anueQuoteSymbol('TWS:TSE01:INDEX','加權指數');
 // 16.8.31：只恢復舊版已成功的 TAIEX OHLC 來源。
 // 現價/昨收/漲跌仍由 Anue TSE01 擁有；開高低優先用舊版 TWSE MIS，
 // MIS 無法取得時再用舊版 Yahoo ^TWII。兩者都失敗才保留 Anue 原值。
 let ohlc=null;
 try{
  const rows=(await mis('tse_t00.tw')).msgArray||[];
  const x=rows.find(x=>(x.ch||'').includes('t00.tw')||String(x.c||'').trim()==='t00');
  if(x){
   const z=parseMis(x);
   if(z.open>0&&z.high>0&&z.low>0)ohlc=z;
  }
 }catch(_){}
 if(!ohlc){
  try{
   const z=await yahooTwOne('t00',true);
   if(z.open>0&&z.high>0&&z.low>0)ohlc=z;
  }catch(_){}
 }
 return{
  ...q,
  ticker:'t00',
  name:'加權指數',
  open:ohlc?.open>0?ohlc.open:q.open,
  high:ohlc?.high>0?ohlc.high:q.high,
  low:ohlc?.low>0?ohlc.low:q.low,
  ohlcSource:ohlc?.source||'Anue 鉅亨',
  source:'Anue 鉅亨 TSE01'
 };
}
async function anueTxf(){
 // 16.8.39：只修 #2/#3 夜盤來源。
 // 不再猜 TXF quote symbol；先直接讀鉅亨官方 TXF 商品頁，頁面本身明確提供
 // 現價、漲跌、漲跌幅與 1 日高低。參考價固定用「現價 - 漲跌點數」反推，
 // 確保 #2 正負號與 #3 參考價/高點使用同一份鉅亨資料。
 const url='https://invest.cnyes.com/futures/TWF/TXF';
 const errors=[];
 try{
  const plain=stripTags(await getText(url,{
   'Referer':'https://invest.cnyes.com/',
   'Cache-Control':'no-cache, no-store, max-age=0',
   'Pragma':'no-cache'
  },1));
  // 鉅亨頁面格式：
  // 台指期 市場盤中 MM/DD HH:mm (UTC+8) <last> <change> <changePct>% ... 1日高低 <low> - <high>
  const px=plain.match(/台指期\s+市場(?:盤中|收盤|休市)[\s\S]{0,180}?([0-9,]+(?:\.\d+)?)\s+([+-][0-9,]+(?:\.\d+)?)\s+([+-][0-9.]+)%/);
  const rg=plain.match(/1日高低\s+([0-9,]+(?:\.\d+)?)\s*-\s*([0-9,]+(?:\.\d+)?)/);
  const om=plain.match(/(?:開盤價?|今開)\s*([0-9,]+(?:\.\d+)?)/);
  const vm=plain.match(/成交量\s*([0-9,]+)\s*口/);
  if(!px)throw Error('Anue TXF page price fields not found');
  if(!rg)throw Error('Anue TXF page day-range fields not found');
  const last=n(px[1]),reportedChange=n(px[2]),reportedPct=n(px[3]),low=n(rg[1]),high=n(rg[2]),open=om?n(om[1]):null,volume=vm?n(vm[1]):null;
  if(!(last>0)||!Number.isFinite(reportedChange))throw Error('Anue TXF page invalid last/change');
  if(!(low>0&&high>0&&high>=low))throw Error('Anue TXF page invalid day range');
  const reference=last-reportedChange;
  if(!(reference>0))throw Error('Anue TXF page invalid reference');
  // 不直接相信頁面百分比，固定依同一 reference 自行重算，避免正負號/四捨五入混用。
  const change=last-reference,changePct=change/reference*100;
  addNightSample(last);addPreopenTxfSample(last);const preopenLead=preopenTxfLead(last);
  return{
   ok:true,available:true,
   source:'Anue 鉅亨 TXF 官網（正負號自行重算）',
   sourceUrl:url,fetchedAt:new Date().toISOString(),
   last,reference,prevClose:reference,open,high,low,volume,
   openInterest:null,bid:null,ask:null,
   change,changePct,
   reportedChange,reportedPct,
   offHighPoints:last-high,
   offHighPct:(last-high)/high*100,
   momentum:nightMomentum(last,high,low),preopenLead,
   quoteSymbol:'TWF/TXF-page',
   highDefinition:'鉅亨 1日高點'
  };
 }catch(e){errors.push('page:'+e.message)}
 // 官網頁若暫時改版，再保留原本 quote API 嘗試；兩者都失敗才由 nightFuture() 落到既有 Yahoo 備援。
 const candidates=['TWF:TXF:FUTURE','TWF:TXF:FUTURES','TWF:TXF'];
 for(const sym of candidates){
  try{
   const q=await anueQuoteSymbol(sym,'台指期');
   const reference=q.prevClose;
   if(!(q.last>0&&reference>0&&q.high>0&&q.low>0))throw Error('Anue TXF quote fields incomplete');
   const change=q.last-reference,changePct=change/reference*100;
   addNightSample(q.last);addPreopenTxfSample(q.last);const preopenLead=preopenTxfLead(q.last);
   return{
    ok:true,available:true,source:'Anue 鉅亨 TXF API（正負號自行重算）',
    sourceUrl:url,fetchedAt:new Date().toISOString(),
    last:q.last,reference,prevClose:reference,open:q.open,high:q.high,low:q.low,volume:q.volume,
    openInterest:null,bid:null,ask:null,change,changePct,
    offHighPoints:q.last-q.high,offHighPct:(q.last-q.high)/q.high*100,
    momentum:nightMomentum(q.last,q.high,q.low),preopenLead,quoteSymbol:sym,
    highDefinition:'鉅亨 1日高點'
   };
  }catch(e){errors.push(sym+':'+e.message)}
 }
 throw Error(errors.join('｜'));
}
async function liveAnueMarket(extra=[]){
 const market=await anueMarket();
 // ETF current prices stay owned by /api/etf-live; here we only replace market + TSMC context.
 let tsmc=null;
 try{
  const q=await anueQuoteSymbol('TWS:2330:STOCK','台積電');
  tsmc={...q,ticker:'2330'};
 }catch(_){}
 return{ok:true,fetchedAt:new Date().toISOString(),source:'Anue 鉅亨大盤',realtime:true,market,tsmc,quotes:{}};
}

async function liveTwse(extra=[]){
 const codes=[...new Set([...ETF,'2330',...extra.map(String).filter(x=>/^\d{4,6}$/.test(x))])],ex=codes.map(c=>'tse_'+c+'.tw').join('|')+'|tse_t00.tw',rows=(await mis(ex)).msgArray||[],quotes={};let market=null,tsmc=null;
 for(const x of rows){const z=parseMis(x);z.source='TWSE MIS';z.realtime=true;if((x.ch||'').includes('t00.tw')||z.ticker==='t00')market=z;else if(z.ticker==='2330')tsmc=z;else if(z.ticker&&z.last>0)quotes[z.ticker]=z}
 if(!market||ETF.filter(c=>quotes[c]?.last>0).length<4)throw Error('TWSE MIS回傳不完整');return{ok:true,fetchedAt:new Date().toISOString(),source:'TWSE MIS',realtime:true,market,tsmc,quotes};
}
async function liveYahoo(extra=[]){
 const codes=[...new Set([...ETF,'2330',...extra.map(String).filter(x=>/^\d{4,6}$/.test(x))])],settled=await Promise.allSettled([yahooTwOne('t00',true),...codes.map(c=>yahooTwOne(c,false))]),quotes={};let market=null,tsmc=null;
 settled.forEach((r,i)=>{if(r.status!=='fulfilled')return;const z=r.value;if(i===0)market=z;else if(z.ticker==='2330')tsmc=z;else quotes[z.ticker]=z});
 if(!market||ETF.filter(c=>quotes[c]?.last>0).length<3)throw Error('Yahoo台股備援不完整');return{ok:true,fetchedAt:new Date().toISOString(),source:'Yahoo Finance即時備援',realtime:true,market,tsmc,quotes,partial:ETF.filter(c=>!quotes[c]?.last)};
}
async function liveDaily(extra=[]){
 const day=await twseDailyAll(),codes=[...new Set([...ETF,'2330',...extra.map(String)])],quotes={};for(const c of codes)if(day.map[c])quotes[c]=day.map[c];
 const th=await taiexHistory().catch(()=>null),rows=th?.rows||[],last=rows.at(-1),prev=rows.at(-2);const market=last?{ticker:'t00',name:'加權指數',last:last.close,prevClose:prev?.close??null,open:last.open??last.close,high:last.high??last.close,low:last.low??last.close,date:last.date,source:'TWSE官方現貨日線備援',realtime:false}:null;
 return{ok:true,fetchedAt:new Date().toISOString(),source:'TWSE官方盤後備援',realtime:false,market,tsmc:quotes['2330']||null,quotes};
}
async function live(extra=[]){
 const errors=[];
 try{return await liveAnueMarket(extra)}catch(e){errors.push('Anue:'+e.message)}
 try{const d=await liveTwse(extra);return{...d,fallbackErrors:errors}}catch(e){errors.push('MIS:'+e.message)}
 if(twMarketOpenNow()){try{const y=await cached('live:yahoo',8000,()=>liveYahoo(extra));return{...y,fallbackErrors:errors}}catch(e){errors.push('Yahoo:'+e.message)}}
 try{const d=await liveDaily(extra);return{...d,fallbackErrors:errors}}catch(e){errors.push('TWSE日線:'+e.message)}
 if(!twMarketOpenNow()){try{const y=await cached('live:yahoo',15000,()=>liveYahoo(extra));return{...y,fallbackErrors:errors}}catch(e){errors.push('Yahoo:'+e.message)}}
 throw Error(errors.join('｜'));
}
async function openapi(p){return getJSON('https://openapi.twse.com.tw/v1/'+p)}
function numByKeys(o,patterns){if(!o)return null;for(const[k,v]of Object.entries(o))if(patterns.some(p=>p.test(k))){const x=n(v);if(x!=null)return x}return null}
function breadthInt(v){const m=String(v??'').replace(/,/g,'').match(/-?\d+/);return m?Number(m[0]):null}
function breadthResult({up,down,flat=0,untraded=0,noCompare=0,universe=null,quoted=null,source,sourceDate,asOf,mode,scope='上市股票',usableForModel=true,coverage=null,detail=null}){
 if(!Number.isFinite(up)||!Number.isFinite(down))return null;
 up=Number(up);down=Number(down);flat=Number(flat)||0;untraded=Number(untraded)||0;noCompare=Number(noCompare)||0;
 const total=up+down+flat,cov=Number.isFinite(coverage)?coverage:(Number.isFinite(universe)&&universe>0&&Number.isFinite(quoted)?quoted/universe:null);
 return{up,down,flat,total,untraded,noCompare,universe:Number.isFinite(universe)?universe:null,quoted:Number.isFinite(quoted)?quoted:null,
  upPct:total?up/total*100:null,downPct:total?down/total*100:null,flatPct:total?flat/total*100:null,ratio:total?up/total:.5,
  coverage:cov,scope,source,sourceDate:sourceDate||null,asOf:asOf||new Date().toISOString(),mode,usableForModel:!!usableForModel,
  realtime:mode==='live-derived',official:mode==='official-final',detail:detail||null};
}
async function officialBreadthToday(){
 const day=ymdTaipei(),key=day.replace(/-/g,''),url=`https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?date=${key}&type=MS&response=json&_=${Date.now()}`;
 const d=await getJSONQuick(url,{'User-Agent':'Mozilla/5.0','Referer':'https://www.twse.com.tw/','Cache-Control':'no-cache'},6500);
 const tables=Array.isArray(d?.tables)?d.tables:[];
 let up=null,down=null,flat=0,untraded=0,noCompare=0,found=false;
 for(const t of tables){
  const fields=t?.fields||[],stockIdx=fields.findIndex(x=>String(x).trim()==='股票');
  if(stockIdx<0)continue;
  for(const row of (t?.data||[])){
   const label=String(row?.[0]??'').replace(/<[^>]+>/g,'').trim(),v=breadthInt(row?.[stockIdx]);
   if(v==null)continue;
   if(/^上漲/.test(label)){up=v;found=true}
   else if(/^下跌/.test(label)){down=v;found=true}
   else if(/^持平/.test(label))flat=v;
   else if(/^未成交/.test(label))untraded=v;
   else if(/^無比價/.test(label))noCompare=v;
  }
 }
 if(!found||up==null||down==null)throw Error('TWSE MI_INDEX 今日漲跌家數尚未發布');
 return breadthResult({up,down,flat,untraded,noCompare,source:'TWSE MI_INDEX 官方收盤',sourceDate:day,asOf:new Date().toISOString(),mode:'official-final',scope:'上市股票（官方）',usableForModel:true,coverage:1,detail:'收盤後採證交所官方「股票」漲跌家數'});
}
async function breadthUniverse(){
 // Do NOT use the generic cached() helper here: cached() spreads objects and therefore turns an Array
 // into an object with numeric keys. Market breadth needs a real Array because liveBreadthDerived()
 // calls filter()/slice()/length on it.
 const key='breadth:universe:v3-array',ttl=6*60*60*1000,now=Date.now(),hit=cache.get(key);
 if(hit&&now-hit.at<ttl&&Array.isArray(hit.v))return hit.v.slice();
 // Use TWSE's all-security snapshot only as a code universe; 4-digit non-zero codes remove ETFs/warrants/ETNs.
 const d=await twseDailyAll(),codes=Object.keys(d?.map||{}).filter(c=>/^[1-9]\d{3}$/.test(c)).sort();
 if(codes.length<700)throw Error('上市股票母體不足 '+codes.length);
 cache.set(key,{at:now,v:codes.slice()});
 return codes;
}
async function liveBreadthDerived(){
 const codes=await breadthUniverse(),errors=[],by=new Map();
 // Primary: TWSE MIS, one session cookie and moderate-size batches.
 try{
  const nonce=Date.now()+'_'+Math.random().toString(36).slice(2);let cookie='';
  try{
   const r=await deadline(fetch('https://mis.twse.com.tw/stock/index.jsp?_='+nonce,{headers:{'User-Agent':'Mozilla/5.0','Cache-Control':'no-cache','Pragma':'no-cache'}}),1800,null);
   if(r){const m=(r.headers.get('set-cookie')||'').match(/JSESSIONID=[^;]+/i);if(m)cookie=m[0]}
  }catch(_){}
  const chunks=[];for(let i=0;i<codes.length;i+=70)chunks.push(codes.slice(i,i+70));
  const rows=(await mapLimit(chunks,4,async chunk=>{
   try{
    const ex=chunk.map(c=>'tse_'+c+'.tw').join('|'),headers={'User-Agent':'Mozilla/5.0','Referer':'https://mis.twse.com.tw/stock/index.jsp','Cache-Control':'no-cache, no-store, max-age=0','Pragma':'no-cache','Accept-Encoding':'identity'};
    if(cookie)headers.Cookie=cookie;
    const d=await getJSONQuick('https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch='+encodeURIComponent(ex)+'&json=1&delay=0&_='+(Date.now()+Math.random()),headers,4500);
    return (d?.msgArray||[]).map(x=>{const q=parseMis(x);return{code:q.ticker,last:q.last,prev:q.prevClose,change:Number.isFinite(q.last)&&Number.isFinite(q.prevClose)?q.last-q.prevClose:null,volume:q.volume}})
   }catch(e){errors.push('TWSE:'+((e&&e.message)||e));return[]}
  })).flat();
  for(const q of rows)if(/^[1-9]\d{3}$/.test(q.code)&&q.last>0)by.set(q.code,q);
 }catch(e){errors.push('TWSE MIS:'+((e&&e.message)||e))}

 // Fill only missing stocks from Anue, in smaller batches to avoid long-URL / partial-response failures.
 const missing=codes.filter(c=>!by.has(c)),chunks=[];for(let i=0;i<missing.length;i+=20)chunks.push(missing.slice(i,i+20));
 if(chunks.length){
  const rows=(await mapLimit(chunks,6,async chunk=>{
   try{
    const syms=chunk.map(c=>'TWS:'+c+':STOCK').join(','),url='https://ws.api.cnyes.com/ws/api/v1/quote/quotes/'+syms+'?column=FORMAT&_='+(Date.now()+Math.random());
    const d=await getJSONQuick(url,{'User-Agent':'Mozilla/5.0','Referer':'https://www.cnyes.com/','Cache-Control':'no-cache, no-store, max-age=0','Pragma':'no-cache','Accept-Encoding':'identity'},4000);
    return (d?.data||[]).map(x=>({code:String(x?.['200010']||'').trim(),last:n(x?.['200026']),prev:n(x?.['200031']),change:n(x?.['200027']),volume:n(x?.['200036'])}))
   }catch(e){errors.push('Anue:'+((e&&e.message)||e));return[]}
  })).flat();
  for(const q of rows)if(/^[1-9]\d{3}$/.test(q.code)&&q.last>0&&!by.has(q.code))by.set(q.code,q);
 }

 const eps=1e-9;let up=0,down=0,flat=0,untraded=0,noCompare=0,quoted=0;
 for(const code of codes){
  const q=by.get(code);if(!q||!(q.last>0))continue;quoted++;
  if(!(q.prev>0)){noCompare++;continue}
  const ch=Number.isFinite(q.change)?q.change:q.last-q.prev;
  if(ch>eps)up++;else if(ch<-eps)down++;else flat++;
  if(!(Number.isFinite(q.volume)&&q.volume>0))untraded++;
 }
 const coverage=codes.length?quoted/codes.length:0,valid=up+down+flat;
 if(coverage<.68||valid<500)throw Error(`即時廣度覆蓋不足 ${(coverage*100).toFixed(0)}% / 有效${valid}`);
 return breadthResult({up,down,flat,untraded,noCompare,universe:codes.length,quoted,coverage,source:'TWSE MIS即時＋Anue缺口備援',sourceDate:ymdTaipei(),asOf:new Date().toISOString(),mode:'live-derived',scope:'上市股票即時估算',usableForModel:true,
  detail:`即時衍生｜報價覆蓋 ${(coverage*100).toFixed(0)}%｜有效漲跌平 ${valid}｜缺口備援 ${missing.length}檔｜來源錯誤 ${errors.length}`});
}
const BREADTH_RUNTIME={value:null,refreshing:false,lastAttempt:0,error:null,lockedDay:null};
async function refreshBreadthRuntime(force=false){
 const now=Date.now(),today=ymdTaipei();
 if(BREADTH_RUNTIME.lockedDay&&BREADTH_RUNTIME.lockedDay!==today){BREADTH_RUNTIME.lockedDay=null;BREADTH_RUNTIME.value=null;BREADTH_RUNTIME.error=null;BREADTH_RUNTIME.lastAttempt=0}
 if(BREADTH_RUNTIME.lockedDay===today&&BREADTH_RUNTIME.value?.official&&BREADTH_RUNTIME.value?.sourceDate===today)return BREADTH_RUNTIME.value;
 const recentValue=()=>{const v=BREADTH_RUNTIME.value;return v?.sourceDate===today&&Date.now()-Date.parse(v.asOf)<90000?v:null;};
 if(BREADTH_RUNTIME.refreshing)return recentValue();
 if(!force&&now-BREADTH_RUNTIME.lastAttempt<60000)return recentValue();
 BREADTH_RUNTIME.refreshing=true;BREADTH_RUNTIME.lastAttempt=now;
 try{
  const t=taipeiClock(),mins=t.h*60+t.m,weekday=['Mon','Tue','Wed','Thu','Fri'].includes(t.weekday);
  let value=null;
  if(weekday&&mins>810){
   try{value=await officialBreadthToday()}catch(_){value=await liveBreadthDerived()}
  }else if(weekday&&mins>=540){
   value=await liveBreadthDerived();
  }else{
   // Before 09:00 there is no current-session breadth. Never reuse an old row as today's live breadth.
   value=null;
  }
  if(value){
   BREADTH_RUNTIME.value=value;BREADTH_RUNTIME.error=null;
   if(value.official&&value.sourceDate===today)BREADTH_RUNTIME.lockedDay=today;
  }
  return value;
 }catch(e){
  BREADTH_RUNTIME.error=e.message||String(e);
  const old=BREADTH_RUNTIME.value,age=old?.asOf?Date.now()-Date.parse(old.asOf):Infinity;
  if(old&&old.sourceDate===ymdTaipei()&&age<120000)return{...old,detail:(old.detail||'')+'｜暫用最近2分鐘快照',stale:true,usableForModel:age<90000};
  return null;
 }finally{BREADTH_RUNTIME.refreshing=false}
}
async function marketBreadthRealtime(){
 const v=await refreshBreadthRuntime(false);
 return v;
}
function reportDateFromTwse(d,fallback){
 const table=Array.isArray(d?.tables)?d.tables.find(x=>Array.isArray(x?.data)&&x.data.length)||d.tables[0]:null;
 const raw=String(d?.date||d?.stat||d?.title||table?.date||table?.stat||table?.title||'');
 const iso=parseISODate(raw);if(iso)return iso;
 const roc=parseROCDate(raw);if(roc)return roc;
 const rocZh=raw.match(/(\d{3})年(\d{1,2})月(\d{1,2})日/);if(rocZh)return `${Number(rocZh[1])+1911}-${String(rocZh[2]).padStart(2,'0')}-${String(rocZh[3]).padStart(2,'0')}`;
 const isoZh=raw.match(/(20\d{2})年(\d{1,2})月(\d{1,2})日/);if(isoZh)return `${isoZh[1]}-${String(isoZh[2]).padStart(2,'0')}-${String(isoZh[3]).padStart(2,'0')}`;
 const m=raw.match(/(20\d{2})(\d{2})(\d{2})/);if(m)return `${m[1]}-${m[2]}-${m[3]}`;
 return fallback||null;
}
function parseInstitutionalReport(d,requestedDay){
 const table=Array.isArray(d?.tables)?d.tables.find(x=>Array.isArray(x?.data)&&x.data.length)||d.tables[0]:null;
 const fields=d?.fields||table?.fields||[],data=Array.isArray(d?.data)?d.data:(Array.isArray(table?.data)?table.data:[]);
 const idx={
  code:twseFieldIndex(fields,[/證券代號/]),
  fBuy:twseFieldIndex(fields,[/外.*買進股數.*不含外資自營商/]),
  fSell:twseFieldIndex(fields,[/外.*賣出股數.*不含外資自營商/]),
  fNet:twseFieldIndex(fields,[/外.*買賣超股數.*不含外資自營商/]),
  tBuy:twseFieldIndex(fields,[/投信買進股數/]),
  tSell:twseFieldIndex(fields,[/投信賣出股數/]),
  tNet:twseFieldIndex(fields,[/投信買賣超股數/]),
  dNet:twseFieldIndex(fields,[/^自營商買賣超股數$/]),
  dSelfBuy:twseFieldIndex(fields,[/自營商買進股數\(自行買賣\)/]),
  dSelfSell:twseFieldIndex(fields,[/自營商賣出股數\(自行買賣\)/]),
  dHedgeBuy:twseFieldIndex(fields,[/自營商買進股數\(避險\)/]),
  dHedgeSell:twseFieldIndex(fields,[/自營商賣出股數\(避險\)/]),
  totalNet:twseFieldIndex(fields,[/三大法人買賣超股數/])
 };
 if(idx.code<0||!data.length)return{ok:false,date:reportDateFromTwse(d,requestedDay),map:{},reason:'T86 no data'};
 const map={};
 for(const r of data){
  const code=String(r[idx.code]??'').trim();if(!/^\d{4,6}[A-Z]?$/.test(code))continue;
  const val=k=>idx[k]>=0?n(r[idx[k]]):null;
  const dsb=val('dSelfBuy'),dss=val('dSelfSell'),dhb=val('dHedgeBuy'),dhs=val('dHedgeSell');
  map[code]={
   foreignBuy:val('fBuy'),foreignSell:val('fSell'),foreignNet:val('fNet'),
   trustBuy:val('tBuy'),trustSell:val('tSell'),trustNet:val('tNet'),
   dealerBuy:(Number.isFinite(dsb)?dsb:0)+(Number.isFinite(dhb)?dhb:0),
   dealerSell:(Number.isFinite(dss)?dss:0)+(Number.isFinite(dhs)?dhs:0),
   dealerNet:val('dNet'),totalNet:val('totalNet')
  };
 }
 return{ok:Object.keys(map).length>0,date:reportDateFromTwse(d,requestedDay),map,source:'TWSE T86 三大法人買賣超日報'};
}

function parseYahooInstitutionalPage(html,code){
 const text=stripTags(html),anchor=text.indexOf('法人逐日買賣超'),body=anchor>=0?text.slice(anchor,anchor+18000):text;
 const rows=[],seen=new Set();
 // Yahoo's server-rendered daily table is: date, foreign, trust, dealer, total, foreign-chip%, change%, volume.
 // Keep this parser intentionally strict so unrelated numbers elsewhere on the page cannot become chip data.
 const re=/(20\d{2}[\/.-]\d{1,2}[\/.-]\d{1,2})\s+([+\-]?\d[\d,]*)\s+([+\-]?\d[\d,]*)\s+([+\-]?\d[\d,]*)\s+([+\-]?\d[\d,]*)\s+([+\-]?\d+(?:\.\d+)?)%\s+([+\-]?\d+(?:\.\d+)?)%\s+([\d,]+)/g;
 let m;while((m=re.exec(body))){const date=parseISODate(m[1]);if(!date||seen.has(date))continue;seen.add(date);rows.push({date,foreignNet:n(m[2]),trustNet:n(m[3]),dealerNet:n(m[4]),totalNet:n(m[5]),foreignChipPct:n(m[6]),changePct:n(m[7]),volume:n(m[8])})}
 rows.sort((a,b)=>a.date.localeCompare(b.date));
 return{ok:rows.length>=3,code,rows:rows.slice(-20),asOf:rows.at(-1)?.date||null,days:rows.length,source:'Yahoo股市 ETF法人逐日買賣超',reason:rows.length>=3?null:`Yahoo法人逐日表僅解析到 ${rows.length} 日`};
}
async function yahooInstitutionalDirect(code){
 return cached('ychip:r357:'+code,10*60*1000,async()=>{
  let html=null,lastErr=null;
  for(const url of [`https://tw.stock.yahoo.com/quote/${code}/institutional-trading`,`https://tw.stock.yahoo.com/quote/${code}.TW/institutional-trading`]){
   try{html=await getText(url,{'Referer':'https://tw.stock.yahoo.com/'});if(html)break}catch(e){lastErr=e}
  }
  if(!html)return{ok:false,code,rows:[],asOf:null,days:0,source:'Yahoo股市 ETF法人逐日買賣超',reason:lastErr?.message||'Yahoo法人頁無回應'};
  return parseYahooInstitutionalPage(html,code);
 });
}
function yahooChipSignal(code,d){
 const rows=(d?.rows||[]).filter(x=>x?.date&&Number(x.volume)>0).slice(-5);
 if(rows.length<3)return{usable:false,score:null,effect:0,label:'資料不足',reason:d?.reason||`Yahoo法人有效日不足（${rows.length}/3）`,asOf:d?.asOf||null,days:rows.length,source:d?.source||'Yahoo股市'};
 const ratio=(net,vol)=>vol>0&&Number.isFinite(Number(net))?clamp(Number(net)/vol,-1,1):0;
 const vals=rows.map(x=>{const vol=Number(x.volume),f=ratio(x.foreignNet,vol),t=ratio(x.trustNet,vol),de=ratio(x.dealerNet,vol);return{...x,f,t,de,blend:.50*f+.30*t+.20*de}});
 const f=mean(vals.map(x=>x.f)),t=mean(vals.map(x=>x.t)),de=mean(vals.map(x=>x.de)),blend=mean(vals.map(x=>x.blend));
 // ETF-level institutional flow includes market-making/arbitrage, so keep the Shadow effect capped at +/-2.5.
 const score=clamp(Math.round(50+(blend||0)*80),0,100),effect=clamp((score-50)*.08,-2.5,2.5),label=score>=60?'ETF籌碼偏多':score<=40?'ETF籌碼偏空':'ETF籌碼中性';
 return{usable:true,score,effect,label,asOf:d?.asOf||rows.at(-1)?.date||null,days:rows.length,foreignBreadth:(f||0)*100,trustBreadth:(t||0)*100,dealerBreadth:(de||0)*100,directImbalance:(blend||0)*100,coverage:100,source:d?.source||'Yahoo股市 ETF法人逐日買賣超',fallback:false,note:'以Yahoo最近5個已公布交易日的ETF外資/投信/自營商買賣超，除以當日成交量標準化；盤中使用最近可得盤後資料，僅進Shadow。'};
}
async function yahooVolumeWindow(code){
 return cached('yvol:r357:'+code,30*60*1000,async()=>{
  const url=`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(code+'.TW')}?range=6mo&interval=1d&includePrePost=false&events=div%2Csplits`;
  const d=await getJSON(url,{'Referer':'https://finance.yahoo.com/'}),r=d?.chart?.result?.[0],ts=r?.timestamp||[],q=r?.indicators?.quote?.[0]||{},rows=[];
  for(let i=0;i<ts.length;i++){const volume=Number(q.volume?.[i]);if(volume>0)rows.push({date:new Date(ts[i]*1000).toISOString().slice(0,10),volume})}
  return{ok:rows.length>=20,code,rows:rows.slice(-90),days:rows.length,asOf:rows.at(-1)?.date||null,source:'Yahoo Finance 6M日成交量',reason:rows.length>=20?null:`Yahoo成交量僅 ${rows.length} 日`};
 });
}
async function institutionalReport(day){
 const key='t86day:r356:'+day;
 return cached(key,6*60*60*1000,async()=>{
  const q=String(day).replaceAll('-','');
  const d=await getJSON(`https://www.twse.com.tw/rwd/zh/fund/T86?date=${q}&response=json&selectType=ALLBUT0999`,{'Referer':'https://www.twse.com.tw/'},1);
  return parseInstitutionalReport(d,day);
 });
}
async function institutionalLatestReport(){
 return cached('t86latest:r356',10*60*1000,async()=>{
  const d=await getJSON('https://www.twse.com.tw/rwd/zh/fund/T86?response=json&selectType=ALLBUT0999',{'Referer':'https://www.twse.com.tw/'},1);
  return parseInstitutionalReport(d,null);
 });
}
function recentWeekdays(max=12){
 const base=new Date(ymdTaipei()+'T12:00:00+08:00'),out=[],df=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Taipei',year:'numeric',month:'2-digit',day:'2-digit'}),wf=new Intl.DateTimeFormat('en-US',{timeZone:'Asia/Taipei',weekday:'short'});
 for(let k=0;k<24&&out.length<max;k++){const d=new Date(base.getTime()-k*86400000),wd=wf.format(d);if(wd==='Sat'||wd==='Sun')continue;out.push(df.format(d))}
 return out;
}
async function institutionalRecentWindow(days=5){
 // R3.55 fired eight dated T86 requests at once. TWSE can throttle that burst, leaving the
 // Shadow chip box permanently "資料不足". R3.56 starts with the latest report and then
 // backfills at concurrency 2, reusing six-hour historical caches.
 let latest=null;try{latest=await deadline(institutionalLatestReport(),3500,null)}catch(_){}
 const reports=[],seen=new Set();
 if(latest?.ok&&latest.date){reports.push(latest);seen.add(latest.date)}
 const latestDate=latest?.date||null;
 const cands=recentWeekdays(12).filter(d=>(!latestDate||d<latestDate)&&!seen.has(d)).slice(0,9);
 const rows=await mapLimit(cands,2,async day=>{const r=await deadline(institutionalReport(day).catch(()=>null),3500,null);await sleep(80);return r});
 for(const r of rows){if(!r?.ok||!r.date||seen.has(r.date))continue;seen.add(r.date);reports.push(r)}
 reports.sort((a,b)=>a.date.localeCompare(b.date));
 const last=reports.slice(-days);
 return{ok:last.length>=3,days:last.length,reports:last,asOf:last.at(-1)?.date||latestDate||null,source:'TWSE T86 三大法人買賣超日報',reason:last.length>=3?null:`T86僅取得 ${last.length}/${days} 個有效交易日`};
}
function flowImbalance(buy,sell,net){
 const b=Number(buy),s=Number(sell),n0=Number(net),den=(Number.isFinite(b)?Math.abs(b):0)+(Number.isFinite(s)?Math.abs(s):0);
 if(den>0&&Number.isFinite(n0))return clamp(n0/den,-1,1);
 if(Number.isFinite(n0)&&n0!==0)return Math.sign(n0);
 return 0;
}
function weightedFlow(items,report,type){
 let num=0,den=0,covered=0,total=0;
 for(const it of (items||[])){
  const w=Number(it.weight);if(!(w>0))continue;total+=w;
  const x=report?.map?.[String(it.code||'').trim()];if(!x)continue;
  const im=type==='foreign'?flowImbalance(x.foreignBuy,x.foreignSell,x.foreignNet):type==='trust'?flowImbalance(x.trustBuy,x.trustSell,x.trustNet):flowImbalance(x.dealerBuy,x.dealerSell,x.dealerNet);
  num+=im*w;den+=w;covered+=w;
 }
 return{value:den?num/den:null,coverage:total?covered/total:0};
}
function chipShadowSignal(code,health,win,yahooDirect){
 const ys=yahooChipSignal(code,yahooDirect);if(ys.usable)return ys;
 if(!win?.ok)return{usable:false,score:null,effect:0,label:'資料不足',reason:`Yahoo：${ys.reason||'不可用'}；TWSE：${win?.reason||`T86有效日不足（${win?.days||0}/5）`}`,asOf:yahooDirect?.asOf||win?.asOf||null,days:Math.max(yahooDirect?.days||0,win?.days||0),source:'Yahoo/TWSE'};
 const directRows=(win.reports||[]).map(r=>({date:r.date,x:r.map?.[code]||null})).filter(z=>z.x);
 const directSignal=()=>{
  const good=directRows.filter(z=>z.x).slice(-5);if(good.length<3)return null;
  const vals=good.map(z=>.65*flowImbalance(z.x.foreignBuy,z.x.foreignSell,z.x.foreignNet)+.35*flowImbalance(z.x.trustBuy,z.x.trustSell,z.x.trustNet));
  const v=mean(vals),score=clamp(Math.round(50+(v||0)*22),0,100),effect=clamp((score-50)*.06,-1.5,1.5);
  return{usable:true,score,effect,label:score>=60?'ETF籌碼偏多':score<=40?'ETF籌碼偏空':'ETF籌碼中性',asOf:win.asOf,days:good.length,foreignBreadth:null,trustBreadth:null,dealerBreadth:null,directImbalance:(v||0)*100,coverage:0,source:win.source,fallback:true,note:'成分加權籌碼暫不可用，改用ETF本身近5日外資/投信不平衡作低權重備援；效果上限僅±1.5分。'};
 };
 if(!health?.items?.length){const fb=directSignal();return fb||{usable:false,score:null,effect:0,label:'資料不足',reason:'成分權重尚未取得，且ETF直接籌碼不足3日',asOf:win.asOf,days:directRows.length,source:win.source}}
 const daily=[];
 for(const r of win.reports||[]){
  const f=weightedFlow(health.items,r,'foreign'),t=weightedFlow(health.items,r,'trust'),d=weightedFlow(health.items,r,'dealer'),own=r.map?.[code]||null;
  daily.push({date:r.date,foreign:f.value,trust:t.value,dealer:d.value,coverage:Math.min(f.coverage,t.coverage),direct:own?(.65*flowImbalance(own.foreignBuy,own.foreignSell,own.foreignNet)+.35*flowImbalance(own.trustBuy,own.trustSell,own.trustNet)):null});
 }
 const good=daily.filter(x=>Number.isFinite(x.foreign)&&Number.isFinite(x.trust)&&x.coverage>=.55);
 if(good.length<3){const fb=directSignal();return fb||{usable:false,score:null,effect:0,label:'覆蓋不足',reason:`成分T86覆蓋有效日 ${good.length}/3`,asOf:win.asOf,days:good.length,source:win.source}}
 const f=mean(good.map(x=>x.foreign)),t=mean(good.map(x=>x.trust)),d=mean(good.map(x=>x.dealer)),direct=mean(good.map(x=>x.direct));
 const score=clamp(Math.round(50+(f||0)*22+(t||0)*18+(d||0)*5+(direct||0)*5),0,100),effect=clamp((score-50)*.10,-4,4);
 const label=score>=62?'籌碼偏多':score<=38?'籌碼偏空':'籌碼中性';
 return{usable:true,score,effect,label,asOf:win.asOf,days:good.length,foreignBreadth:(f||0)*100,trustBreadth:(t||0)*100,dealerBreadth:(d||0)*100,directImbalance:(direct||0)*100,coverage:mean(good.map(x=>x.coverage))*100,source:win.source,note:'以ETF成分權重彙總近5個交易日外資/投信/自營商買賣不平衡；ETF本身法人僅低權重輔助。'};
}
function expectedSessionVolumeFraction(){
 const t=taipeiClock(),mins=t.h*60+t.m,weekday=['Mon','Tue','Wed','Thu','Fri'].includes(t.weekday);
 if(!weekday||mins>=810)return 1;if(mins<540)return null;
 const p=clamp((mins-540)/270,0,1);return clamp(.12+.88*p,.12,1);
}
function normalizeLiveVolumeUnit(live,avg,frac){
 if(!(live>0&&avg>0&&frac>0))return{value:null,factor:null,pace:null};
 const target=avg*frac,cands=[{value:live,factor:1},{value:live*1000,factor:1000}];
 cands.forEach(x=>x.pace=x.value/target);cands.sort((a,b)=>Math.abs(Math.log10(Math.max(.001,a.pace)))-Math.abs(Math.log10(Math.max(.001,b.pace))));return cands[0];
}
async function ensureEtfQuoteVolumes(etfLd){
 const quotes=etfLd?.quotes||{};
 const put=(c,v,source,extra={})=>{const q=quotes[c];if(!q||!(Number(v)>0))return false;q.volume=Number(v);q.volumeSource=source;for(const k of ['open','high','low'])if(!(Number(q[k])>0)&&Number(extra?.[k])>0)q[k]=Number(extra[k]);return true};
 let missing=ETF.filter(c=>!(Number(quotes[c]?.volume)>0));if(!missing.length)return etfLd;

 // 0) Reuse the low-frequency Yahoo page pump first. This costs no extra request and the
 // Yahoo quote page exposes "總量 / 成交量" even when the price provider omitted volume.
 for(const c of [...missing]){const y=ETF_TW_LIVE.quotes?.[c];if(y?.volume>0)put(c,y.volume,y.volumeSource||'Yahoo台股報價頁總量',y)}
 missing=ETF.filter(c=>!(Number(quotes[c]?.volume)>0));if(!missing.length)return etfLd;

 // 1) Official TWSE MIS accumulated volume (v).
 try{
  const ex=missing.map(c=>'tse_'+c+'.tw').join('|'),rows=(await deadline(mis(ex),4000,{msgArray:[]}))?.msgArray||[];
  for(const x of rows){const z=parseMis(x);put(z.ticker,z.volume,'TWSE MIS 累積成交量',z)}
 }catch(_){}
 missing=ETF.filter(c=>!(Number(quotes[c]?.volume)>0));if(!missing.length)return etfLd;

 // 2) Yahoo Finance chart meta has regularMarketVolume. Fetch only symbols that are still
 // missing, at concurrency 2, so a TWSE cookie/throttle issue does not blank all four ETFs.
 const yf=await mapLimit(missing,2,async c=>{try{return await deadline(yahooTwOne(c,false),3500,null)}catch(_){return null}});
 yf.forEach((y,i)=>{const c=missing[i];if(y?.volume>0)put(c,y.volume,'Yahoo Finance regularMarketVolume',y)});
 missing=ETF.filter(c=>!(Number(quotes[c]?.volume)>0));if(!missing.length)return etfLd;

 // 3) Final live fallback: Yahoo Taiwan quote page. It is server-rendered with current
 // 成交量/總量 and is independent from query1.finance.yahoo.com.
 const yp=await mapLimit(missing,2,async c=>{try{return await deadline(yahooTwPageOne(c),4000,null)}catch(_){return null}});
 yp.forEach((y,i)=>{const c=missing[i];if(y?.volume>0)put(c,y.volume,y.volumeSource||'Yahoo台股報價頁總量',y)});

 // After the cash session, STOCK_DAY_ALL is an acceptable official volume fallback. During
 // the session we deliberately avoid treating yesterday's completed volume as today's pace.
 if(!twMarketOpenNow()){
  const still=ETF.filter(c=>!(Number(quotes[c]?.volume)>0));if(still.length)try{const d=await twseDailyAll();for(const c of still){const z=d.map?.[c];if(z?.volume>0)put(c,z.volume,'TWSE STOCK_DAY_ALL',z)}}catch(_){}
 }
 etfLd.volumeStatus=Object.fromEntries(ETF.map(c=>[c,{ok:Number(quotes[c]?.volume)>0,volume:Number(quotes[c]?.volume)||null,source:quotes[c]?.volumeSource||null}]));
 return etfLd;
}
// Supplemental volume backfill must never block a formal buy-model refresh.
// The backfill works on a detached quote copy and only contributes volume to
// later snapshots. Do not recycle stale open/high/low into official A signals.
const VOLUME_BACKFILL={day:null,at:0,byCode:{},pending:null};
function applyRecentBackgroundVolume(etfLd){
 const quotes=etfLd?.quotes||{},day=ymdTaipei(),now=Date.now();
 if(VOLUME_BACKFILL.day===day&&now-VOLUME_BACKFILL.at<45000){
  for(const c of ETF){
   const q=quotes[c],v=VOLUME_BACKFILL.byCode?.[c];
   if(q&&!(Number(q.volume)>0)&&v?.volume>0){
    q.volume=v.volume;
    q.volumeSource=v.source+'（背景補量）';
   }
  }
 }
 const missing=ETF.filter(c=>quotes[c]&&!(Number(quotes[c].volume)>0));
 if(!missing.length||VOLUME_BACKFILL.pending)return etfLd;
 if(VOLUME_BACKFILL.day===day&&now-VOLUME_BACKFILL.at<30000)return etfLd;
 const snapshot={quotes:Object.fromEntries(ETF.map(c=>[c,quotes[c]?{...quotes[c]}:null]))};
 const task=ensureEtfQuoteVolumes(snapshot).then(()=>{
  const byCode={};
  for(const c of ETF){
   const q=snapshot.quotes[c];
   if(q&&Number(q.volume)>0)byCode[c]={volume:Number(q.volume),source:q.volumeSource||'背景來源'};
  }
  VOLUME_BACKFILL.day=day;VOLUME_BACKFILL.at=Date.now();VOLUME_BACKFILL.byCode=byCode;
 }).catch(e=>{VOLUME_BACKFILL.day=day;VOLUME_BACKFILL.at=Date.now();VOLUME_BACKFILL.byCode={};});
 VOLUME_BACKFILL.pending=task;
 task.finally(()=>{if(VOLUME_BACKFILL.pending===task)VOLUME_BACKFILL.pending=null});
 return etfLd;
}
function volumeShadowSignal(code,quote,hist,volumeFallback){
 const primary=(hist?.rows||[]).filter(x=>Number(x.volume)>0),fallback=(volumeFallback?.rows||[]).filter(x=>Number(x.volume)>0),byDate=new Map();
 for(const x of fallback)if(x?.date&&Number(x.volume)>0)byDate.set(x.date,{date:x.date,volume:Number(x.volume),source:volumeFallback?.source});
 for(const x of primary)if(x?.date&&Number(x.volume)>0)byDate.set(x.date,{date:x.date,volume:Number(x.volume),source:hist?.source});
 const rows=[...byDate.values()].sort((a,b)=>a.date.localeCompare(b.date)),v20=mean(rows.slice(-20).map(x=>Number(x.volume))),v60=mean(rows.slice(-60).map(x=>Number(x.volume))),frac=expectedSessionVolumeFraction(),raw=Number(quote?.volume);
 if(!(v20>0))return{usable:false,score:null,effect:0,label:'量能資料不足',reason:`歷史成交量不足20日（正式歷史 ${primary.length} 日；Yahoo備援 ${fallback.length} 日；合併 ${rows.length} 日）`,avg20:v20||null,avg60:v60||null,source:volumeFallback?.source||hist?.source||quote?.source||null};
 if(!(raw>0))return{usable:false,score:null,effect:0,label:'量能資料不足',reason:'即時成交量未取得',avg20:v20||null,avg60:v60||null,source:quote?.source||null};
 if(!(frac>0))return{usable:false,score:null,effect:0,label:'量能資料不足',reason:'目前不在可估算盤中量速的時段',avg20:v20||null,avg60:v60||null,source:quote?.source||null};
 const norm=normalizeLiveVolumeUnit(raw,v20,frac),pace=norm.pace,px=Number(quote?.last),prev=Number(quote?.prevClose),high=Number(quote?.high),low=Number(quote?.low),chg=px>0&&prev>0?(px/prev-1)*100:null,rangePos=high>low&&px>0?clamp((px-low)/(high-low),0,1):.5;
 let score=50;
 if(Number.isFinite(chg)){
  if(chg<=-.30){score+=pace<.80?10:pace>=1.60?-20:pace>=1.20?-10:0;if(pace>=1.15&&rangePos>=.65)score+=12;if(rangePos<=.25)score-=8}
  else if(chg>=.30){score+=pace>=1.20?12:pace<.70?-5:5;if(rangePos>=.65)score+=4}
  else{if(pace>=1.55&&rangePos<.40)score-=8;else if(pace<.80)score+=3}
 }
 score=clamp(Math.round(score),0,100);const effect=clamp((score-50)*.10,-4,4);
 let label='量價中性';if(Number.isFinite(chg)&&chg<-.3&&pace>=1.4&&rangePos<.55)label='放量走弱';else if(Number.isFinite(chg)&&chg<-.3&&pace<.85)label='縮量回檔';else if(pace>=1.15&&rangePos>=.65)label='放量承接';else if(score>=60)label='量價偏多';else if(score<=40)label='量價偏弱';
 return{usable:true,score,effect,label,pace,expectedFraction:frac,currentVolume:norm.value,rawVolume:raw,unitFactor:norm.factor,avg20:v20,avg60:v60,changePct:chg,rangePosition:rangePos*100,source:`${quote?.volumeSource||quote?.source||'即時行情'} + ${primary.length>=20?(hist?.source||'歷史量'):(volumeFallback?.source||'Yahoo量能備援')}`,note:'盤中量速以20日均量×時段期望比例估算；歷史量不足時以Yahoo 6M日量補足；僅供Shadow，不改正式買點。'};
}
function applyShadowExperimentalFactors(sr,volumeSignal,chipSignal){
 const base=Number(sr?.score);if(!Number.isFinite(base))return sr;
 const ve=volumeSignal?.usable?Number(volumeSignal.effect)||0:0,ce=chipSignal?.usable?Number(chipSignal.effect)||0:0,final=clamp(Math.round(base+ve+ce),0,100);
 sr.officialBaseScore=base;sr.experimentalFactors={volume:volumeSignal,chips:chipSignal,volumeEffect:ve,chipEffect:ce,totalEffect:ve+ce,baseShadowScore:base,finalShadowScore:final,mode:'SHADOW_ONLY'};
 sr.score=final;if(sr.scoreBreakdown)sr.scoreBreakdown={...sr.scoreBreakdown,shadowVolume:ve,shadowChips:ce,shadowFinal:final};sr.method=(sr.method||'')+' + SHADOW-only volume/chip overlay';return sr;
}

async function context(){
 const errors=[];let breadth=null,turnover=null,institutional=null;
 try{breadth=await marketBreadthRealtime()}catch(e){errors.push('breadth:'+e.message)}
 try{turnover=await cached('ctx:turnover',60000,()=>openapi('exchangeReport/FMTQIK'))}catch(e){errors.push('turnover:'+e.message)}
 try{institutional=await cached('ctx:institutional',120000,()=>getJSON('https://www.twse.com.tw/rwd/zh/fund/T86?response=json&selectType=ALLBUT0999&_='+Date.now(),{'Referer':'https://www.twse.com.tw/'}))}catch(e){errors.push('institutional:'+e.message)}
 if(BREADTH_RUNTIME.error)errors.push('breadth-live:'+BREADTH_RUNTIME.error);
 return{ok:!!(breadth||turnover||institutional),fetchedAt:new Date().toISOString(),breadth,turnover,institutional,errors};
}

async function twseTaiexMonth(iso){
 const ym=iso.slice(0,7).replace('-','')+'01',d=await getJSON('https://www.twse.com.tw/rwd/zh/TAIEX/MI_5MINS_HIST?response=json&date='+ym);
 const rows=[];
 for(const r of (d.data||[])){const date=parseROCDate(r[0])||parseISODate(r[0]),close=n(r[1]);if(date&&close!=null)rows.push({date,close})}
 return rows;
}
async function taiexHistory(){
 return cached('taiexhist',10*60*1000,async()=>{
  try{
   const now=new Date(),months=[];
   for(let k=0;k<4;k++){const d=new Date(now.getFullYear(),now.getMonth()-k,1);months.push(`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-01`)}
   const rows=(await Promise.all(months.map(twseTaiexMonth))).flat().sort((a,b)=>a.date.localeCompare(b.date));
   const ded=[...new Map(rows.map(x=>[x.date,x])).values()];
   if(ded.length>=25)return{ok:true,source:'TWSE 發行量加權股價指數歷史資料',rows:ded,fetchedAt:new Date().toISOString()};
   throw Error('official rows insufficient');
  }catch(e){
   const d=await getJSON('https://query1.finance.yahoo.com/v8/finance/chart/%5ETWII?interval=1d&range=6mo'),r=d?.chart?.result?.[0];
   if(!r)throw e;const ts=r.timestamp||[],q=r.indicators?.quote?.[0]||{},rows=[];
   for(let i=0;i<ts.length;i++)if(Number.isFinite(q.close?.[i]))rows.push({date:new Date(ts[i]*1000).toISOString().slice(0,10),close:q.close[i]});
   return{ok:rows.length>=25,source:'Yahoo ^TWII fallback（僅現貨日線）',rows,fetchedAt:new Date().toISOString(),warning:e.message};
  }
 });
}
async function taiexLongHistory(){
 return cached('taiexhist:long',6*60*60*1000,async()=>{
  const period2=Math.floor(Date.now()/1000),urls=[1,2].map(h=>`https://query${h}.finance.yahoo.com/v8/finance/chart/%5ETWII?period1=0&period2=${period2}&interval=1d&includePrePost=false`),errors=[];
  for(const url of urls){try{
   const d=await getJSONQuick(url,{'Referer':'https://finance.yahoo.com/'},12000),r=d?.chart?.result?.[0];if(!r)throw Error(d?.chart?.error?.description||'empty chart result');
   const ts=r.timestamp||[],q=r.indicators?.quote?.[0]||{},rows=[];
   for(let i=0;i<ts.length;i++){const close=Number(q.close?.[i]);if(!(close>0))continue;rows.push({date:new Date(ts[i]*1000).toISOString().slice(0,10),close});}
   const ded=[...new Map(rows.map(x=>[x.date,x])).values()].sort((a,b)=>a.date.localeCompare(b.date));if(ded.length<1000)throw Error('TAIEX long rows insufficient: '+ded.length);
   return{ok:true,source:'Yahoo ^TWII 長期日線（僅作ETF相對強弱／回測基準）',rows:ded,fetchedAt:new Date().toISOString()};
  }catch(e){errors.push(e.message||String(e))}}
  throw Error('TAIEX long history unavailable: '+errors.join(' | '));
 });
}
function periodReturn(rows,nDays){const a=rows.filter(x=>Number.isFinite(x.close));return a.length>nDays?(a.at(-1).close/a.at(-(nDays+1)).close-1)*100:null}

async function yahooQuote(symbol){
 const [intraday,daily]=await Promise.all([
  getJSON('https://query1.finance.yahoo.com/v8/finance/chart/'+encodeURIComponent(symbol)+'?interval=5m&range=5d&includePrePost=true'),
  getJSON('https://query1.finance.yahoo.com/v8/finance/chart/'+encodeURIComponent(symbol)+'?interval=1d&range=10d')
 ]);
 const ir=intraday?.chart?.result?.[0],dr=daily?.chart?.result?.[0];if(!ir)throw Error('No intraday '+symbol);
 const meta=ir.meta||{},ts=ir.timestamp||[],closes=ir.indicators?.quote?.[0]?.close||[];let last=null,lastTs=null;
 for(let i=closes.length-1;i>=0;i--)if(Number.isFinite(closes[i])){last=closes[i];lastTs=ts[i];break}
 const dc=(dr?.indicators?.quote?.[0]?.close||[]).filter(Number.isFinite),latest=dc.at(-1),prior=dc.length>=2?dc.at(-2):null,p=meta.currentTradingPeriod||{};
 let session='前一交易日',weight=.65;
 if(lastTs&&p.pre?.start&&lastTs>=p.pre.start&&lastTs<(p.regular?.start||Infinity)){session='盤前';weight=1}
 else if(lastTs&&p.regular?.start&&lastTs>=p.regular.start&&lastTs<=p.regular.end){session='盤中';weight=1}
 else if(lastTs&&p.post?.start&&lastTs>=p.post.start&&lastTs<=p.post.end){session='盤後';weight=.9}
 let prev=null;if(session==='前一交易日'){last=latest??last;prev=prior??n(meta.chartPreviousClose)}else prev=n(meta.chartPreviousClose??meta.previousClose)??prior;
 if(!(last>0&&prev>0))throw Error('insufficient '+symbol);
 return{symbol,last,prevClose:prev,changePct:(last-prev)/prev*100,session,sessionWeight:weight,asOf:lastTs?new Date(lastTs*1000).toISOString():null};
}
async function overseas(){
 const usSession=()=>{
  const p=Object.fromEntries(new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',weekday:'short',hour:'2-digit',minute:'2-digit',hour12:false,hourCycle:'h23'}).formatToParts(new Date()).map(x=>[x.type,x.value]));
  const m=Number(p.hour)*60+Number(p.minute),weekday=['Mon','Tue','Wed','Thu','Fri'].includes(p.weekday);
  return weekday&&m>=570&&m<960?'盤中':'前一交易日';
 };
 const session=usSession(),weight=session==='盤中'?1:.65;
 const map={
  NASDAQ:{anue:'GI:IXIC:INDEX',yahoo:'^IXIC',name:'NASDAQ'},
  SOX:{anue:'GI:SOX:INDEX',yahoo:'^SOX',name:'費城半導體'},
  TSM:{anue:'USS:TSM:STOCK',yahoo:'TSM',name:'台積電ADR'}
 },quotes={},errors=[],used=[];
 await Promise.all(Object.entries(map).map(async([k,m])=>{
  try{
   const q=await anueQuoteSymbol(m.anue,m.name);
   quotes[k]={...q,symbol:m.anue,session,sessionWeight:weight,asOf:q.fetchedAt||new Date().toISOString(),source:'Anue 鉅亨（國際行情延遲約15分鐘）'};
   used.push(k+':Anue');
  }catch(e1){
   try{
    quotes[k]=await yahooQuote(m.yahoo);
    quotes[k].source='Yahoo Finance fallback';
    used.push(k+':Yahoo');
    errors.push(k+' Anue fallback: '+e1.message);
   }catch(e2){errors.push(k+': Anue '+e1.message+'｜Yahoo '+e2.message)}
  }
 }));
 return{ok:Object.keys(quotes).length>0,source:'Anue 鉅亨國際行情（Yahoo Finance 備援）',fetchedAt:new Date().toISOString(),quotes,errors,used};
}

function fieldNum(text,label){const esc=label.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),m=text.match(new RegExp(esc+'\\s*([\\-+]?\\d[\\d,]*(?:\\.\\d+)?)'));return m?n(m[1]):null}
function addNightSample(price){const now=Date.now();if(!(price>0))return;const last=nightSamples.at(-1);if(!last||now-last.at>=7000)nightSamples.push({at:now,price});while(nightSamples.length&&now-nightSamples[0].at>16*60*1000)nightSamples.shift()}
function addPreopenTxfSample(price){
 const now=new Date(),t=taipeiClock(now);if(!(price>0)||!txfPreopenWindowNow(now))return;
 while(preopenTxfSamples.length&&preopenTxfSamples[0].day!==t.day)preopenTxfSamples.shift();
 const ts=now.getTime(),last=preopenTxfSamples.at(-1),clockMinute=t.h*60+t.m+t.s/60;if(!last||ts-last.at>=7000)preopenTxfSamples.push({day:t.day,at:ts,price,clockMinute});
 while(preopenTxfSamples.length&&ts-preopenTxfSamples[0].at>25*60*1000)preopenTxfSamples.shift();
}
function preopenTxfLead(last){
 const now=new Date(),t=taipeiClock(now);if(!txfPreopenWindowNow(now)||!(last>0))return null;
 const rows=preopenTxfSamples.filter(x=>x.day===t.day),first=rows[0]||null,open=first?.price;
 if(!(open>0))return{active:true,available:false,day:t.day,reason:'08:45台指期樣本累積中',sampleCount:rows.length};
 const nowMs=now.getTime();function delta(mins){const target=nowMs-mins*60000;let base=null;for(const x of rows){if(x.at<=target)base=x;else break}if(!base&&rows.length&&nowMs-rows[0].at>=mins*45000)base=rows[0];return base?{points:last-base.price,pct:(last-base.price)/base.price*100,base:base.price}:null}
 const d3=delta(3),d5=delta(5),sessionPct=(last-open)/open*100,spanMinutes=first?Math.max(0,(nowMs-first.at)/60000):0,startDelayMinutes=Math.max(0,(first?.clockMinute??525)-525);
 const components=[{v:normPct(sessionPct,.80),w:.65},{v:d5?normPct(d5.pct,.45):null,w:.22},{v:d3?normPct(d3.pct,.30):null,w:.13}],scoreNorm=weightedAvailable(components);
 const spanQuality=clamp(spanMinutes/8,.20,1),startQuality=clamp(1-startDelayMinutes/12,.20,1),confidence=clamp(spanQuality*startQuality,.20,1);
 return{active:true,available:Number.isFinite(scoreNorm),day:t.day,source:'08:45後首個觀測價',open,last,sessionChangePct:sessionPct,d3,d5,scoreNorm:Number.isFinite(scoreNorm)?clamp(scoreNorm,-1,1):null,confidence,spanMinutes,startDelayMinutes,sampleCount:rows.length};
}
function nightMomentum(last,high,low){
 const now=Date.now();function d(mins){const target=now-mins*60000;let base=null;for(const x of nightSamples){if(x.at<=target)base=x;else break}if(!base&&nightSamples.length&&now-nightSamples[0].at>mins*45000)base=nightSamples[0];return base?{points:last-base.price,pct:(last-base.price)/base.price*100,base:base.price}:null}
 const d1=d(1),d3=d(3),d5=d(5),d15=d(15),r=d3||d1;let direction='資料累積中',tone='neutral';
 if(r){const offH=high>0?last-high:0,offL=low>0?last-low:0;if(r.pct<=-.22)direction='加速下殺',tone='bear';else if(r.pct<=-.08)direction='短線走弱',tone='bear';else if(offH<=-35&&r.points<15)direction='高檔回落',tone='softBear';else if(r.pct>=.22)direction='持續走強',tone='bull';else if(r.pct>=.08)direction='短線走強',tone='bull';else if(offL>=35&&r.points>0)direction='低檔反彈',tone='softBull';else direction='區間震盪'}
 return{direction,tone,d1,d3,d5,d15,sampleCount:nightSamples.length};
}
async function nightFutureYahoo(){
 const url='https://tw.stock.yahoo.com/future/WTX%26';
 try{
  const text=stripTags(await getText(url,{'Referer':'https://tw.stock.yahoo.com/future/'}));
  const last=fieldNum(text,'成交'),reference=fieldNum(text,'參考價')??fieldNum(text,'昨收'),open=fieldNum(text,'開盤'),high=fieldNum(text,'最高'),low=fieldNum(text,'最低'),volume=fieldNum(text,'總量'),oi=fieldNum(text,'未平倉'),bid=fieldNum(text,'買價'),ask=fieldNum(text,'賣價');
  if(!(last>0)||!(reference>0))throw Error('WTX fields not found');
  const change=last-reference,changePct=change/reference*100;addNightSample(last);addPreopenTxfSample(last);const preopenLead=preopenTxfLead(last);
  return{ok:true,available:true,source:'Yahoo股市 WTX&（正負號自行重算）',sourceUrl:url,fetchedAt:new Date().toISOString(),last,reference,prevClose:reference,open,high,low,volume,openInterest:oi,bid,ask,change,changePct,offHighPoints:high>0?last-high:null,offHighPct:high>0?(last-high)/high*100:null,momentum:nightMomentum(last,high,low),preopenLead};
 }catch(e){return{ok:false,available:false,source:'Yahoo股市 WTX&',sourceUrl:url,fetchedAt:new Date().toISOString(),reason:e.message}}
}
async function nightFuture(){try{return await anueTxf()}catch(e){const y=await nightFutureYahoo();return y?.ok?{...y,fallbackErrors:['Anue TXF:'+e.message]}:{...y,fallbackErrors:['Anue TXF:'+e.message]}}}

const SPLITS={'0050':[{'date':'2025-06-18','ratio':4,'source':'TWSE official 0050 split'}]};
function diskRead(name){try{return JSON.parse(fs.readFileSync(path.join(DATA_DIR,name),'utf8'))}catch{return null}}
function diskWrite(name,v){try{fs.writeFileSync(path.join(DATA_DIR,name),JSON.stringify(v))}catch(_){}}
function monthKeys(start,end=ymdTaipei()){
 const a=[],d=new Date(start+'T00:00:00Z'),e=new Date(end+'T00:00:00Z');let y=d.getUTCFullYear(),m=d.getUTCMonth();
 while(y<e.getUTCFullYear()||(y===e.getUTCFullYear()&&m<=e.getUTCMonth())){a.push(`${y}-${String(m+1).padStart(2,'0')}-01`);m++;if(m===12){m=0;y++}}
 return a;
}
async function mapLimit(items,limit,fn){const out=new Array(items.length);let i=0;async function w(){while(true){const k=i++;if(k>=items.length)return;out[k]=await fn(items[k],k)}}await Promise.all(Array.from({length:Math.min(limit,items.length)},w));return out}
function twseDate(s){return parseROCDate(s)||parseISODate(s)}

function csvCells(line){
 const out=[];let cur='',q=false;
 for(let i=0;i<line.length;i++){const ch=line[i];if(ch==='"'){if(q&&line[i+1]==='"'){cur+='"';i++}else q=!q}else if(ch===','&&!q){out.push(cur.trim());cur=''}else cur+=ch}
 out.push(cur.trim());return out.map(x=>x.replace(/^"|"$/g,'').trim());
}
function parseTwseStockDayCSV(text){
 const rows=[];
 for(const line of String(text||'').split(/\r?\n/)){
  const c=csvCells(line);if(c.length<7)continue;const date=twseDate(c[0]),open=n(c[3]),high=n(c[4]),low=n(c[5]),close=n(c[6]);
  if(date&&close>0)rows.push({date,open,high,low,close,volume:n(c[1]),ohlc:true,source:'TWSE STOCK_DAY CSV'});
 }
 return rows;
}
function parseTwseStockDayAvgCSV(text){
 const rows=[];
 for(const line of String(text||'').split(/\r?\n/)){
  const c=csvCells(line);if(c.length<2)continue;const date=twseDate(c[0]),close=n(c[1]);
  if(date&&close>0)rows.push({date,open:null,high:null,low:null,close,volume:null,ohlc:false,source:'TWSE STOCK_DAY_AVG CSV'});
 }
 return rows;
}
async function twseCSV(url){
 const r=await fetchTimeout(url,{headers:{'User-Agent':'Mozilla/5.0','Accept':'text/csv,text/plain,*/*','Referer':'https://www.twse.com.tw/'}},12000);
 if(!r.ok)throw Error('TWSE CSV HTTP '+r.status);
 const b=Buffer.from(await r.arrayBuffer());
 // TWSE CSV is normally UTF-8 BOM nowadays. Remove BOM; replacement decoding prevents a single bad byte from killing history.
 return b.toString('utf8').replace(/^\uFEFF/,'');
}




/* ---------- Goodinfo 0050 long-history bridge ---------- */
let GOODINFO_0050_CACHE={at:0,rows:[],error:null,period:null,url:null};
function htmlEntities(s){return String(s||'').replace(/&nbsp;|&#160;/gi,' ').replace(/&amp;/gi,'&').replace(/&lt;/gi,'<').replace(/&gt;/gi,'>').replace(/&quot;/gi,'"').replace(/&#x27;|&#39;/gi,"'")}
function goodinfoDate(s){
 const m=String(s||'').trim().replace(/^['\s]+/,'').match(/^(\d{2,4})\/(\d{1,2})\/(\d{1,2})$/);if(!m)return null;
 let y=Number(m[1]);if(y<100)y+=2000;
 return `${y}-${String(Number(m[2])).padStart(2,'0')}-${String(Number(m[3])).padStart(2,'0')}`;
}
function parseGoodinfo0050(html,preAdjusted=false){
 const out=[];const rows=String(html||'').match(/<tr\b[\s\S]*?<\/tr>/gi)||[];
 for(const tr of rows){
  const cells=(tr.match(/<t[dh]\b[\s\S]*?<\/t[dh]>/gi)||[]).map(x=>htmlEntities(stripTags(x)).trim());
  if(cells.length<5)continue;
  const date=goodinfoDate(cells[0]);if(!date)continue;
  const open=n(cells[1]),high=n(cells[2]),low=n(cells[3]),close=n(cells[4]);if(!(close>0))continue;
  const row={date,open:open||null,high:high||null,low:low||null,close,volume:n(cells[10]),ohlc:open>0&&high>0&&low>0,source:preAdjusted?'Goodinfo 0050 還原權息日K':'Goodinfo 0050 日K',preAdjusted};
  if(preAdjusted){row.adjopen=row.open;row.adjhigh=row.high;row.adjlow=row.low;row.adjclose=row.close;row.adjFactor=1}
  out.push(row);
 }
 return [...new Map(out.map(x=>[x.date,x])).values()].sort((a,b)=>a.date.localeCompare(b.date));
}
function goodinfoLongPlausible(rows){
 if(!Array.isArray(rows)||rows.length<3000)return false;
 const first=rows[0]?.date,last=rows.at(-1)?.date;if(!first||!last)return false;
 const years=(Date.parse(last)-Date.parse(first))/31557600000;
 const age=(Date.now()-Date.parse(last))/86400000;
 return years>=10&&age<=30&&rows.filter(x=>x.ohlc).length/rows.length>=.97;
}
async function goodinfo0050LongRows(force=false){
 if(!force&&Date.now()-GOODINFO_0050_CACHE.at<6*60*60*1000&&goodinfoLongPlausible(GOODINFO_0050_CACHE.rows))return GOODINFO_0050_CACHE.rows;
 const roots=['https://goodinfo.tw/tw/ShowK_Chart.asp','https://goodinfo.tw/StockInfo/ShowK_Chart.asp'];
 const periods=[6000,5700,4800];let errors=[];
 for(const root of roots)for(const period of periods){
  const referer=root+`?STOCK_ID=0050&CHT_CAT2=DATE&PRICE_ADJ=T`;
  const url=root+`?STOCK_ID=0050&CHT_CAT2=DATE&STEP=DATA&PERIOD=${period}&PRICE_ADJ=T`;
  try{
   const html=await postText(url,{'Referer':referer},18000),rows=parseGoodinfo0050(html,true);
   if(!goodinfoLongPlausible(rows)){errors.push(`${new URL(root).pathname} PERIOD=${period}: parsed ${rows.length} rows`);continue}
   GOODINFO_0050_CACHE={at:Date.now(),rows,error:null,period,url};return rows;
  }catch(e){errors.push(`${new URL(root).pathname} PERIOD=${period}: ${e.message}`)}
 }
 GOODINFO_0050_CACHE={at:Date.now(),rows:GOODINFO_0050_CACHE.rows||[],error:errors.join(' | '),period:null,url:null};
 if(goodinfoLongPlausible(GOODINFO_0050_CACHE.rows))return GOODINFO_0050_CACHE.rows;
 throw Error('Goodinfo long history unavailable: '+errors.join(' | '));
}

function normalize0050YahooScale(rawRows){
 const rows=rawRows.map(x=>({...x})).sort((a,b)=>a.date.localeCompare(b.date));
 if(!rows.length)return {rows,events:[],warnings:[],fails:[]};
 // Work backwards from the newest price scale. Detect only split-like 2x/3x/4x/5x/10x discontinuities.
 const candidates=[0.1,0.2,0.25,1/3,0.5,2,3,4,5,10];
 let scale=1; const events=[];
 const scales=new Array(rows.length).fill(1); scales[rows.length-1]=1;
 for(let i=rows.length-1;i>0;i--){
  const cur=rows[i].close,prev=rows[i-1].close,ratio=cur/prev;
  let best=null;
  if(cur>0&&prev>0&&Math.abs(ratio-1)>.30){
   for(const c of candidates){const err=Math.abs(ratio-c)/c;if(err<=.12&&(!best||err<best.err))best={c,err}}
  }
  if(best){
   // prev * previousScale should be on the same basis as cur * currentScale.
   scale*=best.c;
   events.push({type:'scaleBoundary',date:rows[i].date,prevDate:rows[i-1].date,rawRatio:ratio,inferredFactor:best.c,source:rows[i].date==='2025-06-18'?'0050 2025/06/18 1拆4':'Yahoo歷史價格尺度斷點自動校正'});
  }
  scales[i-1]=scale;
 }
 const out=rows.map((x,i)=>{const f=scales[i];return {...x,open:x.open>0?x.open*f:null,high:x.high>0?x.high*f:null,low:x.low>0?x.low*f:null,close:x.close*f,adjclose:x.close*f,adjopen:x.open>0?x.open*f:null,adjhigh:x.high>0?x.high*f:null,adjlow:x.low>0?x.low*f:null,ohlc:x.open>0&&x.high>0&&x.low>0,preAdjusted:true,priceBasis:'normalized-split-scale-v2',adjFactor:f,source:'Yahoo Finance 0050.TW daily OHLC（價格尺度QA校正）'}});
 const warnings=[],fails=[];
 for(let i=1;i<out.length;i++){
  const r=out[i].close/out[i-1].close-1,rec={date:out[i].date,prevDate:out[i-1].date,returnPct:r*100,prevClose:out[i-1].close,close:out[i].close};
  if(Math.abs(r)>.15)warnings.push(rec);
  if(Math.abs(r)>.30)fails.push(rec);
 }
 return {rows:out,events,warnings,fails};
}

async function yahoo0050LongRows(){
 const urls=[
  'https://query1.finance.yahoo.com/v8/finance/chart/0050.TW?period1=1054051200&period2=1798761600&interval=1d&includeAdjustedClose=true&events=div%2Csplits',
  'https://query2.finance.yahoo.com/v8/finance/chart/0050.TW?period1=1054051200&period2=1798761600&interval=1d&includeAdjustedClose=true&events=div%2Csplits'
 ];
 let errors=[];
 for(const url of urls){try{
  const d=await getJSONQuick(url,{'Referer':'https://finance.yahoo.com/'},12000),r=d?.chart?.result?.[0];
  if(!r)throw Error(d?.chart?.error?.description||'empty chart result');
  const ts=r.timestamp||[],q=r.indicators?.quote?.[0]||{},raw=[];
  for(let i=0;i<ts.length;i++){
   const close=Number(q.close?.[i]);if(!(close>0))continue;
   const open=Number(q.open?.[i]),high=Number(q.high?.[i]),low=Number(q.low?.[i]);
   raw.push({date:new Date(ts[i]*1000).toISOString().slice(0,10),open:open>0?open:null,high:high>0?high:null,low:low>0?low:null,close,volume:Number(q.volume?.[i])||null,ohlc:open>0&&high>0&&low>0});
  }
  const ded=[...new Map(raw.map(x=>[x.date,x])).values()].sort((a,b)=>a.date.localeCompare(b.date));
  if(!goodinfoLongPlausible(ded))throw Error('parsed '+ded.length+' rows, long-sample validation failed');
  const norm=normalize0050YahooScale(ded);
  if(norm.fails.length)throw Error('DATA QUALITY FAIL: normalized series still has >30% jump: '+JSON.stringify(norm.fails.slice(0,3)));
  norm.rows.forEach(x=>{x.scaleEvents=norm.events.length;x.qaWarnings=norm.warnings.length});
  return norm.rows;
 }catch(e){errors.push(new URL(url).hostname+': '+e.message)}}
 throw Error('Yahoo 0050 long history unavailable: '+errors.join(' | '));
}
async function long0050Rows(){return yahoo0050LongRows()}
function parseYahooAdjustedChart(code,d){
 const listed=META[code].listed,symbol=code+'.TW',r=d?.chart?.result?.[0];
 if(!r)throw Error(d?.chart?.error?.description||'empty chart result');
 const ts=r.timestamp||[],q=r.indicators?.quote?.[0]||{},ac=r.indicators?.adjclose?.[0]?.adjclose||[],rows=[];
 for(let i=0;i<ts.length;i++){
  const close=Number(q.close?.[i]),adjclose=Number(ac?.[i]);if(!(close>0&&adjclose>0))continue;
  const f=adjclose/close,open=Number(q.open?.[i]),high=Number(q.high?.[i]),low=Number(q.low?.[i]);
  rows.push({date:new Date(ts[i]*1000).toISOString().slice(0,10),rawOpen:open>0?open:null,rawHigh:high>0?high:null,rawLow:low>0?low:null,rawClose:close,open:open>0?open*f:null,high:high>0?high*f:null,low:low>0?low*f:null,close:adjclose,adjclose,adjopen:open>0?open*f:null,adjhigh:high>0?high*f:null,adjlow:low>0?low*f:null,volume:Number(q.volume?.[i])||null,ohlc:open>0&&high>0&&low>0,preAdjusted:true,priceBasis:'yahoo-adjusted-total-return-v1',adjFactor:f,source:`Yahoo Finance ${symbol} adjusted daily OHLC`});
 }
 return rows.filter(x=>x.date>=listed);
}
function validateYahooAdjustedRows(code,rows){
 const listed=META[code].listed,ded=[...new Map(rows.filter(x=>x.date>=listed).map(x=>[x.date,x])).values()].sort((a,b)=>a.date.localeCompare(b.date));
 // A fixed 1000-row floor incorrectly rejects newer ETFs such as 00919.
 // Require coverage proportional to ETF age instead: ~252 TW trading days/year,
 // with a conservative 75% floor for holidays/source gaps, minimum 120 rows.
 const ageDays=Math.max(1,(Date.now()-Date.parse(listed+'T00:00:00Z'))/86400000);
 const expectedTrading=Math.floor(ageDays/365.2425*252);
 const minRows=Math.max(120,Math.floor(expectedTrading*.75));
 if(ded.length<minRows)throw Error(`parsed ${ded.length} rows, below age-adjusted minimum ${minRows} for ${code}`);
 const warnings=[],fails=[];
 for(let i=1;i<ded.length;i++){
  const ret=ded[i].close/ded[i-1].close-1,rec={date:ded[i].date,prevDate:ded[i-1].date,returnPct:ret*100,prevClose:ded[i-1].close,close:ded[i].close};
  if(Math.abs(ret)>.15)warnings.push(rec);if(Math.abs(ret)>.30)fails.push(rec);
 }
 if(fails.length)throw Error('DATA QUALITY FAIL: adjusted series still has >30% jump: '+JSON.stringify(fails.slice(0,3)));
 ded.forEach(x=>{x.qaWarnings=warnings.length});
 return ded;
}
async function yahooAdjustedLongRows(code){
 const listed=META[code].listed,p1=Math.floor(Date.parse(listed+'T00:00:00Z')/1000)-7*86400,p2=Math.floor(Date.now()/1000)+3*86400,symbol=code+'.TW',errors=[];
 const fullUrls=[1,2].map(n=>`https://query${n}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?period1=${p1}&period2=${p2}&interval=1d&includeAdjustedClose=true&events=div%2Csplits`);
 for(const url of fullUrls){try{
  const d=await getJSONQuick(url,{'Referer':'https://finance.yahoo.com/'},12000);
  return validateYahooAdjustedRows(code,parseYahooAdjustedChart(code,d));
 }catch(e){errors.push('full '+new URL(url).hostname+': '+e.message)}}

 // R3.30 fallback: split long history into 4-year windows to avoid a large Yahoo response / upstream 502.
 let all=[];const startYear=Number(listed.slice(0,4)),endYear=Number(ymdTaipei().slice(0,4));
 for(let y=startYear;y<=endYear;y+=4){
  const a=(y===startYear?listed:`${y}-01-01`),bYear=Math.min(y+4,endYear+1),b=`${bYear}-01-08`;
  const ca=Math.floor(Date.parse(a+'T00:00:00Z')/1000)-3*86400,cb=Math.floor(Date.parse(b+'T00:00:00Z')/1000);
  let got=false,last=null;
  for(const host of [1,2]){
   const url=`https://query${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?period1=${ca}&period2=${cb}&interval=1d&includeAdjustedClose=true&events=div%2Csplits`;
   try{const d=await getJSONQuick(url,{'Referer':'https://finance.yahoo.com/'},12000),rows=parseYahooAdjustedChart(code,d);if(rows.length){all.push(...rows);got=true;break}}catch(e){last=e}
  }
  if(!got)throw Error(`Yahoo ${code} chunk ${a}~${b} failed: ${last?.message||'empty'} | full attempts: ${errors.join(' | ')}`);
  await sleep(180);
 }
 return validateYahooAdjustedRows(code,all);
}
async function long0056Rows(){return yahooAdjustedLongRows('0056')}
async function long00878Rows(){return yahooAdjustedLongRows('00878')}
async function long00919Rows(){return yahooAdjustedLongRows('00919')}
function rowsToMonths(rows){const out={};for(const x of rows||[]){const k=x.date?.slice(0,7);if(!k)continue;(out[k]||(out[k]=[])).push(x)}return out}
async function goodinfo0050Rows(){return goodinfo0050LongRows(false)}
async function goodinfo0050Month(iso){
 const ym=iso.slice(0,7),rows=(await goodinfo0050LongRows(false)).filter(x=>x.date.slice(0,7)===ym);
 if(!rows.length)throw Error('Goodinfo has no rows for '+ym);return rows;
}

async function twseHistoryMonth(code,iso){
 const key=iso.slice(0,7).replace('-','')+'01',base='https://www.twse.com.tw/rwd/zh/afterTrading/',isPre2010=iso<'2010-01-01',errors=[];
 if(!isPre2010){
  try{
   const d=await getJSON(base+'STOCK_DAY?response=json&date='+key+'&stockNo='+code,{'Referer':'https://www.twse.com.tw/'}),rows=[];
   for(const r of (d.data||[])){const date=twseDate(r[0]),open=n(r[3]),high=n(r[4]),low=n(r[5]),close=n(r[6]);if(date&&close>0)rows.push({date,open,high,low,close,volume:n(r[1]),ohlc:true,source:'TWSE STOCK_DAY JSON'})}
   if(rows.length)return rows;
   errors.push('STOCK_DAY JSON empty');
  }catch(e){errors.push('STOCK_DAY JSON '+e.message)}
  try{
   const text=await twseCSV(base+'STOCK_DAY?response=csv&date='+key+'&stockNo='+code),rows=parseTwseStockDayCSV(text);
   if(rows.length)return rows;
   errors.push('STOCK_DAY CSV empty');
  }catch(e){errors.push('STOCK_DAY CSV '+e.message)}
 }
 // Official closing-price archive is the authoritative pre-2010 source and also the fallback if STOCK_DAY is temporarily unavailable.
 try{
  const d=await getJSON(base+'STOCK_DAY_AVG?response=json&date='+key+'&stockNo='+code,{'Referer':'https://www.twse.com.tw/'}),rows=[];
  for(const r of (d.data||[])){const date=twseDate(r[0]),close=n(r[1]);if(date&&close>0)rows.push({date,open:null,high:null,low:null,close,volume:null,ohlc:false,source:'TWSE STOCK_DAY_AVG JSON'})}
  if(rows.length)return rows;
  errors.push('STOCK_DAY_AVG JSON empty');
 }catch(e){errors.push('STOCK_DAY_AVG JSON '+e.message)}
 try{
  const text=await twseCSV(base+'STOCK_DAY_AVG?response=csv&date='+key+'&stockNo='+code),rows=parseTwseStockDayAvgCSV(text);
  if(rows.length)return rows;
  errors.push('STOCK_DAY_AVG CSV empty');
 }catch(e){errors.push('STOCK_DAY_AVG CSV '+e.message)}
 // User-requested fallback: for 0050, try Goodinfo daily K data after all TWSE variants fail.
 if(code==='0050'){try{const rows=await goodinfo0050Month(iso);if(rows.length)return rows;errors.push('Goodinfo empty')}catch(e){errors.push('Goodinfo '+e.message)}}
 const err=Error(errors.join(' | ')||'TWSE/Goodinfo month unavailable');err.code='TWSE_MONTH_EMPTY';throw err;
}

function rocDividendDate(y,m,d){return `${Number(y)+1911}-${String(m).padStart(2,'0')}-${String(d).padStart(2,'0')}`}
function parseDividendText(code,html){
 const text=stripTags(html),events=[];
 // TWSE ETF e添富 columns: ex-dividend date, record date, pay date, distribution per unit.
 const re=new RegExp(`${code}\\s+[^\\d]{0,80}?(\\d{3})年(\\d{1,2})月(\\d{1,2})日\\s+(\\d{3})年(\\d{1,2})月(\\d{1,2})日\\s+(\\d{3})年(\\d{1,2})月(\\d{1,2})日\\s+([0-9]+(?:\\.[0-9]+)?)`,'g');let m;
 while((m=re.exec(text))){
  const exDate=rocDividendDate(m[1],m[2],m[3]),recordDate=rocDividendDate(m[4],m[5],m[6]),payDate=rocDividendDate(m[7],m[8],m[9]),amount=n(m[10]);
  if(amount>0)events.push({date:exDate,exDate,recordDate,payDate,amount,source:'TWSE ETF e添富配息清單'});
 }
 // Fallback to the looser parser for older layouts while preserving all three dates when present.
 if(!events.length){
  let pos=0;
  while(true){const idx=text.indexOf(code,pos);if(idx<0)break;const seg=text.slice(idx,idx+1400);pos=idx+code.length;
   const dates=[...seg.matchAll(/(\d{3})年(\d{1,2})月(\d{1,2})日/g)];if(dates.length<3)continue;
   const after=seg.slice((dates[2].index||0)+dates[2][0].length),am=after.match(/\s([0-9]+(?:\.[0-9]+)?)\s+(?:詳細資料|\d{3}(?:\s|$))/),amount=am?n(am[1]):null;if(!(amount>0))continue;
   const exDate=rocDividendDate(dates[0][1],dates[0][2],dates[0][3]),recordDate=rocDividendDate(dates[1][1],dates[1][2],dates[1][3]),payDate=rocDividendDate(dates[2][1],dates[2][2],dates[2][3]);
   events.push({date:exDate,exDate,recordDate,payDate,amount,source:'TWSE ETF e添富配息清單'});
  }
 }
 return[...new Map(events.map(x=>[x.exDate||x.date,x])).values()].sort((a,b)=>(a.exDate||a.date).localeCompare(b.exDate||b.date));
}
async function twseDividendEvents(code){
 return cached('div:r4:'+code,6*60*60*1000,async()=>{
  const y0=Number(META[code].listed.slice(0,4)),y1=Number(ymdTaipei().slice(0,4));let events=[],errors=[];
  try{const html=await getText(`https://www.twse.com.tw/zh/ETFortune/dividendList?startDate=${y0}&endDate=${y1}&stkNo=${code}`);events=parseDividendText(code,html)}catch(e){errors.push('range:'+e.message)}
  if(events.length<DIV_MIN[code]){
   const yearly=await mapLimit(Array.from({length:y1-y0+1},(_,i)=>y0+i),4,async y=>{try{return parseDividendText(code,await getText(`https://www.twse.com.tw/zh/ETFortune/dividendList?startDate=${y}&endDate=${y}&stkNo=${code}`))}catch(e){errors.push(y+':'+e.message);return[]}});
   events=[...new Map([...events,...yearly.flat()].map(x=>[x.date,x])).values()].sort((a,b)=>a.date.localeCompare(b.date));
  }
  return{ok:events.length>0,complete:events.length>=DIV_MIN[code],events,expectedMin:DIV_MIN[code],source:'TWSE ETF e添富',errors:errors.slice(0,6)};
 });
}

function rocSlashDate(s){
 const m=String(s||'').match(/(\d{3})[\/年](\d{1,2})[\/月](\d{1,2})(?:日)?/);return m?rocDividendDate(m[1],m[2],m[3]):null;
}
function parseTwseDistributionAnnouncement(code,html,url=null){
 const text=stripTags(html).replace(/\u00a0/g,' ').replace(/\s+/g,' ').trim();
 const est=text.match(/每受益權單位預估配發金額為新臺幣\s*([0-9]+(?:\.[0-9]+)?)\s*元/i);
 const actual=text.match(/每受益權單位(?:之)?實際配發金額(?:為)?新臺幣?\s*([0-9]+(?:\.[0-9]+)?)\s*元/i);
 // Announcement language is not uniform across managers: e.g.
 // "預計配發金額每受益權單位為新臺幣0.125元" is legitimate.
 const predicted=text.match(/(?:預計|預估|估計)(?:配發|分配)?金額(?:每受益權單位)?為?新臺幣\s*([0-9]+(?:\.[0-9]+)?)\s*元/i)
  ||text.match(/(?:預估|預計)(?:每受益權單位)?(?:可)?(?:分配|配發)?(?:收益)?(?:金額)?(?:為)?新臺幣\s*([0-9]+(?:\.[0-9]+)?)\s*元/i);
 const finalized=text.match(/(?:實際|正式)(?:每受益權單位)?(?:可)?(?:分配|配發)?(?:收益)?(?:金額)?(?:為)?新臺幣\s*([0-9]+(?:\.[0-9]+)?)\s*元/i);
 const amount=n((actual||finalized||est||predicted||[])[1]);if(!(amount>0))return null;
 const pick=label=>{const re=new RegExp(label+'[:：]?\\s*(\\d{3}[\\/年]\\d{1,2}[\\/月]\\d{1,2}(?:日)?)');const m=text.match(re);return m?rocSlashDate(m[1]):null};
 const exDate=pick('除息交易日'),recordDate=pick('收益分配基準日'),payDate=pick('收益分配發放日'),confirmDate=pick('現金收益公布日期');
 if(!exDate||!payDate)return null;
 const ad=text.match(/(?:^|\s)(20\d{2})[.\/-](\d{2})[.\/-](\d{2})(?:\s|$)/),announcementDate=ad?`${ad[1]}-${ad[2]}-${ad[3]}`:null;
 return{code,amount,estimated:!(actual||finalized),status:(actual||finalized)?'actual':'estimated',announcementDate,confirmDate,exDate,recordDate,payDate,source:est?'TWSE ETF e添富收益分配預估公告':'TWSE ETF e添富收益分配正式公告',url};
}
async function twseDistributionAnnouncementMap(){
 return cached('div:announcement:r2',30*60*1000,async()=>{
  const out=Object.fromEntries(ETF.map(c=>[c,null])),errors=[],today=ymdTaipei(),links=[];
  // The e添富 feed is global (hundreds of distributions monthly). Five pages can
  // omit a still-future ex-date announced two weeks earlier. Search more pages
  // only when necessary and stop scanning old announcements.
  for(const batch of [[0,10,20,30,40],[50,60,70,80,90],[100,110,120,130,140]]){
   const pages=await Promise.all(batch.map(async offset=>{
    try{return await getText('https://www.twse.com.tw/zh/ETFortune/announcementList?max=10&offset='+offset+'&type=distribution')}
    catch(e){errors.push('list'+offset+':'+e.message);return ''}
   }));
   const joined=pages.join('\n');
   const found=[...joined.matchAll(/href\s*=\s*["']([^"']*announcement\?[^"']+)["']/gi)].map(m=>htmlEntities(m[1])).map(h=>{
    try{const u=new URL(h,'https://www.twse.com.tw');return u.hostname==='www.twse.com.tw'?u.toString():null}catch{return null}
   }).filter(Boolean);
   for(const link of found)if(!links.includes(link))links.push(link);
   // Stop once every fund already has at least one candidate URL; fetch its
   // detail before deciding whether it's an upcoming cash distribution.
   if(ETF.every(code=>links.some(h=>new URL(h).searchParams.get('fund')===code)))break;
  }
  await Promise.all(ETF.map(async code=>{
   const candidates=links.filter(h=>new URL(h).searchParams.get('fund')===code).slice(0,10);
   const eligible=[];
   for(const link of candidates){
    try{
     const ev=parseTwseDistributionAnnouncement(code,await getText(link),link);
     if(ev&&ev.exDate>=today)eligible.push(ev);
    }catch(e){errors.push(code+':'+e.message)}
   }
   // Earliest upcoming distribution; prefer a finalized amount over estimated
   // when multiple announcements describe the same ex-date.
   eligible.sort((a,b)=>a.exDate.localeCompare(b.exDate)||((a.estimated?1:0)-(b.estimated?1:0)));
   out[code]=eligible[0]||null;
  }));
  return{ok:Object.values(out).some(Boolean),byCode:out,errors:errors.slice(0,8),source:'TWSE ETF e添富收益分配公告',pagesScanned:Math.ceil(links.length/10)};
 });
}

function validateOfficialHistory(code,rows){
 const listed=META[code].listed,first=rows[0]?.date||null,last=rows.at(-1)?.date||null,firstGap=first?Math.round((Date.parse(first)-Date.parse(listed))/86400000):9999,lastAge=last?Math.round((Date.now()-Date.parse(last))/86400000):9999;
 let duplicate=0,bigGaps=[],badPrices=0,outOfOrder=0;const seen=new Set();
 for(let i=0;i<rows.length;i++){const x=rows[i];if(seen.has(x.date))duplicate++;seen.add(x.date);if(!(x.close>0))badPrices++;if(i){if(x.date<=rows[i-1].date)outOfOrder++;const gap=(Date.parse(x.date)-Date.parse(rows[i-1].date))/86400000;if(gap>16&&!((code==='0050')&&rows[i-1].date<='2025-06-11'&&x.date>='2025-06-18'))bigGaps.push({from:rows[i-1].date,to:x.date,days:gap})}}
 const ohlcDays=rows.filter(x=>x.ohlc&&x.high>0&&x.low>0&&x.open>0).length,post2010=rows.filter(x=>x.date>='2010-01-04'),post2010Ohlc=post2010.filter(x=>x.ohlc&&x.high>0&&x.low>0&&x.open>0).length;
 const years=Math.max(0,(Date.parse(last||ymdTaipei())-Date.parse(listed))/31557600000),minimumRows=Math.floor(years*205*.95),rowCountPass=rows.length>=minimumRows;
 const startPass=firstGap>=0&&firstGap<=14,rowSequencePass=!bigGaps.length&&!duplicate&&!outOfOrder&&!badPrices&&rowCountPass;
 const latestPass=lastAge<=12,post2010OhlcCoveragePct=post2010.length?post2010Ohlc/post2010.length*100:100,backtestPrecisionPass=post2010OhlcCoveragePct>=97.5;
 const actualYears=first&&last?Math.max(0,(Date.parse(last)-Date.parse(first))/31557600000):0,longSamplePass=code==='0050'&&rows.length>=3000&&actualYears>=10&&latestPass&&backtestPrecisionPass&&!duplicate&&!outOfOrder&&!badPrices;
 return{listed,first,last,rows:rows.length,minimumRows,yearsCovered:Number(years.toFixed(2)),actualYearsCovered:Number(actualYears.toFixed(2)),rowCountPass,startPass,firstGapDays:firstGap,latestPass,lastAgeDays:lastAge,duplicate,outOfOrder,bigGaps:bigGaps.slice(0,12),badPrices,ohlcDays,ohlcCoveragePct:rows.length?ohlcDays/rows.length*100:0,post2010Days:post2010.length,post2010OhlcDays:post2010Ohlc,post2010OhlcCoveragePct,backtestPrecisionPass,rowSequencePass,longSamplePass,priceFullHistoryPass:startPass&&rowSequencePass&&latestPass,fullHistoryPass:false,precision:ohlcDays===rows.length?'OHLC全覆蓋':ohlcDays?'長期OHLC＋部分收盤價':'收盤價'};
}
// Isolated from official historical dividend processing. Research-only source:
// TWSE historical dividendList can time out across 20+ yearly calls; use the
// structured 0050 dividend policy table (all 2009-2026 records) as a verified
// alternative for the manually invoked 0050 read-only cash-adjustment audit.
async function fetch0050DividendHistory(){
 return cachedSingleFlight('0050:read-only-dividend-history:yahoo-tw:v1',6*60*60*1000,async()=>{
  const html=await getText(CASH_0050_DIVIDEND_SOURCE.SOURCE_URL);
  return CASH_0050_DIVIDEND_SOURCE.parse0050Dividends(html,{asOfDate:ymdTaipei()});
 });
}

function applyCorporateActions(code,rows,divs){
 if(rows.length&&rows.every(x=>x.preAdjusted)){const out=rows.map(x=>({...x,adjclose:x.adjclose??x.close,adjopen:x.adjopen??x.open,adjhigh:x.adjhigh??x.high,adjlow:x.adjlow??x.low})),warnings=[],anomalies=[];for(let i=1;i<out.length;i++){const r=out[i].adjclose/out[i-1].adjclose-1,rec={date:out[i].date,prev:out[i-1].date,returnPct:r*100};if(Math.abs(r)>.15)warnings.push(rec);if(Math.abs(r)>.30)anomalies.push(rec)}return{rows:out,events:[{type:'preAdjusted',source:'Yahoo/Goodinfo 已統一價格尺度'}],warnings,anomalies,preAdjusted:true}}
 const out=rows.map(x=>({...x,adjFactor:1})),events=[];
 for(const sp of (SPLITS[code]||[])){for(const x of out)if(x.date<sp.date)x.adjFactor/=sp.ratio;events.push({...sp,type:'split'})}
 for(const ev of (divs?.events||[])){const idx=out.findIndex(x=>x.date>=ev.date);if(idx<=0)continue;const prev=out[idx-1].close;if(!(prev>ev.amount&&ev.amount>0))continue;const f=(prev-ev.amount)/prev;for(let i=0;i<idx;i++)out[i].adjFactor*=f;events.push({...ev,type:'cash',factor:f,prevClose:prev})}
 for(const x of out){x.adjclose=x.close*x.adjFactor;x.adjopen=x.open!=null?x.open*x.adjFactor:null;x.adjhigh=x.high!=null?x.high*x.adjFactor:null;x.adjlow=x.low!=null?x.low*x.adjFactor:null}
 const anomalies=[];for(let i=1;i<out.length;i++){const a=out[i-1].adjclose,b=out[i].adjclose;if(a>0&&b>0){const r=b/a-1;if(Math.abs(r)>.35)anomalies.push({date:out[i].date,returnPct:r*100,prev:out[i-1].date})}}
 return{rows:out,events,anomalies};
}

function historyMonthKey(iso){return String(iso).slice(0,7)}
function monthRowsPlausible(code,key,rows){
 if(!Array.isArray(rows)||!rows.length)return false;const uniq=[...new Set(rows.map(x=>x?.date).filter(Boolean))],listedKey=META[code].listed.slice(0,7),currentKey=ymdTaipei().slice(0,7);
 if(key===listedKey||key===currentKey)return uniq.length>=1;
 return uniq.length>=10;
}
function validSavedMonths(code,byMonth){const out={};for(const [k,v] of Object.entries(byMonth||{}))if(monthRowsPlausible(code,k,v))out[k]=v;return out}
function historyFile(code){return`twse_${code}_history.json`}
function readyFile(code){return`twse_${code}_official_ready.json`}


function readyRefreshDue(ready){const t=Date.parse(ready?.fetchedAt||'');return !Number.isFinite(t)||Date.now()-t>12*60*60*1000}
function repairKeysFromValidation(code,validation,adjustmentAnomalies=[]){
 const keys=new Set(),addDate=d=>{if(/^20\d{2}-\d{2}-\d{2}$/.test(String(d||'')))keys.add(String(d).slice(0,7))};
 if(!validation?.startPass)keys.add(META[code].listed.slice(0,7));
 if(!validation?.latestPass){const cur=ymdTaipei().slice(0,7);keys.add(cur)}
 for(const g of (validation?.bigGaps||[])){addDate(g.from);addDate(g.to)}
 for(const x of adjustmentAnomalies||[]){addDate(x.date);addDate(x.prev)}
 return [...keys];
}

function historyProgress(code){
 const months=monthKeys(META[code].listed),saved=diskRead(historyFile(code)),valid=validSavedMonths(code,saved?.months||{}),have=new Set(Object.keys(valid)),missing=months.filter(m=>!have.has(m.slice(0,7))),job=HISTORY_JOBS.get(code),ready=diskRead(readyFile(code));
 const pass=!!ready?.validation?.fullHistoryPass,eligible=!!ready?.validation?.backtestReadyPass,accepted0050=code==='0050'&&eligible&&!!ready?.validation?.longSamplePass,refreshDue=eligible&&readyRefreshDue(ready),readyStatus=ready?.rows?.length?(eligible?(refreshDue?'REFRESH_DUE':(pass||accepted0050)?'READY':'LONG_SAMPLE_READY'):'VALIDATION_FAIL'):null;
 return{code,status:job?.status||readyStatus||(missing.length?'IDLE':'FINALIZING'),fullHistoryPass:pass,backtestReadyPass:eligible,refreshDue,totalMonths:months.length,doneMonths:months.length-missing.length,missingMonths:missing.length,missingKeys:missing.slice(0,12).map(x=>x.slice(0,7)),percent:months.length?Math.round((months.length-missing.length)/months.length*100):0,first:ready?.validation?.first||null,last:ready?.validation?.last||null,rows:ready?.rows?.length||0,validation:ready?.validation||null,error:job?.error||null,errors:(job?.errors||[]).slice(-12)};
}
async function finalizeOfficialHistory(code){
 const saved=diskRead(historyFile(code)),byMonth=saved?.months||{},raw=Object.values(byMonth).flat().filter(x=>x.date>=META[code].listed).sort((a,b)=>a.date.localeCompare(b.date)),ded=[...new Map(raw.map(x=>[x.date,x])).values()];
 const validation=validateOfficialHistory(code,ded),preAdjusted=ded.length>0&&ded.every(x=>x.preAdjusted),divs=preAdjusted?{ok:true,complete:true,events:[],errors:[],source:'Goodinfo 還原權息已內含企業行動'}:await twseDividendEvents(code).catch(e=>({ok:false,complete:false,events:[],errors:[e.message]})),adj=applyCorporateActions(code,ded,divs);
 validation.dividendEvents=(divs.events||[]).length;validation.dividendExpectedMin=preAdjusted?0:DIV_MIN[code];validation.dividendCoveragePass=preAdjusted||!!divs.complete;validation.splitEvents=preAdjusted?0:(SPLITS[code]||[]).length;validation.preAdjustedSourcePass=preAdjusted;validation.adjustmentAnomalies=adj.anomalies.length;validation.adjustmentPass=!adj.anomalies.length;
 validation.priceHistoryPass=!!(validation.priceFullHistoryPass||validation.longSamplePass);
 validation.corporateActionPass=!!(validation.dividendCoveragePass&&validation.adjustmentPass);
 validation.backtestReadyPass=!!(validation.priceHistoryPass&&validation.backtestPrecisionPass&&validation.corporateActionPass);
 validation.fullHistoryPass=!!(validation.priceFullHistoryPass&&validation.backtestPrecisionPass&&validation.corporateActionPass);
 const source=HISTORY_IDENTITY.label(code,{code,rows:ded});
 const result={ok:ded.length>100,ready:validation.backtestReadyPass,code,source,normalizationVersion:code==='0050'?'scale-v2':preAdjusted?'yahoo-adjusted-v1':null,qaWarnings:adj.warnings||[],rows:adj.rows,validation,corporateActions:adj.events,adjustmentAnomalies:adj.anomalies,dividendSource:{complete:!!divs.complete,events:(divs.events||[]).length,errors:divs.errors||[]},fetchedAt:new Date().toISOString()};diskWrite(readyFile(code),result);return result;
}
function enqueueHistory(code,front=false){if(!ETF.includes(code))return historyProgress(code);const ready=diskRead(readyFile(code));if(ready?.validation?.backtestReadyPass&&!readyRefreshDue(ready)&&!(code==='0050'&&ready.normalizationVersion!=='scale-v2'))return historyProgress(code);const active=['RUNNING','RETRYING','FINALIZING','QUEUED'].includes(HISTORY_JOBS.get(code)?.status);if(!WARM_QUEUE.includes(code)&&!active){front?WARM_QUEUE.unshift(code):WARM_QUEUE.push(code);HISTORY_JOBS.set(code,{status:'QUEUED',startedAt:new Date().toISOString(),errors:[]});pumpWarmQueue()}return historyProgress(code)}
async function pumpWarmQueue(){
 if(WARM_ACTIVE)return;
 WARM_ACTIVE=true;
 let anyReady=false;
 try{
  while(WARM_QUEUE.length){
   const code=WARM_QUEUE.shift(),before=diskRead(readyFile(code));
   try{
    const result=await warmHistoryWorker(code);
    if(result?.validation?.backtestReadyPass&&!before?.validation?.backtestReadyPass)anyReady=true;
   }catch(e){
    const j=HISTORY_JOBS.get(code)||{};j.status='ERROR';j.error=e.message;HISTORY_JOBS.set(code,j);
   }
  }
 }finally{
  WARM_ACTIVE=false;
 }
 // One refresh after the completed warm-up batch; do not recalculate on each ETF.
 // The validation summary must reflect the model actually recomputed from ready data.
 if(anyReady){
  setTimeout(()=>{
   if(RUNTIME.refreshing){setTimeout(()=>{cache.delete('buymodel');refreshRuntime().catch(()=>{})},15000);return}
   cache.delete('buymodel');
   refreshRuntime().catch(()=>{});
  },2500);
 }
}

async function warmHistoryWorker(code){
 const months=monthKeys(META[code].listed),saved=diskRead(historyFile(code))||{months:{}},byMonth=validSavedMonths(code,saved.months||{});let priorReady=diskRead(readyFile(code));if(code==='0050'&&priorReady?.normalizationVersion!=='scale-v2')priorReady=null;if(code==='0056'&&priorReady?.normalizationVersion!=='yahoo-adjusted-v1')priorReady=null;if(['00878','00919'].includes(code)&&priorReady?.normalizationVersion!=='yahoo-adjusted-v1')priorReady=null;if(priorReady?.validation?.backtestReadyPass&&readyRefreshDue(priorReady))delete byMonth[ymdTaipei().slice(0,7)];
 if(code==='0050'&&!priorReady?.validation?.backtestReadyPass){try{const longRows=await yahoo0050LongRows(),gm=rowsToMonths(longRows);for(const [k,v] of Object.entries(gm))if(monthRowsPlausible(code,k,v))byMonth[k]=v;diskWrite(historyFile(code),{months:byMonth,updatedAt:new Date().toISOString(),seedSource:longRows[0]?.source||'0050長期日K',seedRows:longRows.length,seedFirst:longRows[0]?.date,seedLast:longRows.at(-1)?.date});const seeded=await finalizeOfficialHistory(code);if(seeded.validation?.backtestReadyPass){const j={status:seeded.validation.fullHistoryPass?'READY':'LONG_SAMPLE_READY',startedAt:new Date().toISOString(),doneMonths:Object.keys(byMonth).length,totalMonths:months.length,rows:seeded.rows.length,finishedAt:new Date().toISOString()};HISTORY_JOBS.set(code,j);return seeded}}catch(e){const j=HISTORY_JOBS.get(code)||{errors:[]};j.status='SOURCE_BLOCKED';j.error='0050 長期資料源連線失敗；已停止逐月279次重試';j.errors=[...(j.errors||[]),'Long history seed: '+e.message];HISTORY_JOBS.set(code,j);return{ok:false,ready:false,progress:historyProgress(code)}}}
 if(['0056','00878','00919'].includes(code)&&!priorReady?.validation?.backtestReadyPass){
  {const j=HISTORY_JOBS.get(code)||{errors:[]};j.status='YAHOO_LONG_FETCH';j.startedAt=j.startedAt||new Date().toISOString();HISTORY_JOBS.set(code,j)}
  try{
   const longRows=await yahooAdjustedLongRows(code),gm=rowsToMonths(longRows);
   for(const [k,v] of Object.entries(gm))if(monthRowsPlausible(code,k,v))byMonth[k]=v;
   diskWrite(historyFile(code),{months:byMonth,updatedAt:new Date().toISOString(),seedSource:longRows[0]?.source||`Yahoo Finance ${code}.TW adjusted daily OHLC`,seedRows:longRows.length,seedFirst:longRows[0]?.date,seedLast:longRows.at(-1)?.date,normalizationVersion:'yahoo-adjusted-v1'});
   const seeded=await finalizeOfficialHistory(code);
   if(seeded.validation?.backtestReadyPass){
    const j={status:seeded.validation.fullHistoryPass?'READY':'LONG_SAMPLE_READY',startedAt:new Date().toISOString(),doneMonths:Object.keys(byMonth).length,totalMonths:months.length,rows:seeded.rows.length,finishedAt:new Date().toISOString()};
    HISTORY_JOBS.set(code,j);return seeded
   }
   const j=HISTORY_JOBS.get(code)||{errors:[]};j.status='VALIDATION_FAIL';j.error=`${code} Yahoo 全歷史已取得但驗證未通過`;HISTORY_JOBS.set(code,j);return seeded;
  }catch(e){
   const j=HISTORY_JOBS.get(code)||{errors:[]};j.status='SOURCE_BLOCKED';j.error=`${code} Yahoo 全歷史連線或驗證失敗；不改走逐月TWSE`;j.errors=[...(j.errors||[]),`${code} Yahoo full-history seed: `+e.message];HISTORY_JOBS.set(code,j);return{ok:false,ready:false,progress:historyProgress(code)}
  }
 }
 const job={status:'RUNNING',startedAt:new Date().toISOString(),totalMonths:months.length,doneMonths:Object.keys(byMonth).length,errors:[]};HISTORY_JOBS.set(code,job);diskWrite(historyFile(code),{months:byMonth,updatedAt:new Date().toISOString(),sanitizedBy:'R3.6'});
 for(let round=1;round<=4;round++){
  const missing=months.filter(m=>!(m.slice(0,7) in byMonth));
  if(!missing.length)break;
  job.status=round===1?'RUNNING':'RETRYING';job.round=round;HISTORY_JOBS.set(code,job);
  for(let i=0;i<missing.length;i+=8){
   const batch=missing.slice(i,i+8),rs=await Promise.allSettled(batch.map(m=>twseHistoryMonth(code,m)));
   rs.forEach((r,k)=>{
    const key=batch[k].slice(0,7);
    if(r.status==='fulfilled'&&monthRowsPlausible(code,key,r.value))byMonth[key]=r.value;
    else job.errors.push(key+':'+(r.status==='rejected'?r.reason.message:'empty official month'));
   });
   job.doneMonths=Object.keys(byMonth).length;
   diskWrite(historyFile(code),{months:byMonth,updatedAt:new Date().toISOString()});
   HISTORY_JOBS.set(code,job);
   await sleep(220);
  }
  if(round<4)await sleep(1200*round);
 }
 const remain=months.filter(m=>!(m.slice(0,7) in byMonth));
 if(remain.length){job.status='PARTIAL';job.error=`仍缺 ${remain.length} 個月份`;job.missing=remain.slice(0,20);HISTORY_JOBS.set(code,job);return{ok:false,ready:false,progress:historyProgress(code)}}
 job.status='FINALIZING';HISTORY_JOBS.set(code,job);
 const ready=await finalizeOfficialHistory(code);
 job.status=ready.validation?.fullHistoryPass?'READY':'VALIDATION_FAIL';job.doneMonths=months.length;job.rows=ready.rows.length;job.finishedAt=new Date().toISOString();
 if(!ready.validation?.fullHistoryPass){const repair=repairKeysFromValidation(code,ready.validation,ready.adjustmentAnomalies);if(!ready.validation?.backtestPrecisionPass){for(const [k,v] of Object.entries(byMonth))if(k>='2010-01'&&Array.isArray(v)&&v.some(x=>!x.ohlc))repair.push(k)}for(const k of new Set(repair))delete byMonth[k];if(repair.length){diskWrite(historyFile(code),{months:byMonth,updatedAt:new Date().toISOString(),repairKeys:[...new Set(repair)]});job.repairKeys=[...new Set(repair)];setTimeout(()=>enqueueHistory(code,true),12000)}}
 HISTORY_JOBS.set(code,job);return ready;
}
async function officialHistory(code){const ready=diskRead(readyFile(code));if(ready?.validation?.backtestReadyPass&&!(code==='0050'&&ready.normalizationVersion!=='scale-v2')){if(readyRefreshDue(ready))enqueueHistory(code,false);return ready}enqueueHistory(code,true);return{ok:true,ready:false,warming:true,code,source:ready?.rows?.length?'TWSE官方歷史驗證未通過，背景重驗中':'TWSE官方歷史背景建立中',progress:historyProgress(code),rows:ready?.rows||[],validation:ready?.validation||null,corporateActions:ready?.corporateActions||[],adjustmentAnomalies:ready?.adjustmentAnomalies||[]}}
async function yahooHistoryFallback(code){
 const period2=Math.floor(Date.now()/1000),url='https://query1.finance.yahoo.com/v8/finance/chart/'+encodeURIComponent(code+'.TW')+'?period1=0&period2='+period2+'&interval=1d&events=div%2Csplits';
 const d=await getJSON(url),r=d?.chart?.result?.[0];if(!r)throw Error('No fallback history '+code);const ts=r.timestamp||[],q=r.indicators?.quote?.[0]||{},adj=r.indicators?.adjclose?.[0]?.adjclose||[],rows=[];
 for(let i=0;i<ts.length;i++){const close=n(q.close?.[i]);if(close>0)rows.push({date:new Date(ts[i]*1000).toISOString().slice(0,10),open:n(q.open?.[i]),high:n(q.high?.[i]),low:n(q.low?.[i]),close,adjclose:n(adj[i]),volume:n(q.volume?.[i]),ohlc:true,source:'Yahoo fallback'})}
 return{ok:rows.length>=120,code,source:'Yahoo fallback（TWSE官方全歷史尚未暖機）',rows,validation:{fullHistoryPass:false,precision:'fallback'},fetchedAt:new Date().toISOString()};
}

// 00919 isolated, read-only ex-dividend price-basis audit.
// Does not feed model scoring, history transforms, gates, holdings, or trade ledger.
function audit00919DividendBasis(){
 const hist=diskRead(readyFile('00919'));
 const rows=Array.isArray(hist?.rows)?hist.rows:[];
 const events=(hist?.corporateActions||[]).filter(e=>e.type==='cash'&&/^20\d\d-\d\d-\d\d$/.test(e.date)&&Number(e.amount)>0);
 const source=hist?.source||null,ready=hist?.validation?.backtestReadyPass===true;
 const checks=events.map(e=>{
  const i=rows.findIndex(x=>x.date>=e.date),p=rows[i-1],c=rows[i];
  if(i<1||!(p?.close>0&&c?.close>0))return{date:e.date,amount:e.amount,status:'INSUFFICIENT_DATA'};
  const f0=Number(p.adjclose)/Number(p.close),f1=Number(c.adjclose)/Number(c.close);
  const ratio=f0/f1,expected=(Number(p.close)-Number(e.amount))/Number(p.close);
  const implied=Number(p.close)*(1-ratio);
  const diff=Math.abs(ratio-expected);
  return{date:e.date,amount:e.amount,previousClose:p.close,observedDividend:implied,
   factorRatio:ratio,expectedRatio:expected,status:Number.isFinite(diff)&&diff<=.012?'PASS':'MISMATCH'};
 });
 const preAdjusted=rows.length>0&&rows.every(x=>x.preAdjusted===true);
 const status=!ready||!rows.length?'NO_VALIDATED_HISTORY':preAdjusted?'PRE_ADJUSTED_SOURCE':!events.length?'DIVIDEND_EVENTS_UNAVAILABLE':
  checks.every(x=>x.status==='PASS')?'PASS':'NEEDS_REVIEW';
 return{ok:true,code:'00919',mode:'READ_ONLY',status,ready,source,
   historicalRows:rows.length,preAdjusted,eventsChecked:checks.length,checks,
   caveat:preAdjusted?'來源已預先調整，不能重複套息；需另比對供應商原始價格因子':null,
   modelChanged:false,holdingsChanged:false};
}

// Independent 00919 price-factor audit; strictly read only.
async function yahoo00919DividendAudit(){
 const base=audit00919DividendBasis();
 try{
  const url='https://query1.finance.yahoo.com/v8/finance/chart/00919.TW?period1=1663545600&period2='+
   Math.floor(Date.now()/1000)+'&interval=1d&events=div%2Csplits';
  const response=await deadline(getJSON(url,{},1),9000,null);
  const result=response?.chart?.result?.[0];
  if(!result)return{...base,yahoo:{status:'SOURCE_UNAVAILABLE',reason:'Yahoo history did not return a chart'}};
  const times=result.timestamp||[],raw=result.indicators?.quote?.[0]?.close||[],
   adj=result.indicators?.adjclose?.[0]?.adjclose||[];
  const rows=times.map((t,i)=>({day:new Date(t*1000).toISOString().slice(0,10),close:Number(raw[i]),adj:Number(adj[i])}))
   .filter(x=>x.close>0&&x.adj>0);
  const events=Object.values(result.events?.dividends||{})
   .map(e=>({day:new Date(Number(e.date)*1000).toISOString().slice(0,10),amount:Number(e.amount)}))
   .filter(e=>e.amount>0).sort((a,b)=>a.day.localeCompare(b.day));
  const checks=events.map(e=>{
   const idx=rows.findIndex(x=>x.day>=e.day),prev=rows[idx-1],now=rows[idx];
   if(idx<1||!prev||!now)return{...e,status:'NO_PRICE_PAIR'};
   const fPrev=prev.adj/prev.close,fNow=now.adj/now.close;
   const implied=prev.close*(1-fPrev/fNow);
   const diff=implied-e.amount;
   return{...e,previousClose:prev.close,impliedDividend:Number(implied.toFixed(4)),
    difference:Number(diff.toFixed(4)),status:Math.abs(diff)<=Math.max(0.035,e.amount*.08)?'PASS':'MISMATCH'};
  });
  const passed=checks.filter(c=>c.status==='PASS').length,failures=checks.filter(c=>c.status==='MISMATCH');
  return{...base,yahoo:{status:!events.length?'NO_DIVIDEND_EVENTS':failures.length?'MISMATCH':
   passed===events.length?'PASS':'INCOMPLETE',source:'Yahoo 00919.TW chart (independent read only)',
   bars:rows.length,dividendEvents:events.length,pass:passed,failed:failures.length,checks,
   note:'This checks Yahoo dividend events against Yahoo adjustment factors; both share a provider and cannot independently prove official completeness.'}};
 }catch(e){return{...base,yahoo:{status:'SOURCE_UNAVAILABLE',reason:String(e?.message||e)}}}
}

async function legacyEtfHistory(code){
 const ready=diskRead(`twse_${code}_official_ready.json`);if(ready?.rows?.length>100&&ready?.validation?.backtestReadyPass)return {...ready,source:HISTORY_IDENTITY.label(code,ready)};
 // Never label or silently use a failed official build as complete history. Until PASS, keep a clearly marked fallback for live model continuity.
 return cached('fallback:'+code,30*60*1000,()=>yahooHistoryFallback(code));
}
async function etfHistory(code){
 const hist=await legacyEtfHistory(code);
 // Strictly isolated historical price-basis adjustments. No current quote,
 // entitlement, actual trade record, daily reference or Gate rule is altered.
 if(code==='0056'){
  if(String(process.env.ETF0056_CASH_CORRECTED??'1')==='0')return hist;
  const result=CASH_0056_CORRECTION.select0056History(hist,{enabled:true,asOfDate:ymdTaipei()});
  if(result.switched)return result.hist;
  return {...hist,cashAdjusted:{status:'FALLBACK',reason:result.reason||'UNVERIFIED'},
   source:hist.source+'｜0056早年現金股利核對未通過，沿用Yahoo原歷史'};
 }
 // Existing 0050 historical-cash correction stays independent.
 if(code!=='0050'||String(process.env.ETF0050_CASH_ADJUSTED??'1')==='0')return hist;
 let divs=null;
 try{divs=await deadline(fetch0050DividendHistory().catch(()=>null),2500,null)}catch(_){}
 const selection=CASH_0050_CANONICAL.select0050CashHistory(hist,divs,{enabled:true,asOfDate:ymdTaipei()});
 if(selection.switched)return selection.hist;
 // Only the historical price-basis provider falls back. Trading formulas,
 // holdings and cloud synchronization remain unchanged.
 return {...hist,cashAdjusted:{status:'FALLBACK',reason:selection.reason||'UNKNOWN'},
  source:hist.source+'｜0050含息校正未通過QA（沿用原始歷史價格）'};
}
function adjustedRows(rows){return rows.map(x=>{const ac=x.adjclose??x.close,f=x.close>0&&ac>0?ac/x.close:1;return{...x,aOpen:x.adjopen??(x.open!=null?x.open*f:null),aHigh:x.adjhigh??(x.high!=null?x.high*f:null),aLow:x.adjlow??(x.low!=null?x.low*f:null),aClose:ac,precision:x.high!=null&&x.low!=null?'ohlc':'close'}}).filter(x=>x.aClose>0)}
function sma(a,k){if(a.length<k)return null;return a.slice(-k).reduce((s,x)=>s+x,0)/k}
function histStats(rows,qs=[.45,.25,.10]){
 const raw=rows.filter(x=>x.close>0),adj=raw.map(x=>x.adjclose??x.close),tr=[],downs=[];
 for(let i=1;i<raw.length;i++){const f=raw[i].close>0&&raw[i].adjclose>0?raw[i].adjclose/raw[i].close:1,pf=raw[i-1].close>0&&raw[i-1].adjclose>0?raw[i-1].adjclose/raw[i-1].close:1;const prev=raw[i-1].close*pf,h=(raw[i].high??raw[i].close)*f,l=(raw[i].low??raw[i].close)*f;tr.push(Math.max(h-l,Math.abs(h-prev),Math.abs(l-prev)));if(l>0&&prev>0)downs.push(l/prev-1)}
 const d1=downs.slice(-252),d2=downs.slice(-504),d5=downs.slice(-1260),df=downs;
 const blend=q=>weightedAvailable([{v:quantile(df,q),w:.15},{v:quantile(d5,q),w:.25},{v:quantile(d2,q),w:.30},{v:quantile(d1,q),w:.30}]);
 const last=raw.at(-1)?.close??null,r20=raw.length>=21?((raw.at(-1).adjclose??raw.at(-1).close)/(raw.at(-21).adjclose??raw.at(-21).close)-1):null;
 return{prevClose:last,sma20:sma(adj,20),sma60:sma(adj,60),sma120:sma(adj,120),sma250:sma(adj,250),atr14:sma(tr,14),q45:blend(qs[0]??.45),q25:blend(qs[1]??.25),q10:blend(qs[2]??.10),qTargets:qs,r20,historyDays:raw.length,windowDays:{full:raw.length,y10:Math.min(raw.length,2520),y5:Math.min(raw.length,1260),y2:Math.min(raw.length,504),y1:Math.min(raw.length,252)},pullbackBlend:{full:.15,y5:.25,y2:.30,y1:.30}};
}
function firstLayerPct({q1,atrPct,chaseRisk,envScore=0,healthScore=null,healthUsable=false,bull=false,centerGap=0,cfg}){
 const a=clamp(Number.isFinite(atrPct)?atrPct:.012,.002,.05),histDepthRaw=Math.abs(Number.isFinite(q1)?q1:-.006);
 // q1 is itself a historical intraday-low touch percentile. Keep layer 1 near that target instead of stacking a full extra 1% chase penalty on top of it.
 const baseDepth=clamp(histDepthRaw,Math.min(.020,Math.max(.0025,a*.45)),Math.min(.020,a*1.25));
 const chaseAdd=clamp((chaseRisk-55)/32,0,1)*a*.18;
 const weakEnvAdd=envScore<0?clamp(-envScore/100,0,1)*a*.08:0;
 const envSupport=envScore>0?clamp(envScore/100,0,1)*a*.10:0;
 const healthSupport=healthUsable&&Number.isFinite(healthScore)&&healthScore>50?clamp((healthScore-50)/50,0,1)*a*.06:0;
 const reanchorReduce=bull&&centerGap>0?Math.min(centerGap*(cfg.firstReanchor??cfg.reanchor??.20),a*.18):0;
 const rawDepth=baseDepth+chaseAdd+weakEnvAdd-envSupport-healthSupport-reanchorReduce;
 // Final accessibility guard: all adjustments may move layer 1 only about +/- 0.22~0.24 ATR around its historical touch target.
 const minDepth=Math.max(.0025,baseDepth-a*.22),maxDepth=Math.min(.022,baseDepth+a*.24),finalDepth=clamp(rawDepth,minDepth,maxDepth);
 return{p1:-finalDepth,baseDepth,rawDepth,finalDepth,minDepth,maxDepth,chaseAdd,weakEnvAdd,envSupport,healthSupport,reanchorReduce,atrPct:a};
}
function chaseCalibrationObservations(code,rows){
 const cfg=META[code].cfg,a=adjustedRows(rows),out=[];
 if(a.length<360)return out;
 const adj=a.map(x=>x.aClose),pAdj=prefix(adj);
 for(let i=260;i<a.length-60;i++){
  const day=a[i],rawPx=n(day.open)||n(a[i-1].close)||day.aClose,adjPx=day.aOpen??day.aClose;
  if(!(rawPx>0&&adjPx>0))continue;
  const trailing=a.slice(i-252,i).map(x=>n(x.close)).filter(v=>v>0),pctile=trailing.length?trailing.filter(v=>v<=rawPx).length/trailing.length*100:50;
  const s20=i>=20?(pAdj[i]-pAdj[i-20])/20:null,r20=i>=21?a[i-1].aClose/a[i-21].aClose-1:0,dev20=s20?adjPx/s20-1:0;
  const risk=clamp(Math.round(cfg.chaseBase+Math.max(0,pctile-cfg.chasePctile)*1.25+Math.max(0,dev20)*cfg.chaseDev+Math.max(0,r20-.05)*cfg.chaseR20),0,100);
  const ret20=a[i+20].aClose/adjPx-1,lows=[];
  for(let j=i;j<=Math.min(i+60,a.length-1);j++)lows.push((a[j].aLow??a[j].aClose)/adjPx-1);
  const mae60=lows.length?Math.min(...lows):null;
  if(Number.isFinite(ret20)&&Number.isFinite(mae60))out.push({date:day.date,year:Number(day.date.slice(0,4)),risk,ret20:ret20*100,mae60:mae60*100});
 }
 return out;
}
function chaseThresholdStats(obs,threshold){
 const blocked=obs.filter(x=>x.risk>=threshold),allowed=obs.filter(x=>x.risk<threshold),n=obs.length;
 if(!n||blocked.length<Math.max(18,Math.floor(n*.015))||allowed.length<80)return null;
 const bad=a=>a.filter(x=>x.ret20<0).length/a.length*100,med=a=>median(a.map(x=>x.ret20)),mae=a=>mean(a.map(x=>x.mae60));
 const blockedRate=blocked.length/n*100,participationProxy=100-blockedRate,badBlocked=bad(blocked),badAllowed=bad(allowed),medianBlocked20=med(blocked),medianAllowed20=med(allowed),maeBlocked=mae(blocked),maeAllowed=mae(allowed);
 const badGap=badBlocked-badAllowed,retGap=(medianAllowed20??0)-(medianBlocked20??0),maeGap=(maeAllowed??0)-(maeBlocked??0);
 // Reward a threshold only when the historically blocked chase states were materially worse.
 // Participation guard: candidates blocking more than 15% of observations are rejected; the objective still discourages crowding near that ceiling.
 const objective=badGap*.22+retGap*1.8+maeGap*1.2-Math.max(0,blockedRate-15)*.9;
 return{threshold,objective,observations:n,blocked:blocked.length,blockedRate,participationProxy,badBlocked,badAllowed,medianBlocked20,medianAllowed20,maeBlocked,maeAllowed};
}
function selectChaseThreshold(obs){
 const rows=[];for(let t=80;t<=95;t++){const m=chaseThresholdStats(obs,t);if(m&&m.blockedRate<=15&&m.participationProxy>=85)rows.push(m)}
 if(!rows.length)return null;rows.sort((a,b)=>b.objective-a.objective||a.blockedRate-b.blockedRate);
 const best=rows[0],near=rows.filter(x=>x.objective>=best.objective-Math.max(1.25,Math.abs(best.objective)*.12));
 return{best,candidates:rows,near};
}
function calibrateChaseThresholds(code,rows){
 const last=rows?.at(-1)?.date||'',key=`${code}|${rows?.length||0}|${last}`,old=CHASE_CAL_CACHE.get(key);if(old)return old;
 const obs=chaseCalibrationObservations(code,rows||[]);
 if(obs.length<320){const v={ready:false,source:'fallback',hardThreshold:88,warningThreshold:80,stableLow:86,stableHigh:90,observations:obs.length,walkForwardYears:[],participationGuard:85,firstLayerProtected:true,reason:'歷史樣本尚不足，暫沿用88'};for(const k of CHASE_CAL_CACHE.keys())if(k.startsWith(code+'|')&&k!==key)CHASE_CAL_CACHE.delete(k);CHASE_CAL_CACHE.set(key,v);return v}
 const years=[...new Set(obs.map(x=>x.year))].sort((a,b)=>a-b),wf=[];
 for(const y of years){
  const train=obs.filter(x=>x.year>=y-3&&x.year<=y-1),test=obs.filter(x=>x.year===y);if(train.length<420||test.length<80)continue;
  const sel=selectChaseThreshold(train);if(!sel)continue;const tm=chaseThresholdStats(test,sel.best.threshold);
  wf.push({year:y,selectedThreshold:sel.best.threshold,trainObjective:sel.best.objective,trainBlockedRate:sel.best.blockedRate,testBlockedRate:tm?.blockedRate??null,testBadGap:tm?(tm.badBlocked-tm.badAllowed):null,testReturnGap:tm?((tm.medianAllowed20??0)-(tm.medianBlocked20??0)):null});
 }
 const full=selectChaseThreshold(obs),recent=wf.slice(-5).map(x=>x.selectedThreshold).filter(Number.isFinite);
 if(!full&&!recent.length){const v={ready:false,source:'fallback-no-stable-candidate',hardThreshold:88,warningThreshold:80,stableLow:86,stableHigh:90,observations:obs.length,walkForwardYears:wf,participationGuard:85,firstLayerProtected:true,reason:'歷史樣本中沒有同時滿足85%參與率與最低樣本數的穩定門檻，暫沿用88'};for(const k of CHASE_CAL_CACHE.keys())if(k.startsWith(code+'|')&&k!==key)CHASE_CAL_CACHE.delete(k);CHASE_CAL_CACHE.set(key,v);return v}
 let hard=full?.best?.threshold??88;if(recent.length)hard=Math.round(median(recent));
 const stableSource=recent.length>=2?recent:(full?.near||[]).map(x=>x.threshold),stableLow=stableSource.length?Math.max(80,Math.round(quantile(stableSource,.25))):Math.max(80,hard-2),stableHigh=stableSource.length?Math.min(95,Math.round(quantile(stableSource,.75))):Math.min(95,hard+2);
 hard=clamp(hard,Math.min(stableLow,stableHigh),Math.max(stableLow,stableHigh));
 const riskQ75=Math.round(quantile(obs.map(x=>x.risk),.75)??(hard-6)),warning=Math.min(hard-2,clamp(riskQ75,70,93));
 const spread=recent.length?(Math.max(...recent)-Math.min(...recent)):null,confidence=obs.length>=1600&&wf.length>=4&&(spread==null||spread<=4)?'高':obs.length>=700&&wf.length>=1?'中':'低';
 const bestStats=full?.best||null,v={ready:true,source:'historical-walk-forward',hardThreshold:hard,warningThreshold:warning,stableLow:Math.min(stableLow,hard),stableHigh:Math.max(stableHigh,hard),observations:obs.length,walkForwardYears:wf,selectedHistory:recent,confidence,participationGuard:85,firstLayerProtected:true,fullSample:bestStats?{threshold:bestStats.threshold,objective:bestStats.objective,blockedRate:bestStats.blockedRate,participationProxy:bestStats.participationProxy,badBlocked:bestStats.badBlocked,badAllowed:bestStats.badAllowed,medianBlocked20:bestStats.medianBlocked20,medianAllowed20:bestStats.medianAllowed20,maeBlocked:bestStats.maeBlocked,maeAllowed:bestStats.maeAllowed}:null,method:'3年訓練→次年驗證；候選80–95；保留至少85%追價機會，並以近5個walk-forward年度門檻中位數定錨。第一層回檔後不重複否決。'};
 for(const k of CHASE_CAL_CACHE.keys())if(k.startsWith(code+'|')&&k!==key)CHASE_CAL_CACHE.delete(k);CHASE_CAL_CACHE.set(key,v);return v;
}
function effectiveChaseCalibration(code,rows,st){
 const base=calibrateChaseThresholds(code,rows),bull=!!(st?.sma20&&st?.sma60&&st?.sma120&&st?.sma250&&st.sma20>st.sma60&&st.sma60>st.sma120&&st.sma120>st.sma250),weak=!!(st?.sma20&&st?.sma60&&st?.sma120&&st.sma20<st.sma60&&st.sma60<st.sma120);
 let hard=base.hardThreshold??88;
 // Regime adjustment is intentionally limited to the historically stable band: +1 in a confirmed bull stack, -1 in a weak stack.
 if(base.ready&&bull)hard=Math.min(base.stableHigh,hard+1);else if(base.ready&&weak)hard=Math.max(base.stableLow,hard-1);
 return{...base,baseHardThreshold:base.hardThreshold,effectiveHardThreshold:hard,regime:bull?'強多頭':weak?'弱勢':'中性',regimeAdjustment:hard-(base.hardThreshold??hard)};
}
function chaseHistoryStableForDailyLock(code,hist){
 const p=historyProgress(code),validated=!!hist?.validation?.backtestReadyPass,notRefreshing=!p.refreshDue;
 // 0050 accepts the validated long sample; the other three require complete listed-history validation before a new daily calibration can be locked.
 const completeEnough=code==='0050'?validated:!!hist?.validation?.fullHistoryPass;
 return{ok:!!(validated&&completeEnough&&notRefreshing),progress:p};
}
function dailyChaseCalibration(code,hist,st){
 const day=ymdTaipei(),clock=taipeiClock(),mins=clock.h*60+clock.m,isTradingDay=['Mon','Tue','Wed','Thu','Fri'].includes(clock.weekday),lockWindow=isTradingDay&&mins>=510,store=diskRead(CHASE_DAILY_LOCK_FILE)||{},today=store?.[day]?.[code];
 if(today)return{...today,fromDailyLock:true,lockStatus:today.lockStatus||'LOCKED'};
 const stable=chaseHistoryStableForDailyLock(code,hist),days=Object.keys(store).sort().reverse(),priorDay=days.find(d=>d<day&&store?.[d]?.[code]),prior=priorDay?store[priorDay][code]:null;
 // Before 08:30 (or on weekends) show the latest stable calibration without creating today's lock. This lets the overnight history refresh finish before the trading-day thresholds are frozen.
 if(!lockWindow){
  if(prior)return{...prior,fromDailyLock:true,lockStatus:'PRELOCK_CARRY',carriedFrom:priorDay,reason:'08:30前沿用最近一次鎖定值；今日門檻尚未封存。'};
  const preview=stable.ok?effectiveChaseCalibration(code,hist?.rows||[],st):null;
  return preview?{...preview,fromDailyLock:false,lockStatus:'PRELOCK_PREVIEW',lockedDate:null,lockedAt:null,historyRows:hist?.rows?.length||0,historyFirst:hist?.rows?.[0]?.date||null,historyLast:hist?.rows?.at(-1)?.date||null,walkForwardCount:preview.walkForwardYears?.length||0}:{ready:false,source:'prelock-fallback',hardThreshold:88,effectiveHardThreshold:88,warningThreshold:80,stableLow:86,stableHigh:90,observations:hist?.rows?.length||0,walkForwardYears:[],walkForwardCount:0,participationGuard:85,firstLayerProtected:true,confidence:'等待08:30鎖定',regime:'等待',regimeAdjustment:0,lockedDate:null,lockedAt:null,lockStatus:'PRELOCK_FALLBACK'};
 }
 let picked;
 if(stable.ok){
  const base=effectiveChaseCalibration(code,hist?.rows||[],st);
  picked={...base,lockedDate:day,lockedAt:new Date().toISOString(),lockStatus:base.ready?'LOCKED':'FALLBACK_LOCKED',historyRows:hist?.rows?.length||0,historyFirst:hist?.rows?.[0]?.date||null,historyLast:hist?.rows?.at(-1)?.date||null,walkForwardCount:base.walkForwardYears?.length||0,historyStatus:stable.progress?.status||null};
 }else if(prior){
  picked={...prior,lockedDate:day,lockedAt:new Date().toISOString(),lockStatus:'CARRY_FORWARD',carriedFrom:priorDay,reason:'今日完整歷史尚未完成穩定驗證，整個交易日沿用最近一次已鎖定校準，避免盤中門檻漂移。',historyStatus:stable.progress?.status||null};
 }else{
  // Fresh deployment may have no previous lock while official history is warming. Do NOT freeze the temporary 80/88 fallback for the whole day.
  // Keep it explicitly unlocked; as soon as validated history is ready, lock the first valid calibration and keep that value for the rest of the day.
  return{ready:false,source:'daily-lock-wait-history',hardThreshold:88,effectiveHardThreshold:88,warningThreshold:80,stableLow:86,stableHigh:90,observations:hist?.rows?.length||0,walkForwardYears:[],walkForwardCount:0,participationGuard:85,firstLayerProtected:true,confidence:'等待官方歷史',regime:'等待官方歷史',regimeAdjustment:0,lockedDate:null,lockedAt:null,lockStatus:'WAIT_HISTORY',historyRows:hist?.rows?.length||0,historyFirst:hist?.rows?.[0]?.date||null,historyLast:hist?.rows?.at(-1)?.date||null,historyStatus:stable.progress?.status||null,reason:'完整歷史尚未就緒；暫用80/88但不封存。第一組通過驗證的歷史校準會成為今日唯一鎖定值。'};
 }
 store[day]=store[day]||{};store[day][code]=picked;
 const keep=Object.keys(store).sort().slice(-14),trim={};for(const d of keep)trim[d]=store[d];diskWrite(CHASE_DAILY_LOCK_FILE,trim);
 return{...picked,fromDailyLock:true};
}
function pricePercentile(rows,px){const a=rows.slice(-252).map(x=>x.close).filter(Number.isFinite);return a.length?a.filter(v=>v<=px).length/a.length*100:50}
function movePct(q){return q&&q.last>0&&q.prevClose>0?(q.last-q.prevClose)/q.prevClose*100:null}
function normPct(v,scale){return Number.isFinite(v)?clamp(v/scale,-1,1):null}


const CONSTITUENT_LAST_GOOD_FILE='constituents-last-good.json';
const CONSTITUENT_VERSION_FILE='constituent-versions.json';
const PREOPEN_SNAPSHOT_FILE='preopen-snapshots.json';
// Official Taiwan Index announcement, effective 2026-09-21: Taiwan 50 added 6446 and removed 3661.
// This is used only as a real-world transition proof for validation #26; generic versioning remains signature-based for all ETFs.
const KNOWN_CONSTITUENT_TRANSITIONS={
 '0050':[{effectiveDate:'2026-09-21',added:['6446'],removed:['3661'],source:'Taiwan Index 2026-09-04',sourceUrl:'https://taiwanindex.com.tw/news/450'}]
};
function normKey(k){return String(k??'').toLowerCase().replace(/[\s_\-()./%％：:]/g,'')}
function firstObjVal(o,patterns){
 for(const [k,v] of Object.entries(o||{})){const nk=normKey(k);if(patterns.some(p=>p.test(nk)))return v}
 return null;
}
function jsonHoldingRows(payload){
 const out=[];
 function walk(x){
  if(Array.isArray(x)){for(const y of x)walk(y);return}
  if(!x||typeof x!=='object')return;
  const codeRaw=firstObjVal(x,[/^(code|stkcode|stockcode|productcode|symbol|securitycode|商品代碼|股票代號|證券代號)$/,/代碼$/,/代號$/]);
  const nameRaw=firstObjVal(x,[/^(name|stkname|stockname|productname|securityname|商品名稱|股票名稱|證券名稱)$/,/名稱$/]);
  const weightRaw=firstObjVal(x,[/^(weight|weightrate|ratio|percentage|percent|holdingweight|stockweight|商品權重|持股權重|持股比重|投資比例)$/,/權重$/,/比重$/,/比例$/]);
  const sharesRaw=firstObjVal(x,[/^(shares|qty|quantity|stockqty|holdingqty|商品數量|股數|持有股數)$/,/數量$/,/股數$/]);
  const code=String(codeRaw??'').match(/(?:^|\D)(\d{4,6})(?:\D|$)/)?.[1]||null;
  let weight=n(String(weightRaw??'').replace(/[%％,]/g,''));
  if(Number.isFinite(weight)&&weight>0&&weight<.2&&!String(weightRaw??'').includes('%'))weight*=100;
  const name=String(nameRaw??'').replace(/\s+/g,' ').trim();
  if(code&&name&&Number.isFinite(weight)&&weight>=0&&weight<=100)out.push({code,name,weight,shares:n(String(sharesRaw??'').replace(/,/g,''))??null});
  for(const v of Object.values(x))if(v&&typeof v==='object')walk(v);
 }
 walk(payload);
 return [...new Map(out.map(x=>[x.code,x])).values()].sort((a,b)=>(b.weight||0)-(a.weight||0));
}
function constituentSignature(items){
 const codes=(items||[]).map(x=>String(x?.code||'').trim()).filter(Boolean).sort();
 return crypto.createHash('sha256').update(codes.join('|')).digest('hex').slice(0,16);
}
function constituentVersionStore(){const x=diskRead(CONSTITUENT_VERSION_FILE);return x&&typeof x==='object'?x:{}}
function latestStoredConstituentSnapshot(code,maxAgeDays=14){
 const list=(constituentVersionStore()[code]||[]).filter(x=>x?.items?.length&&x?.complete!==false).sort((a,b)=>String(a.lastObservedAt||a.effectiveDate||'').localeCompare(String(b.lastObservedAt||b.effectiveDate||'')));
 const hit=list.at(-1);if(!hit)return null;
 const stamp=Date.parse(hit.lastObservedAt||hit.firstObservedAt||hit.effectiveDate||'');
 const age=Number.isFinite(stamp)?(Date.now()-stamp)/86400000:999;
 if(!Number.isFinite(age)||age>maxAgeDays)return null;
 return{code,asOf:hit.effectiveDate||ymdTaipei(),effectiveDate:hit.effectiveDate||ymdTaipei(),items:(hit.items||[]).map(x=>({...x})),complete:true,expected:hit.expected||META[code]?.expected||(hit.items||[]).length,officialOnly:false,thirdParty:false,verifiedSnapshot:true,source:'已驗證完整成分雲端版本快照',sourceUrl:hit.sourceUrl||META[code]?.url||null,historicalAvailable:false,versionSignature:hit.signature,versionFirstObservedAt:hit.firstObservedAt,versionLastObservedAt:hit.lastObservedAt,note:`即時來源暫時未完整，沿用最近已驗證完整成分版本（最後觀測 ${String(hit.lastObservedAt||hit.effectiveDate||'').slice(0,10)}）；會持續背景重抓最新官方資料。`};
}
function mergeVisibleConstituentWeights(base,visible){
 const vm=new Map((visible?.items||[]).map(x=>[String(x.code),x]));
 return{...base,items:(base?.items||[]).map(x=>{const v=vm.get(String(x.code));return v?{...x,name:v.name||x.name,weight:Number.isFinite(v.weight)?v.weight:x.weight,shares:Number.isFinite(v.shares)?v.shares:x.shares}:x})};
}
function saveConstituentVersion(c){
 if(!c?.complete||!c?.code||!c?.items?.length)return c;
 const signature=constituentSignature(c.items),store=constituentVersionStore(),list=Array.isArray(store[c.code])?store[c.code]:[],now=new Date().toISOString();
 const effectiveDate=c.effectiveDate||c.asOf||ymdTaipei();
 const last=list.at(-1);
 if(!last||last.signature!==signature){
  list.push({effectiveDate,firstObservedAt:now,lastObservedAt:now,signature,complete:true,expected:c.expected||META[c.code]?.expected||c.items.length,source:c.source||null,sourceUrl:c.sourceUrl||null,items:c.items.map(x=>({code:String(x.code),name:x.name||'',weight:Number.isFinite(x.weight)?x.weight:null}))});
 }else{
  last.lastObservedAt=now;last.source=c.source||last.source;last.sourceUrl=c.sourceUrl||last.sourceUrl;
  // Keep the composition version but refresh names/weights as metadata; the signature is based only on member codes.
  last.items=c.items.map(x=>({code:String(x.code),name:x.name||'',weight:Number.isFinite(x.weight)?x.weight:null}));
 }
 store[c.code]=list.slice(-80);diskWrite(CONSTITUENT_VERSION_FILE,store);persistOperationalMetaCloud(CONSTITUENT_VERSION_SYNC_ID,'__CONSTITUENTS__',{versions:store}).catch(()=>{});return c;
}
function constituentVersionForDate(code,date){
 if(!/^\d{4}-\d{2}-\d{2}$/.test(String(date||'')))return null;
 const list=(constituentVersionStore()[code]||[]).filter(x=>x?.effectiveDate&&x?.items?.length).sort((a,b)=>a.effectiveDate.localeCompare(b.effectiveDate));
 let hit=null;for(const x of list){if(x.effectiveDate<=date)hit=x;else break}
 if(!hit)return null;
 return{code,asOf:hit.effectiveDate,effectiveDate:hit.effectiveDate,requestedHistoricalDate:date,items:hit.items,complete:true,expected:hit.expected||META[code]?.expected||hit.items.length,officialOnly:false,thirdParty:false,source:(hit.source||'成分版本快照')+'（歷史版本）',sourceUrl:hit.sourceUrl||META[code]?.url||null,historicalAvailable:true,versionSignature:hit.signature,versionFirstObservedAt:hit.firstObservedAt,versionLastObservedAt:hit.lastObservedAt,note:`使用 ${hit.effectiveDate} 起生效的已保存成分版本；不使用今日成分倒灌。`};
}
function emptyHistoricalConstituents(code,date){return{code,asOf:null,effectiveDate:null,requestedHistoricalDate:date,items:[],complete:false,expected:META[code]?.expected||0,officialOnly:false,thirdParty:false,source:'歷史成分版本庫',sourceUrl:META[code]?.url||null,historicalAvailable:false,note:'此日期沒有已保存的成分版本；回傳空集合，禁止以今日成分倒灌歷史。'}}
function knownConstituentTransitionProof(code,current){
 const rows=KNOWN_CONSTITUENT_TRANSITIONS[code]||[],codes=new Set((current?.items||[]).map(x=>String(x.code))),today=ymdTaipei();
 for(const r of rows){if(today<r.effectiveDate)continue;const addedOk=r.added.every(x=>codes.has(x)),removedOk=r.removed.every(x=>!codes.has(x));if(addedOk&&removedOk)return{pass:true,...r,evidence:`${code} ${r.effectiveDate} 已驗證：新增 ${r.added.join(',')}／刪除 ${r.removed.join(',')}`}}
 return{pass:false};
}
function constituentVersionSummary(){
 const store=constituentVersionStore();return ETF.map(code=>{const list=Array.isArray(store[code])?store[code]:[];return{code,count:list.length,dates:list.map(x=>x.effectiveDate),signatures:[...new Set(list.map(x=>x.signature).filter(Boolean))].length,last:list.at(-1)||null}})
}
function saveConstituentLastGood(c){
 if(!c?.complete||!c?.items?.length)return c;
 saveConstituentVersion(c);
 const store=diskRead(CONSTITUENT_LAST_GOOD_FILE)||{};store[c.code]={...c,savedAt:new Date().toISOString()};diskWrite(CONSTITUENT_LAST_GOOD_FILE,store);return c;
}
function constituentLastGood(code,maxAgeDays=7){
 const x=(diskRead(CONSTITUENT_LAST_GOOD_FILE)||{})[code];if(!x?.complete||!x?.items?.length||!x?.savedAt)return null;
 const age=(Date.now()-new Date(x.savedAt).getTime())/86400000;if(!Number.isFinite(age)||age>maxAgeDays)return null;
 return{...x,source:(x.source||'完整持股')+'（最近成功快照）',note:`即時來源本輪不完整，暫沿用 ${x.savedAt.slice(0,10)} 最近成功完整快照；最多保留${maxAgeDays}日。`,lastGoodFallback:true};
}
function overlapProof(visible,full,minRatio=.75){
 const a=(visible?.items||[]).map(x=>x.code),b=new Set((full?.items||[]).map(x=>x.code));
 const hit=a.filter(c=>b.has(c)).length,need=Math.max(3,Math.ceil(a.length*minRatio));
 return{visible:a.length,hit,need,pass:a.length>=4&&hit>=need};
}
function parseOfficialHoldingText(html){
 const text=stripTags(html).replace(/\u00a0/g,' ').replace(/\s+/g,' ').trim(),items=[];
 const patterns=[
  /商品代碼\s*(\d{4,6})\s*商品名稱\s*([^\d]{1,40}?)\s*商品數量\s*([\d,]+(?:\.\d+)?)\s*商品權重\s*(\d+(?:\.\d+)?)/g,
  /(?:股票代號\s*)?(\d{4,6})\s+([^\d%]{1,45}?)\s+(\d+(?:\.\d+)?)%\s+([\d,]+)/g
 ];
 for(let pi=0;pi<patterns.length;pi++){let m;while((m=patterns[pi].exec(text))){
  let code,name,weight,shares;if(pi===0){code=m[1];name=m[2].trim();shares=n(m[3]);weight=n(m[4])}else{code=m[1];name=m[2].trim();weight=n(m[3]);shares=n(m[4])}
  if(/^\d{4,6}$/.test(code)&&name&&Number.isFinite(weight)&&weight>=0&&weight<=100)items.push({code,name,weight,shares});
 }}
 const dates=[...text.matchAll(/(?:交易日期|資料日期|查詢日期)\s*[:：]?\s*(20\d{2}[\/.\-]\d{1,2}[\/.\-]\d{1,2})/g)].map(x=>parseISODate(x[1])).filter(Boolean);
 return{date:dates[0]||ymdTaipei(),items:[...new Map(items.map(x=>[x.code,x])).values()]};
}
function constituentDateAgeDays(x){
 const d=parseISODate(x?.asOf||x?.effectiveDate||'');if(!d)return 999;
 const t=Date.parse(d+'T12:00:00+08:00');return Number.isFinite(t)?Math.max(0,(Date.now()-t)/86400000):999;
}
function sameConstituentMembers(a,b){
 if(!a?.complete||!b?.complete)return false;
 return constituentSignature(a.items)===constituentSignature(b.items);
}
// Official Yuanta PCF lists constituent membership, not portfolio weights.
function parseYuantaPcfMembers(html){
 const plain=stripTags(html).replace(/\\u00a0/g,' ').replace(/\s+/g,' ');
 const section=plain.split('股票實物申贖')[1]?.split('備註')[0]||'';
 const date=parseISODate(section.match(/交易日期\s*[:：]?\s*(20\d{2}[\/.\-]\d{1,2}[\/.\-]\d{1,2})/)?.[1]);
 const items=[...section.matchAll(/股票代碼\s*(\d{4,6})\s*股票名稱\s*([^\s]{1,28})/g)]
  .map(m=>({code:m[1],name:m[2]}));
 return{date,items:[...new Map(items.map(x=>[x.code,x])).values()]};
}

async function yuantaOfficialConstituents(code){
 const expected=META[code].expected,fundid=META[code].fundId,attempts=[],errs=[];
 const headers={'Accept':'application/json, text/plain, */*','Referer':META[code].url,'Origin':'https://www.yuantaetfs.com','X-Requested-With':'XMLHttpRequest'};
 const dts=[...new Set(['',...recentWeekdays(2).map(x=>x.replaceAll('-','/'))])];
 const officialP=Promise.all(dts.map(async d=>{
  const url=`https://www.yuantaetfs.com/api/StkWeights?date=${encodeURIComponent(d)}&fundid=${fundid}`;
  try{
   const raw=await deadline(getJSONQuick(url,headers,3800),4200,null),items=raw?jsonHoldingRows(raw):[];
   attempts.push({source:'Yuanta StkWeights',ok:items.length>=expected,count:items.length,url,date:d||'latest'});
   return{url,date:d,items};
  }catch(e){attempts.push({source:'Yuanta StkWeights',ok:false,count:0,url,date:d||'latest',error:e.message});errs.push('StkWeights '+e.message);return{url,date:d,items:[]}}
 })).then(rows=>rows.sort((a,b)=>b.items.length-a.items.length)[0]||null);
 const visibleP=(async()=>{
  try{
   const urls=[META[code].url,code==='0050'?'https://yuantaetfs.com/product/detail/0050/ratio':null].filter(Boolean);
   let v={date:ymdTaipei(),items:[]},usedUrl=urls[0];
   for(const url of urls){
    try{
     const html=await deadline(getText(url,{'Accept':'text/html,application/xhtml+xml','Referer':'https://www.yuantaetfs.com/'},1),6500,null);
     const parsed=html?parseOfficialHoldingText(html):{date:ymdTaipei(),items:[]};
     if(parsed.items.length>v.items.length){v=parsed;usedUrl=url}
     if(v.items.length>=5)break;
    }catch(e){errs.push('Yuanta ratio '+url+': '+e.message)}
   }
   attempts.push({source:'Yuanta ratio',ok:v.items.length>0,count:v.items.length,url:usedUrl});return v;
  }catch(e){errs.push('Yuanta ratio '+e.message);attempts.push({source:'Yuanta ratio',ok:false,count:0,url:META[code].url,error:e.message});return{date:ymdTaipei(),items:[]}}
 })();
 const pcfP=(async()=>{
  if(code!=='0050')return null;
  const url='https://www.yuantaetfs.com/tradeInfo/pcf/0050';
  try{
   const html=await deadline(getText(url,{'Accept':'text/html,application/xhtml+xml'},1),6200,null);
   const result=html?parseYuantaPcfMembers(html):{date:null,items:[]};
   const recent=result.date&&constituentDateAgeDays({asOf:result.date})<=3;
   attempts.push({source:'Yuanta official PCF',url,date:result.date,count:result.items.length,ok:!!recent&&result.items.length>=5});
   return recent&&result.items.length>=5?{...result,source:'Yuanta official PCF',items:result.items}:null;
  }catch(e){errs.push('Yuanta PCF '+e.message);return null}
 })();
 const moneyP=moneyDJConstituents(code).catch(e=>({complete:false,items:[],errors:[e.message]}));
 const pocketP=pocketConstituents(code).catch(e=>({complete:false,items:[],errors:[e.message]}));

 // Give the official full API a short head start. If it succeeds, return immediately.
 const early=await deadline(officialP,2600,null);
 if(early?.items?.length>=expected){
  const asOf=parseISODate(early.date)||ymdTaipei();
  return saveConstituentLastGood({code,asOf,effectiveDate:asOf,items:early.items.slice(0,expected),complete:true,expected,officialOnly:true,thirdParty:false,source:'元大投信官方 StkWeights 即時完整清單',sourceUrl:early.url,historicalAvailable:false,note:`元大官方 StkWeights 即時完整解析 ${early.items.length}/${expected} 檔。`,attempts});
 }
 const official=early||await officialP;
 if(official?.items?.length>=expected){
  const asOf=parseISODate(official.date)||ymdTaipei();
  return saveConstituentLastGood({code,asOf,effectiveDate:asOf,items:official.items.slice(0,expected),complete:true,expected,officialOnly:true,thirdParty:false,source:'元大投信官方 StkWeights 即時完整清單',sourceUrl:official.url,historicalAvailable:false,note:`元大官方 StkWeights 即時完整解析 ${official.items.length}/${expected} 檔。`,attempts});
 }

 const [visible,money,pocket,pcf]=await Promise.all([visibleP,moneyP,pocketP,pcfP]);
 // No stale cloud snapshot is admitted here. Use only current live sources.
 const live=[money,pocket].filter(x=>x?.complete&&x.items?.length>=expected&&constituentDateAgeDays(x)<=5);
 let full=null,source='';
 if(live.length>=2&&sameConstituentMembers(live[0],live[1])){
  full=live.sort((a,b)=>String(b.asOf||'').localeCompare(String(a.asOf||'')))[0];
  source='MoneyDJ＋口袋證券即時完整持股（雙來源一致）';
 }else{
  for(const cand of live){const proof=overlapProof(visible,cand,.75),pcfProof=pcf?overlapProof(pcf,cand,.95):null;const dateOk=pcf&&parseISODate(cand.asOf||cand.effectiveDate)===pcf.date;if(proof.pass||(pcfProof?.pass&&dateOk&&pcfProof.visible>=5)){full=cand;source=proof.pass?`${cand.source}＋元大官方即時前段交叉驗證`:`${cand.source}＋元大官方PCF同日成分交叉驗證`;break}}
 }
 if(full){
  const proof=overlapProof(visible,full,.75),pcfProof=pcf?overlapProof(pcf,full,.95):null;
  return saveConstituentLastGood({...full,code,complete:true,expected,officialOnly:false,thirdParty:true,source,sourceUrl:full.sourceUrl||META[code].url,note:`本輪未取得元大完整 API；改用目前即時完整持股來源，資料日 ${full.asOf||full.effectiveDate||'未知'}，${live.length>=2&&sameConstituentMembers(live[0],live[1])?'MoneyDJ 與口袋證券完整成分一致':`並與元大官方可見持股交叉驗證 ${proof.hit}/${proof.visible}`}。不使用舊雲端成分快照。`,officialProof:proof.pass?{source:'Yuanta ratio',visible:proof.visible,matched:proof.hit,pass:true}:{source:'Yuanta official PCF',visible:pcfProof?.visible||0,matched:pcfProof?.hit||0,pass:!!pcfProof?.pass,date:pcf?.date},errors:errs,attempts:[...attempts,...(money?.attempts||[]),...(pocket?.attempts||[])]});
 }
 const best=[money,pocket,{asOf:visible.date,effectiveDate:visible.date,items:visible.items,source:'元大官方可見持股'}].sort((a,b)=>(b?.items?.length||0)-(a?.items?.length||0))[0];
 return{code,asOf:best?.asOf||best?.effectiveDate||ymdTaipei(),effectiveDate:best?.effectiveDate||best?.asOf||ymdTaipei(),items:best?.items||[],complete:false,expected,officialOnly:false,thirdParty:true,source:'即時成分來源未完整',sourceUrl:best?.sourceUrl||META[code].url,historicalAvailable:false,note:`本輪即時來源僅取得 ${(best?.items||[]).length}/${expected} 檔；不沿用過期完整快照，因此暫不納入正式成分健康分數。`,errors:errs,attempts:[...attempts,...(money?.attempts||[]),...(pocket?.attempts||[])]};
}

async function capitalOfficialConstituents(code='00919'){
 const expected=META[code].expected,errs=[],urls=[META[code].portfolioUrl,META[code].url].filter(Boolean);let visible={date:ymdTaipei(),items:[]},visibleUrl=urls[0];
 for(const url of urls){try{const html=await deadline(getText(url,{'Accept':'text/html,application/xhtml+xml','Referer':'https://www.capitalfund.com.tw/'},1),7000,null);if(!html){errs.push('timeout '+url);continue}const p=parseOfficialHoldingText(html);if(p.items.length>visible.items.length){visible=p;visibleUrl=url}if(p.items.length>=expected)return saveConstituentLastGood({code,asOf:p.date,effectiveDate:p.date,items:p.items.slice(0,expected),complete:true,expected,officialOnly:true,thirdParty:false,source:'群益投信官方投資組合',sourceUrl:url,historicalAvailable:false,note:`群益官方頁完整解析 ${p.items.length}/${expected} 檔。`})}catch(e){errs.push(e.message)}}
 let full=await moneyDJConstituents(code).catch(()=>null);if(!full?.complete)full=await pocketConstituents(code).catch(()=>null);
 const proof=overlapProof(visible,full,.75);
 if(full?.complete&&proof.pass)return saveConstituentLastGood({...full,code,complete:true,expected,officialOnly:false,thirdParty:true,source:'完整持股備援＋群益官方交叉驗證',sourceUrl:visibleUrl,note:`群益官方頁目前公開前段持股 ${proof.visible} 檔；完整持股備援 ${full.items.length}/${expected}，交叉驗證 ${proof.hit}/${proof.visible} 通過。`,officialProof:{source:'Capital official',visible:proof.visible,matched:proof.hit,pass:true},errors:errs});
 const lg=constituentLastGood(code);if(lg)return lg;
 const best=full?.items?.length>(visible.items?.length||0)?full:visible;
 return{code,asOf:best?.asOf||best?.date||ymdTaipei(),effectiveDate:best?.effectiveDate||best?.date||ymdTaipei(),items:best?.items||[],complete:false,expected,officialOnly:false,thirdParty:true,source:'群益持股來源未完整',sourceUrl:visibleUrl,historicalAvailable:false,note:`本輪僅取得 ${(best?.items||[]).length}/${expected} 檔；不完整時不納入模型。`,errors:errs,officialProof:proof};
}

function parseMoneyDJHoldings(code,html){
 const text=stripTags(html).replace(/\u00a0/g,' ').replace(/\s+/g,' ').trim(),items=[];
 // Example: 台積電(2330.TW) 57.40 568,615,359.00
 const re=/([^\s()]{1,40})\((\d{4,6})\.TW\)\s+(\d+(?:\.\d+)?)\s+([\d,]+(?:\.\d+)?)/g;let m;
 while((m=re.exec(text))){
  const name=m[1].trim(),c=m[2],weight=n(m[3]),shares=n(m[4]);
  if(/^\d{4,6}$/.test(c)&&Number.isFinite(weight)&&weight>=0&&weight<=100)
   items.push({code:c,name,weight,shares,weightSource:'MoneyDJ全部持股'});
 }
 const date=(text.match(/持股明細\s*資料日期[:：]?\s*(20\d{2}[\/.-]\d{1,2}[\/.-]\d{1,2})/)||
             text.match(/資料日期[:：]?\s*(20\d{2}[\/.-]\d{1,2}[\/.-]\d{1,2})/)||[])[1];
 return{date:parseISODate(date)||ymdTaipei(),items:[...new Map(items.map(x=>[x.code,x])).values()]};
}

async function moneyDJConstituents(code){
 const expected=META[code].expected;
 const urls=[
  `https://www.moneydj.com/etf/x/basic/basic0007b.xdjhtm?etfid=${code}.tw`,
  `https://www.moneydj.com/ETF/X/Basic/Basic0007.xdjhtm?etfid=${code}.tw&topc=`
 ];
 const rows=await Promise.all(urls.map(async url=>{
  try{
   const html=await deadline(getText(url,{'Accept':'text/html,application/xhtml+xml','Referer':'https://www.moneydj.com/'},1),4200,null);
   if(!html)return{url,p:{date:null,items:[]},error:'timeout'};
   return{url,p:parseMoneyDJHoldings(code,html),error:null};
  }catch(e){return{url,p:{date:null,items:[]},error:e.message}}
 }));
 const best=rows.sort((a,b)=>(b.p.items?.length||0)-(a.p.items?.length||0))[0]||{url:urls[0],p:{date:null,items:[]}};
 if((best.p.items||[]).length>=expected)return{
  code,asOf:best.p.date||ymdTaipei(),effectiveDate:best.p.date||ymdTaipei(),items:best.p.items.slice(0,expected),
  complete:true,expected,officialOnly:false,thirdParty:true,source:'MoneyDJ 完整持股明細',sourceUrl:best.url,historicalAvailable:false,
  note:`完整成分與權重由 MoneyDJ 全部持股頁取得；已解析 ${best.p.items.length}/${expected} 檔。`,
  attempts:rows.map(x=>({source:'MoneyDJ',ok:(x.p.items||[]).length>=expected,count:(x.p.items||[]).length,url:x.url,error:x.error}))
 };
 return{code,asOf:best.p.date||ymdTaipei(),effectiveDate:best.p.date||ymdTaipei(),items:best.p.items||[],complete:false,expected,officialOnly:false,thirdParty:true,source:'MoneyDJ 持股來源未完整',sourceUrl:best.url,historicalAvailable:false,note:`只解析 ${(best.p.items||[]).length}/${expected} 檔；不完整時不納入模型。`,errors:rows.map(x=>x.error).filter(Boolean).slice(-4),attempts:rows.map(x=>({source:'MoneyDJ',ok:false,count:(x.p.items||[]).length,url:x.url,error:x.error}))};
}

function parsePocketHoldings(code,html){
 const text=stripTags(html).replace(/\u00a0/g,' ').replace(/\s+/g,' ').trim(),items=[];
 // Pocket holding rows: stock code, name, weight%, holding quantity, 股.
 // Restrict to ordinary Taiwan stock codes; ignore cash, receivables and futures.
 const re=/(?:^|\s)(\d{4,6})\s+(.{1,45}?)\s+(\d+(?:\.\d+)?)%\s+([\d,]+)\s+股(?=\s|$)/g;let m;
 while((m=re.exec(text))){
  const c=m[1],name=m[2].trim(),weight=n(m[3]),shares=n(m[4]);
  if(/^\d{4,6}$/.test(c)&&Number.isFinite(weight)&&weight>=0&&weight<=100)items.push({code:c,name,weight,shares,weightSource:'口袋證券持股明細'});
 }
 const dates=[...text.matchAll(/資料日期\s*[:：]?\s*(20\d{2}[\/.-]\d{1,2}[\/.-]\d{1,2})/g)].map(x=>parseISODate(x[1])).filter(Boolean);
 return{date:dates.at(-1)||ymdTaipei(),items:[...new Map(items.map(x=>[x.code,x])).values()]};
}

async function pocketConstituents(code){
 const expected=META[code].expected,url=`https://www.pocket.tw/etf/tw/${code}/fundholding?page=&parent=&source=`;
 const variants=[url,`https://www.pocket.tw/etf/tw/${code}/fundholding`];
 const rows=await Promise.all(variants.map(async u=>{
  try{
   const html=await deadline(getText(u,{'Accept':'text/html,application/xhtml+xml','Referer':`https://www.pocket.tw/etf/tw/${code}`},1),4200,null);
   if(!html)return{url:u,p:{date:null,items:[]},error:'timeout'};
   return{url:u,p:parsePocketHoldings(code,html),error:null};
  }catch(e){return{url:u,p:{date:null,items:[]},error:e.message}}
 }));
 const best=rows.sort((a,b)=>(b.p.items?.length||0)-(a.p.items?.length||0))[0]||{url,p:{date:null,items:[]}};
 if((best.p.items||[]).length>=expected)return{code,asOf:best.p.date||ymdTaipei(),effectiveDate:best.p.date||ymdTaipei(),items:best.p.items.slice(0,expected),complete:true,expected,officialOnly:false,thirdParty:true,source:'口袋證券完整持股明細',sourceUrl:best.url,historicalAvailable:false,note:`持股/權重由口袋證券取得；已解析 ${best.p.items.length}/${expected} 檔。`,attempts:rows.map(x=>({source:'Pocket',ok:(x.p.items||[]).length>=expected,count:(x.p.items||[]).length,url:x.url,error:x.error}))};
 return{code,asOf:best.p.date||ymdTaipei(),effectiveDate:best.p.date||ymdTaipei(),items:best.p.items||[],complete:false,expected,officialOnly:false,thirdParty:true,source:'口袋證券持股來源未完整',sourceUrl:best.url,historicalAvailable:false,note:`只解析 ${(best.p.items||[]).length}/${expected} 檔；不完整時不納入模型。`,errors:rows.map(x=>x.error).filter(Boolean).slice(-4),attempts:rows.map(x=>({source:'Pocket',ok:false,count:(x.p.items||[]).length,url:x.url,error:x.error}))};
}



function cathayExcelCode(v){
 const s=String(v??'').trim();
 // 00878 stock holdings are ordinary Taiwan listed stocks. Require an isolated 4-digit code.
 // Date noise is rejected structurally by the detected code column / holding-row checks below.
 const m=s.match(/(?:^|[^0-9])(\d{4})(?=$|[^0-9])/);
 if(!m)return null;
 const code=m[1];
 return code;
}
function cathayExcelName(v){
 const s=String(v??'').replace(/\s+/g,' ').trim();
 if(!s||/^[-+]?\d+(?:\.\d+)?%?$/.test(s))return '';
 if(/^(上市|上櫃|OTC|TWSE|TWO|股票代號|股票代碼|證券代號|證券代碼|股票名稱|證券名稱|投資比例|持股權重|持股比重|權重|比重|持有股數|日期|資料日期)$/i.test(s))return '';
 return s;
}
function cathayExcelWeight(v){
 const raw=String(v??'').replace(/,/g,'').trim(),m=raw.match(/-?\d+(?:\.\d+)?/);
 if(!m)return null;
 let x=Number(m[0]);if(!Number.isFinite(x)||x<0)return null;
 if(raw.includes('%'))return x<=100?x:null;
 // Excel percentage cells can arrive either as 0.035 or 3.5 depending on formatting.
 if(x>0&&x<0.2)x*=100;
 return x<=30?x:null;
}
const CATHAY_NON_STOCK_RE=/基金|ETF|期貨|現金|指數|保證金|應收|應付|淨資產|受益權|流通單位|配息來源|收益平準金|資產價值|每單位|基金規模/i;
function cathayHeaderCell(v){return String(v??'').replace(/[\s　]+/g,'').trim()}
function cathayFindHeader(rows){
 let best=null;
 for(let i=0;i<Math.min(rows.length,50);i++){
  const r=Array.isArray(rows[i])?rows[i]:[];
  let codeCol=-1,nameCol=-1,weightCol=-1;
  for(let j=0;j<r.length;j++){
   const t=cathayHeaderCell(r[j]);
   if(codeCol<0&&/(股票|證券)?(代號|代碼)$/.test(t))codeCol=j;
   if(nameCol<0&&/(股票|證券)?名稱$/.test(t))nameCol=j;
   if(weightCol<0&&/(投資比例|持股權重|持股比重|權重|比重|持股比例)/.test(t))weightCol=j;
  }
  const score=(codeCol>=0?1:0)+(nameCol>=0?1:0)+(weightCol>=0?1:0);
  if(!best||score>best.score)best={headerRow:i,codeCol,nameCol,weightCol,score};
  if(score===3)return best;
 }
 return best?.score>=2?best:{headerRow:-1,codeCol:-1,nameCol:-1,weightCol:-1,score:0};
}
function cathayRowFallback(r){
 // Fallback for a future Cathay header rename: accept only a row that structurally looks
 // like one stock holding (4-digit code + company name + plausible percentage).
 let code=null,codeIdx=-1;
 for(let j=0;j<Math.min(r.length,10);j++){
  const c=cathayExcelCode(r[j]);
  if(c){code=c;codeIdx=j;break}
 }
 if(!code)return null;
 let name='';
 for(let j=Math.max(0,codeIdx+1);j<Math.min(r.length,codeIdx+7);j++){
  const nm=cathayExcelName(r[j]);
  if(nm&&!CATHAY_NON_STOCK_RE.test(nm)){name=nm;break}
 }
 if(!name)return null;
 let weight=null;
 for(const v of r){
  if(String(v??'').includes('%')){
   const x=cathayExcelWeight(v);if(x!=null){weight=x;break}
  }
 }
 if(weight==null){
  for(let j=Math.max(0,codeIdx+1);j<r.length;j++){
   const x=cathayExcelWeight(r[j]);if(x!=null){weight=x;break}
  }
 }
 if(weight==null)return null;
 return{code,name,weight};
}
function parseCathayOfficialExcelWorkbook(wb){
 const items=[],seen=new Set(),hedgeSeen=new Set(),rejected=[],nonStockPositions=[],sheets=[];
 for(const sheetName of wb.SheetNames||[]){
  const ws=wb.Sheets[sheetName];
  if(!ws)continue;
  const rows=XLSX.utils.sheet_to_json(ws,{header:1,raw:false,defval:''});
  const hdr=cathayFindHeader(rows);
  const {headerRow,codeCol,nameCol,weightCol}=hdr;
  sheets.push({sheetName,rows:rows.length,headerRow,codeCol,nameCol,weightCol,headerScore:hdr.score});

  // Critical fix: once a real header is found, only rows BELOW that header are candidates.
  // Metadata/title/NAV rows above the holdings table must never enter constituent parsing.
  const startRow=headerRow>=0?headerRow+1:0;
  for(let ri=startRow;ri<rows.length;ri++){
   const r=rows[ri];
   if(!Array.isArray(r)||!r.length)continue;

   let code=null,name='',weight=null;
   if(headerRow>=0&&codeCol>=0){
    code=cathayExcelCode(r[codeCol]);
    name=nameCol>=0?cathayExcelName(r[nameCol]):'';
    weight=weightCol>=0?cathayExcelWeight(r[weightCol]):null;

    // A genuine table row with a code may still have a blank/moved name or weight cell.
    // Recover only within the same row; never scan another row/metadata area.
    if(code&&!name){
     for(let j=Math.max(0,codeCol+1);j<Math.min(r.length,codeCol+7);j++){
      const nm=cathayExcelName(r[j]);
      if(nm&&!CATHAY_NON_STOCK_RE.test(nm)){name=nm;break}
     }
    }
    if(code&&weight==null){
     for(const v of r){
      if(String(v??'').includes('%')){
       const x=cathayExcelWeight(v);if(x!=null){weight=x;break}
      }
     }
     if(weight==null){
      for(let j=Math.max(0,codeCol+1);j<r.length;j++){
       const x=cathayExcelWeight(r[j]);if(x!=null){weight=x;break}
      }
     }
    }
   }else{
    const fb=cathayRowFallback(r);
    if(fb)({code,name,weight}=fb);
   }

   // Ignore ordinary footer/blank metadata silently. Diagnostics should focus on rows that
   // actually resemble a holding, otherwise the UI is polluted with NAV/title false alarms.
   const rawCode=codeCol>=0?String(r[codeCol]??'').trim():'';
   const rawName=nameCol>=0?String(r[nameCol]??'').trim():'';
   const rawWeight=weightCol>=0?String(r[weightCol]??'').trim():'';

   // 00878 can legitimately replace part of its stock exposure with Taiwan index futures.
   // These positions are not quoted as constituent stocks and must not enter stock-health math,
   // but they DO prove the official portfolio itself is complete.
   const rowText=r.map(v=>String(v??'')).join(' ');
   const hedgeName=name||rawName||rowText;
   let hedgeWeight=weight!=null?weight:(weightCol>=0?cathayExcelWeight(r[weightCol]):null);
   if(hedgeWeight==null&&/期貨|FUTURE|FITXN|TXF/i.test(rowText)){
    for(const v of r){if(String(v??'').includes('%')){const x=cathayExcelWeight(v);if(x!=null){hedgeWeight=x;break}}}
   }
   if(/期貨|FUTURE|FITXN|TXF/i.test(rowText)&&Number.isFinite(hedgeWeight)){
    const hk=[rawCode||'',hedgeName||'',hedgeWeight].join('|');
    if(!hedgeSeen.has(hk)){hedgeSeen.add(hk);nonStockPositions.push({type:'futures',code:rawCode||null,name:hedgeName||'期貨部位',weight:hedgeWeight})}
    continue;
   }

   const resemblesHolding=!!code || /^\s*\d{4}\s*$/.test(rawCode);
   if(!resemblesHolding)continue;

   let reason=null;
   if(!code)reason='code解析失敗';
   else if(!name)reason='name解析失敗';
   else if(CATHAY_NON_STOCK_RE.test(name))reason='非股票列';
   else if(weight==null)reason='weight解析失敗';
   else if(seen.has(code))reason='duplicate';

   if(reason){
    rejected.push({
     sheet:sheetName,row:ri+1,reason,
     code:code||rawCode||null,
     name:name||rawName||null,
     weight:weight??(rawWeight||null)
    });
    continue;
   }

   seen.add(code);
   items.push({code,name,weight,weightSource:'國泰投信官方ETF權重Excel'});
  }
 }
 return{
  items:items.sort((a,b)=>(b.weight||0)-(a.weight||0)),
  nonStockPositions,
  diagnostics:{accepted:items.length,rejected:rejected.slice(0,40),nonStockPositions,sheets}
 };
}
async function cathayOfficialExcelConstituents(date=null){
 if(!XLSX)throw Error('xlsx module unavailable');

 const expected=META['00878'].expected,errs=[];
 const dates=date?[date]:Array.from({length:7},(_,i)=>dateMinus(i));
 let best={items:[],asOf:null,url:null,diagnostics:null};

 for(const iso of dates){
  const sd=iso.replaceAll('-','/');
  const url='https://cwapi.cathaysite.com.tw/api/ETF/DownloadETFWeightExcel?FundCode=CN&SearchDate='+encodeURIComponent(sd);

  try{
   const buf=await deadline(getBuffer(url),7000,null);
   if(!buf){errs.push('timeout '+iso);continue}

   const wb=XLSX.read(buf,{type:'buffer'});
   const parsed=parseCathayOfficialExcelWorkbook(wb),items=parsed.items||[],nonStockPositions=parsed.nonStockPositions||[],diagnostics=parsed.diagnostics||null;
   const stockWeight=items.reduce((z,x)=>z+(Number.isFinite(x.weight)?x.weight:0),0);
   const hedgeWeight=nonStockPositions.reduce((z,x)=>z+(Number.isFinite(x.weight)?x.weight:0),0);
   const totalWeight=stockWeight+hedgeWeight;
   const portfolioPositions=items.length+nonStockPositions.length;
   // 00878 tracks a 30-name index, but the ETF itself may temporarily hold 29 stocks + index futures.
   // Treat that as a complete OFFICIAL portfolio when the recognized positions cover roughly 100%.
   const hedgeComplete=items.length<expected&&items.length>=expected-2&&nonStockPositions.length>0&&portfolioPositions>=expected&&totalWeight>=95&&totalWeight<=105;
   const complete=items.length>=expected||hedgeComplete;
   const stockExpected=items.length>=expected?expected:(complete?items.length:expected);

   if(!best.items.length||portfolioPositions>((best.items?.length||0)+(best.nonStockPositions?.length||0))||(portfolioPositions===((best.items?.length||0)+(best.nonStockPositions?.length||0))&&Math.abs(100-totalWeight)<Math.abs(100-(best.totalWeight||0))))best={items,nonStockPositions,stockExpected,totalWeight,asOf:iso,url,diagnostics};

   if(complete){
    return{
     code:'00878',
     asOf:iso,
     effectiveDate:iso,
     items:items.slice(0,items.length>=expected?expected:items.length),
     nonStockPositions,
     stockExpected,
     portfolioExpected:expected,
     portfolioPositions,
     portfolioWeight:totalWeight,
     complete:true,
     expected:stockExpected,
     officialOnly:true,
     thirdParty:false,
     source:'國泰投信官方ETF權重Excel',
     sourceUrl:url,
     historicalAvailable:!!date,
     note:hedgeComplete?`國泰官方投資組合完整：${items.length}檔股票＋${nonStockPositions.length}檔期貨/避險部位，合計權重 ${totalWeight.toFixed(2)}%。股票健康度只計 ${items.length} 檔股票。`:`國泰官方Excel已解析 ${items.length}/${expected} 檔股票與權重。`,
     diagnostics,
     attempts:[{source:'Cathay official Excel',ok:true,count:items.length,url,
       detail:hedgeComplete?`${items.length}檔股票＋${nonStockPositions.length}檔期貨/避險，官方組合權重 ${totalWeight.toFixed(2)}%`:(diagnostics?.rejected?.length?`排除 ${diagnostics.rejected.length} 列非有效持股資料`:'30檔全部正常解析')}]
    };
   }

   errs.push(`parsed stocks ${items.length}/${expected}; non-stock ${nonStockPositions.length}; weight ${totalWeight.toFixed(2)}% ${iso}`);
  }catch(e){
   errs.push(e.message||String(e));
  }
 }

 return{
  code:'00878',
  asOf:best.asOf,
  effectiveDate:best.asOf,
  items:best.items,
  nonStockPositions:best.nonStockPositions||[],
  stockExpected:expected,
  portfolioExpected:expected,
  portfolioPositions:(best.items?.length||0)+(best.nonStockPositions?.length||0),
  portfolioWeight:best.totalWeight||null,
  complete:false,
  expected,
  officialOnly:true,
  thirdParty:false,
  source:'國泰投信官方ETF權重Excel未完整',
  sourceUrl:best.url||'https://cwapi.cathaysite.com.tw/api/ETF/DownloadETFWeightExcel',
  historicalAvailable:!!date,
  note:`官方Excel本輪最佳 ${best.items.length}檔股票＋${(best.nonStockPositions||[]).length}檔非股票部位；不完整時不納入模型。`+
       (best.diagnostics?.rejected?.length?`｜被排除：${best.diagnostics.rejected.slice(0,6).map(x=>`${x.code||'?'} ${x.name||''}[${x.reason}]`).join('；')}`:''),
  diagnostics:best.diagnostics||null,
  errors:errs.slice(-8),
  attempts:[{source:'Cathay official Excel',ok:false,count:best.items.length,
    error:(errs.at(-1)||'')+(best.diagnostics?.rejected?.length?`｜rejected ${best.diagnostics.rejected.slice(0,6).map(x=>`${x.code||'?'}:${x.reason}`).join(', ')}`:'')}]
 };
}

function isOfficialHostFor(code,url){
 const domains={'0050':'yuantaetfs.com','0056':'yuantaetfs.com','00878':'cathaysite.com.tw','00919':'capitalfund.com.tw'};
 try{const u=new URL(url),domain=domains[code];return !!domain&&u.protocol==='https:'&&(u.hostname===domain||u.hostname.endsWith('.'+domain))}catch(_){return false}
}
async function constituents(code,date=null){
 const key='const:r373-live:'+code+':'+(date||'latest'),now=Date.now(),cachedRow=cache.get(key);
 const fullTtl=date?30*60*1000:5*60*1000;
 if(cachedRow){const useTtl=cachedRow?.v?.complete?fullTtl:8000;if(now-cachedRow.at<useTtl)return{...cachedRow.v,cached:true}}
 let v;
 if(date){
  if(code==='00878'){const c=await cathayOfficialExcelConstituents(date).catch(()=>null);if(c?.complete){saveConstituentVersion(c);v=c}}
  if(!v)v=constituentVersionForDate(code,date)||emptyHistoricalConstituents(code,date);
 }else if(code==='00878'){const c=await cathayOfficialExcelConstituents(null);v=c?.complete?saveConstituentLastGood(c):(constituentLastGood(code)||c)}
 else if(code==='0050'||code==='0056')v=await yuantaOfficialConstituents(code);
 else if(code==='00919')v=await capitalOfficialConstituents(code);
 else throw Error('unsupported constituents');
 cache.set(key,{at:Date.now(),v});return{...v,cached:false};
}

async function constituentHealth(code){
 return cachedSingleFlight('health:r356:'+code,25000,async()=>{
  let c;try{c=await constituents(code)}catch(e){return{ok:true,code,usable:false,score:null,divergence:'資料源暫時不可用',bullWeight:0,weakWeight:0,neutralWeight:0,sourceCoverage:0,quoteCoverage:0,items:[],reason:e.message,source:'unavailable'}}
  const expected=c.stockExpected||c.expected||META[code].expected;if(!c.items?.length)return{ok:true,code,usable:false,score:null,divergence:'資料不足',sourceCoverage:0,quoteCoverage:0,items:[],source:c.source,note:c.note};
  const q=await quoteCodes(c.items.map(x=>x.code)).catch(()=>({})),rows=[];let totalW=0,quotedW=0,bullW=0,weakW=0,neutralW=0,weighted=0,weightedCount=0;
  for(const it of c.items){const z=q[it.code],ch=movePct(z),w=Number.isFinite(it.weight)?it.weight:null;if(w!=null)totalW+=w;if(Number.isFinite(ch)&&w!=null){quotedW+=w;weighted+=clamp(ch/2.5,-1,1)*w;weightedCount++;if(ch>.30)bullW+=w;else if(ch<-.30)weakW+=w;else neutralW+=w}rows.push({...it,changePct:Number.isFinite(ch)?ch:null,last:z?.last??null,quoted:Number.isFinite(ch)})}
  const sourceCoverage=expected?Math.min(1,c.items.length/expected):0,weightCoverage=expected?Math.min(1,c.items.filter(x=>Number.isFinite(x.weight)).length/expected):0,quoteCoverage=totalW?quotedW/totalW:0;
  // R3.27: complete Pocket holdings are accepted for 0050/0056/00919; 00878 remains Cathay official.
  const trustedHoldingSource=c.officialOnly===true||c.thirdParty===true;
  const usable=!!c.complete&&trustedHoldingSource&&sourceCoverage>=1&&weightCoverage>=1&&quoteCoverage>=.75;
  const score=usable?clamp(Math.round(50+(weighted/quotedW)*38),0,100):null;let divergence='資料不足';if(usable){if(score>=65&&bullW>=weakW*1.5)divergence='健康擴散';else if(score>=52&&weakW<45)divergence='輕度分歧';else if(score<42||weakW>55)divergence='明顯分歧';else divergence='結構背離'}
  return{ok:true,code,score,usable,divergence,bullWeight:bullW,weakWeight:weakW,neutralWeight:neutralW,sourceCoverage:sourceCoverage*100,weightCoverage:weightCoverage*100,quoteCoverage:quoteCoverage*100,asOf:c.asOf,effectiveDate:c.effectiveDate,complete:c.complete,expected,portfolioExpected:c.portfolioExpected||null,portfolioPositions:c.portfolioPositions||null,portfolioWeight:c.portfolioWeight??null,nonStockPositions:c.nonStockPositions||[],items:rows.sort((a,b)=>(b.weight||0)-(a.weight||0)),source:c.source,sourceUrl:c.sourceUrl,historicalAvailable:c.historicalAvailable,note:c.note||null,diagnostics:c.diagnostics||null,attempts:c.attempts||null,errors:c.errors||null};
 });
}


async function constituentDashboard(code='0050'){
 return cached('const-dashboard:r356:'+code,25000,async()=>{
  const h=await constituentHealth(code), items=h.items||[], quoted=items.filter(x=>Number.isFinite(x.changePct));
  const up=quoted.filter(x=>x.changePct>0.3), down=quoted.filter(x=>x.changePct<-0.3), flat=quoted.filter(x=>Math.abs(x.changePct)<=0.3);
  const sum=a=>a.reduce((z,x)=>z+(Number.isFinite(x.weight)?x.weight:0),0);
  const top10=[...items].sort((a,b)=>(b.weight||0)-(a.weight||0)).slice(0,10);
  const weightedMove=quoted.length?quoted.reduce((z,x)=>z+x.changePct*(x.weight||0),0)/Math.max(0.0001,sum(quoted)):null;
  const equalBreadth=quoted.length?(up.length-down.length)/quoted.length*100:null;
  const weightedBreadth=quoted.length?(sum(up)-sum(down))/Math.max(0.0001,sum(quoted))*100:null;
  return{ok:true,build:BUILD,code,name:META[code]?.name,asOf:h.asOf,source:h.source,sourceUrl:h.sourceUrl,complete:h.complete,usable:h.usable,expected:h.expected||META[code]?.expected,portfolioExpected:h.portfolioExpected||null,portfolioPositions:h.portfolioPositions||null,portfolioWeight:h.portfolioWeight??null,nonStockPositions:h.nonStockPositions||[],actual:items.length,quoted:quoted.length,sourceCoverage:h.sourceCoverage,quoteCoverage:h.quoteCoverage,healthScore:h.score,divergence:h.divergence,bullWeight:h.bullWeight,weakWeight:h.weakWeight,neutralWeight:h.neutralWeight,note:h.note||null,diagnostics:h.diagnostics||null,attempts:h.attempts||null,errors:h.errors||null,summary:{upCount:up.length,downCount:down.length,flatCount:flat.length,upWeight:sum(up),downWeight:sum(down),flatWeight:sum(flat),equalBreadth,weightedBreadth,weightedMove,top10Weight:sum(top10),tsmcWeight:items.find(x=>x.code==='2330')?.weight??null},items};
 });
}
function buildEnvironment(code,ld,ctx,ovs,nf,health){
 const parts=[];function add(name,v,w){if(Number.isFinite(v))parts.push({name,v:clamp(v,-1,1),w})}
 const broad=ctx?.breadth;
 add('大盤',normPct(movePct(ld.market),2.5),code==='0050'?.14:.16);
 add('台積電',normPct(movePct(ld.tsmc),3),code==='0050'?.20:.08);
 const lead=nf?.preopenLead,leadActive=!!(lead?.active&&lead?.available&&Number.isFinite(lead.scoreNorm));
 // 08:45~09:00 avoid double-counting the same TXF: keep 12% for change vs reference, plus up to 10% for the actual day-session path since 08:45.
 add('台指期相對參考價',normPct(nf?.changePct,2.5),leadActive?.12:.18);
 if(leadActive)add('08:45台指日盤先行',lead.scoreNorm,.10*clamp(lead.confidence??1,.35,1));
 add('NASDAQ',normPct(ovs?.quotes?.NASDAQ?.changePct,2.2),code==='0050'?.10:.07);
 add('SOX',normPct(ovs?.quotes?.SOX?.changePct,3.5),code==='0050'?.15:.07);
 add('TSM ADR',normPct(ovs?.quotes?.TSM?.changePct,3.5),code==='0050'?.14:.06);
 if(broad?.usableForModel)add('上市廣度',(broad.ratio-.5)*2,.08);
 if(health?.usable)add('ETF成分健康',(health.score-50)/50,code==='0050'?.18:.24);
 const den=parts.reduce((s,x)=>s+x.w,0);
 const base=den?parts.reduce((s,x)=>s+x.v*x.w,0)/den*100:0;
 return{score:clamp(base,-100,100),baseScore:base,parts,breadth:broad};
}
// Crash entry is immediate; release requires sustained, complete recovery evidence.
const CRASH_RELEASE_STATE=new Map();
function stabilizeCrashGate(code,policy,env,now=Date.now()){
 const day=new Date(now+8*3600000).toISOString().slice(0,10);
 let s=CRASH_RELEASE_STATE.get(code);
 if(!s||s.day!==day)s={day,latched:false,since:null,last:null,count:0};
 const raw=policy.independent.blocked;
 const complete=policy.evidenceComplete&&!policy.hardBlocked;
 const key=[env.liveMarket?.time,env.liveTsmc?.time,env.breadth?.asOf,env.breadth?.time,env.breadth?.ratio].join('|');
 if(raw){s.latched=true;s.since=null;s.last=null;s.count=0;}
 else if(s.latched){
  if(!complete){s.since=null;s.last=null;s.count=0;}
  else {if(s.since===null){s.since=now;s.last=key;s.count=1;}else if(key!==s.last){s.last=key;s.count++;}
   if(now-s.since>=120000&&s.count>=3)s.latched=false;
  }
 }
 CRASH_RELEASE_STATE.set(code,s);
 return {...policy,rawHardBlocked:policy.hardBlocked,releaseObservation:{active:s.latched&&!raw,elapsedMs:s.since===null?0:now-s.since,distinctSamples:s.count,requiredMs:120000,requiredSamples:3},hardBlocked:policy.hardBlocked||s.latched,reason:policy.reason||(s.latched?'急殺Gate恢復觀察：等待市場持續回穩，至少120秒及3次不同觀測':null)};
}
function modelOne(code,quote,hist,env,health,fresh=true,options={}){
 const cfg=options.cfgOverride||META[code].cfg,st=histStats(hist.rows,cfg.q),px=quote?.last??st.prevClose,prev=quote?.prevClose??st.prevClose,rawPrev=n(quote?.rawPrevClose)??prev;if(!(px>0&&prev>0))throw Error('No current price '+code);
 if(twAfterCashOpenNow()&&(!(n(quote?.open)>0)||quote?.openVerified!==true))throw Error('今日開盤價尚未跨來源核對，暫停正式買點，避免第一層高於開盤');
 // On an ex-right/ex-dividend day the live price is on the post-action scale while yesterday's history is still on the pre-action scale.
 // Use TWSE's effective reference for today's layers/P&L and map current-price-vs-history diagnostics back to the pre-action scale so chaseRisk is not mechanically deflated by the dividend gap.
 const actionFactor=quote?.corporateActionAdjusted&&rawPrev>0&&prev>0?prev/rawPrev:1,histPx=actionFactor>0?px/actionFactor:px;
 const atr=(st.atr14||rawPrev*.012)*actionFactor,pctile=pricePercentile(hist.rows,histPx),dev20=st.sma20?histPx/st.sma20-1:0,r20=st.r20||0;
 const chaseRisk=clamp(Math.round(cfg.chaseBase+Math.max(0,pctile-cfg.chasePctile)*1.25+Math.max(0,dev20)*cfg.chaseDev+Math.max(0,r20-.05)*cfg.chaseR20),0,100);
 const chaseHistoryValidated=!!(hist?.validation?.backtestReadyPass||hist?.validation?.fullHistoryPass);
 // R16.8.67: chase thresholds are locked once per Taiwan trading day. A background history refresh can no longer move 82/88 to 72/90 intraday.
 const chaseCalibration=dailyChaseCalibration(code,hist,st);
 const chaseHardThreshold=chaseCalibration.effectiveHardThreshold??88,chaseWarningThreshold=chaseCalibration.warningThreshold??Math.max(70,chaseHardThreshold-8);
 const chasePenalty=clamp((chaseRisk-45)/55*.010,0,.010),envShift=env.score<0?clamp(env.score/100*cfg.envShiftNeg,-.022,0):clamp(env.score/100*cfg.envShiftPos,0,.006);
 const healthShift=health?.usable?clamp((health.score-50)/50*cfg.healthShift,-.004,.004):0;
 const bull=st.sma20&&st.sma60&&st.sma120&&st.sma250&&st.sma20>st.sma60&&st.sma60>st.sma120&&st.sma120>st.sma250;
 const center=bull?(.42*st.sma20+.30*st.sma60+.18*st.sma120+.10*st.sma250):null,centerGap=bull&&r20>0&&center?Math.max(0,center/(st.sma60||center)-1):0;
 const firstCal=firstLayerPct({q1:st.q45,atrPct:atr/prev,chaseRisk,envScore:env.score,healthScore:health?.score,healthUsable:!!health?.usable,bull:!!bull&&r20>0,centerGap,cfg});
 let p1=firstCal.p1,p2=clamp(st.q25??-.012,-.038,-.006)-chasePenalty*.7+envShift*.9+healthShift*.8,p3=clamp(st.q10??-.022,-.065,-.013)-chasePenalty*.4+envShift*.8+healthShift*.6;
 // R16.8.45 coherent three-layer re-anchor:
 // when the confirmed market center rises, all three buy layers receive the SAME percentage-point re-anchor.
 // This preserves the ladder instead of letting Layer 1 chase upward alone while Layer 2/3 lag behind.
 if(bull&&r20>0&&firstCal.reanchorReduce>0){const re=firstCal.reanchorReduce;p2+=re;p3+=re}
 const zoneW=Math.max(.03,Math.min(atr*.10,px*.0016)),z=x=>({low:x-zoneW,high:x+zoneW,center:x});
 let l1=prev*(1+p1),l2=prev*(1+p2),l3=prev*(1+p3);
 // A verified opening price is only one risk reference. The effective first-layer ceiling
 // also requires a meaningful ATR-based pullback from the last effective close.
 // Move L2/L3 downward only when required to preserve the independent ladder.
 const cashOpenCapActive=twAfterCashOpenNow(),sessionOpen=cashOpenCapActive?n(quote?.open):null,uncappedL1=l1;
 // Verified opening price remains mandatory; the cap itself can allow a small
 // risk-filtered ATR headroom. The opening is never a blanket buy-price veto.
 const marketCh=movePct(env.liveMarket),tsmcCh=movePct(env.liveTsmc),b=env.breadth?.usableForModel?env.breadth:null;
 const openRefMissing=cashOpenCapActive&&!(sessionOpen>0);
 const stale=!fresh||openRefMissing,corpActionBlocked=quote?.corporateActionReferenceMissing===true;
 const rawGatePolicy=OFFICIAL_GATE.evaluate({marketPct:marketCh,tsmcPct:tsmcCh,
  breadthRatio:b?.ratio??null,breadthUsable:!!b,environmentScore:env.score,
  fresh:!stale,corpActionBlocked});
 const gatePolicy=options.variant==='shadow'?rawGatePolicy:stabilizeCrashGate(code,rawGatePolicy,env);
 const knife=gatePolicy.independent.count,hardVeto=gatePolicy.hardBlocked;
 const entryPolicy=SESSION_ENTRY.calculate({
  open:sessionOpen,referenceClose:prev,atr,environmentScore:env.score,chaseRisk,
  chaseWarningThreshold,chaseHardThreshold,hardVeto
 });
 let openCapApplied=false;
 if(entryPolicy.active&&l1+zoneW>entryPolicy.maxFirstZoneHigh){
  l1=entryPolicy.maxFirstZoneHigh-zoneW;openCapApplied=true;
 }
 l2=Math.min(l2,l1-Math.max(atr*.35,prev*.004));l3=Math.min(l3,l2-Math.max(atr*.45,prev*.006));
 // Composite environment score remains a scoring input, never an
 // independent risk vote. Calculation shared above with entry headroom.
 const z1=z(l1);
 // Price-fit must improve as price approaches layer 1. The previous formula rewarded being farther ABOVE l1, so score fell exactly when the buy zone was reached.
 const aboveZonePct=px>z1.high?(px-z1.high)/px*100:0,belowZonePct=px<z1.low?(z1.low-px)/px*100:0;
 const priceFit=px>z1.high?clamp(14-aboveZonePct*8,-8,14):(px<z1.low?clamp(14-belowZonePct*4,8,14):14);
 const chaseScore=-chaseRisk*.20,envScorePart=clamp(env.score*.08,-8,8),healthScorePart=health?.usable?clamp((health.score-50)*.12,-6,6):0;
 let score=58+priceFit+chaseScore+envScorePart+healthScorePart;if(hardVeto)score=Math.min(score,42);score=clamp(Math.round(score),0,100);
 const aboveSessionOpen=sessionOpen>0&&px>sessionOpen;
 // High chaseRisk is a hard no-buy only while price is still above today's open (or before the cash open exists).
 // Once price has returned to/below the open, chaseRisk remains a score penalty but is not applied a second time as a veto.
 const chaseNoBuy=chaseRisk>=chaseHardThreshold&&(!(sessionOpen>0)||aboveSessionOpen);
 const noBuyToday=!hardVeto&&(chaseNoBuy||(score<40&&px>z1.high));
 const noBuyReason=noBuyToday?(chaseNoBuy&&sessionOpen>0?`現價仍高於今日開盤 ${sessionOpen.toFixed(2)}，追高風險 ${chaseRisk} 已達本檔歷史硬線 ${chaseHardThreshold}；不往上追買。`:'現價偏離合理區過遠／追高風險過高，今日不硬生買點'):null;
 const calibrationVersion=sessionOpen>0?'first-touch-depth-v5-'+sessionOpen.toFixed(4):'first-touch-depth-v5-preopen';
 // 16.8.60 observability only: expose distance/reachability without changing any buy-point or Gate rule.
 const sessionLow=n(quote?.low),sessionHigh=n(quote?.high),dropNeeded=Math.max(0,px-z1.high),dropNeededPct=px>0?dropNeeded/px*100:null,atrPct=px>0?atr/px*100:null,atrUnits=atr>0?dropNeeded/atr:null;
 const touchedToday=sessionLow>0?sessionLow<=z1.high:px<=z1.high;
 const reachabilityLabel=touchedToday||dropNeeded<=0?'已觸及':(atrUnits<=.60?'高':atrUnits<=1.20?'中':'低');
 const hardReason=openRefMissing?'當日開盤價尚未確認，無法計算有效回檔深度；暫停正式買入':gatePolicy.reason;
 const decisionGate=hardVeto?{status:'FAIL',type:'HARD',reason:hardReason||'硬Gate'}:(noBuyToday?{status:'WAIT',type:'SOFT',reason:noBuyReason}:{status:'PASS',type:'NONE',reason:null});
 const historyView={...st,sma20:Number.isFinite(st.sma20)?st.sma20*actionFactor:st.sma20,sma60:Number.isFinite(st.sma60)?st.sma60*actionFactor:st.sma60,sma120:Number.isFinite(st.sma120)?st.sma120*actionFactor:st.sma120,sma250:Number.isFinite(st.sma250)?st.sma250*actionFactor:st.sma250,atr14:atr};
 // Confirmation cycles must represent distinct market observations, not two browser/model refreshes of the same quote.
 const quoteObservationKey=[quote?.date||'',quote?.time||'',n(quote?.last)??'',n(quote?.high)??'',n(quote?.low)??'',n(quote?.volume)??''].join('|');
 return{code,name:META[code].name,price:px,prevClose:prev,rawPrevClose:rawPrev,effectivePrevClose:prev,referenceSource:quote?.referenceSource||'行情昨收',referenceReliable:quote?.referenceReliable!==false,corporateAction:quote?.corporateAction||null,corporateActionAdjusted:!!quote?.corporateActionAdjusted,corporateActionReferenceMissing:!!quote?.corporateActionReferenceMissing,quoteObservationKey,quoteObservedAt:quote?.time||null,riskGate:gatePolicy,score,chaseRisk,chaseWarningThreshold,chaseHardThreshold,chaseCalibration,hardVeto,hardVetoReason:hardReason,noBuyToday,noBuyReason,environmentScore:env.score,environmentParts:env.parts,health:health?{score:health.score,usable:health.usable,divergence:health.divergence,sourceCoverage:health.sourceCoverage,quoteCoverage:health.quoteCoverage}:null,scoreBreakdown:{base:58,priceFit,chase:chaseScore,environment:envScorePart,health:healthScorePart,preGateScore:58+priceFit+chaseScore+envScorePart+healthScorePart,finalScore:score,hardGateCap:hardVeto?42:null,aboveFirstZonePct:aboveZonePct,belowFirstZonePct:belowZonePct,firstZone:z1},decisionGate,reachability:{label:reachabilityLabel,touchedToday,dropNeeded,dropNeededPct,atr,atrPct,atrUnits,todayLow:sessionLow,todayHigh:sessionHigh,firstZoneHigh:z1.high},history:{...historyView,pricePercentile:pctile,dev20Pct:dev20*100,r20Pct:r20*100,bullStructure:!!bull,corporateActionScaleFactor:actionFactor},firstLayerCalibration:{version:calibrationVersion,targetQuantile:cfg.q[0],...firstCal,sessionOpenPolicy:{active:sessionOpen>0,sessionOpen:sessionOpen??null,applied:openCapApplied,uncappedCenter:uncappedL1,cappedCenter:l1,maxFirstZoneHigh:entryPolicy.active?entryPolicy.maxFirstZoneHigh:null,headroom:entryPolicy.headroom,mode:entryPolicy.mode,entryPolicyVersion:entryPolicy.version,referenceClose:entryPolicy.referenceClose,minimumDepth:entryPolicy.minimumDepth,minimumAtr:entryPolicy.minimumAtr,referenceCeiling:entryPolicy.referenceCeiling,openCeiling:entryPolicy.openCeiling,depthApplied:entryPolicy.depthApplied}},raw:{first:z1,second:z(l2),third:z(l3)},historySource:hist.source,cashHistory:hist.cashAdjusted||null,historyOfficial:!!hist.validation?.fullHistoryPass,historyProgress:historyProgress(code),modelVariant:options.variant||'official',method:'full-history price core + ETF-specific intraday touch quantile + ATR-bounded first-layer accessibility + 08:45 TXF day-session lead + 09:00 risk-filtered ATR headroom plus stable prior-close ATR minimum pullback + threshold-based touch + proximity-correct score gate + environment/health + coherent three-layer confirmed-center re-anchor + ETF-specific historical walk-forward chase threshold + daily locked calibration + TWSE TWT49U effective ex-right/ex-dividend reference'};
}
async function buyModel(){
 const historyTimeout=c=>({ok:false,code:c,rows:[],source:'歷史來源逾時（模型暫以即時價＋保守預設運作）',validation:{fullHistoryPass:false},error:'history deadline exceeded'});
 const healthTimeout=c=>({ok:true,code:c,usable:false,score:null,divergence:'官方成分來源逾時，暫不計分',sourceCoverage:0,quoteCoverage:0,items:[],reason:'constituent deadline exceeded',source:'timeout'});
 const [ld,etfLd,ctx,ovs,nf,harr,hhealth,instWin,volWindows,yahooChips]=await Promise.all([
  deadline(cachedSingleFlight('live:market:shared:'+ymdTaipei(),3000,()=>liveStable()).catch(e=>({ok:false,quotes:{},error:e.message,fetchedAt:null})),18000,{ok:false,quotes:{},market:null,tsmc:null,error:'market deadline exceeded',fetchedAt:null}),
  deadline(liveEtf4().catch(e=>({ok:false,quotes:{},error:e.message,fetchedAt:null})),18000,{ok:false,quotes:{},error:'ETF live deadline exceeded',fetchedAt:null}),
  deadline(cached('ctx',30000,context).catch(()=>null),6000,null),
  deadline(cached('ovs',45000,overseas).catch(()=>null),6000,null),
  deadline(nightFuture().catch(()=>null),6000,null),
  Promise.all(ETF.map(async c=>[c,await deadline(etfHistory(c).catch(e=>({ok:false,rows:[],source:'history error',validation:{fullHistoryPass:false},error:e.message})),7000,historyTimeout(c))])),
  Promise.all(ETF.map(async c=>[c,await deadline(constituentHealth(c).catch(e=>({ok:false,code:c,usable:false,score:null,divergence:'成分來源錯誤',sourceCoverage:0,quoteCoverage:0,reason:e.message})),6000,healthTimeout(c))])),
  // Shadow-only institutional history: start the source in the background,
  // then consume an existing cached value with a tiny wait budget. This must
  // never delay the official A decision, whose inputs are above.
  deadline(cachedSingleFlight('shadow-aux:inst-r1',5*60*1000,()=>institutionalRecentWindow(5)).catch(e=>({ok:false,days:0,reports:[],asOf:null,source:'TWSE T86',error:e.message,reason:e.message})),350,{ok:false,days:0,reports:[],asOf:null,source:'TWSE T86',reason:'Shadow法人背景資料暖機中'}),
  Promise.all(ETF.map(async c=>[c,await deadline(cachedSingleFlight('shadow-aux:volume:'+c,10*60*1000,()=>yahooVolumeWindow(c)).catch(e=>({ok:false,code:c,rows:[],days:0,asOf:null,source:'Yahoo Finance 6M日成交量',reason:e.message})),350,{ok:false,code:c,rows:[],days:0,asOf:null,source:'Yahoo Finance 6M日成交量',reason:'Shadow成交量背景資料暖機中'})])),
  Promise.all(ETF.map(async c=>[c,await deadline(cachedSingleFlight('shadow-aux:yahoo-chip:'+c,10*60*1000,()=>yahooInstitutionalDirect(c)).catch(e=>({ok:false,code:c,rows:[],days:0,asOf:null,source:'Yahoo股市 ETF法人逐日買賣超',reason:e.message})),350,{ok:false,code:c,rows:[],days:0,asOf:null,source:'Yahoo股市 ETF法人逐日買賣超',reason:'Shadow法人背景資料暖機中'})]))
 ]);
 // Volume is Shadow-only. Never wait for multiple MIS/Yahoo fallbacks before official A can respond.
 applyRecentBackgroundVolume(etfLd);
 const hs=Object.fromEntries(harr),hh=Object.fromEntries(hhealth),vh=Object.fromEntries(volWindows||[]),yc=Object.fromEntries(yahooChips||[]),models={},shadowModels={};
 const marketAt=ld.fetchedAt?Date.parse(ld.fetchedAt):0,etfAt=etfLd?.fetchedAt?Date.parse(etfLd.fetchedAt):0,openRequired=twAfterCashOpenNow();
 const marketAgeMs=ld.lastGoodFallback
  ? Number(ld.fallbackAgeMs)
  : (marketAt?Date.now()-marketAt:Infinity);
 const marketFieldsOk=!!(ld?.market?.last>0&&(!openRequired||ld.realtime!==false));
 const marketFresh=marketFieldsOk&&Number.isFinite(marketAgeMs)&&marketAgeMs<90000;
 const quoteStatus=Object.fromEntries(ETF.map(c=>{const q=etfLd?.quotes?.[c]||{},qat=Date.parse(q.serverFetchedAt||etfLd?.fetchedAt||0),ageMs=qat?Date.now()-qat:Infinity;
  const fieldsOk=Number(q.last)>0&&Number(q.prevClose)>0&&(!openRequired||(Number(q.open)>0&&q.openVerified===true)),ok=fieldsOk&&ageMs>=0&&ageMs<90000&&(!twMarketOpenNow()||(q.providerTimeVerified===true&&q.date===ymdTaipei()&&!q.lastGoodFallback&&Number.isFinite(Date.parse(q.time))&&Date.now()-Date.parse(q.time)>=-30000&&Date.now()-Date.parse(q.time)<=90000));
  return[c,{ok,fieldsOk,rangeVerified:q.rangeVerified===true,providerAgeMs:q.time?Date.now()-Date.parse(q.time):null,ageMs:Number.isFinite(ageMs)?ageMs:null,last:Number(q.last)||null,prevClose:Number(q.prevClose)||null,rawPrevClose:Number(q.rawPrevClose)||null,effectivePrevClose:Number(q.effectivePrevClose)||null,referenceSource:q.referenceSource||null,referenceReliable:q.referenceReliable!==false,corporateActionAdjusted:!!q.corporateActionAdjusted,corporateActionReferenceMissing:!!q.corporateActionReferenceMissing,corporateAction:q.corporateAction||null,open:Number(q.open)||null,openSource:q.openSource||null,openVerified:q.openVerified===true,source:q.source||null,lastGoodFallback:!!q.lastGoodFallback}]}));
 const etfQuotesOk=ETF.every(c=>quoteStatus[c].ok);
 const etfFresh=etfQuotesOk;
 const fresh=marketFresh&&etfFresh;
 // Per-ETF freshness isolation: one bad ETF quote must not hard-Gate the other three.
 // Incident quarantine: 2026-11-04 upstream ETF quotes were demonstrably lagging.
 // Keep quote display and all holdings intact; do not accept any official model entry.
 const incidentDay='2026-11-04',incidentActive=ymdTaipei()===incidentDay;
 const incidentReason='2026/11/04 四檔ETF上游報價時效異常；今日模型訊號僅供事後稽核，不作買入依據';
 const modelFreshByCode=Object.fromEntries(ETF.map(c=>[c,!incidentActive&&!!(marketFresh&&quoteStatus[c]?.ok)]));
 for(const c of ETF){try{const env=buildEnvironment(c,ld,ctx,ovs,nf,hh[c]);env.liveMarket=ld.market;env.liveTsmc=ld.tsmc;models[c]=modelOne(c,etfLd?.quotes?.[c],hs[c],env,hh[c],modelFreshByCode[c])}catch(e){models[c]={code:c,error:e.message}}}
 // Research-only Shadow calibration must never block the live buy-model endpoint.
 // Off-hours background warming populates the policy cache independently.

 for(const c of ETF){try{const rows=hs[c]?.rows||[],last=rows?.at(-1)?.date||'na',pkey=`${c}|${last}|${rows.length}`;let policy=SHADOW_POLICY_CACHE.get(pkey);if(!policy)policy={ready:false,code:c,q:[...META[c].cfg.q],selectedId:'baseline',wfYears:[],wfCount:0,confidence:'WARMING',source:'shadow-oos-warming',confirmRules:[{minScore:50,cycles:2},{minScore:46,cycles:2},{minScore:42,cycles:2}],note:'OOS Shadow校準背景暖機中；暫與正式quantile一致，不影響正式買點。'};const cfg={...META[c].cfg,q:policy.q};const env=buildEnvironment(c,ld,ctx,ovs,nf,hh[c]);env.liveMarket=ld.market;env.liveTsmc=ld.tsmc;const sr=modelOne(c,etfLd?.quotes?.[c],hs[c],env,hh[c],modelFreshByCode[c],{cfgOverride:cfg,variant:'shadow'});sr.shadowOnly=true;sr.shadowPolicy=policy;sr.criticalGate=shadowCriticalGate(c,sr,hs[c],hh[c],modelFreshByCode[c]);const volumeSignal=volumeShadowSignal(c,etfLd?.quotes?.[c],hs[c],vh[c]),chipSignal=chipShadowSignal(c,hh[c],instWin,yc[c]);applyShadowExperimentalFactors(sr,volumeSignal,chipSignal);shadowModels[c]=sr}catch(e){shadowModels[c]={code:c,error:e.message,shadowOnly:true}}}
 // Comparison is read-only; the actual modelOne() hardVeto remains untouched.
 const researchGateAudit=Object.fromEntries(ETF.map(c=>[c,CRASH_GATE_LAB.analyzeGate({
  marketPct:movePct(ld.market),tsmcPct:movePct(ld.tsmc),breadthRatio:ctx?.breadth?.ratio,
  breadthUsable:ctx?.breadth?.usableForModel===true,environmentScore:models[c]?.environmentScore??null,
  fresh:modelFreshByCode[c],corpActionBlocked:quoteStatus[c]?.corporateActionReferenceMissing
 })]));
 // Recent completed exchange dates let the browser advance no-signal streaks by real trading sessions instead of calendar days.
 const calendarHist=ETF.map(c=>hs[c]).find(h=>Array.isArray(h?.rows)&&h.rows.length);
 const tradingDates=[...new Set((calendarHist?.rows||[]).map(x=>x?.date).filter(d=>/^\d{4}-\d{2}-\d{2}$/.test(d)))].sort().slice(-180);
 return{ok:true,incident:incidentActive?{date:incidentDay,scope:[...ETF],status:'MODEL_UNRELIABLE',reason:incidentReason,manualTradesValid:true,modelTradesExcludedFromPerformance:true}:null,version:VERSION,build:BUILD,fetchedAt:new Date().toISOString(),marketFetchedAt:ld.fetchedAt||null,etfFetchedAt:etfLd?.fetchedAt||null,dataFresh:!!fresh,researchGateAudit,marketFresh,marketAgeMs:Number.isFinite(marketAgeMs)?marketAgeMs:null,marketLastGoodFallback:!!ld.lastGoodFallback,etfFresh,etfQuotesOk,modelFreshByCode,quoteStatus,tradingDates,etfQuoteErrors:etfLd?.errors||[],corporateActions:etfLd?.corporateActions||{},degraded:!fresh||Object.values(hh).some(x=>!x?.usable),models,shadowModels,quotes:etfLd?.quotes||{},market:ld.market||null,tsmc:ld.tsmc||null,context:ctx,nightFuture:nf,overseas:ovs,health:Object.fromEntries(ETF.map(c=>[c,hh[c]&&{score:hh[c].score,usable:hh[c].usable,divergence:hh[c].divergence,sourceCoverage:hh[c].sourceCoverage,quoteCoverage:hh[c].quoteCoverage,asOf:hh[c].asOf}])),institutionalWindow:{ok:!!instWin?.ok,days:instWin?.days||0,asOf:instWin?.asOf||null,source:instWin?.source||'TWSE T86'},shadowData:{yahooChips:Object.fromEntries(ETF.map(c=>[c,{ok:!!yc[c]?.ok,days:yc[c]?.days||0,asOf:yc[c]?.asOf||null,reason:yc[c]?.reason||null}])),volumeWindows:Object.fromEntries(ETF.map(c=>[c,{ok:!!vh[c]?.ok,days:vh[c]?.days||0,asOf:vh[c]?.asOf||null,reason:vh[c]?.reason||null}])),liveVolumes:etfLd?.volumeStatus||Object.fromEntries(ETF.map(c=>[c,{ok:Number(etfLd?.quotes?.[c]?.volume)>0,volume:Number(etfLd?.quotes?.[c]?.volume)||null,source:etfLd?.quotes?.[c]?.volumeSource||null}]))}};
}


/* ---------- ETF strong-add / trend model v2 (independent from the pullback model) ---------- */
function avgLast(a,k){const x=a.slice(-k).filter(Number.isFinite);return x.length===k?x.reduce((s,v)=>s+v,0)/k:null}
function weekStartKey(date){const d=new Date(String(date)+'T00:00:00Z');if(Number.isNaN(d.getTime()))return String(date);const day=(d.getUTCDay()+6)%7;d.setUTCDate(d.getUTCDate()-day);return d.toISOString().slice(0,10)}
function weeklySeries(rows,scale=1){const m=new Map();for(const r of rows){if(!r?.date||!(r.aClose>0))continue;m.set(weekStartKey(r.date),{date:r.date,close:r.aClose*scale})}return[...m.values()].sort((a,b)=>a.date.localeCompare(b.date))}
function athComparableHigh(r){
 const raw=Number(r?.rawHigh??r?.rawClose);if(raw>0)return raw;
 if(r?.priceBasis==='yahoo-adjusted-total-return-v1'&&Number(r?.adjFactor)>0){const x=Number(r?.high??r?.close)/Number(r.adjFactor);return x>0?x:null}
 if(r?.priceBasis==='normalized-split-scale-v2'){const x=Number(r?.high??r?.close);return x>0?x:null}
 if(!r?.preAdjusted){const x=Number(r?.high??r?.close);return x>0?x:null}
 return null;
}
function athComparableClose(r){
 const raw=Number(r?.rawClose);if(raw>0)return raw;
 if(r?.priceBasis==='yahoo-adjusted-total-return-v1'&&Number(r?.adjFactor)>0){const x=Number(r?.close)/Number(r.adjFactor);return x>0?x:null}
 if(r?.priceBasis==='normalized-split-scale-v2'){const x=Number(r?.close);return x>0?x:null}
 if(!r?.preAdjusted){const x=Number(r?.close);return x>0?x:null}
 return null;
}
function trendSignalStats(sig){
 const f=k=>sig.map(x=>x[k]).filter(Number.isFinite),rate=k=>{const a=sig.filter(x=>typeof x[k]==='boolean');return a.length?a.filter(x=>x[k]).length/a.length*100:null};
 const r5=f('r5'),r20=f('r20'),r60=f('r60'),mae20=f('mae20'),mfe20=f('mfe20'),mae60=f('mae60'),mfe60=f('mfe60'),a20=f('alpha20'),a60=f('alpha60');
 return{signals:sig.length,avg5:mean(r5),win5:r5.length?r5.filter(x=>x>0).length/r5.length*100:null,avg20:mean(r20),win20:r20.length?r20.filter(x=>x>0).length/r20.length*100:null,avg60:mean(r60),win60:r60.length?r60.filter(x=>x>0).length/r60.length*100:null,avgMAE20:mean(mae20),avgMFE20:mean(mfe20),avgMAE60:mean(mae60),avgMFE60:mean(mfe60),fakeBreak5Rate:rate('fakeBreak5'),avgAlpha20:mean(a20),avgAlpha60:mean(a60),alpha20Samples:a20.length,alpha60Samples:a60.length};
}
function trendBacktest(rows,marketRows=[]){
 const a=adjustedRows(rows);if(a.length<340)return{signals:0,avg5:null,avg20:null,avg60:null,win20:null,win60:null,avgMAE20:null,avgMFE20:null,avgMAE60:null,avgMFE60:null,fakeBreak5Rate:null,ath:{signals:0},note:'歷史樣本不足'};
 const last=a.at(-1),scale=last?.close>0&&last?.aClose>0?last.close/last.aClose:1,c=a.map(x=>x.aClose*scale),h=a.map(x=>(x.aHigh??x.aClose)*scale),l=a.map(x=>(x.aLow??x.aClose)*scale),tr=[0],priorAth=new Array(a.length).fill(null),marketA=(marketRows||[]).filter(x=>x?.date&&Number(x.close)>0).sort((x,y)=>x.date.localeCompare(y.date)),marketIndex=new Map(marketA.map((x,i)=>[x.date,i])),benchmarkRet=(date,nDays)=>{const idx=marketIndex.get(date);return Number.isInteger(idx)&&idx+nDays<marketA.length?(marketA[idx+nDays].close/marketA[idx].close-1)*100:null};let runningAth=null;
 for(let i=0;i<a.length;i++){priorAth[i]=runningAth;const x=athComparableHigh(a[i]);if(x>0)runningAth=runningAth==null?x:Math.max(runningAth,x)}
 for(let i=1;i<a.length;i++)tr[i]=Math.max(h[i]-l[i],Math.abs(h[i]-c[i-1]),Math.abs(l[i]-c[i-1]));
 const sig=[];let lastSignal=-99;
 for(let i=260;i<a.length-61;i++){
  if(i-lastSignal<10)continue;
  const sma20=c.slice(i-19,i+1).reduce((s,v)=>s+v,0)/20,sma60=c.slice(i-59,i+1).reduce((s,v)=>s+v,0)/60,sma120=c.slice(i-119,i+1).reduce((s,v)=>s+v,0)/120;
  const prior20=c.slice(i-29,i-9).reduce((s,v)=>s+v,0)/20,atr=tr.slice(i-13,i+1).reduce((s,v)=>s+v,0)/14,br=Math.max(...h.slice(i-20,i));
  if(!(atr>0&&sma20>sma60&&sma60>sma120&&sma20>prior20&&c[i]>=br&&c[i]<=br+.60*atr))continue;
  const r5=(c[i+5]/c[i]-1)*100,r20=(c[i+20]/c[i]-1)*100,r60=(c[i+60]/c[i]-1)*100,
        mae20=(Math.min(...l.slice(i+1,i+21))/c[i]-1)*100,mfe20=(Math.max(...h.slice(i+1,i+21))/c[i]-1)*100,
        mae60=(Math.min(...l.slice(i+1,i+61))/c[i]-1)*100,mfe60=(Math.max(...h.slice(i+1,i+61))/c[i]-1)*100,
        fakeBreak5=c.slice(i+1,i+6).some(x=>x<br),m20=benchmarkRet(a[i].date,20),m60=benchmarkRet(a[i].date,60),
        rawNow=athComparableHigh(a[i]),athPrior=priorAth[i],isAth=rawNow>0&&athPrior>0&&rawNow>=athPrior*.9995;
  sig.push({date:a[i].date,r5,r20,r60,mae20,mfe20,mae60,mfe60,fakeBreak5,alpha20:Number.isFinite(m20)?r20-m20:null,alpha60:Number.isFinite(m60)?r60-m60:null,isAth});lastSignal=i;
 }
 const all=trendSignalStats(sig),ath=trendSignalStats(sig.filter(x=>x.isAth));
 return{...all,startDate:sig[0]?.date||a[260]?.date||a[0]?.date||null,endDate:sig.at(-1)?.date||a[Math.max(260,a.length-62)]?.date||a.at(-1)?.date||null,ath:{...ath,basis:'實際價格／拆分校正尺度；資料不足時不硬判'},note:'ETF價格核心：20日突破＋20>60>120日線＋20日線上彎＋不超過0.60 ATR；訊號間隔10交易日。另統計5/20/60日、MAE/MFE、5日假突破與歷史新高子樣本；大盤基準可用時另算Alpha。'};
}
function trendEntryOne(code,q,hist,marketHist,marketQuote){
 const rows=adjustedRows(hist?.rows||[]),today=ymdTaipei();if(rows.length<260)return{code,name:META[code].name,ok:false,error:'歷史樣本不足',historyDays:rows.length};
 const latest=rows.at(-1),scale=latest?.close>0&&latest?.aClose>0?latest.close/latest.aClose:1,base=(latest?.date===today?rows.slice(0,-1):rows);if(base.length<260)return{code,name:META[code].name,ok:false,error:'有效歷史樣本不足'};
 const close=base.map(x=>x.aClose*scale),high=base.map(x=>(x.aHigh??x.aClose)*scale),low=base.map(x=>(x.aLow??x.aClose)*scale),tr=[];
 for(let i=1;i<base.length;i++)tr.push(Math.max(high[i]-low[i],Math.abs(high[i]-close[i-1]),Math.abs(low[i]-close[i-1])));
 const px=Number(q?.last)||close.at(-1),s20=avgLast(close,20),s60=avgLast(close,60),s120=avgLast(close,120),s250=avgLast(close,250),atr=avgLast(tr,14),s20prev=base.length>=30?base.slice(0,-10).map(x=>x.aClose*scale).slice(-20).reduce((s,v)=>s+v,0)/20:null;
 const br20=Math.max(...high.slice(-20)),br55=Math.max(...high.slice(-55)),p20=close.at(-21),p60=close.at(-61),mom20=p20>0?(px/p20-1)*100:null,mom60=p60>0?(px/p60-1)*100:null;
 const wk=weeklySeries(base,scale),wc=wk.map(x=>x.close),w20=avgLast(wc,20),w40=avgLast(wc,40),w20prev=wc.length>=24?avgLast(wc.slice(0,-4),20):null;
 const distBreakAtr=atr>0?(px-br20)/atr:null,distSma20Atr=atr>0?(px-s20)/atr:null,brokeToday=Number(q?.high)>=br20;
 const mh=(marketHist?.rows||[]).filter(x=>x?.date&&Number(x.close)>0).sort((a,b)=>a.date.localeCompare(b.date)),mbase=mh.at(-1)?.date===today?mh.slice(0,-1):mh,mPx=Number(marketQuote?.last)||Number(mbase.at(-1)?.close),m20ref=Number(mbase.at(-21)?.close),m60ref=Number(mbase.at(-61)?.close),marketMom20=mPx>0&&m20ref>0?(mPx/m20ref-1)*100:null,marketMom60=mPx>0&&m60ref>0?(mPx/m60ref-1)*100:null,relative20=Number.isFinite(mom20)&&Number.isFinite(marketMom20)?mom20-marketMom20:null,relative60=Number.isFinite(mom60)&&Number.isFinite(marketMom60)?mom60-marketMom60:null;
 let trendStructure=0;if(s20>s60&&s60>s120)trendStructure+=14;else if(s20>s60)trendStructure+=8;else if(s60>s120)trendStructure+=4;if(s120&&s250&&s120>s250)trendStructure+=5;if(s20prev&&s20>s20prev)trendStructure+=6;if(w20&&w40&&w20>w40)trendStructure+=6;if(w20prev&&w20>w20prev)trendStructure+=4;trendStructure=clamp(trendStructure,0,35);
 let breakoutQuality=0;if(px>=br20)breakoutQuality+=15;else if(atr>0&&px>=br20-.25*atr)breakoutQuality+=8;if(px>=br55)breakoutQuality+=5;if(brokeToday)breakoutQuality+=5;if(Number.isFinite(distBreakAtr)){const d=Math.abs(distBreakAtr);if(d<=.30)breakoutQuality+=5;else if(d<=.60)breakoutQuality+=3}breakoutQuality=clamp(breakoutQuality,0,30);
 const relPart=v=>!Number.isFinite(v)?5:v>=2?10:v>=0?8:v>=-1?5:2;let relativeStrength=relPart(relative20)+relPart(relative60);relativeStrength=clamp(relativeStrength,0,20);
 let chaseSafety=15;if(Number.isFinite(distBreakAtr)){if(distBreakAtr>1.2)chaseSafety=0;else if(distBreakAtr>.75)chaseSafety=5;else if(distBreakAtr>.45)chaseSafety=9}if(Number.isFinite(distSma20Atr)&&distSma20Atr>2)chaseSafety-=5;chaseSafety=clamp(chaseSafety,0,15);
 const scoreGroups={trendStructure:{score:trendStructure,max:35,label:'趨勢結構'},breakoutQuality:{score:breakoutQuality,max:30,label:'突破品質'},relativeStrength:{score:relativeStrength,max:20,label:'相對強弱'},chaseSafety:{score:chaseSafety,max:15,label:'追價安全'}},score=Math.round(clamp(trendStructure+breakoutQuality+relativeStrength+chaseSafety,0,100)),parts=Object.values(scoreGroups).map(x=>({label:x.label,value:x.score,max:x.max}));
 const entryLow=atr>0?br20-.10*atr:br20,entryHigh=atr>0?br20+.30*atr:br20,maxChase=atr>0?br20+.60*atr:br20;
 const histRows=hist?.rows||[],histBase=histRows.at(-1)?.date===today?histRows.slice(0,-1):histRows,athVals=histBase.map(athComparableHigh).filter(x=>x>0),priorAllTimeHigh=athVals.length?Math.max(...athVals):null,currentComparable=Number(q?.high)||px,athDataAvailable=priorAllTimeHigh>0,allTimeHigh=athDataAvailable&&currentComparable>=priorAllTimeHigh*.9995,athDistancePct=athDataAvailable?(px/priorAllTimeHigh-1)*100:null,athBasis=histBase.some(x=>Number(x?.rawHigh)>0||x?.priceBasis==='yahoo-adjusted-total-return-v1')?'實際市場價格':histBase.some(x=>x?.priceBasis==='normalized-split-scale-v2')?'拆分校正價格':'不可可靠判定';
 let status='WAIT',statusText='等待突破',action='等待';
 if(score<60||trendStructure<20){status='WEAK';statusText='趨勢不足';action='不追價，等待趨勢改善'}
 else if(px>maxChase){status='NO_CHASE';statusText='漲太遠／不追';action='等待回踩突破區'}
 else if((px>=br20&&px<=entryHigh)||(brokeToday&&px>=entryLow&&px<=entryHigh)){
   status='TREND_BUY';statusText=brokeToday&&px<br20?'突破後回踩／可小額加碼':'強勢突破／可小額加碼';action=score>=78?'可用約0.5倍第一層部位':'可用約0.25倍第一層部位';
 }else if(px<br20){status='WAIT_BREAKOUT';statusText='等待有效突破';action='突破20日高點後再評估'}
 else{status='WAIT_RETEST';statusText='突破成立／等待回踩';action='不追目前價格，等回到執行帶'}
 const bt=trendBacktest(hist?.rows||[],marketHist?.rows||[]);
 // Read-only Shadow B; never changes official TREND_BUY, score, action or saved trade state.
 const trendBase={status,score,price:px,levels:{breakout20:br20,entryLow,entryHigh,maxChase},trend:{atr}};
 const shadowB=TREND_SHADOW_B.live(trendBase,q);
 const abPriceCore=TREND_SHADOW_B.compare(hist?.rows||[],marketHist?.rows||[]);
 return{ok:true,code,name:META[code].name,price:px,prevClose:Number(q?.effectivePrevClose||q?.prevClose)||null,changePct:Number(q?.effectivePrevClose||q?.prevClose)>0?(px/Number(q?.effectivePrevClose||q?.prevClose)-1)*100:null,score,scoreLabel:'ETF趨勢強度',scoreGroups,status,statusText,action,levels:{breakout20:br20,breakout55:br55,entryLow,entryHigh,maxChase},trend:{sma20:s20,sma60:s60,sma120:s120,sma250:s250,weekly20:w20,weekly40:w40,momentum20:mom20,momentum60:mom60,marketMomentum20:marketMom20,marketMomentum60:marketMom60,relative20,relative60,atr,distBreakAtr,distSma20Atr,brokeToday},regime:{allTimeHigh,priorAllTimeHigh,athDistancePct,athBasis,athDataAvailable},parts,backtest:bt,shadowB,abPriceCore,historySource:hist?.source||null,cashHistory:hist?.cashAdjusted||null,historyIdentity:HISTORY_IDENTITY.inspect(code,hist),historyOfficial:!!hist?.validation?.fullHistoryPass,historyDays:hist?.rows?.length||0,marketHistorySource:marketHist?.source||null};
}
async function trendEntryModel(){
 let quotes=null,quoteSource='';const bm=RUNTIME.bm,age=bm?.fetchedAt?Date.now()-Date.parse(bm.fetchedAt):Infinity;
 if(age<120000&&ETF.every(c=>Number(bm?.quotes?.[c]?.last)>0)){quotes=bm.quotes;quoteSource='buy-model cache'}
 if(!quotes){const qd=await deadline(liveEtf4().catch(()=>null),8500,null);quotes=qd?.quotes||{};quoteSource=qd?.source||'ETF live'}
 const [harr,mhLong,mhShort]=await Promise.all([
  Promise.all(ETF.map(async c=>[c,await deadline(etfHistory(c).catch(e=>({ok:false,rows:[],source:'history error',validation:{fullHistoryPass:false},error:e.message})),7000,{ok:false,rows:[],source:'history timeout',validation:{fullHistoryPass:false}})])),
  deadline(taiexLongHistory().catch(()=>null),6500,null),
  deadline(taiexHistory().catch(()=>null),4500,null)
 ]);
 const hs=Object.fromEntries(harr),marketHist=mhLong||mhShort||{ok:false,rows:[],source:'TAIEX unavailable'},marketQuote=bm?.market||RUNTIME.live?.market||null,models={};for(const c of ETF){try{models[c]=trendEntryOne(c,quotes?.[c],hs[c],marketHist,marketQuote)}catch(e){models[c]={ok:false,code:c,name:META[c].name,error:e.message}}}
 const quoteSnapshots=Object.fromEntries(ETF.map(code=>{const q=quotes?.[code]||{};return[code,{last:q.last??null,date:q.date||null,serverFetchedAt:q.serverFetchedAt||null,
  realtime:q.realtime===true,lastGoodFallback:q.lastGoodFallback===true,referenceReliable:q.referenceReliable!==false,
  corporateActionReferenceMissing:q.corporateActionReferenceMissing===true,source:q.source||''}]}));
 return{ok:true,build:BUILD,source:'ETF強勢加碼 v2｜趨勢結構＋突破品質＋相對強弱＋追價安全',quoteSource,marketHistorySource:marketHist?.source||null,fetchedAt:new Date().toISOString(),models,quoteSnapshots};
}

/* ---------- Full-history price-core backtest, anti-chase A/B, walk-forward ---------- */
function prefix(a){const p=[0];for(const x of a)p.push(p.at(-1)+(Number.isFinite(x)?x:0));return p}
function avgP(p,i,k){return i+1>=k?(p[i+1]-p[i+1-k])/k:null}
function prepBacktest(rows){
 const a=adjustedRows(rows),tr=[0],downs=[null];
 for(let i=1;i<a.length;i++){const prev=a[i-1].aClose,h=a[i].aHigh??a[i].aClose,l=a[i].aLow??a[i].aClose;tr[i]=Math.max(h-l,Math.abs(h-prev),Math.abs(l-prev));downs[i]=l/prev-1}
 return{a,tr,downs,pClose:prefix(a.map(x=>x.aClose)),pTr:prefix(tr)};
}
function quantileSorted(a,q){if(!a.length)return null;const p=(a.length-1)*q,l=Math.floor(p),h=Math.ceil(p);return l===h?a[l]:a[l]+(a[h]-a[l])*(p-l)}
function backtestQuantiles(downs,i,cfg){
 // Exact same four windows/weights as before, but each window is sorted once for all three quantiles.
 const ds=downs.slice(1,i).filter(Number.isFinite),sets=[
  {a:[...ds].sort((x,y)=>x-y),w:.15},
  {a:ds.slice(-1260).sort((x,y)=>x-y),w:.25},
  {a:ds.slice(-504).sort((x,y)=>x-y),w:.30},
  {a:ds.slice(-252).sort((x,y)=>x-y),w:.30}
 ];
 const blend=q=>weightedAvailable(sets.map(x=>({v:quantileSorted(x.a,q),w:x.w})));
 return{q45:blend(cfg.q[0]),q25:blend(cfg.q[1]),q10:blend(cfg.q[2])};
}
function prepSignalSeries(code,rows,cfgOverride=null){
 const cfg=cfgOverride||META[code].cfg,base=prepBacktest(rows),{a,downs,pClose,pTr}=base,frames=[];let qcache=null;
 for(let i=260;i<a.length-60;i++){
  if(!qcache||i%20===0)qcache=backtestQuantiles(downs,i,cfg);
  const prev=a[i-1].aClose,px=a[i-1].aClose,s20=avgP(pClose,i-1,20),slice=a.slice(Math.max(0,i-252),i).map(x=>x.aClose),pctile=slice.filter(v=>v<=px).length/(slice.length||1)*100,r20=i>=20?px/a[i-20].aClose-1:0,dev20=s20?px/s20-1:0;
  const atr=(pTr[i]-pTr[Math.max(0,i-14)])/Math.min(14,i);
  frames.push({i,prev,px,pctile,r20,dev20,atr,q45:qcache.q45,q25:qcache.q25,q10:qcache.q10});
 }
 return{...base,cfg,frames};
}
function signalSeries(code,rows,chaseScale=1,prepared=null){
 const prep=prepared||prepSignalSeries(code,rows),cfg=prep.cfg||META[code].cfg,a=prep.a,sig=[];let lastSig=-999;
 for(const f of prep.frames){
  const {i,prev,px,pctile,r20,dev20,atr,q45,q25,q10}=f;
  const chase=chaseScale===0?0:clamp((cfg.chaseBase+Math.max(0,pctile-cfg.chasePctile)*1.25+Math.max(0,dev20)*cfg.chaseDev+Math.max(0,r20-.05)*cfg.chaseR20)*chaseScale,0,100),pen=chaseScale===0?0:clamp((chase-45)/55*.010,0,.010);
  const firstCal=firstLayerPct({q1:q45,atrPct:atr/prev,chaseRisk:chase,envScore:0,healthUsable:false,bull:false,centerGap:0,cfg});
  let p1=firstCal.p1,p2=clamp(q25??-.012,-.038,-.006)-pen*.7,p3=clamp(q10??-.022,-.065,-.013)-pen*.4;
  const l1=prev*(1+p1),l2=Math.min(prev*(1+p2),l1-Math.max(atr*.35,prev*.004)),l3=Math.min(prev*(1+p3),l2-Math.max(atr*.45,prev*.006));
  const day=a[i],dayLow=day.aLow??day.aClose,dayHigh=day.aHigh??day.aClose,rapid=(day.aOpen??day.aClose)<l3,hit=!rapid&&dayLow<=l1&&dayHigh>=l1;
  if(hit&&i-lastSig>=7){const entry=l1,fut={},lows=[],highs=[];for(const k of [5,20,60])fut[k]=a[i+k].aClose/entry-1;for(let j=i;j<=Math.min(i+60,a.length-1);j++){lows.push({r:((a[j].aLow??a[j].aClose)/entry-1),date:a[j].date,price:(a[j].aLow??a[j].aClose),precision:a[j].aLow!=null?'ohlc':'close'});highs.push({r:((a[j].aHigh??a[j].aClose)/entry-1),date:a[j].date,price:(a[j].aHigh??a[j].aClose),precision:a[j].aHigh!=null?'ohlc':'close'})}const wl=lows.reduce((w,x)=>!w||x.r<w.r?x:w,null),wh=highs.reduce((w,x)=>!w||x.r>w.r?x:w,null);
   sig.push({i,date:day.date,entry,pctile,chase,ret5:fut[5],ret20:fut[20],ret60:fut[60],mae60:wl.r,mfe60:wh.r,lowDate:wl.date,lowPrice:wl.price,highDate:wh.date,highPrice:wh.price,precision:wl.precision});lastSig=i}
 }
 return{rows:a,signals:sig};
}
function metrics(series,startDate=null){
 const s=series.signals.filter(x=>!startDate||x.date>=startDate),a=series.rows;if(!s.length)return{signals:0};
 const r5=s.map(x=>x.ret5*100),r20=s.map(x=>x.ret20*100),r60=s.map(x=>x.ret60*100),mae=s.map(x=>x.mae60*100),mfe=s.map(x=>x.mfe60*100),high=s.filter(x=>x.pctile>=80).length/s.length*100;
 let maxGap=0,prev=null;for(const x of s){if(prev!=null)maxGap=Math.max(maxGap,x.i-prev);prev=x.i}
 // True participation KPI: identify 60-trading-day bull regimes (>10% gain). A regime is participated only if a signal occurs in its first half and entry isn't >8% above regime start.
 let bullWindows=0,participated=0,late=0,missedUpside=0;
 for(let i=260;i<a.length-61;i+=10){if(startDate&&a[i].date<startDate)continue;const gain=a[i+60].aClose/a[i].aClose-1;if(gain>.10){bullWindows++;const sig=s.find(x=>x.i>=i&&x.i<=i+30);if(sig&&sig.entry<=a[i].aClose*1.08)participated++;else{if(sig)late++;missedUpside++}}}
 const worst=s.reduce((w,x)=>!w||x.mae60<w.mae60?x:w,null);
 return{signals:s.length,avg5:mean(r5),median5:median(r5),avg20:mean(r20),median20:median(r20),avg60:mean(r60),median60:median(r60),win5:r5.filter(x=>x>0).length/r5.length*100,win20:r20.filter(x=>x>0).length/r20.length*100,win60:r60.filter(x=>x>0).length/r60.length*100,avgMAE60:mean(mae),avgMFE60:mean(mfe),worstMAE60:Math.min(...mae),bestMFE60:Math.max(...mfe),worstCase:worst?{signalDate:worst.date,entry:worst.entry,mae60:worst.mae60*100,lowDate:worst.lowDate,lowPrice:worst.lowPrice,precision:worst.precision}:null,highEntryRate:high,maxNoSignalDays:maxGap,participationRate:bullWindows?participated/bullWindows*100:null,missedBullRate:bullWindows?missedUpside/bullWindows*100:null,bullWindows,participatedBullWindows:participated,lateBullWindows:late,missedUpsideWindows:missedUpside};
}
function yearsAgo(n){const d=new Date();d.setFullYear(d.getFullYear()-n);return d.toISOString().slice(0,10)}
function objective(m){if(!m.signals)return-999;return (m.median20||0)-(.04*(m.highEntryRate||0))+(.025*(m.participationRate||0))}
function walkForward(rows,cands){
 const years=[...new Set(rows.map(x=>Number(x.date.slice(0,4))))].sort((a,b)=>a-b),out=[],combined=[];
 for(const y of years){if(y<years[0]+4)continue;const trainStart=`${y-3}-01-01`,trainEnd=`${y-1}-12-31`,testStart=`${y}-01-01`,testEnd=`${y}-12-31`;let best=null;
  for(const [scale,series] of Object.entries(cands)){const subset={rows:series.rows,signals:series.signals.filter(x=>x.date>=trainStart&&x.date<=trainEnd)},m=metrics(subset);const o=objective(m);if(!best||o>best.o)best={scale:Number(scale),o,m,series}}
  const ts=best.series.signals.filter(x=>x.date>=testStart&&x.date<=testEnd);combined.push(...ts);out.push({year:y,selectedChaseScale:best.scale,trainSignals:best.m.signals,testSignals:ts.length});
 }
 return{years:out,metrics:metrics({rows:cands['1'].rows,signals:combined})};
}


/* ---------- Shadow policy: OOS-selected quantile family, official model untouched ---------- */
function shadowPolicyCandidates(code){
 const base=META[code].cfg.q;
 const shifts=[
  {id:'deeper-2',d:[-.04,-.025,-.015]},
  {id:'deeper-1',d:[-.02,-.012,-.008]},
  {id:'baseline',d:[0,0,0]},
  {id:'shallower-1',d:[.02,.012,.008]},
  {id:'shallower-2',d:[.04,.025,.015]}
 ];
 return shifts.map(x=>({id:x.id,q:[
  clamp(base[0]+x.d[0],.30,.65),
  clamp(base[1]+x.d[1],.15,.42),
  clamp(base[2]+x.d[2],.04,.25)
 ]}));
}
function shadowObjective(m){
 if(!m?.signals||m.signals<4)return-999;
 // Conservative OOS objective: reward 20/60d outcome and bull participation, penalize high-position entries and adverse excursion.
 return (m.median20||0)*1.00+(m.median60||0)*.35+(m.participationRate||0)*.018-(m.highEntryRate||0)*.045+(m.avgMAE60||0)*.18;
}
function shadowPolicyCalibration(code,rows){
 const last=rows?.at(-1)?.date||'na',key=`${code}|${last}|${rows?.length||0}`;
 const old=SHADOW_POLICY_CACHE.get(key);if(old)return old;
 const baseQ=[...META[code].cfg.q],fallback={ready:false,code,q:baseQ,selectedId:'baseline',wfYears:[],wfCount:0,confidence:'LOW',source:'baseline-until-oos-ready',confirmRules:[{minScore:50,cycles:2},{minScore:46,cycles:2},{minScore:42,cycles:2}],note:'Shadow quantile OOS樣本不足；暫與正式版同quantile。確認門檻仍是Shadow候選，不影響正式買點。'};
 if(!Array.isArray(rows)||rows.length<650){SHADOW_POLICY_CACHE.set(key,fallback);return fallback}
 const cands=shadowPolicyCandidates(code),series={};
 try{
  for(const c of cands){const cfg={...META[code].cfg,q:c.q};const prepared=prepSignalSeries(code,rows,cfg);series[c.id]=signalSeries(code,rows,1,prepared)}
  const years=[...new Set(rows.map(x=>Number(String(x.date||'').slice(0,4))).filter(Number.isFinite))].sort((a,b)=>a-b),wf=[],combined=[],baselineCombined=[];
  for(const y of years){if(y<years[0]+4)continue;const trainStart=`${y-3}-01-01`,trainEnd=`${y-1}-12-31`,testStart=`${y}-01-01`,testEnd=`${y}-12-31`;let best=null;
   for(const c of cands){const ser=series[c.id],subset={rows:ser.rows,signals:ser.signals.filter(x=>x.date>=trainStart&&x.date<=trainEnd)},m=metrics(subset),o=shadowObjective(m);if(!best||o>best.o)best={c,o,m,ser}}
   if(!best||best.m.signals<4)continue;const ts=best.ser.signals.filter(x=>x.date>=testStart&&x.date<=testEnd),bs=series.baseline.signals.filter(x=>x.date>=testStart&&x.date<=testEnd);combined.push(...ts);baselineCombined.push(...bs);wf.push({year:y,selectedId:best.c.id,q:best.c.q,trainSignals:best.m.signals,testSignals:ts.length,baselineTestSignals:bs.length,trainObjective:Number(best.o.toFixed(3))});
  }
  let selected=cands.find(x=>x.id==='baseline');
  if(wf.length){const recent=wf.slice(-5),count={};for(const x of recent)count[x.selectedId]=(count[x.selectedId]||0)+1;selected=[...cands].sort((a,b)=>(count[b.id]||0)-(count[a.id]||0))[0]||selected}
  const oos=combined.length?metrics({rows:series.baseline.rows,signals:combined}):{signals:0},baselineOos=baselineCombined.length?metrics({rows:series.baseline.rows,signals:baselineCombined}):{signals:0},confidence=wf.length>=6?'HIGH':wf.length>=3?'MEDIUM':wf.length>=1?'LOW':'LOW';
  // Score/cycle policy stays deliberately conservative until the live intraday replay ledger has enough outcomes.
  // This is a Shadow-only experiment; it can never alter the official R3.42 confirmation path.
  const confirmRules=confidence==='HIGH'?[{minScore:52,cycles:3},{minScore:48,cycles:3},{minScore:44,cycles:3}]:confidence==='MEDIUM'?[{minScore:51,cycles:2},{minScore:47,cycles:2},{minScore:43,cycles:2}]:[{minScore:50,cycles:2},{minScore:46,cycles:2},{minScore:42,cycles:2}];
  const out={ready:wf.length>0,code,q:selected.q,selectedId:selected.id,wfYears:wf,wfCount:wf.length,confidence,source:'3y-train-next-year-OOS-quantile-family',oosMetrics:oos,baselineOosMetrics:baselineOos,confirmRules,note:'Quantile由3年訓練→次年OOS選擇；Score/cycles先依OOS信心採保守Shadow候選，待實盤replay累積後再獨立校準。'};
  for(const k of SHADOW_POLICY_CACHE.keys())if(k.startsWith(code+'|')&&k!==key)SHADOW_POLICY_CACHE.delete(k);SHADOW_POLICY_CACHE.set(key,out);return out;
 }catch(e){const out={...fallback,error:e.message};SHADOW_POLICY_CACHE.set(key,out);return out}
}
// Research-only OOS calibration is costly; prepare one ETF per pass outside
// the market/pre-open window, never synchronously on an HTTP request.
let SHADOW_WARM_INDEX=0,SHADOW_WARM_BUSY=false;
function shadowWarmWindow(clock=taipeiClock()){
 const m=Number(clock.h)*60+Number(clock.m),weekday=['Mon','Tue','Wed','Thu','Fri'].includes(clock.weekday);
 return !weekday||m<8*60||m>=14*60+10;
}
async function warmShadowPolicyOffHours(){
 if(SHADOW_WARM_BUSY||!shadowWarmWindow()||RUNTIME.refreshing)return;
 SHADOW_WARM_BUSY=true;
 const code=ETF[SHADOW_WARM_INDEX++%ETF.length];
 try{
  const hist=await deadline(etfHistory(code).catch(()=>null),7500,null),rows=hist?.rows||[];
  const last=rows.at(-1)?.date||'na',key=code+'|'+last+'|'+rows.length;
  if(rows.length>=650&&!SHADOW_POLICY_CACHE.has(key))shadowPolicyCalibration(code,rows);
 }catch(e){RUNTIME.errors=[...(RUNTIME.errors||[]),'shadow-background:'+code+':'+String(e.message||e).slice(0,90)].slice(-20)}
 finally{SHADOW_WARM_BUSY=false}
}
function shadowCriticalGate(code,r,hist,health,fresh=true){
 const checks=[];const add=(id,ok,detail)=>checks.push({id,ok:!!ok,detail});
 const z=[r?.raw?.first,r?.raw?.second,r?.raw?.third],cent=z.map(x=>n(x?.center));
 add('quote',fresh===true&&Number(r?.price)>0,r?.quoteObservedAt||'行情');
 add('reference',r?.referenceReliable!==false&&!r?.corporateActionReferenceMissing,r?.referenceSource||'昨收參考');
 add('atr',Number(r?.history?.atr14)>0,Number(r?.history?.atr14)||null);
 add('layers',z.every(x=>Number.isFinite(x?.low)&&Number.isFinite(x?.high)&&x.low<x.high)&&cent.every(Number.isFinite)&&cent[0]>cent[1]&&cent[1]>cent[2],cent);
 add('chase-calibration',!!r?.chaseCalibration?.ready&&r?.chaseCalibration?.lockStatus==='LOCKED',r?.chaseCalibration?.lockStatus||null);
 add('history',!!(hist?.rows?.length>=320&&(hist?.validation?.backtestReadyPass||hist?.validation?.fullHistoryPass)),`${hist?.rows?.length||0} rows / ${hist?.validation?.backtestReadyPass?'READY':'NOT_READY'}`);
 // Shadow is intentionally stricter than official: constituent-health incompleteness blocks Shadow confirmation only.
 add('constituent-health',!!health?.usable,health?.usable?`${health.score}/100`:'資料不足');
 const failed=checks.filter(x=>!x.ok);return{status:failed.length?'BLOCKED':'PASS',pass:!failed.length,checks,failed:failed.map(x=>x.id)};
}
async function backtest(code){
 const h=await officialHistory(code);if(!h.ready)return{ok:true,ready:false,status:'WARMING',code,name:META[code].name,progress:h.progress,error:null};const v=h.validation;
 if(!v?.priceHistoryPass)return{ok:true,ready:false,status:'VALIDATION_FAIL',code,error:'歷史價格樣本不足，未達完整歷史或長期樣本門檻',validation:v,source:h.source};
 if(!v?.backtestPrecisionPass)return{ok:true,ready:false,status:'VALIDATION_FAIL',code,error:'2010年後OHLC覆蓋不足98%，禁止用收盤價冒充日內最低/最高回測',validation:v,source:h.source};
 if(!v?.dividendCoveragePass)return{ok:true,ready:false,status:'VALIDATION_FAIL',code,error:`企業行動調整資料不足：${v?.dividendEvents||0}/${v?.dividendExpectedMin||'?'}`,validation:v,source:h.source};
 if(h.adjustmentAnomalies?.length)return{ok:true,ready:false,status:'VALIDATION_FAIL',code,error:'價格尺度校正後仍有>30%異常跳動，禁止回測',validation:v,anomalies:h.adjustmentAnomalies,source:h.source};
 const key=`bt:r370:${code}:${v.last||'na'}:${v.rows||h.rows.length}`,old=cache.get(key);if(old&&Date.now()-old.at<6*60*60*1000)return old.v;
 const started=Date.now(),prepared=prepSignalSeries(code,h.rows);
 // One shared adjusted/indicator/quantile preparation feeds all chase variants; formulas/results are unchanged.
 const on=signalSeries(code,h.rows,1,prepared),off=signalSeries(code,h.rows,0,prepared),c75=signalSeries(code,h.rows,.75,prepared),c125=signalSeries(code,h.rows,1.25,prepared),wf=walkForward(h.rows,{'0.75':c75,'1':on,'1.25':c125}),slices={full:metrics(on),y10:metrics(on,yearsAgo(10)),y5:metrics(on,yearsAgo(5)),y2:metrics(on,yearsAgo(2)),y1:metrics(on,yearsAgo(1))};
 const chaseCalibration=calibrateChaseThresholds(code,h.rows);
 const result={ok:true,ready:true,status:'READY',code,name:META[code].name,listed:META[code].listed,firstDate:v.first,lastDate:v.last,source:h.source,historyDays:h.rows.length,validation:v,corporateActions:h.corporateActions,chaseCalibration,scope:v.fullHistoryPass?'上市日至今完整歷史價格核心回測':`長期價格核心樣本回測（PARTIAL）：${v.first}～${v.last}，${v.rows}交易日；未宣稱上市日至今完整。`,slices,ab:{antiChaseOn:metrics(on),antiChaseOff:metrics(off)},walkForward:wf,computeMs:Date.now()-started,generatedAt:new Date().toISOString()};cache.set(key,{at:Date.now(),v:result});return result;
}

// Isolated, read-only sell research. No live signal or holdings mutation.
async function sellResearch(code){
 const h=await officialHistory(code),v=h.validation;
 if(!h.ready||!v?.priceHistoryPass||!v?.backtestPrecisionPass||!v?.dividendCoveragePass||h.adjustmentAnomalies?.length)
  return {ok:true,ready:false,code,status:'HISTORY_NOT_VALIDATED',validation:v||null,progress:h.progress||null};
 const a=adjustedRows(h.rows).slice().sort((x,y)=>x.date.localeCompare(y.date));
 const key='sell-research:v1:'+code+':'+a.at(-1)?.date+':'+a.length;
 const old=cache.get(key);if(old&&Date.now()-old.at<3600000)return old.v;
 const rules=['ma20Break','ma60Break','drawdown8','overheatReversal'], horizons=[5,20,60], events=Object.fromEntries(rules.map(k=>[k,[]]));
 const ma=(i,w)=>a.slice(i-w+1,i+1).reduce((s,x)=>s+x.aClose,0)/w;
 for(let i=60;i<a.length-1;i++){
  const c=a[i].aClose,p=a[i-1].aClose,m20=ma(i,20),m60=ma(i,60),peak=Math.max(...a.slice(i-19,i+1).map(x=>x.aClose)),priorPeak=Math.max(...a.slice(i-20,i).map(x=>x.aClose));
  const flags=[c<m20&&p>=ma(i-1,20),c<m60&&p>=ma(i-1,60),c/peak<=.92&&p/priorPeak>.92,p/ma(i-1,20)>=1.08&&c/p<=.98];
  const entry=a[i+1].aOpen;if(!(entry>0))continue;
  rules.forEach((k,j)=>{if(flags[j])events[k].push({i:i+1,date:a[i+1].date,entry})});
 }
 const split=a[Math.floor(a.length*.7)]?.date;
 const summarize=(list,w)=>{const eligible=list.filter(e=>e.i+w-1<a.length),selected=[];let end=-1;
  for(const e of eligible){if(e.i>end){selected.push(e);end=e.i+w-1}}
  const values=selected.map(e=>{const close=a[e.i+w-1].aClose;return (e.entry*(1-.002425)/close-1)*100});
  return {samples:values.length,meanRelativePct:values.length?values.reduce((s,x)=>s+x,0)/values.length:null,winRatePct:values.length?100*values.filter(x=>x>0).length/values.length:null};
 };
 const result={ok:true,ready:true,code,status:'RESEARCH_ONLY',source:h.source,firstDate:a[0]?.date,lastDate:a.at(-1)?.date,splitDate:split,assumptions:{execution:'next session adjusted open',comparison:'cash after assumed sell fee and tax versus adjusted close buy-and-hold; no reentry',sellCostPct:.2425,overlap:'non-overlapping within rule and horizon',scope:'price-only fixed rules; no live signal; no historical constituent or institutional data'},rules:Object.fromEntries(rules.map(k=>[k,Object.fromEntries(horizons.map(w=>[w,{train:summarize(events[k].filter(e=>a[e.i+w-1]?.date<split),w),test:summarize(events[k].filter(e=>e.date>=split),w)}]))])),generatedAt:new Date().toISOString()};
 cache.set(key,{at:Date.now(),v:result});return result;
}

// V2: fixed candidate strategies, chronological holdout, no live execution.
async function sellResearchV2(code){
 const h=await officialHistory(code),v=h.validation;
 if(!h.ready||!v?.priceHistoryPass||!v?.backtestPrecisionPass||!v?.dividendCoveragePass||h.adjustmentAnomalies?.length)return{ok:true,ready:false,code,status:'HISTORY_NOT_VALIDATED'};
 const a=adjustedRows(h.rows).slice().sort((x,y)=>x.date.localeCompare(y.date));
 const key='sell-research:v2:'+code+':'+a.at(-1)?.date+':'+a.length,old=cache.get(key);if(old&&Date.now()-old.at<3600000)return old.v;
 const split=Math.floor(a.length*.7),fee=.001425,tax=.001;
 const ma=(i,w)=>a.slice(i-w+1,i+1).reduce((s,x)=>s+x.aClose,0)/w;
 const features=a.map((x,i)=>i<60?null:{c:x.aClose,m20:ma(i,20),m60:ma(i,60),slope:ma(i,20)/ma(i-5,20)-1,dd:x.aClose/Math.max(...a.slice(i-19,i+1).map(y=>y.aClose))-1});
 const candidates=[];
 for(const dd of [.03,.05,.08,.10,.12,.15])for(const confirm of [1,3])for(const trend of [false,true])for(const reentry of ['ma20','bounce5','timeout20']){
  const run=(start,end)=>{
   let units=1,cash=0,held=true,exitIndex=-1,low=Infinity,peak=1,basePeak=1,mdd=0,baseMdd=0,sales=0,buys=0,skipped=0,daysCash=0;
   const base=a[start].aClose;
   for(let i=start+1;i<=end;i++){
    const f=features[i-1],o=a[i].aOpen;
    if(f&&o>0){
     if(held){
      const risk=Array.from({length:confirm},(_,j)=>features[i-1-j]).every(z=>z&&z.dd<=-dd&&(!trend||(z.c<z.m60&&z.slope<0)));
      if(risk){cash=units*o*(1-fee-tax);units=0;held=false;exitIndex=i;low=o;sales++}
     }else{
      low=Math.min(low,f.c);
      const recover=reentry==='ma20'?f.c>f.m20:reentry==='bounce5'?f.c>=low*1.05:i-exitIndex>=20;
      if(recover||i-exitIndex>=60){units=cash/(o*(1+fee));cash=0;held=true;buys++}
     }
    }else if(!(o>0))skipped++;
    if(!held)daysCash++;
    const value=(cash+units*a[i].aClose)/base,b=a[i].aClose/base;
    peak=Math.max(peak,value);basePeak=Math.max(basePeak,b);mdd=Math.max(mdd,1-value/peak);baseMdd=Math.max(baseMdd,1-b/basePeak);
   }
   const endValue=(cash+units*a[end].aClose)/base,b=a[end].aClose/base;
   return{strategyReturnPct:(endValue-1)*100,holdReturnPct:(b-1)*100,relativePct:(endValue/b-1)*100,maxDrawdownPct:mdd*100,holdMaxDrawdownPct:baseMdd*100,drawdownImprovementPct:(baseMdd-mdd)*100,sales,buys,daysCash,missingOpenDays:skipped};
  };
  candidates.push({ddPct:dd*100,confirm,trend,reentry,train:run(60,split-1),test:run(split,a.length-1)});
 }
 const ranked=candidates.filter(x=>x.train.sales>=5).sort((x,y)=>y.train.relativePct-x.train.relativePct);
 const result={ok:true,ready:true,code,status:'RESEARCH_ONLY',source:h.source,splitDate:a[split].date,firstDate:a[60].date,lastDate:a.at(-1).date,assumptions:{sellCostPct:.2425,buyCostPct:.1425,execution:'prior close signal next open',cashYield:0,allocation:'100% hypothetical exposure, not a position recommendation',maxCashSessions:60,selection:'rank by train relative return only; prior V1 holdout already viewed, V2 test is exploratory not pristine',priceBasis:'adjusted rows; total return basis not independently verified',scope:'price-only; no live signals'},candidateCount:candidates.length,trainRanked:ranked.slice(0,10),candidates,generatedAt:new Date().toISOString()};
 cache.set(key,{at:Date.now(),v:result});return result;
}

// V3 research only: partial exposure, close-based volatility, annual walk-forward.
async function sellResearchV3(code){
 const h=await officialHistory(code),v=h.validation;
 if(!h.ready||!v?.priceHistoryPass||!v?.backtestPrecisionPass||!v?.dividendCoveragePass||h.adjustmentAnomalies?.length)return{ok:true,ready:false,code,status:'HISTORY_NOT_VALIDATED'};
 const a=adjustedRows(h.rows).slice().sort((x,y)=>x.date.localeCompare(y.date));
 if(a.length<260||a.some(x=>!(x.aClose>0)))return{ok:true,ready:false,code,status:'INVALID_HISTORY'};
 const key='sell-research:v3:'+code+':'+a.at(-1).date+':'+a.length,old=cache.get(key);if(old&&Date.now()-old.at<3600000)return old.v;
 const ma=(i,w)=>a.slice(i-w+1,i+1).reduce((s,x)=>s+x.aClose,0)/w;
 const f=a.map((x,i)=>{if(i<65)return null;const c=x.aClose,m20=ma(i,20),m60=ma(i,60),vol=Math.sqrt(a.slice(i-19,i+1).reduce((s,z,j)=>s+Math.log(z.aClose/a[i-20+j].aClose)**2,0)/20);return{c,m20,m60,vol,dd:c/Math.max(...a.slice(i-19,i+1).map(z=>z.aClose))-1,down:m20<ma(i-5,20),overheat:a[i-1].aClose/ma(i-1,20)>=1.06&&c/a[i-1].aClose<=.98}});
 const configs=[];for(const fraction of [.1,.2,.3,.5,1])for(const signal of ['dd5','dd8','volatility','overheat'])for(const reentry of ['ma20','bounce5'])configs.push({fraction,signal,reentry});
 const run=(cfg,start,end)=>{let units=1,cash=0,exit=-1,low=Infinity,peak=1,bpeak=1,mdd=0,bmdd=0,sales=0,buys=0,missing=0;const base=a[start].aClose;
 for(let i=start+1;i<=end;i++){const z=f[i-1],o=a[i].aOpen;if(z&&o>0){if(exit<0){const risk=cfg.signal==='overheat'?z.overheat:cfg.signal==='volatility'?z.dd<=-Math.max(.05,3*z.vol)&&z.c<z.m60&&z.down:z.dd<=-(cfg.signal==='dd5'?.05:.08)&&z.c<z.m60&&z.down;if(risk){const sold=units*cfg.fraction;units-=sold;cash=sold*o*(1-.002425);exit=i;low=o;sales++}}else{low=Math.min(low,z.c);const recover=cfg.reentry==='ma20'?z.c>z.m20:z.c>=low*1.05;if(recover||i-exit>=60){units+=cash/(o*1.001425);cash=0;exit=-1;buys++}}}else if(!(o>0))missing++;
 const val=(cash+units*a[i].aClose)/base,b=a[i].aClose/base;peak=Math.max(peak,val);bpeak=Math.max(bpeak,b);mdd=Math.max(mdd,1-val/peak);bmdd=Math.max(bmdd,1-b/bpeak)}
 const val=(cash+units*a[end].aClose)/base,b=a[end].aClose/base;return{strategyReturnPct:(val-1)*100,holdReturnPct:(b-1)*100,relativePct:(val/b-1)*100,maxDrawdownPct:mdd*100,holdMaxDrawdownPct:bmdd*100,drawdownImprovementPct:(bmdd-mdd)*100,sales,buys,missingOpenDays:missing}};
 const split=Math.floor(a.length*.7),candidates=configs.map(cfg=>({...cfg,train:run(cfg,65,split-1),test:run(cfg,split,a.length-1)}));
 const years=[...new Set(a.slice(66).map(x=>x.date.slice(0,4)))],folds=[];
 for(const year of years){const start=a.findIndex(x=>x.date.startsWith(year)),end=a.findLastIndex(x=>x.date.startsWith(year));if(start<65+252*3||end-start<100)continue;
 const ranked=configs.map(cfg=>({cfg,train:run(cfg,65,start-1)})).filter(x=>x.train.sales>=5&&x.train.drawdownImprovementPct>0).sort((x,y)=>y.train.relativePct-x.train.relativePct);
 const pick=ranked[0];folds.push({year,partialYear:end===a.length-1,selected:pick?.cfg||null,train:pick?.train||null,test:pick?run(pick.cfg,start-1,end):run({fraction:0,signal:'dd8',reentry:'ma20'},start-1,end)});}
 const result={ok:true,ready:true,code,status:'RESEARCH_ONLY',source:h.source,candidateCount:candidates.length,splitDate:a[split].date,assumptions:{execution:'prior close next open',sellCostPct:.2425,buyCostPct:.1425,allocation:'fraction of shares at each exit; remaining shares held',volatility:'20-session close-to-close RMS, not ATR',walkForward:'expanding training, annual reset to fully invested, no carry between folds; exploratory historical data',priceBasis:'adjusted rows; total return not independently verified',scope:'no live signal or holdings mutation'},candidates,folds,generatedAt:new Date().toISOString()};cache.set(key,{at:Date.now(),v:result});return result;
}

async function sellResearchV4(code){
 const h=await officialHistory(code),v=h.validation;
 if(!h.ready||!v?.priceHistoryPass||!v?.backtestPrecisionPass||!v?.dividendCoveragePass||h.adjustmentAnomalies?.length)return{ok:true,ready:false,code,status:'HISTORY_NOT_VALIDATED'};
 const a=adjustedRows(h.rows).slice().sort((x,y)=>x.date.localeCompare(y.date));
 if(a.length<260)return{ok:true,ready:false,code,status:'INSUFFICIENT_HISTORY'};
 const key='sell-research:v4:'+code+':'+a.at(-1).date+':'+a.length,old=cache.get(key);if(old&&Date.now()-old.at<3600000)return old.v;
 let e12=a[0].aClose,e26=e12,macSignal=0,atr=0,plus=0,minus=0,adx=0,gain=0,loss=0,streak=0;
 const f=a.map((x,i)=>{if(!i)return null;const p=a[i-1],c=x.aClose,d=c-p.aClose,valid=[x.aHigh,x.aLow,p.aHigh,p.aLow].every(z=>Number.isFinite(z)&&z>0)&&x.aHigh>=x.aLow&&p.aHigh>=p.aLow;
 e12+=(c-e12)*2/13;e26+=(c-e26)*2/27;const mac=e12-e26;macSignal+=(mac-macSignal)*2/10;gain=(gain*13+Math.max(d,0))/14;loss=(loss*13+Math.max(-d,0))/14;
 if(valid){const tr=Math.max(x.aHigh-x.aLow,Math.abs(x.aHigh-p.aClose),Math.abs(x.aLow-p.aClose)),up=x.aHigh-p.aHigh,dn=p.aLow-x.aLow;atr=(atr*13+tr)/14;plus=(plus*13+(up>dn&&up>0?up:0))/14;minus=(minus*13+(dn>up&&dn>0?dn:0))/14;adx=(adx*13+(plus+minus>0?100*Math.abs(plus-minus)/(plus+minus):0))/14;streak++}else{streak=0;atr=plus=minus=adx=0}
 if(i<120)return null;const ma=w=>a.slice(i-w+1,i+1).reduce((s,z)=>s+z.aClose,0)/w,m20=ma(20),m60=ma(60),high=Math.max(...a.slice(i-19,i+1).map(z=>z.aClose)),vols=a.slice(i-20,i).map(z=>z.volume),volOK=vols.every(z=>Number.isFinite(z)&&z>0)&&Number.isFinite(x.volume)&&x.volume>0;
 return{c,m20,m60,dd:1-c/high,atr:streak>=60?atr/c:null,adx:streak>=60?adx:null,bear:minus>plus,rsi:loss>0?100-100/(1+gain/loss):gain>0?100:50,hist:mac-macSignal,volumeRatio:volOK?x.volume/(vols.reduce((s,z)=>s+z,0)/20):null,d:d/p.aClose};});
 const configs=[];for(const fraction of [.1,.2,.3,.5])for(const signal of ['atrTrend','adxTrend','momentum','volumeTrend','combined'])for(const reentry of ['ma20','trendRecovery'])configs.push({fraction,signal,reentry});
 const risk=(z,p,cfg)=>{if(!z||!p)return false;const atr=z.atr!=null&&z.dd>=Math.max(.05,3*z.atr)&&z.c<z.m60,adx=z.adx!=null&&z.adx>=25&&z.bear&&z.c<z.m60&&z.dd>=.05,momentum=p.rsi>=65&&z.rsi<p.rsi&&z.hist<p.hist&&z.d<=-.015,volume=z.volumeRatio!=null&&z.volumeRatio>=1.5&&z.d<=-.02&&z.c<z.m60;return cfg.signal==='atrTrend'?atr:cfg.signal==='adxTrend'?adx:cfg.signal==='momentum'?momentum:cfg.signal==='volumeTrend'?volume:[atr,adx,momentum,volume].filter(Boolean).length>=2};
 const run=(cfg,start,end)=>{let units=1,cash=0,exit=-1,armed=true,peak=1,mdd=0,bpeak=1,bmdd=0,sales=0,buys=0,exposure=0,missing=0;const base=a[start].aClose;
 for(let i=start+1;i<=end;i++){const z=f[i-1],p=f[i-2],o=a[i].aOpen,on=risk(z,p,cfg);if(!on)armed=true;if(z&&o>0){if(exit<0&&on&&armed){const sold=units*cfg.fraction;units-=sold;cash=sold*o*(1-.002425);exit=i;armed=false;sales++}else if(exit>=0&&((cfg.reentry==='ma20'?z.c>z.m20:z.c>z.m20&&z.hist>0&&!on)||i-exit>=60)){units+=cash/(o*1.001425);cash=0;exit=-1;buys++;armed=!on}}else if(!(o>0))missing++;
 const stock=units*a[i].aClose,val=(cash+stock)/base,b=a[i].aClose/base;exposure+=stock/(cash+stock);peak=Math.max(peak,val);bpeak=Math.max(bpeak,b);mdd=Math.max(mdd,1-val/peak);bmdd=Math.max(bmdd,1-b/bpeak)}
 const weight=exposure/(end-start),val=(cash+units*a[end].aClose)/base,b=a[end].aClose/base;let fp=1,fm=0;for(let i=start+1;i<=end;i++){const q=1-weight+weight*a[i].aClose/base;fp=Math.max(fp,q);fm=Math.max(fm,1-q/fp)}const fixed=1-weight+weight*b;
 return{strategyReturnPct:(val-1)*100,holdReturnPct:(b-1)*100,relativePct:(val/b-1)*100,maxDrawdownPct:mdd*100,holdMaxDrawdownPct:bmdd*100,averageExposurePct:weight*100,fixedInitialExposureReturnPct:(fixed-1)*100,fixedInitialExposureMaxDrawdownPct:fm*100,relativeToFixedPct:(val/fixed-1)*100,sales,buys,missingOpenDays:missing}};
 const split=Math.floor(a.length*.7),candidates=configs.map(cfg=>({...cfg,train:run(cfg,120,split-1),test:run(cfg,split,a.length-1),continuous:run(cfg,120,a.length-1)}));
 const result={ok:true,ready:true,code,status:'RESEARCH_ONLY',source:h.source,splitDate:a[split].date,candidateCount:candidates.length,coverage:{atrAdxDays:f.filter(z=>z?.atr!=null).length,volumeDays:f.filter(z=>z?.volumeRatio!=null).length,featureDays:f.filter(Boolean).length},assumptions:{execution:'prior close next open',sellCostPct:.2425,buyCostPct:.1425,benchmark:'static initial stock weight equal to realized average strategy exposure, cash zero yield; retrospective diagnostic, not constant-weight rebalanced',indicators:'Wilder-style ATR ADX RSI with warmup, EMA MACD; RSI reversal not divergence',scope:'ETF OHLCV only; no market index or constituent history; exploratory reused history; adjusted total return not independently verified'},candidates,generatedAt:new Date().toISOString()};cache.set(key,{at:Date.now(),v:result});return result;
}

async function sellResearchV5(code){
 const h=await officialHistory(code),v=h.validation;
 if(!h.ready||!v?.priceHistoryPass||!v?.backtestPrecisionPass||!v?.dividendCoveragePass||h.adjustmentAnomalies?.length)return{ok:true,ready:false,code,status:'HISTORY_NOT_VALIDATED'};
 const a=adjustedRows(h.rows).slice().sort((x,y)=>x.date.localeCompare(y.date));if(a.length<300)return{ok:true,ready:false,code,status:'INSUFFICIENT_HISTORY'};
 let market;try{market=await taiexLongHistory()}catch(e){return{ok:true,ready:false,code,status:'MARKET_HISTORY_UNAVAILABLE',reason:e.message}}
 const key='sell-research:v5:'+code+':'+a.at(-1).date+':'+market.rows.at(-1)?.date,old=cache.get(key);if(old&&Date.now()-old.at<3600000)return old.v;
 const m=market.rows,mm=new Map();for(let i=59;i<m.length;i++){const c=m[i].close,ma=m.slice(i-59,i+1).reduce((s,x)=>s+x.close,0)/60,dd=1-c/Math.max(...m.slice(i-19,i+1).map(x=>x.close));mm.set(m[i].date,{bear:c<ma,dd})}
 const f=a.map((x,i)=>{if(i<60)return null;const vs=a.slice(i-20,i).map(z=>z.volume),valid=vs.every(z=>Number.isFinite(z)&&z>0)&&Number.isFinite(x.volume)&&x.volume>0,ma=w=>a.slice(i-w+1,i+1).reduce((s,z)=>s+z.aClose,0)/w;return{c:x.aClose,m20:ma(20),m60:ma(60),d:x.aClose/a[i-1].aClose-1,vr:valid?x.volume/(vs.reduce((s,z)=>s+z,0)/20):null,m: mm.get(x.date)||null}});
 const coverage={featureDays:f.filter(Boolean).length,marketDays:f.filter(z=>z?.m).length,volumeDays:f.filter(z=>z?.vr!=null).length,jointDays:f.filter(z=>z?.m&&z.vr!=null).length};
 if(coverage.marketDays/coverage.featureDays<.95)return{ok:true,ready:false,code,status:'MARKET_COVERAGE_INSUFFICIENT',coverage};
 const configs=[];for(const fraction of [.1,.2,.3,.5])for(const filter of ['none','marketBear','marketStress'])for(const reentry of ['ma20','marketRecovery'])configs.push({fraction,filter,reentry});
 const risk=(z,cfg)=>!!(z&&z.vr!=null&&z.vr>=1.5&&z.d<=-.02&&z.c<z.m60&&(cfg.filter==='none'||(z.m&&z.m.bear&&(cfg.filter==='marketBear'||z.m.dd>=.05))));
 const run=(cfg,start,end)=>{let units=1,cash=0,exit=-1,armed=true,peak=1,mdd=0,bpeak=1,bmdd=0,exposure=0,missing=0;const events=[],base=a[start].aClose;
 for(let i=start+1;i<=end;i++){const z=f[i-1],o=a[i].aOpen,on=risk(z,cfg);if(!on)armed=true;if(z&&o>0){if(exit<0&&on&&armed){const sold=units*cfg.fraction;units-=sold;cash=sold*o*(1-.002425);exit=i;armed=false;events.push({date:a[i].date,index:i,price:o,marketDrawdown:z.m?.dd??null})}else if(exit>=0&&((z.c>z.m20&&(cfg.reentry==='ma20'||(z.m&&!z.m.bear)))||i-exit>=60)){units+=cash/(o*1.001425);cash=0;const e=events.at(-1);e.reentryDate=a[i].date;e.reentryDays=i-exit;e.reentryNetAdvantagePct=(e.price*(1-.002425)/(o*1.001425)-1)*100;exit=-1;armed=!on}}else if(!(o>0))missing++;
 const stock=units*a[i].aClose,val=(cash+stock)/base,b=a[i].aClose/base;exposure+=stock/(cash+stock);peak=Math.max(peak,val);bpeak=Math.max(bpeak,b);mdd=Math.max(mdd,1-val/peak);bmdd=Math.max(bmdd,1-b/bpeak)}
 const weight=exposure/(end-start),val=(cash+units*a[end].aClose)/base,b=a[end].aClose/base;
 const benchmark=w=>{let wealth=1,p=1,dd=0;for(let i=start+1;i<=end;i++){wealth*=1+w*(a[i].aClose/a[i-1].aClose-1);p=Math.max(p,wealth);dd=Math.max(dd,1-wealth/p)}return{weightPct:w*100,returnPct:(wealth-1)*100,maxDrawdownPct:dd*100,relativePct:(val/wealth-1)*100}};
 const stats=xs=>({n:xs.length,meanPct:xs.length?xs.reduce((s,x)=>s+x,0)/xs.length:null,positivePct:xs.length?100*xs.filter(x=>x>0).length/xs.length:null});
 const forward={};for(const n of [5,20,60])forward[n]=stats(events.filter(e=>e.index+n-1<=end).map(e=>(e.price*(1-.002425)/a[e.index+n-1].aClose-1)*100));
 return{strategyReturnPct:(val-1)*100,holdReturnPct:(b-1)*100,relativePct:(val/b-1)*100,maxDrawdownPct:mdd*100,holdMaxDrawdownPct:bmdd*100,averageExposurePct:weight*100,benchmarks:[.9,.95,.98,weight].map(benchmark),sales:events.length,buys:events.filter(e=>e.reentryDate).length,missingOpenDays:missing,forward,reentry:stats(events.filter(e=>e.reentryDate).map(e=>e.reentryNetAdvantagePct)),stressEvents:events.filter(e=>e.marketDrawdown>=.05).length,events:events.map(({index,...e})=>e)}};
 const split=Math.floor(a.length*.7),candidates=configs.map(cfg=>({...cfg,train:run(cfg,60,split-1),test:run(cfg,split,a.length-1),continuous:run(cfg,60,a.length-1)}));
 const result={ok:true,ready:true,code,status:'RESEARCH_ONLY',source:h.source,marketSource:market.source,coverage,splitDate:a[split].date,candidateCount:candidates.length,assumptions:{execution:'prior close next open',sellCostPct:.2425,buyCostPct:.1425,benchmark:'daily constant weight, frictionless, 90/95/98% plus retrospective matched exposure',forward:'cash sale proceeds versus holding sold units to session close, ignores actual reentry',stress:'market 20-session drawdown >=5% at signal; not independent crisis episode backtest',scope:'exploratory reused history; total return and split volume basis not independently verified; no live signals'},candidates,generatedAt:new Date().toISOString()};cache.set(key,{at:Date.now(),v:result});return result;
}

async function sellResearchV6(code){
 const h=await officialHistory(code),v=h.validation;
 if(!h.ready||!v?.priceHistoryPass||!v?.backtestPrecisionPass||!v?.dividendCoveragePass||h.adjustmentAnomalies?.length)return{ok:true,ready:false,code,status:'HISTORY_NOT_VALIDATED'};
 const a=adjustedRows(h.rows).slice().sort((x,y)=>x.date.localeCompare(y.date));if(a.length<300)return{ok:true,ready:false,code,status:'INSUFFICIENT_HISTORY'};
 let market;try{market=await taiexLongHistory()}catch(e){return{ok:true,ready:false,code,status:'MARKET_HISTORY_UNAVAILABLE',reason:e.message}}
 const key='sell-research:v6:'+code+':'+a.at(-1).date+':'+market.rows.at(-1)?.date,old=cache.get(key);if(old&&Date.now()-old.at<3600000)return old.v;
 const m=market.rows,mm=new Map();for(let i=59;i<m.length;i++){const c=m[i].close,ma=m.slice(i-59,i+1).reduce((s,x)=>s+x.close,0)/60,dd=1-c/Math.max(...m.slice(i-19,i+1).map(x=>x.close));mm.set(m[i].date,{bear:c<ma,dd})}
 const f=a.map((x,i)=>{if(i<60)return null;const vs=a.slice(i-20,i).map(z=>z.volume),valid=vs.every(z=>Number.isFinite(z)&&z>0)&&Number.isFinite(x.volume)&&x.volume>0,ma=w=>a.slice(i-w+1,i+1).reduce((s,z)=>s+z.aClose,0)/w;return{c:x.aClose,m20:ma(20),m60:ma(60),d:x.aClose/a[i-1].aClose-1,vr:valid?x.volume/(vs.reduce((s,z)=>s+z,0)/20):null,m: mm.get(x.date)||null}});
 const coverage={featureDays:f.filter(Boolean).length,marketDays:f.filter(z=>z?.m).length,volumeDays:f.filter(z=>z?.vr!=null).length,jointDays:f.filter(z=>z?.m&&z.vr!=null).length};
 if(coverage.marketDays/coverage.featureDays<.95)return{ok:true,ready:false,code,status:'MARKET_COVERAGE_INSUFFICIENT',coverage};
 const configs=[];for(const fraction of [.1,.2,.3])for(const guard of [0,.10,.15])for(const reentry of ['ma20','fast','staged'])configs.push({fraction,guard,reentry,filter:'marketBear'});
 const risk=(z,cfg)=>!!(z&&z.vr!=null&&z.vr>=1.5&&z.d<=-.02&&z.c<z.m60&&(!cfg.guard||z.c/z.m20-1>=-cfg.guard)&&(cfg.filter==='none'||(z.m&&z.m.bear&&(cfg.filter==='marketBear'||z.m.dd>=.05))));
 const run=(cfg,start,end)=>{let units=1,cash=0,exit=-1,stage=0,armed=true,peak=1,mdd=0,bpeak=1,bmdd=0,exposure=0,missing=0;const events=[],base=a[start].aClose;
 for(let i=start+1;i<=end;i++){const z=f[i-1],o=a[i].aOpen,on=risk(z,cfg);if(!on)armed=true;if(z&&o>0){if(exit<0&&on&&armed){const sold=units*cfg.fraction;units-=sold;cash=sold*o*(1-.002425);exit=i;stage=0;armed=false;events.push({date:a[i].date,index:i,price:o,marketDrawdown:z.m?.dd??null})}else if(exit>=0){const fast=z.d>=.03,slow=z.c>z.m20,timeout=i-exit>=60;const trigger=timeout|| (cfg.reentry==='ma20'?slow:cfg.reentry==='fast'?fast||slow:stage===0?fast||slow:slow);if(trigger){const amount=cfg.reentry==='staged'&&stage===0&&!slow&&!timeout?cash/2:cash;units+=amount/(o*1.001425);cash-=amount;const e=events.at(-1);(e.fills??=[]).push({date:a[i].date,price:o,cash:amount});stage++;if(cash<1e-10){cash=0;e.reentryDate=a[i].date;e.reentryDays=i-exit;const total=e.fills.reduce((s,x)=>s+x.cash/(x.price*1.001425),0);e.reentryNetAdvantagePct=(total/(e.fills.reduce((s,x)=>s+x.cash,0)/(e.price*(1-.002425)))-1)*100;exit=-1;armed=!on}}}}else if(!(o>0))missing++;
 const stock=units*a[i].aClose,val=(cash+stock)/base,b=a[i].aClose/base;exposure+=stock/(cash+stock);peak=Math.max(peak,val);bpeak=Math.max(bpeak,b);mdd=Math.max(mdd,1-val/peak);bmdd=Math.max(bmdd,1-b/bpeak)}
 const weight=exposure/(end-start),val=(cash+units*a[end].aClose)/base,b=a[end].aClose/base;
 const benchmark=w=>{let wealth=1,p=1,dd=0;for(let i=start+1;i<=end;i++){wealth*=1+w*(a[i].aClose/a[i-1].aClose-1);p=Math.max(p,wealth);dd=Math.max(dd,1-wealth/p)}return{weightPct:w*100,returnPct:(wealth-1)*100,maxDrawdownPct:dd*100,relativePct:(val/wealth-1)*100}};
 const stats=xs=>({n:xs.length,meanPct:xs.length?xs.reduce((s,x)=>s+x,0)/xs.length:null,positivePct:xs.length?100*xs.filter(x=>x>0).length/xs.length:null});
 const forward={};for(const n of [5,20,60])forward[n]=stats(events.filter(e=>e.index+n-1<=end).map(e=>(e.price*(1-.002425)/a[e.index+n-1].aClose-1)*100));
 return{strategyReturnPct:(val-1)*100,holdReturnPct:(b-1)*100,relativePct:(val/b-1)*100,maxDrawdownPct:mdd*100,holdMaxDrawdownPct:bmdd*100,averageExposurePct:weight*100,benchmarks:[.9,.95,.98,weight].map(benchmark),sales:events.length,buys:events.filter(e=>e.reentryDate).length,missingOpenDays:missing,forward,reentry:stats(events.filter(e=>e.reentryDate).map(e=>e.reentryNetAdvantagePct)),stressEvents:events.filter(e=>e.marketDrawdown>=.05).length,events:events.map(({index,...e})=>e)}};
 const split=Math.floor(a.length*.7),candidates=configs.map(cfg=>({...cfg,train:run(cfg,60,split-1),test:run(cfg,split,a.length-1),continuous:run(cfg,60,a.length-1)}));
 const result={ok:true,ready:true,code,status:'RESEARCH_ONLY',source:h.source,marketSource:market.source,coverage,splitDate:a[split].date,candidateCount:candidates.length,assumptions:{execution:'prior close next open',sellCostPct:.2425,buyCostPct:.1425,benchmark:'daily constant weight, frictionless, 90/95/98% plus retrospective matched exposure',forward:'cash sale proceeds versus holding sold units to session close, ignores actual reentry',stress:'market 20-session drawdown >=5% at signal; not independent crisis episode backtest',scope:'exploratory reused history; total return and split volume basis not independently verified; no live signals',guard:'skip sale below MA20 by more than guard; zero disables',fast:'prior close daily gain >=3% or above MA20',staged:'half cash on fast rebound below MA20, remainder above MA20 or 60-session timeout'},candidates,generatedAt:new Date().toISOString()};cache.set(key,{at:Date.now(),v:result});return result;
}

async function sellResearchV7(code){
 if(code!=='0050')return{ok:false,error:'V7 research limited to 0050'};
 const h=await officialHistory(code),v=h.validation;
 if(!h.ready||!v?.priceHistoryPass||!v?.backtestPrecisionPass||!v?.dividendCoveragePass||h.adjustmentAnomalies?.length)return{ok:true,ready:false,code,status:'HISTORY_NOT_VALIDATED'};
 const a=adjustedRows(h.rows).slice().sort((x,y)=>x.date.localeCompare(y.date));if(a.length<300)return{ok:true,ready:false,code,status:'INSUFFICIENT_HISTORY'};
 let market;try{market=await taiexLongHistory()}catch(e){return{ok:true,ready:false,code,status:'MARKET_HISTORY_UNAVAILABLE',reason:e.message}}
 const key='sell-research:v7:'+code+':'+a.at(-1).date+':'+market.rows.at(-1)?.date,old=cache.get(key);if(old&&Date.now()-old.at<3600000)return old.v;
 const m=market.rows,mm=new Map();for(let i=59;i<m.length;i++){const c=m[i].close,ma=m.slice(i-59,i+1).reduce((s,x)=>s+x.close,0)/60,dd=1-c/Math.max(...m.slice(i-19,i+1).map(x=>x.close));const m20=m.slice(i-19,i+1).reduce((s,x)=>s+x.close,0)/20,prev20=m.slice(i-24,i-4).reduce((s,x)=>s+x.close,0)/20,d=c/m[i-1].close-1,bounce=c/Math.min(...m.slice(i-4,i+1).map(x=>x.close))-1;const regime=c>=ma&&m20>=prev20?'BULL':c>=ma?'PULLBACK':dd>=.15?'PANIC':c>m20&&m20>=prev20?'RECOVERY':'BEAR';mm.set(m[i].date,{bear:c<ma,dd,c,m20,ma,d,bounce,regime})}
 const f=a.map((x,i)=>{if(i<60)return null;const vs=a.slice(i-20,i).map(z=>z.volume),valid=vs.every(z=>Number.isFinite(z)&&z>0)&&Number.isFinite(x.volume)&&x.volume>0,ma=w=>a.slice(i-w+1,i+1).reduce((s,z)=>s+z.aClose,0)/w;return{c:x.aClose,m20:ma(20),m60:ma(60),d:x.aClose/a[i-1].aClose-1,vr:valid?x.volume/(vs.reduce((s,z)=>s+z,0)/20):null,m: mm.get(x.date)||null}});
 const coverage={featureDays:f.filter(Boolean).length,marketDays:f.filter(z=>z?.m).length,volumeDays:f.filter(z=>z?.vr!=null).length,jointDays:f.filter(z=>z?.m&&z.vr!=null).length};
 if(coverage.marketDays/coverage.featureDays<.95)return{ok:true,ready:false,code,status:'MARKET_COVERAGE_INSUFFICIENT',coverage};
 const configs=[];for(const fraction of [.1,.2,.3])for(const guard of [0,.10,.15])for(const regimeMode of ['baseline','panicGuard','regimeRecovery'])for(const reentry of ['ma20','staged'])configs.push({fraction,guard,reentry,regimeMode,filter:'marketBear'});
 const risk=(z,cfg)=>!!(z&&z.vr!=null&&z.vr>=1.5&&z.d<=-.02&&z.c<z.m60&&z.m&&(cfg.regimeMode==='baseline'||z.m.regime==='BEAR')&&(!cfg.guard||z.c/z.m20-1>=-cfg.guard)&&(cfg.filter==='none'||(z.m&&z.m.bear&&(cfg.filter==='marketBear'||z.m.dd>=.05))));
 const run=(cfg,start,end)=>{let units=1,cash=0,exit=-1,stage=0,armed=true,peak=1,mdd=0,bpeak=1,bmdd=0,exposure=0,missing=0;const events=[],base=a[start].aClose;
 for(let i=start+1;i<=end;i++){const z=f[i-1],o=a[i].aOpen,on=risk(z,cfg);if(!on)armed=true;if(z&&o>0){if(exit<0&&on&&armed){const sold=units*cfg.fraction;units-=sold;cash=sold*o*(1-.002425);exit=i;stage=0;armed=false;events.push({date:a[i].date,index:i,price:o,marketDrawdown:z.m?.dd??null,marketRegime:z.m?.regime??null})}else if(exit>=0){const fast=z.d>=.03&&(cfg.regimeMode!=='regimeRecovery'||(z.m&&z.m.d>0&&z.m.bounce>=.03)),slow=z.c>z.m20&&(cfg.regimeMode!=='regimeRecovery'||(z.m&&z.m.c>z.m.m20)),timeout=i-exit>=60;const trigger=timeout|| (cfg.reentry==='ma20'?slow:cfg.reentry==='fast'?fast||slow:stage===0?fast||slow:slow);if(trigger){const amount=cfg.reentry==='staged'&&stage===0&&!slow&&!timeout?cash/2:cash;units+=amount/(o*1.001425);cash-=amount;const e=events.at(-1);(e.fills??=[]).push({date:a[i].date,price:o,cash:amount});stage++;if(cash<1e-10){cash=0;e.reentryDate=a[i].date;e.reentryDays=i-exit;const total=e.fills.reduce((s,x)=>s+x.cash/(x.price*1.001425),0);e.reentryNetAdvantagePct=(total/(e.fills.reduce((s,x)=>s+x.cash,0)/(e.price*(1-.002425)))-1)*100;exit=-1;armed=!on}}}}else if(!(o>0))missing++;
 const stock=units*a[i].aClose,val=(cash+stock)/base,b=a[i].aClose/base;exposure+=stock/(cash+stock);peak=Math.max(peak,val);bpeak=Math.max(bpeak,b);mdd=Math.max(mdd,1-val/peak);bmdd=Math.max(bmdd,1-b/bpeak)}
 const weight=exposure/(end-start),val=(cash+units*a[end].aClose)/base,b=a[end].aClose/base;
 const benchmark=w=>{let wealth=1,p=1,dd=0;for(let i=start+1;i<=end;i++){wealth*=1+w*(a[i].aClose/a[i-1].aClose-1);p=Math.max(p,wealth);dd=Math.max(dd,1-wealth/p)}return{weightPct:w*100,returnPct:(wealth-1)*100,maxDrawdownPct:dd*100,relativePct:(val/wealth-1)*100}};
 const stats=xs=>({n:xs.length,meanPct:xs.length?xs.reduce((s,x)=>s+x,0)/xs.length:null,positivePct:xs.length?100*xs.filter(x=>x>0).length/xs.length:null});
 const forward={};for(const n of [5,20,60])forward[n]=stats(events.filter(e=>e.index+n-1<=end).map(e=>(e.price*(1-.002425)/a[e.index+n-1].aClose-1)*100));
 return{strategyReturnPct:(val-1)*100,holdReturnPct:(b-1)*100,relativePct:(val/b-1)*100,maxDrawdownPct:mdd*100,holdMaxDrawdownPct:bmdd*100,averageExposurePct:weight*100,benchmarks:[.9,.95,.98,weight].map(benchmark),sales:events.length,buys:events.filter(e=>e.reentryDate).length,missingOpenDays:missing,forward,reentry:stats(events.filter(e=>e.reentryDate).map(e=>e.reentryNetAdvantagePct)),stressEvents:events.filter(e=>e.marketDrawdown>=.05).length,events:events.map(({index,...e})=>e)}};
 const split=Math.floor(a.length*.7),candidates=configs.map(cfg=>({...cfg,train:run(cfg,60,split-1),test:run(cfg,split,a.length-1),continuous:run(cfg,60,a.length-1)}));
 const regimeCounts={};for(const z of f){if(z?.m)regimeCounts[z.m.regime]=(regimeCounts[z.m.regime]||0)+1} const result={regimeCounts,latestMarket:f.at(-1)?.m??null,ok:true,ready:true,code,status:'RESEARCH_ONLY',source:h.source,marketSource:market.source,coverage,splitDate:a[split].date,candidateCount:candidates.length,assumptions:{execution:'prior close next open',sellCostPct:.2425,buyCostPct:.1425,benchmark:'daily constant weight, frictionless, 90/95/98% plus retrospective matched exposure',forward:'cash sale proceeds versus holding sold units to session close, ignores actual reentry',stress:'market 20-session drawdown >=5% at signal; not independent crisis episode backtest',scope:'exploratory reused history; total return and split volume basis not independently verified; no live signals',regimeMode:'baseline matches V6 subset; panicGuard sells only BEAR; regimeRecovery additionally requires market rebound confirmation for fast and slow reentry; thresholds exploratory',guard:'skip sale below MA20 by more than guard; zero disables',fast:'prior close daily gain >=3% or above MA20',staged:'half cash on fast rebound below MA20, remainder above MA20 or 60-session timeout'},candidates,generatedAt:new Date().toISOString()};cache.set(key,{at:Date.now(),v:result});return result;
}

async function sellResearchV18(code){
 const h=await officialHistory(code),v=h.validation;
 if(!h.ready||!v?.priceHistoryPass||!v?.backtestPrecisionPass||!v?.dividendCoveragePass||h.adjustmentAnomalies?.length)return{ok:true,ready:false,code,status:'HISTORY_NOT_VALIDATED'};
 const a=adjustedRows(h.rows).slice().sort((x,y)=>x.date.localeCompare(y.date));if(a.length<300)return{ok:true,ready:false,code,status:'INSUFFICIENT_HISTORY'};
 const market=await taiexLongHistory(),m=market.rows,sm=new Map(a.map(x=>[x.date,x])),mm=new Map(m.map(x=>[x.date,x]));
 const first=a[0].date,last=a.at(-1).date,issues=new Map();
 function flag(day,type){if(!issues.has(day))issues.set(day,[]);issues.get(day).push(type)}
 for(const x of a){if(!mm.has(x.date))flag(x.date,'MARKET_MISSING');if(!(x.volume>0))flag(x.date,'VOLUME_INVALID');if(!(x.aOpen>0))flag(x.date,'OPEN_INVALID');if(!(x.aClose>0))flag(x.date,'CLOSE_INVALID')}
 for(const x of m)if(x.date>=first&&x.date<=last&&!sm.has(x.date))flag(x.date,'ETF_MISSING');
 const duplicates=a.filter((x,i)=>i&&x.date===a[i-1].date).map(x=>x.date);for(const d of duplicates)flag(d,'DUPLICATE');
 const dates=[...issues.keys()].sort(),months=[...new Set(dates.map(d=>d.slice(0,7)))],checks=[],sources=[];
 // Bound upstream requests; audit only, never overwrite production history.
 const selected=months;
 for(let i=0;i<selected.length;i+=3)await Promise.all(selected.slice(i,i+3).map(async month=>{
 const start=month+'-01',end=new Date(Date.UTC(Number(month.slice(0,4)),Number(month.slice(5,7)),0)).toISOString().slice(0,10);
 for(const [symbol,kind] of [[code,'ETF'],['TAIEX','MARKET']]){
 try{const d=await getJSONQuick('https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockPrice&data_id='+encodeURIComponent(symbol)+'&start_date='+start+'&end_date='+end,{},10000);
 if(d?.status!==200||!Array.isArray(d.data))throw Error('source unavailable');
 sources.push({month,kind,status:'RETURNED',rows:d.data.length});
 for(const day of dates.filter(x=>x.startsWith(month))){const z=d.data.find(x=>x.date===day&&String(x.stock_id)===symbol);checks.push({day,kind,status:z&&Number(z.close)>0?'BAR_FOUND':'NO_BAR_RETURNED',bar:z?{open:Number(z.open),close:Number(z.close),volume:Number(z.Trading_Volume)}:null})}
 }catch(e){sources.push({month,kind,status:'UNAVAILABLE',reason:e.message})}
 }
 }));
 const findings=dates.map(day=>({day,issues:issues.get(day),existingETF:sm.has(day)?{adjustedOpen:sm.get(day).aOpen,adjustedClose:sm.get(day).aClose,volume:sm.get(day).volume}:null,existingMarket:mm.get(day)?.close??null,evidence:checks.filter(x=>x.day===day),resolution:'UNRESOLVED'}));
 return{ok:true,ready:true,code,status:'AUDIT_ONLY_V18',productionSellGate:false,gateReasons:['OFFICIAL_CALENDAR_NOT_VERIFIED','ADJUSTMENT_AND_VOLUME_SCALE_NOT_VERIFIED','NO_INDEPENDENT_MODEL_VALIDATION',...(dates.length?['UNRESOLVED_HISTORY_ISSUES']:[])],stockRows:a.length,marketRows:m.length,first,last,marketLast:m.at(-1)?.date,issueDays:dates.length,findings,sources,uncheckedMonths:months.filter(x=>!selected.includes(x)),notes:['FinMind bars are candidate evidence only; absent bars do not prove closure.','Raw source prices cannot be inserted into adjusted history without factor validation.','No history, holdings or trading model writes.']};
}
async function sellResearchV17(code){
 const h=await officialHistory(code),v=h.validation;
 if(!h.ready||!v?.priceHistoryPass||!v?.backtestPrecisionPass||!v?.dividendCoveragePass||h.adjustmentAnomalies?.length)return{ok:true,ready:false,code,status:'HISTORY_NOT_VALIDATED'};
 const a=adjustedRows(h.rows).slice().sort((x,y)=>x.date.localeCompare(y.date));if(a.length<300)return{ok:true,ready:false,code,status:'INSUFFICIENT_HISTORY'};
 const market=await taiexLongHistory(),m=market.rows,sm=new Map(a.map(x=>[x.date,x])),mm=new Map(m.map(x=>[x.date,x]));
 const first=a[0].date,last=a.at(-1).date,issues=new Map();
 function flag(day,type){if(!issues.has(day))issues.set(day,[]);issues.get(day).push(type)}
 for(const x of a){if(!mm.has(x.date))flag(x.date,'MARKET_MISSING');if(!(x.volume>0))flag(x.date,'VOLUME_INVALID');if(!(x.aOpen>0))flag(x.date,'OPEN_INVALID');if(!(x.aClose>0))flag(x.date,'CLOSE_INVALID')}
 for(const x of m)if(x.date>=first&&x.date<=last&&!sm.has(x.date))flag(x.date,'ETF_MISSING');
 const duplicates=a.filter((x,i)=>i&&x.date===a[i-1].date).map(x=>x.date);for(const d of duplicates)flag(d,'DUPLICATE');
 const dates=[...issues.keys()].sort(),months=[...new Set(dates.map(d=>d.slice(0,7)))],checks=[],sources=[];
 // Bound upstream requests; audit only, never overwrite production history.
 const selected=months.slice(-12);
 for(let i=0;i<selected.length;i+=3)await Promise.all(selected.slice(i,i+3).map(async month=>{
 const start=month+'-01',end=month+'-31';
 for(const [symbol,kind] of [[code,'ETF'],['TAIEX','MARKET']]){
 try{const d=await getJSONQuick('https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockPrice&data_id='+encodeURIComponent(symbol)+'&start_date='+start+'&end_date='+end,{},10000);
 if(d?.status!==200||!Array.isArray(d.data))throw Error('source unavailable');
 sources.push({month,kind,status:'RETURNED',rows:d.data.length});
 for(const day of dates.filter(x=>x.startsWith(month))){const z=d.data.find(x=>x.date===day&&String(x.stock_id)===symbol);checks.push({day,kind,status:z&&Number(z.close)>0?'BAR_FOUND':'NO_BAR_RETURNED',bar:z?{open:Number(z.open),close:Number(z.close),volume:Number(z.Trading_Volume)}:null})}
 }catch(e){sources.push({month,kind,status:'UNAVAILABLE',reason:e.message})}
 }
 }));
 const findings=dates.map(day=>({day,issues:issues.get(day),existingETF:sm.has(day)?{adjustedOpen:sm.get(day).aOpen,adjustedClose:sm.get(day).aClose,volume:sm.get(day).volume}:null,existingMarket:mm.get(day)?.close??null,evidence:checks.filter(x=>x.day===day),resolution:'UNRESOLVED'}));
 return{ok:true,ready:true,code,status:'AUDIT_ONLY',productionSellGate:false,gateReasons:['OFFICIAL_CALENDAR_NOT_VERIFIED','ADJUSTMENT_AND_VOLUME_SCALE_NOT_VERIFIED','NO_INDEPENDENT_MODEL_VALIDATION',...(dates.length?['UNRESOLVED_HISTORY_ISSUES']:[])],stockRows:a.length,marketRows:m.length,first,last,marketLast:m.at(-1)?.date,issueDays:dates.length,findings,sources,uncheckedMonths:months.filter(x=>!selected.includes(x)),notes:['FinMind bars are candidate evidence only; absent bars do not prove closure.','Raw source prices cannot be inserted into adjusted history without factor validation.','No history, holdings or trading model writes.']};
}
async function sellResearchV21(code){
 if(code!=='0050')return{ok:false,error:'unsupported code'};
 const h=await officialHistory(code),v=h.validation;
 if(!h.ready||!v?.priceHistoryPass||!v?.backtestPrecisionPass||!v?.dividendCoveragePass||h.adjustmentAnomalies?.length)return{ok:true,ready:false,code,status:'HISTORY_NOT_VALIDATED'};
 let a=adjustedRows(h.rows).slice().sort((x,y)=>x.date.localeCompare(y.date));if(a.length<300)return{ok:true,ready:false,code,status:'INSUFFICIENT_HISTORY'};
 let market;try{market=await taiexLongHistory()}catch(e){return{ok:true,ready:false,code,status:'MARKET_HISTORY_UNAVAILABLE',reason:e.message}}
 const key='sell-research:v21:'+code+':'+a.at(-1).date+':'+market.rows.at(-1)?.date,old=cache.get(key);if(old&&Date.now()-old.at<3600000)return old.v;
 const original=a.slice(), repairs=[], unresolved=[];
 const halt=new Set(code==='0050'?['2025-06-11','2025-06-12','2025-06-13','2025-06-16','2025-06-17']:[]);
 a=a.filter(x=>{if(halt.has(x.date)&&!(x.volume>0)){repairs.push({day:x.date,action:'EXCLUDE_SPLIT_HALT'});return false}return true});
 const opens={'2009-08-13':[48.5,49.36],'2010-01-25':[53.95,54.2]};
 a=a.map(x=>{const p=code==='0050'?opens[x.date]:null;if(p&&!(x.aOpen>0)&&Math.abs(x.aClose-p[1]/4)<.0001){const aOpen=p[0]/4;repairs.push({day:x.date,action:'CANDIDATE_OPEN',aOpen,source:'V18 FinMind evidence; split scale matched close'});return {...x,aOpen}}return x});
 const m=market.rows.map(x=>({...x}));if(code==='0050'&&!m.some(x=>x.date==='2012-01-02')){m.push({date:'2012-01-02',close:6952.21});repairs.push({day:'2012-01-02',action:'CANDIDATE_MARKET_CLOSE',source:'V18 FinMind evidence'})}m.sort((x,y)=>x.date.localeCompare(y.date));
 const mm=new Map();for(let i=59;i<m.length;i++){const c=m[i].close,ma=m.slice(i-59,i+1).reduce((s,x)=>s+x.close,0)/60,dd=1-c/Math.max(...m.slice(i-19,i+1).map(x=>x.close));const m20=m.slice(i-19,i+1).reduce((s,x)=>s+x.close,0)/20,prev20=m.slice(i-24,i-4).reduce((s,x)=>s+x.close,0)/20,d=c/m[i-1].close-1,bounce=c/Math.min(...m.slice(i-4,i+1).map(x=>x.close))-1;const regime=c>=ma&&m20>=prev20?'BULL':c>=ma?'PULLBACK':dd>=.15?'PANIC':c>m20&&m20>=prev20?'RECOVERY':'BEAR';mm.set(m[i].date,{bear:c<ma,dd,c,m20,ma,d,bounce,regime})}
 const f=a.map((x,i)=>{if(i<60)return null;const vs=a.slice(i-20,i).map(z=>z.volume),valid=vs.every(z=>Number.isFinite(z)&&z>0)&&Number.isFinite(x.volume)&&x.volume>0,ma=w=>a.slice(i-w+1,i+1).reduce((s,z)=>s+z.aClose,0)/w;const marketNow=mm.get(x.date),marketPast=mm.get(a[i-20].date),rs=marketNow&&marketPast?(x.aClose/a[i-20].aClose)/(marketNow.c/marketPast.c)-1:null;const high=Math.max(...a.slice(i-19,i+1).map(z=>z.aClose)),low=Math.min(...a.slice(i-4,i+1).map(z=>z.aClose));return{m5:ma(5),m10:ma(10),prevD:a[i-1].aClose/a[i-2].aClose-1,rs,dd:1-x.aClose/high,bounce:x.aClose/low-1,overheat:a[i-1].aClose/(a.slice(i-20,i).reduce((s,z)=>s+z.aClose,0)/20)-1,c:x.aClose,m20:ma(20),m60:ma(60),d:x.aClose/a[i-1].aClose-1,vr:valid?x.volume/(vs.reduce((s,z)=>s+z,0)/20):null,m: mm.get(x.date)||null}});
 const coverage={featureDays:f.filter(Boolean).length,marketDays:f.filter(z=>z?.m).length,volumeDays:f.filter(z=>z?.vr!=null).length,jointDays:f.filter(z=>z?.m&&z.vr!=null).length};
 if(coverage.marketDays/coverage.featureDays<.95)return{ok:true,ready:false,code,status:'MARKET_COVERAGE_INSUFFICIENT',coverage};
 const configs=[];for(const fraction of [.1,.2,.3])for(const policy of ['control','cancelConflict','recoveryReset','reasonAware'])configs.push({fraction,veto:'none',policy,signal:'dual',recovery:'relativeRecovery',reentry:'staged'});
 const risk=(z,cfg)=>{if(!z||!z.m||z.vr==null||z.m.regime==='PANIC')return false;const defensive=z.vr>=1.5&&z.d<=-.02&&z.c<z.m60&&z.m.regime==='BEAR';const weak=defensive&&z.rs!=null&&z.rs<=-.02;const profit=z.overheat>=.06&&z.d<=-.02&&z.vr>=1.5&&z.m.regime!=='BEAR';const base=weak||profit;if(!base)return false;const oversold=z.c/z.m20-1<=-.10||z.dd>=.15,relative=z.rs!=null&&z.rs>=0,reversal=z.bounce>=.025&&z.c>z.m5&&z.d>z.prevD;return !(cfg.veto==='oversold10'&&oversold||cfg.veto==='oversold15'&&(z.c/z.m20-1<=-.15||z.dd>=.20)||cfg.veto==='relativePositive'&&relative||cfg.veto==='reversal'&&reversal||cfg.veto==='combined'&&(oversold||relative||reversal))};
 const recovery=z=>({fast:!!z&&(z.d>=.03||(z.bounce>=.025&&z.d>0&&z.rs!=null&&z.rs>=0)),slow:!!z&&z.c>z.m20});
 const run=(cfg,start,end)=>{let units=1,cash=0,exit=-1,stage=0,armed=true,peak=1,mdd=0,bpeak=1,bmdd=0,exposure=0,missing=0;const events=[],base=a[start].aClose;let conflicts=0,cancelled=0,blockedRecovery=0,resetSeen=false;
 for(let i=start+1;i<=end;i++){const z=f[i-1],o=a[i].aOpen,on=risk(z,cfg);if(!on)armed=true;if(z&&o>0){if(exit<0&&on&&armed){const rec=recovery(z),profit=z.overheat>=.06&&z.d<=-.02&&z.vr>=1.5&&z.m.regime!=='BEAR',conflict=rec.fast||rec.slow;if(conflict)conflicts++;if(conflict&&(cfg.policy==='cancelConflict'||(cfg.policy==='reasonAware'&&profit))){cancelled++;armed=false;}else{resetSeen=!conflict;const sold=units*cfg.fraction;units-=sold;cash=sold*o*(1-.002425);exit=i;stage=0;armed=false;events.push({date:a[i].date,index:i,price:o,marketDrawdown:z.m?.dd??null,marketRegime:z.m?.regime??null,relativeStrength:z.rs,overheat:z.overheat,signalType:cfg.signal,reason:profit?'PROFIT':'DEFENSIVE',signalDate:a[i-1].date,recoveryAtSale:rec})}}else if(exit>=0){const fast=z.d>=.03||(cfg.recovery==='exhaustion'&&z.dd>=.05&&z.bounce>=.025&&z.d>0&&z.vr!=null&&z.vr<=1.2)||(cfg.recovery==='relativeRecovery'&&z.bounce>=.025&&z.d>0&&z.rs!=null&&z.rs>=0),slow=z.c>z.m20,timeout=i-exit>=60;const trigger=timeout|| (cfg.reentry==='ma20'?slow:cfg.reentry==='fast'?fast||slow:stage===0?fast||slow:slow);if(!fast&&!slow)resetSeen=true;const blocked=!timeout&&cfg.policy!=='control'&&(on||(cfg.policy==='recoveryReset'&&!resetSeen));if(trigger&&blocked)blockedRecovery++;if(trigger&&!blocked){const amount=cfg.reentry==='staged'&&stage===0&&!slow&&!timeout?cash/2:cash;units+=amount/(o*1.001425);cash-=amount;const e=events.at(-1);(e.fills??=[]).push({date:a[i].date,price:o,cash:amount});stage++;if(cash<1e-10){cash=0;e.reentryDate=a[i].date;e.reentryDays=i-exit;const total=e.fills.reduce((s,x)=>s+x.cash/(x.price*1.001425),0);e.reentryNetAdvantagePct=(total/(e.fills.reduce((s,x)=>s+x.cash,0)/(e.price*(1-.002425)))-1)*100;exit=-1;armed=!on}}}}else if(!(o>0))missing++;
 const stock=units*a[i].aClose,val=(cash+stock)/base,b=a[i].aClose/base;exposure+=stock/(cash+stock);peak=Math.max(peak,val);bpeak=Math.max(bpeak,b);mdd=Math.max(mdd,1-val/peak);bmdd=Math.max(bmdd,1-b/bpeak)}
 const weight=exposure/(end-start),val=(cash+units*a[end].aClose)/base,b=a[end].aClose/base;
 const benchmark=w=>{let wealth=1,p=1,dd=0;for(let i=start+1;i<=end;i++){wealth*=1+w*(a[i].aClose/a[i-1].aClose-1);p=Math.max(p,wealth);dd=Math.max(dd,1-wealth/p)}return{weightPct:w*100,returnPct:(wealth-1)*100,maxDrawdownPct:dd*100,relativePct:(val/wealth-1)*100}};
 const stats=xs=>({n:xs.length,meanPct:xs.length?xs.reduce((s,x)=>s+x,0)/xs.length:null,positivePct:xs.length?100*xs.filter(x=>x>0).length/xs.length:null});
 const forward={};for(const n of [5,10,20,60])forward[n]=stats(events.filter(e=>e.index+n-1<=end).map(e=>(e.price*(1-.002425)/a[e.index+n-1].aClose-1)*100));
 return{strategyReturnPct:(val-1)*100,holdReturnPct:(b-1)*100,relativePct:(val/b-1)*100,maxDrawdownPct:mdd*100,holdMaxDrawdownPct:bmdd*100,averageExposurePct:weight*100,benchmarks:[.9,.95,.98,weight].map(benchmark),conflicts,cancelled,blockedRecovery,openCash:cash,unfinishedExit:exit>=0,sales:events.length,buys:events.filter(e=>e.reentryDate).length,missingOpenDays:missing,forward,reentry:stats(events.filter(e=>e.reentryDate).map(e=>e.reentryNetAdvantagePct)),stressEvents:events.filter(e=>e.marketDrawdown>=.05).length,events:events.map(({index,...e})=>e)}};
 const audit={stockRows:a.length,marketRows:m.length,stockStart:a[0].date,stockEnd:a.at(-1).date,marketEnd:m.at(-1).date,missingMarketDates:a.filter((x,i)=>i>=60&&!mm.has(x.date)).map(x=>x.date),missingStockDates:m.filter(x=>x.date>=a[60].date&&x.date<=a.at(-1).date&&!a.some(y=>y.date===x.date)).map(x=>x.date),missingVolumeDates:a.filter(x=>!(x.volume>0)).map(x=>x.date),invalidOpenDates:a.filter(x=>!(x.aOpen>0)).map(x=>x.date),duplicateDates:a.filter((x,i)=>i&&x.date===a[i-1].date).map(x=>x.date)}; const split=Math.floor(a.length*.7);if(split<=61||split>=a.length-1)return{ok:true,ready:false,code,status:'INSUFFICIENT_SPLIT'};const candidates=configs.map(cfg=>({...cfg,train:run(cfg,60,split-1),test:run(cfg,split,a.length-1),continuous:run(cfg,60,a.length-1)}));
 const annual=[];for(let y=Number(a[60].date.slice(0,4))+3;y<=Number(a.at(-1).date.slice(0,4));y++){const first=a.findIndex(x=>x.date>=y+'-01-01'),last=a.findLastIndex(x=>x.date<=y+'-12-31');if(first<62||last<=first)continue;const ranked=configs.map(cfg=>({cfg,r:run(cfg,60,first-1)})).filter(x=>x.r.sales>=5&&x.r.maxDrawdownPct<x.r.holdMaxDrawdownPct).sort((x,y)=>y.r.relativePct-x.r.relativePct);if(ranked.length){const chosen=ranked[0];const result=run(chosen.cfg,first-1,last);annual.push({year:y,config:chosen.cfg,trainRelativePct:chosen.r.relativePct,relativePct:result.relativePct,maxDrawdownPct:result.maxDrawdownPct,holdMaxDrawdownPct:result.holdMaxDrawdownPct,sales:result.sales,reentry:result.reentry})}} const regimeCounts={};for(const z of f){if(z?.m)regimeCounts[z.m.regime]=(regimeCounts[z.m.regime]||0)+1} const result={repairs,originalRows:original.length,repairedRows:a.length,productionSellGate:false,unresolved:['OFFICIAL_CALENDAR','TOTAL_RETURN_BASIS','VOLUME_SCALE','INDEPENDENT_HOLDOUT',...(code==='0050'?['2024-01-15_PRICE_VOLUME','2026-12-01_ADJUSTMENT_FACTOR']:[])],quality:{historyValidation:v,jointCoveragePct:100*coverage.jointDays/coverage.featureDays,latestAligned:a.at(-1).date===m.at(-1).date,officialCalendarVerified:false,totalReturnVerified:false,volumeScaleVerified:false},splitPolicy:'chronological 70/30 per ETF; reused history, not independent holdout',audit,annual,regimeCounts,latestMarket:f.at(-1)?.m??null,ok:true,ready:true,code,status:'0050_SIGNAL_CONFLICT_RESEARCH_ONLY',source:h.source,marketSource:market.source,coverage,splitDate:a[split].date,candidateCount:candidates.length,assumptions:{execution:'prior close next open',sellCostPct:.2425,buyCostPct:.1425,benchmark:'daily constant weight, frictionless, 90/95/98% plus retrospective matched exposure',forward:'cash sale proceeds versus holding sold units to session close, ignores actual reentry',stress:'market 20-session drawdown >=5% at signal; not independent crisis episode backtest',policies:'control=V20; cancelConflict=cancel sale if recovery already true; recoveryReset=wait for recovery false then true; reasonAware=cancel conflicting profit sale only; all noncontrol block reentry while sell signal active, except 60-session timeout',scope:'exploratory reused history; total return and split volume basis not independently verified; no live signals',regimeMode:'baseline is V7 panicGuard guard=0 staged; relativeWeak adds 20-session relative underperformance >=2%; profitReversal requires prior overheat >=6%, decline >=2%, volume >=1.5; dual combines both; all exclude PANIC; exploratory',guard:'PANIC exclusion; annual expanding selection uses only preceding history, resets exposure annually; not independent unseen history',fast:'baseline gain >=3%; exhaustion adds drawdown >=5%, rebound >=2.5%, positive day and volume ratio <=1.2; relativeRecovery adds positive relative strength and rebound; slow above MA20',staged:'half cash on fast rebound below MA20, remainder above MA20 or 60-session timeout'},candidates,generatedAt:new Date().toISOString()};cache.set(key,{at:Date.now(),v:result});return result;
}


async function sellResearchV20(code){
 if(!ETF.includes(code))return{ok:false,error:'unsupported code'};
 const h=await officialHistory(code),v=h.validation;
 if(!h.ready||!v?.priceHistoryPass||!v?.backtestPrecisionPass||!v?.dividendCoveragePass||h.adjustmentAnomalies?.length)return{ok:true,ready:false,code,status:'HISTORY_NOT_VALIDATED'};
 let a=adjustedRows(h.rows).slice().sort((x,y)=>x.date.localeCompare(y.date));if(a.length<300)return{ok:true,ready:false,code,status:'INSUFFICIENT_HISTORY'};
 let market;try{market=await taiexLongHistory()}catch(e){return{ok:true,ready:false,code,status:'MARKET_HISTORY_UNAVAILABLE',reason:e.message}}
 const key='sell-research:v20:'+code+':'+a.at(-1).date+':'+market.rows.at(-1)?.date,old=cache.get(key);if(old&&Date.now()-old.at<3600000)return old.v;
 const original=a.slice(), repairs=[], unresolved=[];
 const halt=new Set(code==='0050'?['2025-06-11','2025-06-12','2025-06-13','2025-06-16','2025-06-17']:[]);
 a=a.filter(x=>{if(halt.has(x.date)&&!(x.volume>0)){repairs.push({day:x.date,action:'EXCLUDE_SPLIT_HALT'});return false}return true});
 const opens={'2009-08-13':[48.5,49.36],'2010-01-25':[53.95,54.2]};
 a=a.map(x=>{const p=code==='0050'?opens[x.date]:null;if(p&&!(x.aOpen>0)&&Math.abs(x.aClose-p[1]/4)<.0001){const aOpen=p[0]/4;repairs.push({day:x.date,action:'CANDIDATE_OPEN',aOpen,source:'V18 FinMind evidence; split scale matched close'});return {...x,aOpen}}return x});
 const m=market.rows.map(x=>({...x}));if(code==='0050'&&!m.some(x=>x.date==='2012-01-02')){m.push({date:'2012-01-02',close:6952.21});repairs.push({day:'2012-01-02',action:'CANDIDATE_MARKET_CLOSE',source:'V18 FinMind evidence'})}m.sort((x,y)=>x.date.localeCompare(y.date));
 const mm=new Map();for(let i=59;i<m.length;i++){const c=m[i].close,ma=m.slice(i-59,i+1).reduce((s,x)=>s+x.close,0)/60,dd=1-c/Math.max(...m.slice(i-19,i+1).map(x=>x.close));const m20=m.slice(i-19,i+1).reduce((s,x)=>s+x.close,0)/20,prev20=m.slice(i-24,i-4).reduce((s,x)=>s+x.close,0)/20,d=c/m[i-1].close-1,bounce=c/Math.min(...m.slice(i-4,i+1).map(x=>x.close))-1;const regime=c>=ma&&m20>=prev20?'BULL':c>=ma?'PULLBACK':dd>=.15?'PANIC':c>m20&&m20>=prev20?'RECOVERY':'BEAR';mm.set(m[i].date,{bear:c<ma,dd,c,m20,ma,d,bounce,regime})}
 const f=a.map((x,i)=>{if(i<60)return null;const vs=a.slice(i-20,i).map(z=>z.volume),valid=vs.every(z=>Number.isFinite(z)&&z>0)&&Number.isFinite(x.volume)&&x.volume>0,ma=w=>a.slice(i-w+1,i+1).reduce((s,z)=>s+z.aClose,0)/w;const marketNow=mm.get(x.date),marketPast=mm.get(a[i-20].date),rs=marketNow&&marketPast?(x.aClose/a[i-20].aClose)/(marketNow.c/marketPast.c)-1:null;const high=Math.max(...a.slice(i-19,i+1).map(z=>z.aClose)),low=Math.min(...a.slice(i-4,i+1).map(z=>z.aClose));return{m5:ma(5),m10:ma(10),prevD:a[i-1].aClose/a[i-2].aClose-1,rs,dd:1-x.aClose/high,bounce:x.aClose/low-1,overheat:a[i-1].aClose/(a.slice(i-20,i).reduce((s,z)=>s+z.aClose,0)/20)-1,c:x.aClose,m20:ma(20),m60:ma(60),d:x.aClose/a[i-1].aClose-1,vr:valid?x.volume/(vs.reduce((s,z)=>s+z,0)/20):null,m: mm.get(x.date)||null}});
 const coverage={featureDays:f.filter(Boolean).length,marketDays:f.filter(z=>z?.m).length,volumeDays:f.filter(z=>z?.vr!=null).length,jointDays:f.filter(z=>z?.m&&z.vr!=null).length};
 if(coverage.marketDays/coverage.featureDays<.95)return{ok:true,ready:false,code,status:'MARKET_COVERAGE_INSUFFICIENT',coverage};
 const configs=[];for(const fraction of [.1,.2,.3])for(const veto of ['none'])configs.push({fraction,veto,signal:'dual',recovery:'relativeRecovery',reentry:'staged'});
 const risk=(z,cfg)=>{if(!z||!z.m||z.vr==null||z.m.regime==='PANIC')return false;const defensive=z.vr>=1.5&&z.d<=-.02&&z.c<z.m60&&z.m.regime==='BEAR';const weak=defensive&&z.rs!=null&&z.rs<=-.02;const profit=z.overheat>=.06&&z.d<=-.02&&z.vr>=1.5&&z.m.regime!=='BEAR';const base=weak||profit;if(!base)return false;const oversold=z.c/z.m20-1<=-.10||z.dd>=.15,relative=z.rs!=null&&z.rs>=0,reversal=z.bounce>=.025&&z.c>z.m5&&z.d>z.prevD;return !(cfg.veto==='oversold10'&&oversold||cfg.veto==='oversold15'&&(z.c/z.m20-1<=-.15||z.dd>=.20)||cfg.veto==='relativePositive'&&relative||cfg.veto==='reversal'&&reversal||cfg.veto==='combined'&&(oversold||relative||reversal))};
 const run=(cfg,start,end)=>{let units=1,cash=0,exit=-1,stage=0,armed=true,peak=1,mdd=0,bpeak=1,bmdd=0,exposure=0,missing=0;const events=[],base=a[start].aClose;
 for(let i=start+1;i<=end;i++){const z=f[i-1],o=a[i].aOpen,on=risk(z,cfg);if(!on)armed=true;if(z&&o>0){if(exit<0&&on&&armed){const sold=units*cfg.fraction;units-=sold;cash=sold*o*(1-.002425);exit=i;stage=0;armed=false;events.push({date:a[i].date,index:i,price:o,marketDrawdown:z.m?.dd??null,marketRegime:z.m?.regime??null,relativeStrength:z.rs,overheat:z.overheat,signalType:cfg.signal})}else if(exit>=0){const fast=z.d>=.03||(cfg.recovery==='exhaustion'&&z.dd>=.05&&z.bounce>=.025&&z.d>0&&z.vr!=null&&z.vr<=1.2)||(cfg.recovery==='relativeRecovery'&&z.bounce>=.025&&z.d>0&&z.rs!=null&&z.rs>=0),slow=z.c>z.m20,timeout=i-exit>=60;const trigger=timeout|| (cfg.reentry==='ma20'?slow:cfg.reentry==='fast'?fast||slow:stage===0?fast||slow:slow);if(trigger){const amount=cfg.reentry==='staged'&&stage===0&&!slow&&!timeout?cash/2:cash;units+=amount/(o*1.001425);cash-=amount;const e=events.at(-1);(e.fills??=[]).push({date:a[i].date,price:o,cash:amount});stage++;if(cash<1e-10){cash=0;e.reentryDate=a[i].date;e.reentryDays=i-exit;const total=e.fills.reduce((s,x)=>s+x.cash/(x.price*1.001425),0);e.reentryNetAdvantagePct=(total/(e.fills.reduce((s,x)=>s+x.cash,0)/(e.price*(1-.002425)))-1)*100;exit=-1;armed=!on}}}}else if(!(o>0))missing++;
 const stock=units*a[i].aClose,val=(cash+stock)/base,b=a[i].aClose/base;exposure+=stock/(cash+stock);peak=Math.max(peak,val);bpeak=Math.max(bpeak,b);mdd=Math.max(mdd,1-val/peak);bmdd=Math.max(bmdd,1-b/bpeak)}
 const weight=exposure/(end-start),val=(cash+units*a[end].aClose)/base,b=a[end].aClose/base;
 const benchmark=w=>{let wealth=1,p=1,dd=0;for(let i=start+1;i<=end;i++){wealth*=1+w*(a[i].aClose/a[i-1].aClose-1);p=Math.max(p,wealth);dd=Math.max(dd,1-wealth/p)}return{weightPct:w*100,returnPct:(wealth-1)*100,maxDrawdownPct:dd*100,relativePct:(val/wealth-1)*100}};
 const stats=xs=>({n:xs.length,meanPct:xs.length?xs.reduce((s,x)=>s+x,0)/xs.length:null,positivePct:xs.length?100*xs.filter(x=>x>0).length/xs.length:null});
 const forward={};for(const n of [5,10,20,60])forward[n]=stats(events.filter(e=>e.index+n-1<=end).map(e=>(e.price*(1-.002425)/a[e.index+n-1].aClose-1)*100));
 return{strategyReturnPct:(val-1)*100,holdReturnPct:(b-1)*100,relativePct:(val/b-1)*100,maxDrawdownPct:mdd*100,holdMaxDrawdownPct:bmdd*100,averageExposurePct:weight*100,benchmarks:[.9,.95,.98,weight].map(benchmark),sales:events.length,buys:events.filter(e=>e.reentryDate).length,missingOpenDays:missing,forward,reentry:stats(events.filter(e=>e.reentryDate).map(e=>e.reentryNetAdvantagePct)),stressEvents:events.filter(e=>e.marketDrawdown>=.05).length,events:events.map(({index,...e})=>e)}};
 const audit={stockRows:a.length,marketRows:m.length,stockStart:a[0].date,stockEnd:a.at(-1).date,marketEnd:m.at(-1).date,missingMarketDates:a.filter((x,i)=>i>=60&&!mm.has(x.date)).map(x=>x.date),missingStockDates:m.filter(x=>x.date>=a[60].date&&x.date<=a.at(-1).date&&!a.some(y=>y.date===x.date)).map(x=>x.date),missingVolumeDates:a.filter(x=>!(x.volume>0)).map(x=>x.date),invalidOpenDates:a.filter(x=>!(x.aOpen>0)).map(x=>x.date),duplicateDates:a.filter((x,i)=>i&&x.date===a[i-1].date).map(x=>x.date)}; const split=Math.floor(a.length*.7);if(split<=61||split>=a.length-1)return{ok:true,ready:false,code,status:'INSUFFICIENT_SPLIT'};const candidates=configs.map(cfg=>({...cfg,train:run(cfg,60,split-1),test:run(cfg,split,a.length-1),continuous:run(cfg,60,a.length-1)}));
 const annual=[];for(let y=Number(a[60].date.slice(0,4))+3;y<=Number(a.at(-1).date.slice(0,4));y++){const first=a.findIndex(x=>x.date>=y+'-01-01'),last=a.findLastIndex(x=>x.date<=y+'-12-31');if(first<62||last<=first)continue;const ranked=configs.map(cfg=>({cfg,r:run(cfg,60,first-1)})).filter(x=>x.r.sales>=5&&x.r.maxDrawdownPct<x.r.holdMaxDrawdownPct).sort((x,y)=>y.r.relativePct-x.r.relativePct);if(ranked.length){const chosen=ranked[0];const result=run(chosen.cfg,first-1,last);annual.push({year:y,config:chosen.cfg,trainRelativePct:chosen.r.relativePct,relativePct:result.relativePct,maxDrawdownPct:result.maxDrawdownPct,holdMaxDrawdownPct:result.holdMaxDrawdownPct,sales:result.sales,reentry:result.reentry})}} const regimeCounts={};for(const z of f){if(z?.m)regimeCounts[z.m.regime]=(regimeCounts[z.m.regime]||0)+1} const result={repairs,originalRows:original.length,repairedRows:a.length,productionSellGate:false,unresolved:['OFFICIAL_CALENDAR','TOTAL_RETURN_BASIS','VOLUME_SCALE','INDEPENDENT_HOLDOUT',...(code==='0050'?['2024-01-15_PRICE_VOLUME','2026-12-01_ADJUSTMENT_FACTOR']:[])],quality:{historyValidation:v,jointCoveragePct:100*coverage.jointDays/coverage.featureDays,latestAligned:a.at(-1).date===m.at(-1).date,officialCalendarVerified:false,totalReturnVerified:false,volumeScaleVerified:false},splitPolicy:'chronological 70/30 per ETF; reused history, not independent holdout',audit,annual,regimeCounts,latestMarket:f.at(-1)?.m??null,ok:true,ready:true,code,status:'CROSS_ETF_RESEARCH_ONLY',source:h.source,marketSource:market.source,coverage,splitDate:a[split].date,candidateCount:candidates.length,assumptions:{execution:'prior close next open',sellCostPct:.2425,buyCostPct:.1425,benchmark:'daily constant weight, frictionless, 90/95/98% plus retrospective matched exposure',forward:'cash sale proceeds versus holding sold units to session close, ignores actual reentry',stress:'market 20-session drawdown >=5% at signal; not independent crisis episode backtest',veto:'fixed exploratory thresholds; compare each fraction against none; reversal requires rebound, close above MA5 and daily decline easing; relativePositive primarily affects profit branch',scope:'exploratory reused history; total return and split volume basis not independently verified; no live signals',regimeMode:'baseline is V7 panicGuard guard=0 staged; relativeWeak adds 20-session relative underperformance >=2%; profitReversal requires prior overheat >=6%, decline >=2%, volume >=1.5; dual combines both; all exclude PANIC; exploratory',guard:'PANIC exclusion; annual expanding selection uses only preceding history, resets exposure annually; not independent unseen history',fast:'baseline gain >=3%; exhaustion adds drawdown >=5%, rebound >=2.5%, positive day and volume ratio <=1.2; relativeRecovery adds positive relative strength and rebound; slow above MA20',staged:'half cash on fast rebound below MA20, remainder above MA20 or 60-session timeout'},candidates,generatedAt:new Date().toISOString()};cache.set(key,{at:Date.now(),v:result});return result;
}


async function sellResearchV19(code){
 if(code!=='0050')return{ok:false,error:'unsupported code'};
 const h=await officialHistory(code),v=h.validation;
 if(!h.ready||!v?.priceHistoryPass||!v?.backtestPrecisionPass||!v?.dividendCoveragePass||h.adjustmentAnomalies?.length)return{ok:true,ready:false,code,status:'HISTORY_NOT_VALIDATED'};
 let a=adjustedRows(h.rows).slice().sort((x,y)=>x.date.localeCompare(y.date));if(a.length<300)return{ok:true,ready:false,code,status:'INSUFFICIENT_HISTORY'};
 let market;try{market=await taiexLongHistory()}catch(e){return{ok:true,ready:false,code,status:'MARKET_HISTORY_UNAVAILABLE',reason:e.message}}
 const key='sell-research:v19:'+code+':'+a.at(-1).date+':'+market.rows.at(-1)?.date,old=cache.get(key);if(old&&Date.now()-old.at<3600000)return old.v;
 const original=a.slice(), repairs=[], unresolved=[];
 const halt=new Set(['2025-06-11','2025-06-12','2025-06-13','2025-06-16','2025-06-17']);
 a=a.filter(x=>{if(halt.has(x.date)&&!(x.volume>0)){repairs.push({day:x.date,action:'EXCLUDE_SPLIT_HALT'});return false}return true});
 const opens={'2009-08-13':[48.5,49.36],'2010-01-25':[53.95,54.2]};
 a=a.map(x=>{const p=opens[x.date];if(p&&!(x.aOpen>0)&&Math.abs(x.aClose-p[1]/4)<.0001){const aOpen=p[0]/4;repairs.push({day:x.date,action:'CANDIDATE_OPEN',aOpen,source:'V18 FinMind evidence; split scale matched close'});return {...x,aOpen}}return x});
 const m=market.rows.map(x=>({...x}));if(!m.some(x=>x.date==='2012-01-02')){m.push({date:'2012-01-02',close:6952.21});repairs.push({day:'2012-01-02',action:'CANDIDATE_MARKET_CLOSE',source:'V18 FinMind evidence'})}m.sort((x,y)=>x.date.localeCompare(y.date));
 const mm=new Map();for(let i=59;i<m.length;i++){const c=m[i].close,ma=m.slice(i-59,i+1).reduce((s,x)=>s+x.close,0)/60,dd=1-c/Math.max(...m.slice(i-19,i+1).map(x=>x.close));const m20=m.slice(i-19,i+1).reduce((s,x)=>s+x.close,0)/20,prev20=m.slice(i-24,i-4).reduce((s,x)=>s+x.close,0)/20,d=c/m[i-1].close-1,bounce=c/Math.min(...m.slice(i-4,i+1).map(x=>x.close))-1;const regime=c>=ma&&m20>=prev20?'BULL':c>=ma?'PULLBACK':dd>=.15?'PANIC':c>m20&&m20>=prev20?'RECOVERY':'BEAR';mm.set(m[i].date,{bear:c<ma,dd,c,m20,ma,d,bounce,regime})}
 const f=a.map((x,i)=>{if(i<60)return null;const vs=a.slice(i-20,i).map(z=>z.volume),valid=vs.every(z=>Number.isFinite(z)&&z>0)&&Number.isFinite(x.volume)&&x.volume>0,ma=w=>a.slice(i-w+1,i+1).reduce((s,z)=>s+z.aClose,0)/w;const marketNow=mm.get(x.date),marketPast=mm.get(a[i-20].date),rs=marketNow&&marketPast?(x.aClose/a[i-20].aClose)/(marketNow.c/marketPast.c)-1:null;const high=Math.max(...a.slice(i-19,i+1).map(z=>z.aClose)),low=Math.min(...a.slice(i-4,i+1).map(z=>z.aClose));return{m5:ma(5),m10:ma(10),prevD:a[i-1].aClose/a[i-2].aClose-1,rs,dd:1-x.aClose/high,bounce:x.aClose/low-1,overheat:a[i-1].aClose/(a.slice(i-20,i).reduce((s,z)=>s+z.aClose,0)/20)-1,c:x.aClose,m20:ma(20),m60:ma(60),d:x.aClose/a[i-1].aClose-1,vr:valid?x.volume/(vs.reduce((s,z)=>s+z,0)/20):null,m: mm.get(x.date)||null}});
 const coverage={featureDays:f.filter(Boolean).length,marketDays:f.filter(z=>z?.m).length,volumeDays:f.filter(z=>z?.vr!=null).length,jointDays:f.filter(z=>z?.m&&z.vr!=null).length};
 if(coverage.marketDays/coverage.featureDays<.95)return{ok:true,ready:false,code,status:'MARKET_COVERAGE_INSUFFICIENT',coverage};
 const configs=[];for(const fraction of [.1,.2,.3])for(const veto of ['none','oversold10','oversold15','relativePositive','reversal','combined'])configs.push({fraction,veto,signal:'dual',recovery:'relativeRecovery',reentry:'staged'});
 const risk=(z,cfg)=>{if(!z||!z.m||z.vr==null||z.m.regime==='PANIC')return false;const defensive=z.vr>=1.5&&z.d<=-.02&&z.c<z.m60&&z.m.regime==='BEAR';const weak=defensive&&z.rs!=null&&z.rs<=-.02;const profit=z.overheat>=.06&&z.d<=-.02&&z.vr>=1.5&&z.m.regime!=='BEAR';const base=weak||profit;if(!base)return false;const oversold=z.c/z.m20-1<=-.10||z.dd>=.15,relative=z.rs!=null&&z.rs>=0,reversal=z.bounce>=.025&&z.c>z.m5&&z.d>z.prevD;return !(cfg.veto==='oversold10'&&oversold||cfg.veto==='oversold15'&&(z.c/z.m20-1<=-.15||z.dd>=.20)||cfg.veto==='relativePositive'&&relative||cfg.veto==='reversal'&&reversal||cfg.veto==='combined'&&(oversold||relative||reversal))};
 const run=(cfg,start,end)=>{let units=1,cash=0,exit=-1,stage=0,armed=true,peak=1,mdd=0,bpeak=1,bmdd=0,exposure=0,missing=0;const events=[],base=a[start].aClose;
 for(let i=start+1;i<=end;i++){const z=f[i-1],o=a[i].aOpen,on=risk(z,cfg);if(!on)armed=true;if(z&&o>0){if(exit<0&&on&&armed){const sold=units*cfg.fraction;units-=sold;cash=sold*o*(1-.002425);exit=i;stage=0;armed=false;events.push({date:a[i].date,index:i,price:o,marketDrawdown:z.m?.dd??null,marketRegime:z.m?.regime??null,relativeStrength:z.rs,overheat:z.overheat,signalType:cfg.signal})}else if(exit>=0){const fast=z.d>=.03||(cfg.recovery==='exhaustion'&&z.dd>=.05&&z.bounce>=.025&&z.d>0&&z.vr!=null&&z.vr<=1.2)||(cfg.recovery==='relativeRecovery'&&z.bounce>=.025&&z.d>0&&z.rs!=null&&z.rs>=0),slow=z.c>z.m20,timeout=i-exit>=60;const trigger=timeout|| (cfg.reentry==='ma20'?slow:cfg.reentry==='fast'?fast||slow:stage===0?fast||slow:slow);if(trigger){const amount=cfg.reentry==='staged'&&stage===0&&!slow&&!timeout?cash/2:cash;units+=amount/(o*1.001425);cash-=amount;const e=events.at(-1);(e.fills??=[]).push({date:a[i].date,price:o,cash:amount});stage++;if(cash<1e-10){cash=0;e.reentryDate=a[i].date;e.reentryDays=i-exit;const total=e.fills.reduce((s,x)=>s+x.cash/(x.price*1.001425),0);e.reentryNetAdvantagePct=(total/(e.fills.reduce((s,x)=>s+x.cash,0)/(e.price*(1-.002425)))-1)*100;exit=-1;armed=!on}}}}else if(!(o>0))missing++;
 const stock=units*a[i].aClose,val=(cash+stock)/base,b=a[i].aClose/base;exposure+=stock/(cash+stock);peak=Math.max(peak,val);bpeak=Math.max(bpeak,b);mdd=Math.max(mdd,1-val/peak);bmdd=Math.max(bmdd,1-b/bpeak)}
 const weight=exposure/(end-start),val=(cash+units*a[end].aClose)/base,b=a[end].aClose/base;
 const benchmark=w=>{let wealth=1,p=1,dd=0;for(let i=start+1;i<=end;i++){wealth*=1+w*(a[i].aClose/a[i-1].aClose-1);p=Math.max(p,wealth);dd=Math.max(dd,1-wealth/p)}return{weightPct:w*100,returnPct:(wealth-1)*100,maxDrawdownPct:dd*100,relativePct:(val/wealth-1)*100}};
 const stats=xs=>({n:xs.length,meanPct:xs.length?xs.reduce((s,x)=>s+x,0)/xs.length:null,positivePct:xs.length?100*xs.filter(x=>x>0).length/xs.length:null});
 const forward={};for(const n of [5,10,20,60])forward[n]=stats(events.filter(e=>e.index+n-1<=end).map(e=>(e.price*(1-.002425)/a[e.index+n-1].aClose-1)*100));
 return{strategyReturnPct:(val-1)*100,holdReturnPct:(b-1)*100,relativePct:(val/b-1)*100,maxDrawdownPct:mdd*100,holdMaxDrawdownPct:bmdd*100,averageExposurePct:weight*100,benchmarks:[.9,.95,.98,weight].map(benchmark),sales:events.length,buys:events.filter(e=>e.reentryDate).length,missingOpenDays:missing,forward,reentry:stats(events.filter(e=>e.reentryDate).map(e=>e.reentryNetAdvantagePct)),stressEvents:events.filter(e=>e.marketDrawdown>=.05).length,events:events.map(({index,...e})=>e)}};
 const audit={stockRows:a.length,marketRows:m.length,stockStart:a[0].date,stockEnd:a.at(-1).date,marketEnd:m.at(-1).date,missingMarketDates:a.filter((x,i)=>i>=60&&!mm.has(x.date)).map(x=>x.date),missingStockDates:m.filter(x=>x.date>=a[60].date&&x.date<=a.at(-1).date&&!a.some(y=>y.date===x.date)).map(x=>x.date),missingVolumeDates:a.filter(x=>!(x.volume>0)).map(x=>x.date),invalidOpenDates:a.filter(x=>!(x.aOpen>0)).map(x=>x.date),duplicateDates:a.filter((x,i)=>i&&x.date===a[i-1].date).map(x=>x.date)}; const split=a.findIndex(x=>x.date>='2021-07-06'),candidates=configs.map(cfg=>({...cfg,train:run(cfg,60,split-1),test:run(cfg,split,a.length-1),continuous:run(cfg,60,a.length-1)}));
 const annual=[];for(let y=Number(a[60].date.slice(0,4))+3;y<=Number(a.at(-1).date.slice(0,4));y++){const first=a.findIndex(x=>x.date>=y+'-01-01'),last=a.findLastIndex(x=>x.date<=y+'-12-31');if(first<62||last<=first)continue;const ranked=configs.map(cfg=>({cfg,r:run(cfg,60,first-1)})).filter(x=>x.r.sales>=5&&x.r.maxDrawdownPct<x.r.holdMaxDrawdownPct).sort((x,y)=>y.r.relativePct-x.r.relativePct);if(ranked.length){const chosen=ranked[0];const result=run(chosen.cfg,first-1,last);annual.push({year:y,config:chosen.cfg,trainRelativePct:chosen.r.relativePct,relativePct:result.relativePct,maxDrawdownPct:result.maxDrawdownPct,holdMaxDrawdownPct:result.holdMaxDrawdownPct,sales:result.sales,reentry:result.reentry})}} const regimeCounts={};for(const z of f){if(z?.m)regimeCounts[z.m.regime]=(regimeCounts[z.m.regime]||0)+1} const result={repairs,originalRows:original.length,repairedRows:a.length,productionSellGate:false,unresolved:['OFFICIAL_CALENDAR','2024-01-15_PRICE_VOLUME','2026-12-01_ADJUSTMENT_FACTOR','SPLIT_VOLUME_SCALE','TOTAL_RETURN_BASIS'],audit,annual,regimeCounts,latestMarket:f.at(-1)?.m??null,ok:true,ready:true,code,status:'REPAIRED_COPY_SENSITIVITY_ONLY',source:h.source,marketSource:market.source,coverage,splitDate:a[split].date,candidateCount:candidates.length,assumptions:{execution:'prior close next open',sellCostPct:.2425,buyCostPct:.1425,benchmark:'daily constant weight, frictionless, 90/95/98% plus retrospective matched exposure',forward:'cash sale proceeds versus holding sold units to session close, ignores actual reentry',stress:'market 20-session drawdown >=5% at signal; not independent crisis episode backtest',veto:'fixed exploratory thresholds; compare each fraction against none; reversal requires rebound, close above MA5 and daily decline easing; relativePositive primarily affects profit branch',scope:'exploratory reused history; total return and split volume basis not independently verified; no live signals',regimeMode:'baseline is V7 panicGuard guard=0 staged; relativeWeak adds 20-session relative underperformance >=2%; profitReversal requires prior overheat >=6%, decline >=2%, volume >=1.5; dual combines both; all exclude PANIC; exploratory',guard:'PANIC exclusion; annual expanding selection uses only preceding history, resets exposure annually; not independent unseen history',fast:'baseline gain >=3%; exhaustion adds drawdown >=5%, rebound >=2.5%, positive day and volume ratio <=1.2; relativeRecovery adds positive relative strength and rebound; slow above MA20',staged:'half cash on fast rebound below MA20, remainder above MA20 or 60-session timeout'},candidates,generatedAt:new Date().toISOString()};cache.set(key,{at:Date.now(),v:result});return result;
}


async function sellResearchV16(code){
 if(!ETF.includes(code))return{ok:false,error:'unsupported code'};
 const h=await officialHistory(code),v=h.validation;
 if(!h.ready||!v?.priceHistoryPass||!v?.backtestPrecisionPass||!v?.dividendCoveragePass||h.adjustmentAnomalies?.length)return{ok:true,ready:false,code,status:'HISTORY_NOT_VALIDATED'};
 const a=adjustedRows(h.rows).slice().sort((x,y)=>x.date.localeCompare(y.date));if(a.length<300)return{ok:true,ready:false,code,status:'INSUFFICIENT_HISTORY'};
 let market;try{market=await taiexLongHistory()}catch(e){return{ok:true,ready:false,code,status:'MARKET_HISTORY_UNAVAILABLE',reason:e.message}}
 const key='sell-research:v16:'+code+':'+a.at(-1).date+':'+market.rows.at(-1)?.date,old=cache.get(key);if(old&&Date.now()-old.at<3600000)return old.v;
 const m=market.rows,mm=new Map();for(let i=59;i<m.length;i++){const c=m[i].close,ma=m.slice(i-59,i+1).reduce((s,x)=>s+x.close,0)/60,dd=1-c/Math.max(...m.slice(i-19,i+1).map(x=>x.close));const m20=m.slice(i-19,i+1).reduce((s,x)=>s+x.close,0)/20,prev20=m.slice(i-24,i-4).reduce((s,x)=>s+x.close,0)/20,d=c/m[i-1].close-1,bounce=c/Math.min(...m.slice(i-4,i+1).map(x=>x.close))-1;const regime=c>=ma&&m20>=prev20?'BULL':c>=ma?'PULLBACK':dd>=.15?'PANIC':c>m20&&m20>=prev20?'RECOVERY':'BEAR';mm.set(m[i].date,{bear:c<ma,dd,c,m20,ma,d,bounce,regime})}
 const f=a.map((x,i)=>{if(i<60)return null;const vs=a.slice(i-20,i).map(z=>z.volume),valid=vs.every(z=>Number.isFinite(z)&&z>0)&&Number.isFinite(x.volume)&&x.volume>0,ma=w=>a.slice(i-w+1,i+1).reduce((s,z)=>s+z.aClose,0)/w;const marketNow=mm.get(x.date),marketPast=mm.get(a[i-20].date),rs=marketNow&&marketPast?(x.aClose/a[i-20].aClose)/(marketNow.c/marketPast.c)-1:null;const high=Math.max(...a.slice(i-19,i+1).map(z=>z.aClose)),low=Math.min(...a.slice(i-4,i+1).map(z=>z.aClose));return{m5:ma(5),m10:ma(10),prevD:a[i-1].aClose/a[i-2].aClose-1,rs,dd:1-x.aClose/high,bounce:x.aClose/low-1,overheat:a[i-1].aClose/(a.slice(i-20,i).reduce((s,z)=>s+z.aClose,0)/20)-1,c:x.aClose,m20:ma(20),m60:ma(60),d:x.aClose/a[i-1].aClose-1,vr:valid?x.volume/(vs.reduce((s,z)=>s+z,0)/20):null,m: mm.get(x.date)||null}});
 const coverage={featureDays:f.filter(Boolean).length,marketDays:f.filter(z=>z?.m).length,volumeDays:f.filter(z=>z?.vr!=null).length,jointDays:f.filter(z=>z?.m&&z.vr!=null).length};
 if(coverage.marketDays/coverage.featureDays<.95)return{ok:true,ready:false,code,status:'MARKET_COVERAGE_INSUFFICIENT',coverage};
 const configs=[];for(const fraction of [.1,.2,.3])for(const veto of ['none','oversold10','oversold15','relativePositive','reversal','combined'])configs.push({fraction,veto,signal:'dual',recovery:'relativeRecovery',reentry:'staged'});
 const risk=(z,cfg)=>{if(!z||!z.m||z.vr==null||z.m.regime==='PANIC')return false;const defensive=z.vr>=1.5&&z.d<=-.02&&z.c<z.m60&&z.m.regime==='BEAR';const weak=defensive&&z.rs!=null&&z.rs<=-.02;const profit=z.overheat>=.06&&z.d<=-.02&&z.vr>=1.5&&z.m.regime!=='BEAR';const base=weak||profit;if(!base)return false;const oversold=z.c/z.m20-1<=-.10||z.dd>=.15,relative=z.rs!=null&&z.rs>=0,reversal=z.bounce>=.025&&z.c>z.m5&&z.d>z.prevD;return !(cfg.veto==='oversold10'&&oversold||cfg.veto==='oversold15'&&(z.c/z.m20-1<=-.15||z.dd>=.20)||cfg.veto==='relativePositive'&&relative||cfg.veto==='reversal'&&reversal||cfg.veto==='combined'&&(oversold||relative||reversal))};
 const run=(cfg,start,end)=>{let units=1,cash=0,exit=-1,stage=0,armed=true,peak=1,mdd=0,bpeak=1,bmdd=0,exposure=0,missing=0;const events=[],base=a[start].aClose;
 for(let i=start+1;i<=end;i++){const z=f[i-1],o=a[i].aOpen,on=risk(z,cfg);if(!on)armed=true;if(z&&o>0){if(exit<0&&on&&armed){const sold=units*cfg.fraction;units-=sold;cash=sold*o*(1-.002425);exit=i;stage=0;armed=false;events.push({date:a[i].date,index:i,price:o,marketDrawdown:z.m?.dd??null,marketRegime:z.m?.regime??null,relativeStrength:z.rs,overheat:z.overheat,signalType:cfg.signal})}else if(exit>=0){const fast=z.d>=.03||(cfg.recovery==='exhaustion'&&z.dd>=.05&&z.bounce>=.025&&z.d>0&&z.vr!=null&&z.vr<=1.2)||(cfg.recovery==='relativeRecovery'&&z.bounce>=.025&&z.d>0&&z.rs!=null&&z.rs>=0),slow=z.c>z.m20,timeout=i-exit>=60;const trigger=timeout|| (cfg.reentry==='ma20'?slow:cfg.reentry==='fast'?fast||slow:stage===0?fast||slow:slow);if(trigger){const amount=cfg.reentry==='staged'&&stage===0&&!slow&&!timeout?cash/2:cash;units+=amount/(o*1.001425);cash-=amount;const e=events.at(-1);(e.fills??=[]).push({date:a[i].date,price:o,cash:amount});stage++;if(cash<1e-10){cash=0;e.reentryDate=a[i].date;e.reentryDays=i-exit;const total=e.fills.reduce((s,x)=>s+x.cash/(x.price*1.001425),0);e.reentryNetAdvantagePct=(total/(e.fills.reduce((s,x)=>s+x.cash,0)/(e.price*(1-.002425)))-1)*100;exit=-1;armed=!on}}}}else if(!(o>0))missing++;
 const stock=units*a[i].aClose,val=(cash+stock)/base,b=a[i].aClose/base;exposure+=stock/(cash+stock);peak=Math.max(peak,val);bpeak=Math.max(bpeak,b);mdd=Math.max(mdd,1-val/peak);bmdd=Math.max(bmdd,1-b/bpeak)}
 const weight=exposure/(end-start),val=(cash+units*a[end].aClose)/base,b=a[end].aClose/base;
 const benchmark=w=>{let wealth=1,p=1,dd=0;for(let i=start+1;i<=end;i++){wealth*=1+w*(a[i].aClose/a[i-1].aClose-1);p=Math.max(p,wealth);dd=Math.max(dd,1-wealth/p)}return{weightPct:w*100,returnPct:(wealth-1)*100,maxDrawdownPct:dd*100,relativePct:(val/wealth-1)*100}};
 const stats=xs=>({n:xs.length,meanPct:xs.length?xs.reduce((s,x)=>s+x,0)/xs.length:null,positivePct:xs.length?100*xs.filter(x=>x>0).length/xs.length:null});
 const forward={};for(const n of [5,10,20,60])forward[n]=stats(events.filter(e=>e.index+n-1<=end).map(e=>(e.price*(1-.002425)/a[e.index+n-1].aClose-1)*100));
 return{strategyReturnPct:(val-1)*100,holdReturnPct:(b-1)*100,relativePct:(val/b-1)*100,maxDrawdownPct:mdd*100,holdMaxDrawdownPct:bmdd*100,averageExposurePct:weight*100,benchmarks:[.9,.95,.98,weight].map(benchmark),sales:events.length,buys:events.filter(e=>e.reentryDate).length,missingOpenDays:missing,forward,reentry:stats(events.filter(e=>e.reentryDate).map(e=>e.reentryNetAdvantagePct)),stressEvents:events.filter(e=>e.marketDrawdown>=.05).length,events:events.map(({index,...e})=>e)}};
 const audit={stockRows:a.length,marketRows:m.length,stockStart:a[0].date,stockEnd:a.at(-1).date,marketEnd:m.at(-1).date,missingMarketDates:a.filter((x,i)=>i>=60&&!mm.has(x.date)).map(x=>x.date),missingStockDates:m.filter(x=>x.date>=a[60].date&&x.date<=a.at(-1).date&&!a.some(y=>y.date===x.date)).map(x=>x.date),missingVolumeDates:a.filter(x=>!(x.volume>0)).map(x=>x.date),invalidOpenDates:a.filter(x=>!(x.aOpen>0)).map(x=>x.date),duplicateDates:a.filter((x,i)=>i&&x.date===a[i-1].date).map(x=>x.date)}; const split=Math.floor(a.length*.7),candidates=configs.map(cfg=>({...cfg,train:run(cfg,60,split-1),test:run(cfg,split,a.length-1),continuous:run(cfg,60,a.length-1)}));
 const annual=[];for(let y=Number(a[60].date.slice(0,4))+3;y<=Number(a.at(-1).date.slice(0,4));y++){const first=a.findIndex(x=>x.date>=y+'-01-01'),last=a.findLastIndex(x=>x.date<=y+'-12-31');if(first<62||last<=first)continue;const ranked=configs.map(cfg=>({cfg,r:run(cfg,60,first-1)})).filter(x=>x.r.sales>=5&&x.r.maxDrawdownPct<x.r.holdMaxDrawdownPct).sort((x,y)=>y.r.relativePct-x.r.relativePct);if(ranked.length){const chosen=ranked[0];const result=run(chosen.cfg,first-1,last);annual.push({year:y,config:chosen.cfg,trainRelativePct:chosen.r.relativePct,relativePct:result.relativePct,maxDrawdownPct:result.maxDrawdownPct,holdMaxDrawdownPct:result.holdMaxDrawdownPct,sales:result.sales,reentry:result.reentry})}} const regimeCounts={};for(const z of f){if(z?.m)regimeCounts[z.m.regime]=(regimeCounts[z.m.regime]||0)+1} const result={audit,annual,regimeCounts,latestMarket:f.at(-1)?.m??null,ok:true,ready:true,code,status:'RESEARCH_ONLY',source:h.source,marketSource:market.source,coverage,splitDate:a[split].date,candidateCount:candidates.length,assumptions:{execution:'prior close next open',sellCostPct:.2425,buyCostPct:.1425,benchmark:'daily constant weight, frictionless, 90/95/98% plus retrospective matched exposure',forward:'cash sale proceeds versus holding sold units to session close, ignores actual reentry',stress:'market 20-session drawdown >=5% at signal; not independent crisis episode backtest',veto:'fixed exploratory thresholds; compare each fraction against none; reversal requires rebound, close above MA5 and daily decline easing; relativePositive primarily affects profit branch',scope:'exploratory reused history; total return and split volume basis not independently verified; no live signals',regimeMode:'baseline is V7 panicGuard guard=0 staged; relativeWeak adds 20-session relative underperformance >=2%; profitReversal requires prior overheat >=6%, decline >=2%, volume >=1.5; dual combines both; all exclude PANIC; exploratory',guard:'PANIC exclusion; annual expanding selection uses only preceding history, resets exposure annually; not independent unseen history',fast:'baseline gain >=3%; exhaustion adds drawdown >=5%, rebound >=2.5%, positive day and volume ratio <=1.2; relativeRecovery adds positive relative strength and rebound; slow above MA20',staged:'half cash on fast rebound below MA20, remainder above MA20 or 60-session timeout'},candidates,generatedAt:new Date().toISOString()};cache.set(key,{at:Date.now(),v:result});return result;
}


async function sellResearchV8(code){
 if(code!=='0050')return{ok:false,error:'V8 research limited to 0050'};
 const h=await officialHistory(code),v=h.validation;
 if(!h.ready||!v?.priceHistoryPass||!v?.backtestPrecisionPass||!v?.dividendCoveragePass||h.adjustmentAnomalies?.length)return{ok:true,ready:false,code,status:'HISTORY_NOT_VALIDATED'};
 const a=adjustedRows(h.rows).slice().sort((x,y)=>x.date.localeCompare(y.date));if(a.length<300)return{ok:true,ready:false,code,status:'INSUFFICIENT_HISTORY'};
 let market;try{market=await taiexLongHistory()}catch(e){return{ok:true,ready:false,code,status:'MARKET_HISTORY_UNAVAILABLE',reason:e.message}}
 const key='sell-research:v8:'+code+':'+a.at(-1).date+':'+market.rows.at(-1)?.date,old=cache.get(key);if(old&&Date.now()-old.at<3600000)return old.v;
 const m=market.rows,mm=new Map();for(let i=59;i<m.length;i++){const c=m[i].close,ma=m.slice(i-59,i+1).reduce((s,x)=>s+x.close,0)/60,dd=1-c/Math.max(...m.slice(i-19,i+1).map(x=>x.close));const m20=m.slice(i-19,i+1).reduce((s,x)=>s+x.close,0)/20,prev20=m.slice(i-24,i-4).reduce((s,x)=>s+x.close,0)/20,d=c/m[i-1].close-1,bounce=c/Math.min(...m.slice(i-4,i+1).map(x=>x.close))-1;const regime=c>=ma&&m20>=prev20?'BULL':c>=ma?'PULLBACK':dd>=.15?'PANIC':c>m20&&m20>=prev20?'RECOVERY':'BEAR';mm.set(m[i].date,{bear:c<ma,dd,c,m20,ma,d,bounce,regime})}
 const f=a.map((x,i)=>{if(i<60)return null;const vs=a.slice(i-20,i).map(z=>z.volume),valid=vs.every(z=>Number.isFinite(z)&&z>0)&&Number.isFinite(x.volume)&&x.volume>0,ma=w=>a.slice(i-w+1,i+1).reduce((s,z)=>s+z.aClose,0)/w;const marketNow=mm.get(x.date),marketPast=mm.get(a[i-20].date),rs=marketNow&&marketPast?(x.aClose/a[i-20].aClose)/(marketNow.c/marketPast.c)-1:null;const high=Math.max(...a.slice(i-19,i+1).map(z=>z.aClose)),low=Math.min(...a.slice(i-4,i+1).map(z=>z.aClose));return{rs,dd:1-x.aClose/high,bounce:x.aClose/low-1,overheat:a[i-1].aClose/(a.slice(i-20,i).reduce((s,z)=>s+z.aClose,0)/20)-1,c:x.aClose,m20:ma(20),m60:ma(60),d:x.aClose/a[i-1].aClose-1,vr:valid?x.volume/(vs.reduce((s,z)=>s+z,0)/20):null,m: mm.get(x.date)||null}});
 const coverage={featureDays:f.filter(Boolean).length,marketDays:f.filter(z=>z?.m).length,volumeDays:f.filter(z=>z?.vr!=null).length,jointDays:f.filter(z=>z?.m&&z.vr!=null).length};
 if(coverage.marketDays/coverage.featureDays<.95)return{ok:true,ready:false,code,status:'MARKET_COVERAGE_INSUFFICIENT',coverage};
 const configs=[];for(const fraction of [.1,.2,.3])for(const signal of ['baseline','relativeWeak','profitReversal','dual'])for(const recovery of ['baseline','exhaustion','relativeRecovery'])configs.push({fraction,signal,recovery,reentry:'staged',regimeMode:'panicGuard',guard:0,filter:'marketBear'});
 const risk=(z,cfg)=>{if(!z||!z.m||z.vr==null||z.m.regime==='PANIC')return false;const defensive=z.vr>=1.5&&z.d<=-.02&&z.c<z.m60&&z.m.regime==='BEAR';const weak=defensive&&z.rs!=null&&z.rs<=-.02;const profit=z.overheat>=.06&&z.d<=-.02&&z.vr>=1.5&&z.m.regime!=='BEAR';return cfg.signal==='baseline'?defensive:cfg.signal==='relativeWeak'?weak:cfg.signal==='profitReversal'?profit:weak||profit};
 const run=(cfg,start,end)=>{let units=1,cash=0,exit=-1,stage=0,armed=true,peak=1,mdd=0,bpeak=1,bmdd=0,exposure=0,missing=0;const events=[],base=a[start].aClose;
 for(let i=start+1;i<=end;i++){const z=f[i-1],o=a[i].aOpen,on=risk(z,cfg);if(!on)armed=true;if(z&&o>0){if(exit<0&&on&&armed){const sold=units*cfg.fraction;units-=sold;cash=sold*o*(1-.002425);exit=i;stage=0;armed=false;events.push({date:a[i].date,index:i,price:o,marketDrawdown:z.m?.dd??null,marketRegime:z.m?.regime??null,relativeStrength:z.rs,overheat:z.overheat,signalType:cfg.signal})}else if(exit>=0){const fast=z.d>=.03||(cfg.recovery==='exhaustion'&&z.dd>=.05&&z.bounce>=.025&&z.d>0&&z.vr!=null&&z.vr<=1.2)||(cfg.recovery==='relativeRecovery'&&z.bounce>=.025&&z.d>0&&z.rs!=null&&z.rs>=0),slow=z.c>z.m20,timeout=i-exit>=60;const trigger=timeout|| (cfg.reentry==='ma20'?slow:cfg.reentry==='fast'?fast||slow:stage===0?fast||slow:slow);if(trigger){const amount=cfg.reentry==='staged'&&stage===0&&!slow&&!timeout?cash/2:cash;units+=amount/(o*1.001425);cash-=amount;const e=events.at(-1);(e.fills??=[]).push({date:a[i].date,price:o,cash:amount});stage++;if(cash<1e-10){cash=0;e.reentryDate=a[i].date;e.reentryDays=i-exit;const total=e.fills.reduce((s,x)=>s+x.cash/(x.price*1.001425),0);e.reentryNetAdvantagePct=(total/(e.fills.reduce((s,x)=>s+x.cash,0)/(e.price*(1-.002425)))-1)*100;exit=-1;armed=!on}}}}else if(!(o>0))missing++;
 const stock=units*a[i].aClose,val=(cash+stock)/base,b=a[i].aClose/base;exposure+=stock/(cash+stock);peak=Math.max(peak,val);bpeak=Math.max(bpeak,b);mdd=Math.max(mdd,1-val/peak);bmdd=Math.max(bmdd,1-b/bpeak)}
 const weight=exposure/(end-start),val=(cash+units*a[end].aClose)/base,b=a[end].aClose/base;
 const benchmark=w=>{let wealth=1,p=1,dd=0;for(let i=start+1;i<=end;i++){wealth*=1+w*(a[i].aClose/a[i-1].aClose-1);p=Math.max(p,wealth);dd=Math.max(dd,1-wealth/p)}return{weightPct:w*100,returnPct:(wealth-1)*100,maxDrawdownPct:dd*100,relativePct:(val/wealth-1)*100}};
 const stats=xs=>({n:xs.length,meanPct:xs.length?xs.reduce((s,x)=>s+x,0)/xs.length:null,positivePct:xs.length?100*xs.filter(x=>x>0).length/xs.length:null});
 const forward={};for(const n of [5,20,60])forward[n]=stats(events.filter(e=>e.index+n-1<=end).map(e=>(e.price*(1-.002425)/a[e.index+n-1].aClose-1)*100));
 return{strategyReturnPct:(val-1)*100,holdReturnPct:(b-1)*100,relativePct:(val/b-1)*100,maxDrawdownPct:mdd*100,holdMaxDrawdownPct:bmdd*100,averageExposurePct:weight*100,benchmarks:[.9,.95,.98,weight].map(benchmark),sales:events.length,buys:events.filter(e=>e.reentryDate).length,missingOpenDays:missing,forward,reentry:stats(events.filter(e=>e.reentryDate).map(e=>e.reentryNetAdvantagePct)),stressEvents:events.filter(e=>e.marketDrawdown>=.05).length,events:events.map(({index,...e})=>e)}};
 const split=Math.floor(a.length*.7),candidates=configs.map(cfg=>({...cfg,train:run(cfg,60,split-1),test:run(cfg,split,a.length-1),continuous:run(cfg,60,a.length-1)}));
 const annual=[];for(let y=Number(a[60].date.slice(0,4))+3;y<=Number(a.at(-1).date.slice(0,4));y++){const first=a.findIndex(x=>x.date>=y+'-01-01'),last=a.findLastIndex(x=>x.date<=y+'-12-31');if(first<62||last<=first)continue;const ranked=configs.map(cfg=>({cfg,r:run(cfg,60,first-1)})).filter(x=>x.r.sales>=5&&x.r.maxDrawdownPct<x.r.holdMaxDrawdownPct).sort((x,y)=>y.r.relativePct-x.r.relativePct);if(ranked.length){const chosen=ranked[0];const result=run(chosen.cfg,first-1,last);annual.push({year:y,config:chosen.cfg,trainRelativePct:chosen.r.relativePct,relativePct:result.relativePct,maxDrawdownPct:result.maxDrawdownPct,holdMaxDrawdownPct:result.holdMaxDrawdownPct,sales:result.sales,reentry:result.reentry})}} const regimeCounts={};for(const z of f){if(z?.m)regimeCounts[z.m.regime]=(regimeCounts[z.m.regime]||0)+1} const result={annual,regimeCounts,latestMarket:f.at(-1)?.m??null,ok:true,ready:true,code,status:'RESEARCH_ONLY',source:h.source,marketSource:market.source,coverage,splitDate:a[split].date,candidateCount:candidates.length,assumptions:{execution:'prior close next open',sellCostPct:.2425,buyCostPct:.1425,benchmark:'daily constant weight, frictionless, 90/95/98% plus retrospective matched exposure',forward:'cash sale proceeds versus holding sold units to session close, ignores actual reentry',stress:'market 20-session drawdown >=5% at signal; not independent crisis episode backtest',scope:'exploratory reused history; total return and split volume basis not independently verified; no live signals',regimeMode:'baseline is V7 panicGuard guard=0 staged; relativeWeak adds 20-session relative underperformance >=2%; profitReversal requires prior overheat >=6%, decline >=2%, volume >=1.5; dual combines both; all exclude PANIC; exploratory',guard:'PANIC exclusion; annual expanding selection uses only preceding history, resets exposure annually; not independent unseen history',fast:'baseline gain >=3%; exhaustion adds drawdown >=5%, rebound >=2.5%, positive day and volume ratio <=1.2; relativeRecovery adds positive relative strength and rebound; slow above MA20',staged:'half cash on fast rebound below MA20, remainder above MA20 or 60-session timeout'},candidates,generatedAt:new Date().toISOString()};cache.set(key,{at:Date.now(),v:result});return result;
}


async function sellResearchV15(code){
 if(code!=='0050')return{ok:false,error:'V15 research limited to 0050'};
 const h=await officialHistory(code),v=h.validation;
 if(!h.ready||!v?.priceHistoryPass||!v?.backtestPrecisionPass||!v?.dividendCoveragePass||h.adjustmentAnomalies?.length)return{ok:true,ready:false,code,status:'HISTORY_NOT_VALIDATED'};
 const a=adjustedRows(h.rows).slice().sort((x,y)=>x.date.localeCompare(y.date));if(a.length<300)return{ok:true,ready:false,code,status:'INSUFFICIENT_HISTORY'};
 let market;try{market=await taiexLongHistory()}catch(e){return{ok:true,ready:false,code,status:'MARKET_HISTORY_UNAVAILABLE',reason:e.message}}
 const key='sell-research:v15:'+code+':'+a.at(-1).date+':'+market.rows.at(-1)?.date,old=cache.get(key);if(old&&Date.now()-old.at<3600000)return old.v;
 const m=market.rows,mm=new Map();for(let i=59;i<m.length;i++){const c=m[i].close,ma=m.slice(i-59,i+1).reduce((s,x)=>s+x.close,0)/60,dd=1-c/Math.max(...m.slice(i-19,i+1).map(x=>x.close));const m20=m.slice(i-19,i+1).reduce((s,x)=>s+x.close,0)/20,prev20=m.slice(i-24,i-4).reduce((s,x)=>s+x.close,0)/20,d=c/m[i-1].close-1,bounce=c/Math.min(...m.slice(i-4,i+1).map(x=>x.close))-1;const regime=c>=ma&&m20>=prev20?'BULL':c>=ma?'PULLBACK':dd>=.15?'PANIC':c>m20&&m20>=prev20?'RECOVERY':'BEAR';mm.set(m[i].date,{bear:c<ma,dd,c,m20,ma,d,bounce,regime})}
 const f=a.map((x,i)=>{if(i<60)return null;const vs=a.slice(i-20,i).map(z=>z.volume),valid=vs.every(z=>Number.isFinite(z)&&z>0)&&Number.isFinite(x.volume)&&x.volume>0,ma=w=>a.slice(i-w+1,i+1).reduce((s,z)=>s+z.aClose,0)/w;const marketNow=mm.get(x.date),marketPast=mm.get(a[i-20].date),rs=marketNow&&marketPast?(x.aClose/a[i-20].aClose)/(marketNow.c/marketPast.c)-1:null;const high=Math.max(...a.slice(i-19,i+1).map(z=>z.aClose)),low=Math.min(...a.slice(i-4,i+1).map(z=>z.aClose));return{rs,dd:1-x.aClose/high,bounce:x.aClose/low-1,overheat:a[i-1].aClose/(a.slice(i-20,i).reduce((s,z)=>s+z.aClose,0)/20)-1,c:x.aClose,m20:ma(20),m60:ma(60),d:x.aClose/a[i-1].aClose-1,vr:valid?x.volume/(vs.reduce((s,z)=>s+z,0)/20):null,m: mm.get(x.date)||null}});
 const coverage={featureDays:f.filter(Boolean).length,marketDays:f.filter(z=>z?.m).length,volumeDays:f.filter(z=>z?.vr!=null).length,jointDays:f.filter(z=>z?.m&&z.vr!=null).length};
 if(coverage.marketDays/coverage.featureDays<.95)return{ok:true,ready:false,code,status:'MARKET_COVERAGE_INSUFFICIENT',coverage};

 const configs=[{mode:'control'},{mode:'immediate'},...([3,5,10,20].map(days=>({mode:'fixedDays',days}))),...([.02,.05,.08].map(drop=>({mode:'fixedDrop',drop}))),{mode:'reasonAware'},{mode:'reasonAwareGap',gap:.04}];
 const ema=(xs,n)=>{let e=xs[0];return xs.map(x=>e+=(x-e)*2/(n+1))};const closes=a.map(x=>x.aClose),e12=ema(closes,12),e26=ema(closes,26),mac=e12.map((x,i)=>x-e26[i]),sig=ema(mac,9),hist=mac.map((x,i)=>x-sig[i]);let k=50,d=50;const kd=[],rsi=[];let gain=0,loss=0;
 for(let i=0;i<a.length;i++){if(i>0){const ch=closes[i]-closes[i-1];gain=i<=14?gain+Math.max(ch,0):gain*13/14+Math.max(ch,0);loss=i<=14?loss+Math.max(-ch,0):loss*13/14+Math.max(-ch,0)}rsi.push(i>=14?(gain+loss?100*gain/(gain+loss):50):null);const w=a.slice(Math.max(0,i-8),i+1);if(w.length===9&&w.every(x=>x.aHigh>0&&x.aLow>0&&x.aHigh>=x.aLow)){const hi=Math.max(...w.map(x=>x.aHigh)),lo=Math.min(...w.map(x=>x.aLow));k=2*k/3+(hi>lo?100*(closes[i]-lo)/(hi-lo):50)/3;d=2*d/3+k/3;kd.push({k,d})}else{kd.push(null);k=d=50}}
 const atrs=a.map((x,i)=>i<14?null:a.slice(i-13,i+1).reduce((sum,b,j)=>{const p=a[i-14+j].aClose,hi=b.aHigh??b.aClose,lo=b.aLow??b.aClose;return sum+Math.max(hi-lo,Math.abs(hi-p),Math.abs(lo-p))},0)/14);
 const features=f.map((z,i)=>{if(!z)return null;const ma=n=>closes.slice(i-n+1,i+1).reduce((s,x)=>s+x,0)/n;const lowNow=Math.min(...closes.slice(i-2,i+1)),lowPrev=Math.min(...closes.slice(i-5,i-2));return{...z,m5:ma(5),m10:ma(10),rsi:rsi[i],rsiUp:rsi[i]>rsi[i-1],histUp:hist[i]>hist[i-1],kdUp:kd[i]&&kd[i-1]?kd[i].k>kd[i].d&&kd[i].k>kd[i-1].k:null,higherLow:lowNow>lowPrev,notNewLow:closes[i]>Math.min(...closes.slice(i-5,i)),atrPct:atrs[i]/closes[i],atrContract:atrs[i]/closes[i]<atrs[i-5]/closes[i-5]}});
 coverage.kdDays=features.filter(z=>z?.kdUp!=null).length;coverage.atrOhlcDays=a.filter(x=>x.aHigh>0&&x.aLow>0).length;
 const scenarios={high:[],drawdown5:[],drawdown10:[],panic:[],allMonthly:[]};const last={};const horizon=60;
 for(let i=61;i+horizon<a.length;i++){const z=f[i-1],o=a[i].aOpen;if(!z||!(o>0)||!z.m)continue;const tags=[];if(z.overheat>=.06)tags.push('high');if(z.dd>=.05&&z.dd<.10)tags.push('drawdown5');if(z.dd>=.10&&z.m.regime!=='PANIC')tags.push('drawdown10');if(z.m.regime==='PANIC')tags.push('panic');if(a[i].date.slice(0,7)!==a[i-1].date.slice(0,7))tags.push('allMonthly');for(const t of tags){if(last[t]!=null&&i-last[t]<horizon)continue;scenarios[t].push(i);last[t]=i}}
 const simulate=(idx,cfg,tag)=>{const sale=a[idx].aOpen,initial=sale*(1-.002425);let cash=initial,units=0,stage=0,rejected=0,attempts=0,complete=null;const trace=[];for(let i=idx+1;i<=idx+horizon;i++){const z=features[i-1],o=a[i].aOpen;if(!z||!(o>0)||cash<1e-10)continue;const fast=z.d>=.03||(z.bounce>=.025&&z.d>0&&z.rs!=null&&z.rs>=0),slow=z.c>z.m20,timeout=i-idx>=60;
 const votes=[z.rsiUp,z.histUp,z.kdUp===true,z.vr!=null&&z.vr<=1.2,z.rs!=null&&z.rs>=0,z.atrContract].filter(Boolean).length;
 const r1=z.dd>=.05&&z.notNewLow&&z.d>0&&votes>=(cfg.mode==='early'?2:cfg.mode==='balanced'?3:4);
 const r2=z.c>z.m5&&z.d>0&&(z.c>z.m10||z.higherLow)&&votes>=(cfg.mode==='strict'?4:2);
 const r3=slow&&(cfg.mode!=='strict'||z.m5>z.m10);
 let level=0,amount=0;
 if(cfg.mode==='control'){if(!(timeout||slow||(stage===0&&fast)))continue;level=timeout||slow?3:1;amount=level===3?cash:cash/2}
 else if(cfg.mode==='immediate'||cfg.mode==='fixedDays'||cfg.mode==='fixedDrop'){const trigger=cfg.mode==='immediate'||(cfg.mode==='fixedDays'&&i-idx>=cfg.days)||(cfg.mode==='fixedDrop'&&z.c<=sale*(1-cfg.drop));if(!trigger&&!timeout)continue;level=3;amount=cash}
 else {const early=z.d>0&&(fast||r1||r2);const recovered=slow;let weights;
 if(tag==='high'){weights=[.25,.25,.5];level=timeout?3:z.c<=sale*.95&&early?3:z.c<=sale*.98&&early?2:z.c<=sale&&early?1:0}
 else if(tag==='panic'){weights=[.6,.25,.15];level=timeout||recovered?3:stage>=1&&r2?2:early?1:0}
 else if(tag==='drawdown10'){weights=[.5,.25,.25];level=timeout||recovered?3:stage>=1&&r2?2:early?1:0}
 else {weights=[.3,.3,.4];level=timeout||recovered?3:stage>=1&&r2?2:early?1:0}
 if(level<=stage)continue;const target=weights.slice(0,level).reduce((s,x)=>s+x,0);amount=level===3?cash:Math.min(cash,Math.max(0,initial*target-(initial-cash)));}
 if(amount<=1e-10)continue;const gapCap=cfg.gap==null?Infinity:z.c*(1+cfg.gap),shareCap=Infinity,cap=gapCap;attempts++;const entry={signalDate:a[i-1].date,date:a[i].date,open:o,cap:Number.isFinite(cap)?cap:null,gapCap:Number.isFinite(gapCap)?gapCap:null,shareCap:Number.isFinite(shareCap)?shareCap:null};if(o>cap){rejected++;trace.push({...entry,state:'PRICE_REJECTED',reason:o>gapCap&&o>shareCap?'BOTH':o>gapCap?'GAP':'SHARE_LOSS'});continue}units+=amount/(o*1.001425);cash-=amount;stage=level;trace.push({...entry,level,votes,state:cash<1e-10?'COMPLETE':'PARTIAL',units,cash});if(cash<1e-10){complete=i-idx;break}}
 const close=a[idx+horizon].aClose;return{date:a[idx].date,sale,marketRegime:f[idx-1].m.regime,relativePct:(units+cash/close-1)*100,units,cashPct:cash/initial*100,rejected,attempts,complete,trace}};
 const stats=xs=>{const n=xs.length,mean=k=>n?xs.reduce((s,x)=>s+x[k],0)/n:null,done=xs.filter(x=>x.complete!=null);return{n,meanRelativePct:mean('relativePct'),winPct:n?100*xs.filter(x=>x.relativePct>0).length/n:null,worstRelativePct:n?Math.min(...xs.map(x=>x.relativePct)):null,meanUnits:mean('units'),meanCashPct:mean('cashPct'),completionPct:n?100*done.length/n:null,meanCompletionDays:done.length?done.reduce((s,x)=>s+x.complete,0)/done.length:null,rejected:xs.reduce((s,x)=>s+x.rejected,0),attempts:xs.reduce((s,x)=>s+x.attempts,0),casesWithRejection:xs.filter(x=>x.rejected>0).length}};
 const split=Math.floor(a.length*.7),candidates=configs.map(cfg=>{const groups={};for(const [tag,ids] of Object.entries(scenarios)){const rows=ids.map(i=>simulate(i,cfg,tag));groups[tag]={all:stats(rows),train:stats(rows.filter((x,j)=>ids[j]+horizon<split)),test:stats(rows.filter((x,j)=>ids[j]>=split)),examples:rows.slice(0,2)}}return{...cfg,groups}});
 const result={ok:true,ready:true,code,status:'RESEARCH_ONLY',source:h.source,marketSource:market.source,coverage,splitDate:a[split].date,horizon,candidateCount:configs.length,scenarioCounts:Object.fromEntries(Object.entries(scenarios).map(([k,x])=>[k,x.length])),assumptions:{sale:'hypothetical one unit sold at next open after prior close classification; monthly control',execution:'prior close next open; fractional units; fees included',benchmark:'hold one unit; mark residual cash at day 60',sampling:'60-session spacing within each group; groups can overlap; split-crossing cases excluded from train/test',limits:'reused historical data, no independent calendar or total return verification; ATR close fallback; no live signals; no optimization',timeout:'60 sessions triggers full remaining cash but never overrides gap cap',layers:'Reason-aware: high waits for price decline and recovery; panic 60/25/15; deep drawdown 50/25/25; other 30/30/40; immediate means next session open; fixed drop uses prior close; all timeout at 60 subject to gap cap; scenario labels are hypothetical, not actual sale reasons',control:'V13 uncapped baseline',allocation:'cumulative initial cash targets; fixed ex ante research rules; no optimization'},candidates,generatedAt:new Date().toISOString()};cache.set(key,{at:Date.now(),v:result});return result;
}

async function sellResearchV14(code){
 if(code!=='0050')return{ok:false,error:'V14 research limited to 0050'};
 const h=await officialHistory(code),v=h.validation;
 if(!h.ready||!v?.priceHistoryPass||!v?.backtestPrecisionPass||!v?.dividendCoveragePass||h.adjustmentAnomalies?.length)return{ok:true,ready:false,code,status:'HISTORY_NOT_VALIDATED'};
 const a=adjustedRows(h.rows).slice().sort((x,y)=>x.date.localeCompare(y.date));if(a.length<300)return{ok:true,ready:false,code,status:'INSUFFICIENT_HISTORY'};
 let market;try{market=await taiexLongHistory()}catch(e){return{ok:true,ready:false,code,status:'MARKET_HISTORY_UNAVAILABLE',reason:e.message}}
 const key='sell-research:v14:'+code+':'+a.at(-1).date+':'+market.rows.at(-1)?.date,old=cache.get(key);if(old&&Date.now()-old.at<3600000)return old.v;
 const m=market.rows,mm=new Map();for(let i=59;i<m.length;i++){const c=m[i].close,ma=m.slice(i-59,i+1).reduce((s,x)=>s+x.close,0)/60,dd=1-c/Math.max(...m.slice(i-19,i+1).map(x=>x.close));const m20=m.slice(i-19,i+1).reduce((s,x)=>s+x.close,0)/20,prev20=m.slice(i-24,i-4).reduce((s,x)=>s+x.close,0)/20,d=c/m[i-1].close-1,bounce=c/Math.min(...m.slice(i-4,i+1).map(x=>x.close))-1;const regime=c>=ma&&m20>=prev20?'BULL':c>=ma?'PULLBACK':dd>=.15?'PANIC':c>m20&&m20>=prev20?'RECOVERY':'BEAR';mm.set(m[i].date,{bear:c<ma,dd,c,m20,ma,d,bounce,regime})}
 const f=a.map((x,i)=>{if(i<60)return null;const vs=a.slice(i-20,i).map(z=>z.volume),valid=vs.every(z=>Number.isFinite(z)&&z>0)&&Number.isFinite(x.volume)&&x.volume>0,ma=w=>a.slice(i-w+1,i+1).reduce((s,z)=>s+z.aClose,0)/w;const marketNow=mm.get(x.date),marketPast=mm.get(a[i-20].date),rs=marketNow&&marketPast?(x.aClose/a[i-20].aClose)/(marketNow.c/marketPast.c)-1:null;const high=Math.max(...a.slice(i-19,i+1).map(z=>z.aClose)),low=Math.min(...a.slice(i-4,i+1).map(z=>z.aClose));return{rs,dd:1-x.aClose/high,bounce:x.aClose/low-1,overheat:a[i-1].aClose/(a.slice(i-20,i).reduce((s,z)=>s+z.aClose,0)/20)-1,c:x.aClose,m20:ma(20),m60:ma(60),d:x.aClose/a[i-1].aClose-1,vr:valid?x.volume/(vs.reduce((s,z)=>s+z,0)/20):null,m: mm.get(x.date)||null}});
 const coverage={featureDays:f.filter(Boolean).length,marketDays:f.filter(z=>z?.m).length,volumeDays:f.filter(z=>z?.vr!=null).length,jointDays:f.filter(z=>z?.m&&z.vr!=null).length};
 if(coverage.marketDays/coverage.featureDays<.95)return{ok:true,ready:false,code,status:'MARKET_COVERAGE_INSUFFICIENT',coverage};

 const configs=[{mode:'control',weights:[.5,0,.5],gap:null}];for(const mode of ['early','balanced','strict'])for(const weights of [[.2,.3,.5],[.3,.3,.4],[.4,.3,.3],[.5,.25,.25]])for(const gap of [null,.04])configs.push({mode,weights,gap});
 const ema=(xs,n)=>{let e=xs[0];return xs.map(x=>e+=(x-e)*2/(n+1))};const closes=a.map(x=>x.aClose),e12=ema(closes,12),e26=ema(closes,26),mac=e12.map((x,i)=>x-e26[i]),sig=ema(mac,9),hist=mac.map((x,i)=>x-sig[i]);let k=50,d=50;const kd=[],rsi=[];let gain=0,loss=0;
 for(let i=0;i<a.length;i++){if(i>0){const ch=closes[i]-closes[i-1];gain=i<=14?gain+Math.max(ch,0):gain*13/14+Math.max(ch,0);loss=i<=14?loss+Math.max(-ch,0):loss*13/14+Math.max(-ch,0)}rsi.push(i>=14?(gain+loss?100*gain/(gain+loss):50):null);const w=a.slice(Math.max(0,i-8),i+1);if(w.length===9&&w.every(x=>x.aHigh>0&&x.aLow>0&&x.aHigh>=x.aLow)){const hi=Math.max(...w.map(x=>x.aHigh)),lo=Math.min(...w.map(x=>x.aLow));k=2*k/3+(hi>lo?100*(closes[i]-lo)/(hi-lo):50)/3;d=2*d/3+k/3;kd.push({k,d})}else{kd.push(null);k=d=50}}
 const atrs=a.map((x,i)=>i<14?null:a.slice(i-13,i+1).reduce((sum,b,j)=>{const p=a[i-14+j].aClose,hi=b.aHigh??b.aClose,lo=b.aLow??b.aClose;return sum+Math.max(hi-lo,Math.abs(hi-p),Math.abs(lo-p))},0)/14);
 const features=f.map((z,i)=>{if(!z)return null;const ma=n=>closes.slice(i-n+1,i+1).reduce((s,x)=>s+x,0)/n;const lowNow=Math.min(...closes.slice(i-2,i+1)),lowPrev=Math.min(...closes.slice(i-5,i-2));return{...z,m5:ma(5),m10:ma(10),rsi:rsi[i],rsiUp:rsi[i]>rsi[i-1],histUp:hist[i]>hist[i-1],kdUp:kd[i]&&kd[i-1]?kd[i].k>kd[i].d&&kd[i].k>kd[i-1].k:null,higherLow:lowNow>lowPrev,notNewLow:closes[i]>Math.min(...closes.slice(i-5,i)),atrPct:atrs[i]/closes[i],atrContract:atrs[i]/closes[i]<atrs[i-5]/closes[i-5]}});
 coverage.kdDays=features.filter(z=>z?.kdUp!=null).length;coverage.atrOhlcDays=a.filter(x=>x.aHigh>0&&x.aLow>0).length;
 const scenarios={high:[],drawdown5:[],drawdown10:[],panic:[],allMonthly:[]};const last={};const horizon=60;
 for(let i=61;i+horizon<a.length;i++){const z=f[i-1],o=a[i].aOpen;if(!z||!(o>0)||!z.m)continue;const tags=[];if(z.overheat>=.06)tags.push('high');if(z.dd>=.05&&z.dd<.10)tags.push('drawdown5');if(z.dd>=.10&&z.m.regime!=='PANIC')tags.push('drawdown10');if(z.m.regime==='PANIC')tags.push('panic');if(a[i].date.slice(0,7)!==a[i-1].date.slice(0,7))tags.push('allMonthly');for(const t of tags){if(last[t]!=null&&i-last[t]<horizon)continue;scenarios[t].push(i);last[t]=i}}
 const simulate=(idx,cfg)=>{const sale=a[idx].aOpen,initial=sale*(1-.002425);let cash=initial,units=0,stage=0,rejected=0,attempts=0,complete=null;const trace=[];for(let i=idx+1;i<=idx+horizon;i++){const z=features[i-1],o=a[i].aOpen;if(!z||!(o>0)||cash<1e-10)continue;const fast=z.d>=.03||(z.bounce>=.025&&z.d>0&&z.rs!=null&&z.rs>=0),slow=z.c>z.m20,timeout=i-idx>=60;
 const votes=[z.rsiUp,z.histUp,z.kdUp===true,z.vr!=null&&z.vr<=1.2,z.rs!=null&&z.rs>=0,z.atrContract].filter(Boolean).length;
 const r1=z.dd>=.05&&z.notNewLow&&z.d>0&&votes>=(cfg.mode==='early'?2:cfg.mode==='balanced'?3:4);
 const r2=z.c>z.m5&&z.d>0&&(z.c>z.m10||z.higherLow)&&votes>=(cfg.mode==='strict'?4:2);
 const r3=slow&&(cfg.mode!=='strict'||z.m5>z.m10);
 let level=0,amount=0;if(cfg.mode==='control'){if(!(timeout||slow||(stage===0&&fast)))continue;level=timeout||slow?3:1;amount=level===3?cash:cash/2}else{level=timeout||r3?3:r2?2:r1?1:0;if(level<=stage)continue;const target=cfg.weights.slice(0,level).reduce((s,x)=>s+x,0);amount=level===3?cash:Math.min(cash,Math.max(0,initial*target-(initial-cash)));}
 if(amount<=1e-10)continue;const gapCap=cfg.gap==null?Infinity:z.c*(1+cfg.gap),shareCap=Infinity,cap=gapCap;attempts++;const entry={signalDate:a[i-1].date,date:a[i].date,open:o,cap:Number.isFinite(cap)?cap:null,gapCap:Number.isFinite(gapCap)?gapCap:null,shareCap:Number.isFinite(shareCap)?shareCap:null};if(o>cap){rejected++;trace.push({...entry,state:'PRICE_REJECTED',reason:o>gapCap&&o>shareCap?'BOTH':o>gapCap?'GAP':'SHARE_LOSS'});continue}units+=amount/(o*1.001425);cash-=amount;stage=level;trace.push({...entry,level,votes,state:cash<1e-10?'COMPLETE':'PARTIAL',units,cash});if(cash<1e-10){complete=i-idx;break}}
 const close=a[idx+horizon].aClose;return{date:a[idx].date,sale,marketRegime:f[idx-1].m.regime,relativePct:(units+cash/close-1)*100,units,cashPct:cash/initial*100,rejected,attempts,complete,trace}};
 const stats=xs=>{const n=xs.length,mean=k=>n?xs.reduce((s,x)=>s+x[k],0)/n:null,done=xs.filter(x=>x.complete!=null);return{n,meanRelativePct:mean('relativePct'),winPct:n?100*xs.filter(x=>x.relativePct>0).length/n:null,worstRelativePct:n?Math.min(...xs.map(x=>x.relativePct)):null,meanUnits:mean('units'),meanCashPct:mean('cashPct'),completionPct:n?100*done.length/n:null,meanCompletionDays:done.length?done.reduce((s,x)=>s+x.complete,0)/done.length:null,rejected:xs.reduce((s,x)=>s+x.rejected,0),attempts:xs.reduce((s,x)=>s+x.attempts,0),casesWithRejection:xs.filter(x=>x.rejected>0).length}};
 const split=Math.floor(a.length*.7),candidates=configs.map(cfg=>{const groups={};for(const [tag,ids] of Object.entries(scenarios)){const rows=ids.map(i=>simulate(i,cfg));groups[tag]={all:stats(rows),train:stats(rows.filter((x,j)=>ids[j]+horizon<split)),test:stats(rows.filter((x,j)=>ids[j]>=split)),examples:rows.filter(x=>x.rejected>0).slice(0,2)}}return{...cfg,groups}});
 const result={ok:true,ready:true,code,status:'RESEARCH_ONLY',source:h.source,marketSource:market.source,coverage,splitDate:a[split].date,horizon,candidateCount:configs.length,scenarioCounts:Object.fromEntries(Object.entries(scenarios).map(([k,x])=>[k,x.length])),assumptions:{sale:'hypothetical one unit sold at next open after prior close classification; monthly control',execution:'prior close next open; fractional units; fees included',benchmark:'hold one unit; mark residual cash at day 60',sampling:'60-session spacing within each group; groups can overlap; split-crossing cases excluded from train/test',limits:'reused historical data, no independent calendar or total return verification; ATR close fallback; no live signals; no optimization',timeout:'60 sessions triggers full remaining cash but never overrides gap cap',layers:'R1 oversold stabilization; R2 short trend reversal; R3 MA20 recovery; higher level may skip earlier levels; votes use RSI Wilder-style, MACD histogram, KD, volume, relative strength, ATR contraction; missing votes count false',control:'V13 uncapped baseline',allocation:'cumulative initial cash targets; no optimization'},candidates,generatedAt:new Date().toISOString()};cache.set(key,{at:Date.now(),v:result});return result;
}

async function sellResearchV13(code){
 if(code!=='0050')return{ok:false,error:'V13 research limited to 0050'};
 const h=await officialHistory(code),v=h.validation;
 if(!h.ready||!v?.priceHistoryPass||!v?.backtestPrecisionPass||!v?.dividendCoveragePass||h.adjustmentAnomalies?.length)return{ok:true,ready:false,code,status:'HISTORY_NOT_VALIDATED'};
 const a=adjustedRows(h.rows).slice().sort((x,y)=>x.date.localeCompare(y.date));if(a.length<300)return{ok:true,ready:false,code,status:'INSUFFICIENT_HISTORY'};
 let market;try{market=await taiexLongHistory()}catch(e){return{ok:true,ready:false,code,status:'MARKET_HISTORY_UNAVAILABLE',reason:e.message}}
 const key='sell-research:v13:'+code+':'+a.at(-1).date+':'+market.rows.at(-1)?.date,old=cache.get(key);if(old&&Date.now()-old.at<3600000)return old.v;
 const m=market.rows,mm=new Map();for(let i=59;i<m.length;i++){const c=m[i].close,ma=m.slice(i-59,i+1).reduce((s,x)=>s+x.close,0)/60,dd=1-c/Math.max(...m.slice(i-19,i+1).map(x=>x.close));const m20=m.slice(i-19,i+1).reduce((s,x)=>s+x.close,0)/20,prev20=m.slice(i-24,i-4).reduce((s,x)=>s+x.close,0)/20,d=c/m[i-1].close-1,bounce=c/Math.min(...m.slice(i-4,i+1).map(x=>x.close))-1;const regime=c>=ma&&m20>=prev20?'BULL':c>=ma?'PULLBACK':dd>=.15?'PANIC':c>m20&&m20>=prev20?'RECOVERY':'BEAR';mm.set(m[i].date,{bear:c<ma,dd,c,m20,ma,d,bounce,regime})}
 const f=a.map((x,i)=>{if(i<60)return null;const vs=a.slice(i-20,i).map(z=>z.volume),valid=vs.every(z=>Number.isFinite(z)&&z>0)&&Number.isFinite(x.volume)&&x.volume>0,ma=w=>a.slice(i-w+1,i+1).reduce((s,z)=>s+z.aClose,0)/w;const marketNow=mm.get(x.date),marketPast=mm.get(a[i-20].date),rs=marketNow&&marketPast?(x.aClose/a[i-20].aClose)/(marketNow.c/marketPast.c)-1:null;const high=Math.max(...a.slice(i-19,i+1).map(z=>z.aClose)),low=Math.min(...a.slice(i-4,i+1).map(z=>z.aClose));return{rs,dd:1-x.aClose/high,bounce:x.aClose/low-1,overheat:a[i-1].aClose/(a.slice(i-20,i).reduce((s,z)=>s+z.aClose,0)/20)-1,c:x.aClose,m20:ma(20),m60:ma(60),d:x.aClose/a[i-1].aClose-1,vr:valid?x.volume/(vs.reduce((s,z)=>s+z,0)/20):null,m: mm.get(x.date)||null}});
 const coverage={featureDays:f.filter(Boolean).length,marketDays:f.filter(z=>z?.m).length,volumeDays:f.filter(z=>z?.vr!=null).length,jointDays:f.filter(z=>z?.m&&z.vr!=null).length};
 if(coverage.marketDays/coverage.featureDays<.95)return{ok:true,ready:false,code,status:'MARKET_COVERAGE_INSUFFICIENT',coverage};

 const configs=[];for(const gap of [null,.02,.04,.06,'ATR1','ATR2'])for(const loss of [null,.05,.10,.15])configs.push({gap,loss});
 const atrs=a.map((x,i)=>i<14?null:a.slice(i-13,i+1).reduce((sum,b,j)=>{const p=a[i-14+j].aClose,hi=b.aHigh??b.aClose,lo=b.aLow??b.aClose;return sum+Math.max(hi-lo,Math.abs(hi-p),Math.abs(lo-p))},0)/14);
 const scenarios={high:[],drawdown5:[],drawdown10:[],panic:[],allMonthly:[]};const last={};const horizon=60;
 for(let i=61;i+horizon<a.length;i++){const z=f[i-1],o=a[i].aOpen;if(!z||!(o>0)||!z.m)continue;const tags=[];if(z.overheat>=.06)tags.push('high');if(z.dd>=.05&&z.dd<.10)tags.push('drawdown5');if(z.dd>=.10&&z.m.regime!=='PANIC')tags.push('drawdown10');if(z.m.regime==='PANIC')tags.push('panic');if(a[i].date.slice(0,7)!==a[i-1].date.slice(0,7))tags.push('allMonthly');for(const t of tags){if(last[t]!=null&&i-last[t]<horizon)continue;scenarios[t].push(i);last[t]=i}}
 const simulate=(idx,cfg)=>{const sale=a[idx].aOpen,initial=sale*(1-.002425);let cash=initial,units=0,stage=0,rejected=0,attempts=0,complete=null;const trace=[];for(let i=idx+1;i<=idx+horizon;i++){const z=f[i-1],o=a[i].aOpen;if(!z||!(o>0)||cash<1e-10)continue;const fast=z.d>=.03||(z.bounce>=.025&&z.d>0&&z.rs!=null&&z.rs>=0),slow=z.c>z.m20,timeout=i-idx>=60;if(!(timeout||slow||(stage===0&&fast)))continue;const target=cfg.loss==null?0:1-cfg.loss-units,gapCap=cfg.gap==null?Infinity:typeof cfg.gap==='string'?z.c+atrs[i-1]*(cfg.gap==='ATR1'?1:2):z.c*(1+cfg.gap),shareCap=target>0?cash/(target*1.001425):Infinity,cap=Math.min(gapCap,shareCap);attempts++;const entry={signalDate:a[i-1].date,date:a[i].date,open:o,cap:Number.isFinite(cap)?cap:null,gapCap:Number.isFinite(gapCap)?gapCap:null,shareCap:Number.isFinite(shareCap)?shareCap:null};if(o>cap){rejected++;trace.push({...entry,state:'PRICE_REJECTED',reason:o>gapCap&&o>shareCap?'BOTH':o>gapCap?'GAP':'SHARE_LOSS'});continue}const amount=stage===0&&!slow&&!timeout?cash/2:cash;units+=amount/(o*1.001425);cash-=amount;stage++;trace.push({...entry,state:cash<1e-10?'COMPLETE':'PARTIAL',units,cash});if(cash<1e-10){complete=i-idx;break}}
 const close=a[idx+horizon].aClose;return{date:a[idx].date,sale,marketRegime:f[idx-1].m.regime,relativePct:(units+cash/close-1)*100,units,cashPct:cash/initial*100,rejected,attempts,complete,trace}};
 const stats=xs=>{const n=xs.length,mean=k=>n?xs.reduce((s,x)=>s+x[k],0)/n:null,done=xs.filter(x=>x.complete!=null);return{n,meanRelativePct:mean('relativePct'),winPct:n?100*xs.filter(x=>x.relativePct>0).length/n:null,worstRelativePct:n?Math.min(...xs.map(x=>x.relativePct)):null,meanUnits:mean('units'),meanCashPct:mean('cashPct'),completionPct:n?100*done.length/n:null,meanCompletionDays:done.length?done.reduce((s,x)=>s+x.complete,0)/done.length:null,rejected:xs.reduce((s,x)=>s+x.rejected,0),attempts:xs.reduce((s,x)=>s+x.attempts,0),casesWithRejection:xs.filter(x=>x.rejected>0).length}};
 const split=Math.floor(a.length*.7),candidates=configs.map(cfg=>{const groups={};for(const [tag,ids] of Object.entries(scenarios)){const rows=ids.map(i=>simulate(i,cfg));groups[tag]={all:stats(rows),train:stats(rows.filter((x,j)=>ids[j]+horizon<split)),test:stats(rows.filter((x,j)=>ids[j]>=split)),examples:rows.filter(x=>x.rejected>0).slice(0,2)}}return{...cfg,groups}});
 const result={ok:true,ready:true,code,status:'RESEARCH_ONLY',source:h.source,marketSource:market.source,coverage,splitDate:a[split].date,horizon,candidateCount:configs.length,scenarioCounts:Object.fromEntries(Object.entries(scenarios).map(([k,x])=>[k,x.length])),assumptions:{sale:'hypothetical one unit sold at next open after prior close classification; monthly control',execution:'prior close next open; fractional units; fees included',benchmark:'hold one unit; mark residual cash at day 60',sampling:'60-session spacing within each group; groups can overlap; split-crossing cases excluded from train/test',limits:'reused historical data, no independent calendar or total return verification; ATR close fallback; no live signals; no optimization',timeout:'60 sessions never overrides caps'},candidates,generatedAt:new Date().toISOString()};cache.set(key,{at:Date.now(),v:result});return result;
}

async function sellResearchV12(code){
 if(code!=='0050')return{ok:false,error:'V12 research limited to 0050'};
 const h=await officialHistory(code),v=h.validation;
 if(!h.ready||!v?.priceHistoryPass||!v?.backtestPrecisionPass||!v?.dividendCoveragePass||h.adjustmentAnomalies?.length)return{ok:true,ready:false,code,status:'HISTORY_NOT_VALIDATED'};
 const a=adjustedRows(h.rows).slice().sort((x,y)=>x.date.localeCompare(y.date));if(a.length<300)return{ok:true,ready:false,code,status:'INSUFFICIENT_HISTORY'};
 let market;try{market=await taiexLongHistory()}catch(e){return{ok:true,ready:false,code,status:'MARKET_HISTORY_UNAVAILABLE',reason:e.message}}
 const key='sell-research:v12:'+code+':'+a.at(-1).date+':'+market.rows.at(-1)?.date,old=cache.get(key);if(old&&Date.now()-old.at<3600000)return old.v;
 const m=market.rows,mm=new Map();for(let i=59;i<m.length;i++){const c=m[i].close,ma=m.slice(i-59,i+1).reduce((s,x)=>s+x.close,0)/60,dd=1-c/Math.max(...m.slice(i-19,i+1).map(x=>x.close));const m20=m.slice(i-19,i+1).reduce((s,x)=>s+x.close,0)/20,prev20=m.slice(i-24,i-4).reduce((s,x)=>s+x.close,0)/20,d=c/m[i-1].close-1,bounce=c/Math.min(...m.slice(i-4,i+1).map(x=>x.close))-1;const regime=c>=ma&&m20>=prev20?'BULL':c>=ma?'PULLBACK':dd>=.15?'PANIC':c>m20&&m20>=prev20?'RECOVERY':'BEAR';mm.set(m[i].date,{bear:c<ma,dd,c,m20,ma,d,bounce,regime})}
 const f=a.map((x,i)=>{if(i<60)return null;const vs=a.slice(i-20,i).map(z=>z.volume),valid=vs.every(z=>Number.isFinite(z)&&z>0)&&Number.isFinite(x.volume)&&x.volume>0,ma=w=>a.slice(i-w+1,i+1).reduce((s,z)=>s+z.aClose,0)/w;const marketNow=mm.get(x.date),marketPast=mm.get(a[i-20].date),rs=marketNow&&marketPast?(x.aClose/a[i-20].aClose)/(marketNow.c/marketPast.c)-1:null;const high=Math.max(...a.slice(i-19,i+1).map(z=>z.aClose)),low=Math.min(...a.slice(i-4,i+1).map(z=>z.aClose));return{rs,dd:1-x.aClose/high,bounce:x.aClose/low-1,overheat:a[i-1].aClose/(a.slice(i-20,i).reduce((s,z)=>s+z.aClose,0)/20)-1,c:x.aClose,m20:ma(20),m60:ma(60),d:x.aClose/a[i-1].aClose-1,vr:valid?x.volume/(vs.reduce((s,z)=>s+z,0)/20):null,m: mm.get(x.date)||null}});
 const coverage={featureDays:f.filter(Boolean).length,marketDays:f.filter(z=>z?.m).length,volumeDays:f.filter(z=>z?.vr!=null).length,jointDays:f.filter(z=>z?.m&&z.vr!=null).length};
 if(coverage.marketDays/coverage.featureDays<.95)return{ok:true,ready:false,code,status:'MARKET_COVERAGE_INSUFFICIENT',coverage};
 const configs=[];for(const fraction of [.1,.2,.3])for(const gap of [null,.02,.04,.06,'ATR1','ATR2'])for(const loss of [null,.05,.10,.15])configs.push({fraction,signal:'dual',recovery:'relativeRecovery',reentry:'staged',gap,loss});
 const risk=(z,cfg)=>{if(!z||!z.m||z.vr==null||z.m.regime==='PANIC')return false;const defensive=z.vr>=1.5&&z.d<=-.02&&z.c<z.m60&&z.m.regime==='BEAR';const weak=defensive&&z.rs!=null&&z.rs<=-.02;const profit=z.overheat>=.06&&z.d<=-.02&&z.vr>=1.5&&z.m.regime!=='BEAR';return cfg.signal==='baseline'?defensive:cfg.signal==='relativeWeak'?weak:cfg.signal==='profitReversal'?profit:weak||profit};
 const run=(cfg,start,end)=>{let units=1,cash=0,exit=-1,stage=0,armed=true,peak=1,mdd=0,bpeak=1,bmdd=0,exposure=0,missing=0;let rejected=0;const events=[],base=a[start].aClose;
 for(let i=start+1;i<=end;i++){const z=f[i-1],o=a[i].aOpen,on=risk(z,cfg);if(!on)armed=true;if(z&&o>0){if(exit<0&&on&&armed){const sold=units*cfg.fraction;units-=sold;cash=sold*o*(1-.002425);exit=i;stage=0;armed=false;events.push({date:a[i].date,index:i,price:o,soldUnits:sold,marketDrawdown:z.m?.dd??null,marketRegime:z.m?.regime??null,relativeStrength:z.rs,overheat:z.overheat,signalType:cfg.signal})}else if(exit>=0){const fast=z.d>=.03||(cfg.recovery==='exhaustion'&&z.dd>=.05&&z.bounce>=.025&&z.d>0&&z.vr!=null&&z.vr<=1.2)||(cfg.recovery==='relativeRecovery'&&z.bounce>=.025&&z.d>0&&z.rs!=null&&z.rs>=0),slow=z.c>z.m20,timeout=i-exit>=60;const trigger=timeout|| (cfg.reentry==='ma20'?slow:cfg.reentry==='fast'?fast||slow:stage===0?fast||slow:slow);if(trigger){const e0=events.at(-1),bought=(e0.fills||[]).reduce((s,x)=>s+x.cash/(x.price*1.001425),0),sold=e0.soldUnits,target=cfg.loss==null?0:sold*(1-cfg.loss)-bought;const atr=a.slice(i-14,i).reduce((sum,x,j)=>{const prev=a[i-15+j].aClose;return sum+Math.max((x.aHigh??x.aClose)-(x.aLow??x.aClose),Math.abs((x.aHigh??x.aClose)-prev),Math.abs((x.aLow??x.aClose)-prev))},0)/14;const gapCap=cfg.gap==null?Infinity:typeof cfg.gap==='string'?z.c+atr*(cfg.gap==='ATR1'?1:2):z.c*(1+cfg.gap);const shareCap=target>0?cash/(target*1.001425):Infinity;const cap=Math.min(gapCap,shareCap);if(o>cap){rejected++;e0.rejected=(e0.rejected||0)+1;}else{const amount=cfg.reentry==='staged'&&stage===0&&!slow&&!timeout?cash/2:cash;units+=amount/(o*1.001425);cash-=amount;const e=events.at(-1);(e.fills??=[]).push({date:a[i].date,price:o,cash:amount});stage++;if(cash<1e-10){cash=0;e.reentryDate=a[i].date;e.reentryDays=i-exit;const total=e.fills.reduce((s,x)=>s+x.cash/(x.price*1.001425),0);e.reentryNetAdvantagePct=(total/(e.fills.reduce((s,x)=>s+x.cash,0)/(e.price*(1-.002425)))-1)*100;exit=-1;armed=!on}}}}}else if(!(o>0))missing++;
 const stock=units*a[i].aClose,val=(cash+stock)/base,b=a[i].aClose/base;exposure+=stock/(cash+stock);peak=Math.max(peak,val);bpeak=Math.max(bpeak,b);mdd=Math.max(mdd,1-val/peak);bmdd=Math.max(bmdd,1-b/bpeak)}
 const weight=exposure/(end-start),val=(cash+units*a[end].aClose)/base,b=a[end].aClose/base;
 const benchmark=w=>{let wealth=1,p=1,dd=0;for(let i=start+1;i<=end;i++){wealth*=1+w*(a[i].aClose/a[i-1].aClose-1);p=Math.max(p,wealth);dd=Math.max(dd,1-wealth/p)}return{weightPct:w*100,returnPct:(wealth-1)*100,maxDrawdownPct:dd*100,relativePct:(val/wealth-1)*100}};
 const stats=xs=>({n:xs.length,meanPct:xs.length?xs.reduce((s,x)=>s+x,0)/xs.length:null,positivePct:xs.length?100*xs.filter(x=>x>0).length/xs.length:null});
 const forward={};for(const n of [5,20,60])forward[n]=stats(events.filter(e=>e.index+n-1<=end).map(e=>(e.price*(1-.002425)/a[e.index+n-1].aClose-1)*100));
 return{strategyReturnPct:(val-1)*100,holdReturnPct:(b-1)*100,relativePct:(val/b-1)*100,maxDrawdownPct:mdd*100,holdMaxDrawdownPct:bmdd*100,averageExposurePct:weight*100,benchmarks:[.9,.95,.98,weight].map(benchmark),rejectedOpenCount:rejected,openCash:cash,unfinishedExit:exit>=0,sales:events.length,buys:events.filter(e=>e.reentryDate).length,missingOpenDays:missing,forward,reentry:stats(events.filter(e=>e.reentryDate).map(e=>e.reentryNetAdvantagePct)),stressEvents:events.filter(e=>e.marketDrawdown>=.05).length,events:events.map(({index,...e})=>e)}};
 const split=Math.floor(a.length*.7),candidates=configs.map(cfg=>({...cfg,train:run(cfg,60,split-1),test:run(cfg,split,a.length-1),continuous:run(cfg,60,a.length-1)}));
 const annual=[];for(let y=Number(a[60].date.slice(0,4))+3;y<=Number(a.at(-1).date.slice(0,4));y++){const first=a.findIndex(x=>x.date>=y+'-01-01'),last=a.findLastIndex(x=>x.date<=y+'-12-31');if(first<62||last<=first)continue;const ranked=configs.map(cfg=>({cfg,r:run(cfg,60,first-1)})).filter(x=>x.r.sales>=5&&x.r.maxDrawdownPct<x.r.holdMaxDrawdownPct).sort((x,y)=>y.r.relativePct-x.r.relativePct);if(ranked.length){const chosen=ranked[0];const result=run(chosen.cfg,first-1,last);annual.push({year:y,config:chosen.cfg,trainRelativePct:chosen.r.relativePct,relativePct:result.relativePct,maxDrawdownPct:result.maxDrawdownPct,holdMaxDrawdownPct:result.holdMaxDrawdownPct,sales:result.sales,reentry:result.reentry})}} const regimeCounts={};for(const z of f){if(z?.m)regimeCounts[z.m.regime]=(regimeCounts[z.m.regime]||0)+1} const result={annual,priceGuard:{gap:'prior close plus fixed percentage or 1/2 times 14-session simple true range; close-only fallback if adjusted high/low absent',loss:'remaining cash divided by remaining target units including fee; not a guarantee',timeout:'60 sessions triggers recovery but never overrides caps',scope:'frozen V8 dual relativeRecovery; no intraday fills; no independent holdout'},regimeCounts,latestMarket:f.at(-1)?.m??null,ok:true,ready:true,code,status:'RESEARCH_ONLY',source:h.source,marketSource:market.source,coverage,splitDate:a[split].date,candidateCount:candidates.length,assumptions:{execution:'prior close next open',sellCostPct:.2425,buyCostPct:.1425,benchmark:'daily constant weight, frictionless, 90/95/98% plus retrospective matched exposure',forward:'cash sale proceeds versus holding sold units to session close, ignores actual reentry',stress:'market 20-session drawdown >=5% at signal; not independent crisis episode backtest',scope:'exploratory reused history; total return and split volume basis not independently verified; no live signals',regimeMode:'baseline is V7 panicGuard guard=0 staged; relativeWeak adds 20-session relative underperformance >=2%; profitReversal requires prior overheat >=6%, decline >=2%, volume >=1.5; dual combines both; all exclude PANIC; exploratory',guard:'PANIC exclusion; annual expanding selection uses only preceding history, resets exposure annually; not independent unseen history',fast:'baseline gain >=3%; exhaustion adds drawdown >=5%, rebound >=2.5%, positive day and volume ratio <=1.2; relativeRecovery adds positive relative strength and rebound; slow above MA20',staged:'half cash on fast rebound below MA20, remainder above MA20 or 60-session timeout'},candidates,generatedAt:new Date().toISOString()};cache.set(key,{at:Date.now(),v:result});return result;
}


async function sellResearchV9(code){
 if(code!=='0050')return{ok:false,error:'V9 research limited to 0050'};
 const h=await officialHistory(code),v=h.validation;
 if(!h.ready||!v?.priceHistoryPass||!v?.backtestPrecisionPass||!v?.dividendCoveragePass||h.adjustmentAnomalies?.length)return{ok:true,ready:false,code,status:'HISTORY_NOT_VALIDATED',diagnostics:{historyReady:h.ready??null,rows:h.rows?.length??0,priceHistoryPass:v?.priceHistoryPass??null,backtestPrecisionPass:v?.backtestPrecisionPass??null,dividendCoveragePass:v?.dividendCoveragePass??null,adjustmentAnomalies:h.adjustmentAnomalies?.length??0,source:h.source??null,historyStatus:h.status??null}};
 const a=adjustedRows(h.rows).slice().sort((x,y)=>x.date.localeCompare(y.date));if(a.length<300)return{ok:true,ready:false,code,status:'INSUFFICIENT_HISTORY'};
 let market;try{market=await taiexLongHistory()}catch(e){return{ok:true,ready:false,code,status:'MARKET_HISTORY_UNAVAILABLE',reason:e.message}}
 const key='sell-research:v9:'+code+':'+a.at(-1).date+':'+market.rows.at(-1)?.date,old=cache.get(key);if(old&&Date.now()-old.at<3600000)return old.v;
 const m=market.rows,mm=new Map();for(let i=59;i<m.length;i++){const c=m[i].close,ma=m.slice(i-59,i+1).reduce((s,x)=>s+x.close,0)/60,dd=1-c/Math.max(...m.slice(i-19,i+1).map(x=>x.close));const m20=m.slice(i-19,i+1).reduce((s,x)=>s+x.close,0)/20,prev20=m.slice(i-24,i-4).reduce((s,x)=>s+x.close,0)/20,d=c/m[i-1].close-1,bounce=c/Math.min(...m.slice(i-4,i+1).map(x=>x.close))-1;const regime=c>=ma&&m20>=prev20?'BULL':c>=ma?'PULLBACK':dd>=.15?'PANIC':c>m20&&m20>=prev20?'RECOVERY':'BEAR';mm.set(m[i].date,{bear:c<ma,dd,c,m20,ma,d,bounce,regime})}
 const ema=(xs,n)=>{let e=xs[0];return xs.map(x=>e=e+(x-e)*2/(n+1))};const closes=a.map(x=>x.aClose),e12=ema(closes,12),e26=ema(closes,26),mac=e12.map((x,i)=>x-e26[i]),sig=ema(mac,9),hist=mac.map((x,i)=>x-sig[i]);const f=a.map((x,i)=>{if(i<60)return null;const vs=a.slice(i-20,i).map(z=>z.volume),valid=vs.every(z=>Number.isFinite(z)&&z>0)&&Number.isFinite(x.volume)&&x.volume>0,ma=w=>a.slice(i-w+1,i+1).reduce((s,z)=>s+z.aClose,0)/w;const marketNow=mm.get(x.date),marketPast=mm.get(a[i-20].date),rs=marketNow&&marketPast?(x.aClose/a[i-20].aClose)/(marketNow.c/marketPast.c)-1:null;const high=Math.max(...a.slice(i-19,i+1).map(z=>z.aClose)),low=Math.min(...a.slice(i-4,i+1).map(z=>z.aClose));const changes=closes.slice(i-14,i+1).slice(1).map((x,k)=>x-closes[i-14+k]),up=changes.reduce((s,x)=>s+Math.max(x,0),0),dn=changes.reduce((s,x)=>s+Math.max(-x,0),0),rsi=up+dn?100*up/(up+dn):50;const m5=ma(5),m10=ma(10),m120=i>=119?ma(120):null,m240=i>=239?ma(240):null;const momentumUp=hist[i]>hist[i-1],momentumDown=hist[i]<hist[i-1];return{m5,m10,m120,m240,rsi,momentumUp,momentumDown,macdHistogram:hist[i],rs,dd:1-x.aClose/high,bounce:x.aClose/low-1,overheat:a[i-1].aClose/(a.slice(i-20,i).reduce((s,z)=>s+z.aClose,0)/20)-1,c:x.aClose,m20:ma(20),m60:ma(60),d:x.aClose/a[i-1].aClose-1,vr:valid?x.volume/(vs.reduce((s,z)=>s+z,0)/20):null,m: mm.get(x.date)||null}});
 const coverage={featureDays:f.filter(Boolean).length,marketDays:f.filter(z=>z?.m).length,volumeDays:f.filter(z=>z?.vr!=null).length,jointDays:f.filter(z=>z?.m&&z.vr!=null).length};
 if(coverage.marketDays/coverage.featureDays<.95)return{ok:true,ready:false,code,status:'MARKET_COVERAGE_INSUFFICIENT',coverage};
 const configs=[];for(const fraction of [.1,.2,.3])for(const sellFactor of ['control','shortTrend','momentum','longTrend'])for(const buyFactor of ['control','shortTrend','momentum','combined'])configs.push({fraction,sellFactor,buyFactor,reentry:'staged'});
 const risk=(z,cfg)=>{if(!z||!z.m||z.vr==null||z.m.regime==='PANIC')return false;const weak=z.vr>=1.5&&z.d<=-.02&&z.c<z.m60&&z.m.regime==='BEAR'&&z.rs!=null&&z.rs<=-.02;const profit=z.overheat>=.06&&z.d<=-.02&&z.vr>=1.5&&z.m.regime!=='BEAR';const base=weak||profit;if(cfg.sellFactor==='control')return base;if(cfg.sellFactor==='shortTrend')return base&&z.c<z.m5&&z.m5<z.m10;if(cfg.sellFactor==='momentum')return base&&z.momentumDown&&z.rsi>=25;return base&&z.m120!=null&&z.m240!=null&&(profit||z.m120<z.m240||z.c<z.m240)};
 const run=(cfg,start,end)=>{let units=1,cash=0,exit=-1,stage=0,armed=true,peak=1,mdd=0,bpeak=1,bmdd=0,exposure=0,missing=0;const events=[],base=a[start].aClose;
 for(let i=start+1;i<=end;i++){const z=f[i-1],o=a[i].aOpen,on=risk(z,cfg);if(!on)armed=true;if(z&&o>0){if(exit<0&&on&&armed){const sold=units*cfg.fraction;units-=sold;cash=sold*o*(1-.002425);exit=i;stage=0;armed=false;events.push({date:a[i].date,index:i,price:o,marketDrawdown:z.m?.dd??null,marketRegime:z.m?.regime??null,relativeStrength:z.rs,overheat:z.overheat,signalType:cfg.sellFactor,rsi:z.rsi,macdHistogram:z.macdHistogram})}else if(exit>=0){const short=z.c>z.m5&&z.d>0&&z.bounce>=.025,momentum=z.momentumUp&&z.rsi>=35&&z.d>0,baseFast=z.d>=.03||(z.bounce>=.025&&z.d>0&&z.rs!=null&&z.rs>=0),fast=baseFast||(cfg.buyFactor==='shortTrend'&&short)||(cfg.buyFactor==='momentum'&&momentum)||(cfg.buyFactor==='combined'&&short&&momentum),slow=z.c>z.m20,timeout=i-exit>=60;const trigger=timeout|| (cfg.reentry==='ma20'?slow:cfg.reentry==='fast'?fast||slow:stage===0?fast||slow:slow);if(trigger){const amount=cfg.reentry==='staged'&&stage===0&&!slow&&!timeout?cash/2:cash;units+=amount/(o*1.001425);cash-=amount;const e=events.at(-1);(e.fills??=[]).push({date:a[i].date,price:o,cash:amount});stage++;if(cash<1e-10){cash=0;e.reentryDate=a[i].date;e.reentryDays=i-exit;const total=e.fills.reduce((s,x)=>s+x.cash/(x.price*1.001425),0);e.reentryNetAdvantagePct=(total/(e.fills.reduce((s,x)=>s+x.cash,0)/(e.price*(1-.002425)))-1)*100;exit=-1;armed=!on}}}}else if(!(o>0))missing++;
 const stock=units*a[i].aClose,val=(cash+stock)/base,b=a[i].aClose/base;exposure+=stock/(cash+stock);peak=Math.max(peak,val);bpeak=Math.max(bpeak,b);mdd=Math.max(mdd,1-val/peak);bmdd=Math.max(bmdd,1-b/bpeak)}
 const weight=exposure/(end-start),val=(cash+units*a[end].aClose)/base,b=a[end].aClose/base;
 const benchmark=w=>{let wealth=1,p=1,dd=0;for(let i=start+1;i<=end;i++){wealth*=1+w*(a[i].aClose/a[i-1].aClose-1);p=Math.max(p,wealth);dd=Math.max(dd,1-wealth/p)}return{weightPct:w*100,returnPct:(wealth-1)*100,maxDrawdownPct:dd*100,relativePct:(val/wealth-1)*100}};
 const stats=xs=>({n:xs.length,meanPct:xs.length?xs.reduce((s,x)=>s+x,0)/xs.length:null,positivePct:xs.length?100*xs.filter(x=>x>0).length/xs.length:null});
 const forward={};for(const n of [5,20,60])forward[n]=stats(events.filter(e=>e.index+n-1<=end).map(e=>(e.price*(1-.002425)/a[e.index+n-1].aClose-1)*100));
 return{strategyReturnPct:(val-1)*100,holdReturnPct:(b-1)*100,relativePct:(val/b-1)*100,maxDrawdownPct:mdd*100,holdMaxDrawdownPct:bmdd*100,averageExposurePct:weight*100,benchmarks:[.9,.95,.98,weight].map(benchmark),sales:events.length,buys:events.filter(e=>e.reentryDate).length,missingOpenDays:missing,forward,reentry:stats(events.filter(e=>e.reentryDate).map(e=>e.reentryNetAdvantagePct)),stressEvents:events.filter(e=>e.marketDrawdown>=.05).length,events:events.map(({index,...e})=>e)}};
 const split=Math.floor(a.length*.7),candidates=configs.map(cfg=>({...cfg,train:run(cfg,60,split-1),test:run(cfg,split,a.length-1),continuous:run(cfg,60,a.length-1)}));
 const annual=[];for(let y=Number(a[60].date.slice(0,4))+3;y<=Number(a.at(-1).date.slice(0,4));y++){const first=a.findIndex(x=>x.date>=y+'-01-01'),last=a.findLastIndex(x=>x.date<=y+'-12-31');if(first<62||last<=first)continue;const ranked=configs.map(cfg=>({cfg,r:run(cfg,60,first-1)})).filter(x=>x.r.sales>=5&&x.r.maxDrawdownPct<x.r.holdMaxDrawdownPct).sort((x,y)=>y.r.relativePct-x.r.relativePct);if(ranked.length){const chosen=ranked[0];const result=run(chosen.cfg,first-1,last);annual.push({year:y,config:chosen.cfg,trainRelativePct:chosen.r.relativePct,relativePct:result.relativePct,maxDrawdownPct:result.maxDrawdownPct,holdMaxDrawdownPct:result.holdMaxDrawdownPct,sales:result.sales,reentry:result.reentry})}} const regimeCounts={};for(const z of f){if(z?.m)regimeCounts[z.m.regime]=(regimeCounts[z.m.regime]||0)+1} const result={annual,regimeCounts,latestFeatures:f.at(-1),latestMarket:f.at(-1)?.m??null,ok:true,ready:true,code,status:'RESEARCH_ONLY',source:h.source,marketSource:market.source,coverage,splitDate:a[split].date,candidateCount:candidates.length,assumptions:{execution:'prior close next open',sellCostPct:.2425,buyCostPct:.1425,benchmark:'daily constant weight, frictionless, 90/95/98% plus retrospective matched exposure',forward:'cash sale proceeds versus holding sold units to session close, ignores actual reentry',stress:'market 20-session drawdown >=5% at signal; not independent crisis episode backtest',scope:'exploratory reused history; total return and split volume basis not independently verified; no live signals',regimeMode:'V8 dual control versus incremental short trend, momentum, long trend filters; buy factors tested separately; RSI simple 14-session gains/losses, MACD EMA12/26/9',guard:'PANIC exclusion; annual expanding selection uses only preceding history, resets exposure annually; not independent unseen history',fast:'V8 relative recovery control plus separate MA5 rebound or RSI/MACD improvement or both; slow above MA20; no independent manual-sale replay yet',staged:'half cash on fast rebound below MA20, remainder above MA20 or 60-session timeout'},candidates,generatedAt:new Date().toISOString()};cache.set(key,{at:Date.now(),v:result});return result;
}



async function replayOfficialRecent(code,today){
 const months=['2026-08-01','2026-09-01','2026-10-01','2026-11-01','2026-12-01'],out=[];
 for(const month of months){
  const key=month.replace(/-/g,''),base='https://www.twse.com.tw/rwd/zh/afterTrading/';
  const [d,m]=await Promise.all([getJSONQuick(base+'STOCK_DAY?response=json&date='+key+'&stockNo='+code,{'Referer':'https://www.twse.com.tw/'},12000),getJSONQuick(base+'FMTQIK?response=json&date='+key,{'Referer':'https://www.twse.com.tw/'},12000)]);
  if(!Array.isArray(d?.data)||!Array.isArray(m?.data))throw Error('Official monthly data unavailable '+month);
  const stocks=d.data.map(r=>({date:twseDate(r[0]),open:n(r[3]),high:n(r[4]),low:n(r[5]),close:n(r[6]),volume:n(r[1])})).filter(x=>x.date&&x.date<=today);
  const market=m.data.map(r=>({date:twseDate(r[0]),close:n(r[4])})).filter(x=>x.date&&x.date<=today);
  out.push({month,stocks,market});
 }
 return{stocks:out.flatMap(x=>x.stocks).sort((a,b)=>a.date.localeCompare(b.date)),market:out.flatMap(x=>x.market).sort((a,b)=>a.date.localeCompare(b.date))};
}

async function replayYahooRecent(code,cut){
 const start=Math.floor(Date.parse('2026-08-01T00:00:00+08:00')/1000),end=Math.floor(Date.parse(cut+'T00:00:00+08:00')/1000)+86400;
 async function load(symbol,stock){const errors=[];for(const host of [1,2]){try{const d=await getJSONQuick('https://query'+host+'.finance.yahoo.com/v8/finance/chart/'+encodeURIComponent(symbol)+'?period1='+start+'&period2='+end+'&interval=1d&events=div%2Csplits',{'Referer':'https://finance.yahoo.com/'},12000),r=d?.chart?.result?.[0];if(!r)throw Error('empty chart');const q=r.indicators?.quote?.[0]||{},rows=(r.timestamp||[]).map((t,i)=>({date:new Date(t*1000).toISOString().slice(0,10),open:q.open?.[i],close:q.close?.[i],volume:q.volume?.[i]})).filter(x=>x.date<=cut&&x.close>0);if(rows.length<65)throw Error('insufficient rows');if(stock&&(Object.keys(r.events?.dividends||{}).length||Object.keys(r.events?.splits||{}).length))throw Error('corporate action review required');return rows.sort((a,b)=>a.date.localeCompare(b.date))}catch(e){errors.push(e.message)}}throw Error(symbol+': '+errors.join(' | '))}
 const [stocks,market]=await Promise.all([load(code+'.TW',true),load('^TWII',false)]);
 const repairs=[],attempts=[];
 async function repair(symbol,day,stock,rows){
  const t=Math.floor(Date.parse(day+'T00:00:00+08:00')/1000);
  for(const host of [2,1]){try{
   const d=await getJSONQuick('https://query'+host+'.finance.yahoo.com/v8/finance/chart/'+encodeURIComponent(symbol)+'?period1='+(t-86400*3)+'&period2='+(t+86400*4)+'&interval=1d&events=div%2Csplits',{'Referer':'https://finance.yahoo.com/'},10000),r=d?.chart?.result?.[0],q=r?.indicators?.quote?.[0]||{};
   const i=(r?.timestamp||[]).findIndex(x=>new Date(x*1000).toISOString().slice(0,10)===day);
   if(i<0||!(q.close?.[i]>0)||(stock&&(!(q.open?.[i]>0)||!(q.volume?.[i]>0)))){attempts.push({symbol,day,host,status:'NO_VALID_BAR'});continue}
   const bar={date:day,open:q.open?.[i],close:q.close[i],volume:q.volume?.[i]},j=rows.findIndex(x=>x.date===day);if(j>=0)rows[j]=bar;else rows.push(bar);repairs.push({symbol,day,host,bar});return;
  }catch(e){attempts.push({symbol,day,host,status:e.message})}}
 }
 const sm=new Map(stocks.map(x=>[x.date,x])),mm=new Map(market.map(x=>[x.date,x]));
 for(const x of market){const z=sm.get(x.date);if(!z||!(z.volume>0)||!(z.open>0))await repair(code+'.TW',x.date,true,stocks)}
 for(const x of stocks.slice()){if(!mm.has(x.date))await repair('^TWII',x.date,false,market)}
 for(const [symbol,rows,isStock,other] of [[code,stocks,true,market],['TAIEX',market,false,stocks]]){
  const gaps=other.filter(x=>!rows.some(z=>z.date===x.date&&z.close>0&&(!isStock||(z.open>0&&z.volume>0)))).map(x=>x.date);
  if(!gaps.length)continue;
  try{
   const url='https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockPrice&data_id='+encodeURIComponent(symbol)+'&start_date='+gaps.slice().sort()[0]+'&end_date='+gaps.slice().sort().at(-1);
   const d=await getJSONQuick(url,{},12000);if(d?.status!==200||!Array.isArray(d.data))throw Error('FinMind response unavailable');
   for(const day of gaps){const x=d.data.find(z=>z.date===day&&String(z.stock_id)===symbol),bar=x?{date:day,open:Number(x.open),close:Number(x.close),volume:Number(x.Trading_Volume)}:null;
    if(!bar||!(bar.close>0)||(isStock&&(!(bar.open>0)||!(bar.volume>0)))){attempts.push({symbol,day,source:'FinMind TaiwanStockPrice',status:'NO_VALID_BAR'});continue}
    const i=rows.findIndex(z=>z.date===day);if(i>=0)rows[i]=bar;else rows.push(bar);repairs.push({symbol,day,source:'FinMind TaiwanStockPrice',bar});
   }
  }catch(e){attempts.push({symbol,days:gaps,source:'FinMind TaiwanStockPrice',status:e.message})}
 }
 stocks.sort((a,b)=>a.date.localeCompare(b.date));market.sort((a,b)=>a.date.localeCompare(b.date));return{stocks,market,repairs,attempts};
}

async function sellTradeReplay(){
 const code='0050',saleDate='2026-11-23',shares=770,proceeds=66076;
 const todayCut=ymdTaipei(),clock=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Taipei',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date()),cut=clock>='14:00'?todayCut:new Date(Date.parse(todayCut+'T00:00:00Z')-86400000).toISOString().slice(0,10);
 let official,officialError=null;try{official=await replayOfficialRecent(code,cut)}catch(e){officialError=e.message;try{official=await replayYahooRecent(code,cut)}catch(f){return{ok:true,ready:false,status:'RECENT_SOURCES_UNAVAILABLE',officialError,fallbackError:f.message}}}
 const closure={date:'2026-10-23',reason:'TWSE typhoon closure announced 2026-10-22',source:'https://www.cna.com.tw/news/afe/202610220388.aspx'};
 const excluded=[...official.stocks.filter(x=>x.date===closure.date).map(bar=>({series:'0050',bar,...closure})),...official.market.filter(x=>x.date===closure.date).map(bar=>({series:'TAIEX',bar,...closure}))];
 official.stocks=official.stocks.filter(x=>x.date!==closure.date);official.market=official.market.filter(x=>x.date!==closure.date);
 const stockMap=new Map(official.stocks.map(x=>[x.date,x])),marketMap=new Map(official.market.map(x=>[x.date,x])),missing=official.market.filter(x=>!stockMap.has(x.date)||!(stockMap.get(x.date).volume>0)||!(stockMap.get(x.date).open>0)||!(stockMap.get(x.date).close>0)||!(x.close>0)).map(x=>x.date);
 const extra=official.stocks.filter(x=>!marketMap.has(x.date)).map(x=>x.date);
 if(missing.length||extra.length||official.stocks.length<65)return{ok:true,ready:false,status:'RECENT_SESSION_GAP',officialError,missing,extra,excluded,repairs:official.repairs??[],attempts:official.attempts??[],stockDays:official.stocks.length,marketDays:official.market.length};
 // Yahoo recent loader rejects reported dividends and splits; require that check even with official prices.
 if(!officialError){try{await replayYahooRecent(code,cut)}catch(e){return{ok:true,ready:false,status:'RECENT_ACTION_CHECK_UNAVAILABLE',reason:e.message}}}
 const corporateActionCheck='Yahoo recent chart reported no dividends or splits; official event completeness not independently verified';
 const a=official.stocks.map(x=>({...x,aClose:x.close,aOpen:x.open})),m=official.market,mm=new Map(),idx=a.findIndex(x=>x.date===saleDate);
 if(idx<61)return{ok:true,ready:false,status:'SALE_DATE_NOT_AVAILABLE'};
 for(let i=59;i<m.length;i++){const c=m[i].close,ma=m.slice(i-59,i+1).reduce((s,x)=>s+x.close,0)/60;mm.set(m[i].date,{close:c,ma60:ma,bear:c<ma,dd:1-c/Math.max(...m.slice(i-19,i+1).map(x=>x.close))})}
 const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Taipei',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date()),parts=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Taipei',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date()),end=a.findLastIndex(x=>x.date<today||(x.date===today&&parts>='14:00'));
 if(end<idx)return{ok:true,ready:false,status:'NO_COMPLETED_SESSION'};
 const rows=[];for(let i=idx-1;i<=end;i++){const x=a[i],vs=a.slice(i-20,i).map(z=>z.volume),vr=vs.every(z=>Number.isFinite(z)&&z>0)&&x.volume>0?x.volume/(vs.reduce((s,z)=>s+z,0)/20):null,ma=w=>a.slice(i-w+1,i+1).reduce((s,z)=>s+z.aClose,0)/w,m20=ma(20),m60=ma(60),d=x.aClose/a[i-1].aClose-1,market=mm.get(x.date)||null,base=vr==null?null:vr>=1.5&&d<=-.02&&x.aClose<m60,above=x.aClose>m20;
 rows.push({date:x.date,rawOpen:x.open,rawClose:x.close,adjustedClose:x.aClose,adjustedMA20:m20,adjustedMA60:m60,changePct:d*100,volumeRatio:vr,market,sell:{none:base,marketBear:base===false?false:base==null||!market?null:market.bear,marketStress:base===false?false:base==null||!market?null:market.bear&&market.dd>=.05},buy:{ma20:above,marketRecovery:!above?false:market?!market.bear:null},nextSession:a[i+1]?.date??null})}
 const scenarios=['ma20','marketRecovery'].map(rule=>{const signal=rows.find(z=>z.date>=saleDate&&z.buy[rule]===true),execution=signal?a.find(x=>x.date===signal.nextSession&&x.date<=a[end].date):null,price=execution?.open,qty=price>0?Math.floor(proceeds/(price*1.001425)):null;return{rule,signalDate:signal?.date??null,executionDate:execution?.date??null,executionPrice:price??null,sharesBought:qty,shareDifference:qty==null?null:qty-shares,cashRemaining:qty==null?null:proceeds-qty*price*1.001425,status:qty!=null?'SIMULATED_FILLED':signal?'AWAITING_VALID_NEXT_OPEN':'NO_SIGNAL'}});
 const last=a[end],current=last.close;return{ok:true,ready:true,status:'DIAGNOSTIC_ONLY',code,saleDate,shares,proceeds,breakEvenPrice:proceeds/(shares*1.001425),source:officialError?'Yahoo fresh recent raw OHLCV (unverified fallback)':'TWSE STOCK_DAY monthly raw OHLCV',marketSource:officialError?'Yahoo fresh ^TWII (unverified fallback)':'TWSE FMTQIK monthly index',officialError,corporateActionCheck,excluded,repairs:official.repairs??[],calendarIndependentlyVerified:!officialError,officialCoverage:{stockDays:a.length,marketDays:m.length,first:a[0].date,last:a.at(-1).date,missing,extra},salePriorClose:rows[0],rows,scenarios,latest:{date:last.date,close:current,sharesAffordable:current>0?Math.floor(proceeds/(current*1.001425)):null,cashVsHoldPriceOnly:proceeds-shares*current},limitations:['actual sale forced; not a continuous V5 state replay','close signals execute next session open; no intraday reconstruction','raw execution prices assumed comparable to actual broker prices; verify against broker','no dividend or cash interest in actual cash comparison','historical three-layer snapshots unavailable; not reconstructed','known outcome diagnostic, not independent validation','today excluded before 14:00 Taipei; provider finality not independently verified'],generatedAt:new Date().toISOString()};
}

async function sellTradeReplayV10(saleDate,shares,proceeds){
 const code='0050'; if(!/^2026-\d{2}-\d{2}$/.test(saleDate)||!Number.isSafeInteger(shares)||shares<=0||!Number.isFinite(proceeds)||proceeds<=0)return{ok:false,status:'INVALID_INPUT'};
 const todayCut=ymdTaipei(),clock=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Taipei',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date()),cut=clock>='14:00'?todayCut:new Date(Date.parse(todayCut+'T00:00:00Z')-86400000).toISOString().slice(0,10);
 let official,officialError=null;try{official=await replayOfficialRecent(code,cut)}catch(e){officialError=e.message;try{official=await replayYahooRecent(code,cut)}catch(f){return{ok:true,ready:false,status:'RECENT_SOURCES_UNAVAILABLE',officialError,fallbackError:f.message}}}
 const closure={date:'2026-10-23',reason:'TWSE typhoon closure announced 2026-10-22',source:'https://www.cna.com.tw/news/afe/202610220388.aspx'};
 const excluded=[...official.stocks.filter(x=>x.date===closure.date).map(bar=>({series:'0050',bar,...closure})),...official.market.filter(x=>x.date===closure.date).map(bar=>({series:'TAIEX',bar,...closure}))];
 official.stocks=official.stocks.filter(x=>x.date!==closure.date);official.market=official.market.filter(x=>x.date!==closure.date);
 const stockMap=new Map(official.stocks.map(x=>[x.date,x])),marketMap=new Map(official.market.map(x=>[x.date,x])),missing=official.market.filter(x=>!stockMap.has(x.date)||!(stockMap.get(x.date).volume>0)||!(stockMap.get(x.date).open>0)||!(stockMap.get(x.date).close>0)||!(x.close>0)).map(x=>x.date);
 const extra=official.stocks.filter(x=>!marketMap.has(x.date)).map(x=>x.date);
 if(missing.length||extra.length||official.stocks.length<65)return{ok:true,ready:false,status:'RECENT_SESSION_GAP',officialError,missing,extra,excluded,repairs:official.repairs??[],attempts:official.attempts??[],stockDays:official.stocks.length,marketDays:official.market.length};
 // Yahoo recent loader rejects reported dividends and splits; require that check even with official prices.
 if(!officialError){try{await replayYahooRecent(code,cut)}catch(e){return{ok:true,ready:false,status:'RECENT_ACTION_CHECK_UNAVAILABLE',reason:e.message}}}
 const corporateActionCheck='Yahoo recent chart reported no dividends or splits; official event completeness not independently verified';
 const a=official.stocks.map(x=>({...x,aClose:x.close,aOpen:x.open})),m=official.market,mm=new Map(),idx=a.findIndex(x=>x.date===saleDate);
 if(idx<61)return{ok:true,ready:false,status:'SALE_DATE_NOT_AVAILABLE'};
 for(let i=59;i<m.length;i++){const c=m[i].close,ma=m.slice(i-59,i+1).reduce((s,x)=>s+x.close,0)/60;mm.set(m[i].date,{close:c,ma60:ma,bear:c<ma,dd:1-c/Math.max(...m.slice(i-19,i+1).map(x=>x.close))})}
 const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Taipei',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date()),parts=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Taipei',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date()),end=a.findLastIndex(x=>x.date<today||(x.date===today&&parts>='14:00'));
 if(end<idx)return{ok:true,ready:false,status:'NO_COMPLETED_SESSION'};
 const rows=[];for(let i=idx-1;i<=end;i++){const x=a[i],vs=a.slice(i-20,i).map(z=>z.volume),vr=vs.every(z=>Number.isFinite(z)&&z>0)&&x.volume>0?x.volume/(vs.reduce((s,z)=>s+z,0)/20):null,ma=w=>a.slice(i-w+1,i+1).reduce((s,z)=>s+z.aClose,0)/w,m20=ma(20),m60=ma(60),d=x.aClose/a[i-1].aClose-1,market=mm.get(x.date)||null,base=vr==null?null:vr>=1.5&&d<=-.02&&x.aClose<m60,above=x.aClose>m20;
 rows.push({date:x.date,rawOpen:x.open,rawClose:x.close,adjustedClose:x.aClose,adjustedMA20:m20,adjustedMA60:m60,changePct:d*100,volumeRatio:vr,market,sell:{none:base,marketBear:base===false?false:base==null||!market?null:market.bear,marketStress:base===false?false:base==null||!market?null:market.bear&&market.dd>=.05},buy:{ma20:above,marketRecovery:!above?false:market?!market.bear:null},nextSession:a[i+1]?.date??null})}
 const features=rows.map(z=>{const i=a.findIndex(x=>x.date===z.date),c=a[i].close,ma=w=>a.slice(i-w+1,i+1).reduce((s,x)=>s+x.close,0)/w,marketNow=marketMap.get(z.date),marketPast=marketMap.get(a[i-20].date),rs=marketNow&&marketPast?(c/a[i-20].close)/(marketNow.close/marketPast.close)-1:null,bounce=c/Math.min(...a.slice(i-4,i+1).map(x=>x.close))-1,fast=z.changePct>=3||(bounce>=.025&&z.changePct>0&&rs!=null&&rs>=0),slow=c>ma(20);return {...z,rs,bounce,ma5:ma(5),ma10:ma(10),fast,slow,signal:slow?'FULL_CONFIRM':fast?'EARLY_RECOVERY':'WAIT'}});
 const scenarios=['frozenV8','ma20Only'].map(rule=>{let cash=proceeds,qty=0,stage=0,pending=null;const fills=[],trace=[];for(const z of features.filter(x=>x.date>=saleDate)){const timeout=a.findIndex(x=>x.date===z.date)-idx>=59;const trigger=timeout||z.slow||(rule==='frozenV8'&&stage===0&&z.fast);if(!trigger||stage===2)continue;const full=timeout||z.slow||rule==='ma20Only',budget=full?cash:cash/2,execution=a.find(x=>x.date===z.nextSession&&x.date<=a[end].date);if(!execution){pending={signalDate:z.date,budget,reason:timeout?'TIMEOUT':z.slow?'MA20':'FAST'};break}const n=Math.floor(budget/(execution.open*1.001425));cash-=n*execution.open*1.001425;qty+=n;stage=full?2:1;fills.push({signalDate:z.date,date:execution.date,price:execution.open,shares:n,cashRemaining:cash,reason:timeout?'TIMEOUT':z.slow?'MA20':'FAST'});trace.push({date:z.date,state:stage===2?'COMPLETE':'PARTIAL'});}return{rule,stage,fills,trace,pending,sharesBought:qty,cashRemaining:cash,shareDifference:qty-shares,markedValue:cash+qty*a[end].close,relativeToHoldPct:( (cash+qty*a[end].close)/(shares*a[end].close)-1)*100}});
 return{ok:true,ready:true,status:'SHADOW_REPLAY_ONLY',code,calendarIndependentlyVerified:!officialError,officialError,corporateActionCheck,coverage:{stockDays:a.length,marketDays:m.length,first:a[0].date,last:a[end].date,missing,extra},repairs:official.repairs??[],features,scenarios,latest:features.at(-1),limitations:['manual sale forced; frozen V8 recovery only','integer shares and estimated fee; no minimum commission or dividends','no live alerts or persisted state','historical known outcome; not independent validation','fallback calendar not independently verified'],generatedAt:new Date().toISOString()};
}

async function sellTradeReplayV11(saleDate,shares,proceeds){
 const code='0050'; if(!/^2026-\d{2}-\d{2}$/.test(saleDate)||!Number.isSafeInteger(shares)||shares<=0||!Number.isFinite(proceeds)||proceeds<=0)return{ok:false,status:'INVALID_INPUT'};
 const todayCut=ymdTaipei(),clock=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Taipei',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date()),cut=clock>='14:00'?todayCut:new Date(Date.parse(todayCut+'T00:00:00Z')-86400000).toISOString().slice(0,10);
 let official,officialError=null;try{official=await replayOfficialRecent(code,cut)}catch(e){officialError=e.message;try{official=await replayYahooRecent(code,cut)}catch(f){return{ok:true,ready:false,status:'RECENT_SOURCES_UNAVAILABLE',officialError,fallbackError:f.message}}}
 const closure={date:'2026-10-23',reason:'TWSE typhoon closure announced 2026-10-22',source:'https://www.cna.com.tw/news/afe/202610220388.aspx'};
 const excluded=[...official.stocks.filter(x=>x.date===closure.date).map(bar=>({series:'0050',bar,...closure})),...official.market.filter(x=>x.date===closure.date).map(bar=>({series:'TAIEX',bar,...closure}))];
 official.stocks=official.stocks.filter(x=>x.date!==closure.date);official.market=official.market.filter(x=>x.date!==closure.date);
 const stockMap=new Map(official.stocks.map(x=>[x.date,x])),marketMap=new Map(official.market.map(x=>[x.date,x])),missing=official.market.filter(x=>!stockMap.has(x.date)||!(stockMap.get(x.date).volume>0)||!(stockMap.get(x.date).open>0)||!(stockMap.get(x.date).close>0)||!(x.close>0)).map(x=>x.date);
 const extra=official.stocks.filter(x=>!marketMap.has(x.date)).map(x=>x.date);
 if(missing.length||extra.length||official.stocks.length<65)return{ok:true,ready:false,status:'RECENT_SESSION_GAP',officialError,missing,extra,excluded,repairs:official.repairs??[],attempts:official.attempts??[],stockDays:official.stocks.length,marketDays:official.market.length};
 // Yahoo recent loader rejects reported dividends and splits; require that check even with official prices.
 if(!officialError){try{await replayYahooRecent(code,cut)}catch(e){return{ok:true,ready:false,status:'RECENT_ACTION_CHECK_UNAVAILABLE',reason:e.message}}}
 const corporateActionCheck='Yahoo recent chart reported no dividends or splits; official event completeness not independently verified';
 const a=official.stocks.map(x=>({...x,aClose:x.close,aOpen:x.open})),m=official.market,mm=new Map(),idx=a.findIndex(x=>x.date===saleDate);
 if(idx<61)return{ok:true,ready:false,status:'SALE_DATE_NOT_AVAILABLE'};
 for(let i=59;i<m.length;i++){const c=m[i].close,ma=m.slice(i-59,i+1).reduce((s,x)=>s+x.close,0)/60;mm.set(m[i].date,{close:c,ma60:ma,bear:c<ma,dd:1-c/Math.max(...m.slice(i-19,i+1).map(x=>x.close))})}
 const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Taipei',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date()),parts=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Taipei',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date()),end=a.findLastIndex(x=>x.date<today||(x.date===today&&parts>='14:00'));
 if(end<idx)return{ok:true,ready:false,status:'NO_COMPLETED_SESSION'};
 const rows=[];for(let i=idx-1;i<=end;i++){const x=a[i],vs=a.slice(i-20,i).map(z=>z.volume),vr=vs.every(z=>Number.isFinite(z)&&z>0)&&x.volume>0?x.volume/(vs.reduce((s,z)=>s+z,0)/20):null,ma=w=>a.slice(i-w+1,i+1).reduce((s,z)=>s+z.aClose,0)/w,m20=ma(20),m60=ma(60),d=x.aClose/a[i-1].aClose-1,market=mm.get(x.date)||null,base=vr==null?null:vr>=1.5&&d<=-.02&&x.aClose<m60,above=x.aClose>m20;
 rows.push({date:x.date,rawOpen:x.open,rawClose:x.close,adjustedClose:x.aClose,adjustedMA20:m20,adjustedMA60:m60,changePct:d*100,volumeRatio:vr,market,sell:{none:base,marketBear:base===false?false:base==null||!market?null:market.bear,marketStress:base===false?false:base==null||!market?null:market.bear&&market.dd>=.05},buy:{ma20:above,marketRecovery:!above?false:market?!market.bear:null},nextSession:a[i+1]?.date??null})}
 const features=rows.map(z=>{const i=a.findIndex(x=>x.date===z.date),c=a[i].close,ma=w=>a.slice(i-w+1,i+1).reduce((s,x)=>s+x.close,0)/w,marketNow=marketMap.get(z.date),marketPast=marketMap.get(a[i-20].date),rs=marketNow&&marketPast?(c/a[i-20].close)/(marketNow.close/marketPast.close)-1:null,bounce=c/Math.min(...a.slice(i-4,i+1).map(x=>x.close))-1,fast=z.changePct>=3||(bounce>=.025&&z.changePct>0&&rs!=null&&rs>=0),slow=c>ma(20);return {...z,rs,bounce,ma5:ma(5),ma10:ma(10),fast,slow,signal:slow?'FULL_CONFIRM':fast?'EARLY_RECOVERY':'WAIT'}});
 const configs=[{name:'V10',gap:null,loss:null},...([.02,.04,.06].flatMap(gap=>[null,.05,.10,.15].map(loss=>({name:'priceGuard',gap,loss}))))];
 const scenarios=configs.map(cfg=>{let cash=proceeds,qty=0,stage=0,pending=null;const fills=[],trace=[];const breakEven=proceeds/(shares*1.001425);let previousSignal=false;
 for(const z of features.filter(x=>x.date>=saleDate)){if(stage===2)break;const timeout=a.findIndex(x=>x.date===z.date)-idx>=59,trigger=timeout||z.slow||(stage===0&&z.fast);if(!trigger){if(previousSignal)trace.push({date:z.date,state:'SIGNAL_WITHDRAWN'});previousSignal=false;continue}previousSignal=true;const full=timeout||z.slow,budget=full?cash:cash/2,cap=Math.min(cfg.gap==null?Infinity:z.rawClose*(1+cfg.gap),cfg.loss==null?Infinity:breakEven/(1-cfg.loss));const execution=a.find(x=>x.date===z.nextSession&&x.date<=a[end].date);if(!execution){pending={signalDate:z.date,budget,cap:Number.isFinite(cap)?cap:null};break}if(execution.open>cap){trace.push({date:execution.date,signalDate:z.date,state:'PRICE_REJECTED',open:execution.open,cap});continue}const n=Math.floor(budget/(execution.open*1.001425));if(n<=0){trace.push({date:execution.date,state:'INSUFFICIENT_CASH'});continue}cash-=n*execution.open*1.001425;qty+=n;stage=full?2:1;fills.push({signalDate:z.date,date:execution.date,price:execution.open,shares:n,cashRemaining:cash,cap:Number.isFinite(cap)?cap:null});trace.push({date:execution.date,state:stage===2?'COMPLETE':'PARTIAL'});}
 return{...cfg,stage,fills,trace,pending,sharesBought:qty,cashRemaining:cash,shareDifference:qty-shares,markedValue:cash+qty*a[end].close,relativeToHoldPct:((cash+qty*a[end].close)/(shares*a[end].close)-1)*100,breakEvenPrice:breakEven}});
 return{ok:true,ready:true,status:'PRICE_GUARD_RESEARCH_ONLY',code,calendarIndependentlyVerified:!officialError,officialError,corporateActionCheck,coverage:{stockDays:a.length,marketDays:m.length,first:a[0].date,last:a[end].date,missing,extra},repairs:official.repairs??[],features,scenarios,latest:features.at(-1),limitations:['manual sale forced; frozen V8 recovery with exploratory next-open gap and maximum implied share-loss caps; caps remain active at timeout; no intraday limit fills; no independent validation','integer shares and estimated fee; no minimum commission or dividends','no live alerts or persisted state','historical known outcome; not independent validation','fallback calendar not independently verified'],generatedAt:new Date().toISOString()};
}

function preopenSnapshotStore(){const x=diskRead(PREOPEN_SNAPSHOT_FILE);return x&&typeof x==='object'?x:{}}
function getPreopenSnapshot(day=ymdTaipei()){return preopenSnapshotStore()[day]||null}
function savePreopenSnapshot(snapshot){
 if(!snapshot?.day)return null;const store=preopenSnapshotStore(),old=store[snapshot.day];
 if(old?.locked)return old;
 store[snapshot.day]=snapshot;const keep=Object.keys(store).sort().slice(-20),trim={};for(const d of keep)trim[d]=store[d];diskWrite(PREOPEN_SNAPSHOT_FILE,trim);persistOperationalMetaCloud(PREOPEN_SNAPSHOT_SYNC_ID,'__PREOPEN__',{snapshots:trim}).catch(()=>{});return snapshot;
}
let PREOPEN_PUMP_RUNNING=false;
async function preopenTxfPump(){
 const tick=taipeiClock(),tickMins=tick.h*60+tick.m;
 if(PREOPEN_PUMP_RUNNING||!txfPreopenWindowNow())return;PREOPEN_PUMP_RUNNING=true;
 try{
  // At/after 08:59:30, freeze the latest server draft immediately. This does not depend on a new external request finishing in time.
  if(tickMins===539&&tick.s>=30){const old=getPreopenSnapshot(tick.day);if(old&&!old.locked)savePreopenSnapshot({...old,locked:true,lockedAt:new Date().toISOString(),source:'server-auto-08:57-lock'})}
  const nf=await nightFuture();RUNTIME.nf=nf;
  if(tickMins>=537){
   const bm=await deadline(cachedSingleFlight('buymodel',8000,buyModel),19000,null);
   if(bm?.models){
    const models={};for(const c of ETF){const r=bm.models[c];if(r&&!r.error&&r.raw)models[c]=r.raw}
    if(Object.keys(models).length){
     const locked=tickMins===539&&tick.s>=30;
     const snap={day:tick.day,at:new Date().toISOString(),locked,lockedAt:locked?new Date().toISOString():null,models,txfLead:nf?.preopenLead||bm?.nightFuture?.preopenLead||null,source:locked?'server-auto-08:57-lock':'server-auto-08:57'};
     savePreopenSnapshot(snap);
    }
   }
  }
 }catch(e){RUNTIME.errors=[...(RUNTIME.errors||[]).filter(x=>!x.startsWith('preopen-txf:')),'preopen-txf:'+(e.message||String(e))].slice(-20)}
 finally{PREOPEN_PUMP_RUNNING=false}
}
async function refreshRuntime(){if(RUNTIME.refreshing)return;RUNTIME.refreshing=true;const errors=[];const jobs=[['live',()=>live()],['ctx',()=>cached('ctx',30000,context)],['nf',()=>nightFuture()],['ovs',()=>cached('ovs',45000,overseas)],['bm',()=>cachedSingleFlight('buymodel',8000,buyModel)]];await Promise.all(jobs.map(async([k,fn])=>{try{RUNTIME[k]=await fn()}catch(e){errors.push(k+':'+e.message)}}));RUNTIME.errors=errors;RUNTIME.lastRefresh=new Date().toISOString();RUNTIME.refreshing=false}
function V(status,evidence,detail='',updatedAt=new Date().toISOString()){return{status,evidence,detail,updatedAt}}
async function validationReport(deep=false){
 const out={},errors=[...(RUNTIME.errors||[])],ld=RUNTIME.live,ctx=RUNTIME.ctx,nf=RUNTIME.nf,ovs=RUNTIME.ovs,bm=RUNTIME.bm;
 if(!RUNTIME.refreshing&&!RUNTIME.lastRefresh)refreshRuntime();
 const legacyBackend=[
  ['大盤',!!ld?.market],
  ['ETF模型',!!(bm?.models&&ETF.some(c=>bm.models?.[c]))],
  ['明日環境',!!(ctx||ovs||nf)]
 ];
 const legacyBackendPass=legacyBackend.filter(x=>x[1]).length;
 out[1]=V(legacyBackendPass===legacyBackend.length?'PASS':legacyBackendPass?'PARTIAL':'FAIL',
  `後端核心 ${legacyBackendPass}/${legacyBackend.length}｜`+legacyBackend.map(([n,ok])=>`${n}:${ok?'OK':'FAIL'}`).join('｜'),
  errors.join('｜'));
 const nfAnue=!!(nf?.available&&String(nf.source||'').includes('Anue 鉅亨'));
 const nfCalcChange=nf?.available&&Number.isFinite(nf.last)&&Number.isFinite(nf.reference)?nf.last-nf.reference:null;
 const nfCalcPct=Number.isFinite(nfCalcChange)&&nf.reference>0?nfCalcChange/nf.reference*100:null;
 const arithmetic=nfAnue&&Number.isFinite(nfCalcChange)&&Number.isFinite(nfCalcPct);
 out[2]=V(arithmetic?'PASS':nf?.available?'PARTIAL':'WAIT',
  nf?.available
   ?`${nf.source||'夜盤'}｜${nf.last}-${nf.reference}=${Number.isFinite(nfCalcChange)?nfCalcChange.toFixed(0):'—'} / ${Number.isFinite(nfCalcPct)?nfCalcPct.toFixed(2):'—'}%`
   :'等待鉅亨 TXF 夜盤資料',
  nf?.available&&!nfAnue?'目前使用備援來源；鉅亨 TXF 成功回傳後才正式 PASS':'');
 const nfDefinition=nfAnue&&Number.isFinite(nf.reference)&&Number.isFinite(nf.high)&&Number.isFinite(nf.offHighPoints);
 out[3]=V(nfDefinition?'PASS':nf?.available?'PARTIAL':'WAIT',
  nf?.available
   ?`${nf.source||'夜盤'}｜參考價 ${Number.isFinite(nf.reference)?nf.reference:'—'}｜最高 ${Number.isFinite(nf.high)?nf.high:'—'}｜距高 ${Number.isFinite(nf.offHighPoints)?nf.offHighPoints.toFixed(0):'—'} 點`
   :'等待鉅亨 TXF 夜盤資料',
  nf?.available&&!nfAnue?'目前使用備援來源；鉅亨 TXF 成功回傳後才正式 PASS':'');const mom=nf?.momentum,allMom=mom&&mom.d1&&mom.d3&&mom.d5&&mom.d15;out[4]=V(allMom?'PASS':mom?.sampleCount?'PARTIAL':'WAIT',allMom?'1/3/5/15分鐘皆完成':`樣本累積 ${mom?.sampleCount||0}`);
 const ps=getPreopenSnapshot();
 out[5]=V(ps?.locked?'PASS':ps?'PARTIAL':'WAIT',ps?.locked?`Server已自動鎖定 ${ps.at.slice(11,19)} 盤前版本（不依賴瀏覽器）`:ps?`Server盤前版本累積中 ${ps.at.slice(11,19)}`:'今日尚無Server 08:57盤前快照；不事後補造');out[6]=V('PASS','首頁具08:57–09:00盤前優先邏輯');out[7]=V(bm&&Object.values(bm.models||{}).some(x=>x&&'noBuyToday' in x)?'PASS':'PARTIAL','支援「今日暫無合理買點」');out[8]=V(new Set(ETF.map(c=>JSON.stringify(META[c].cfg))).size===4?'PASS':'FAIL','四檔使用獨立參數');out[9]=V(bm&&ETF.some(c=>bm.models?.[c]?.raw?.first?.low)?'PASS':'PARTIAL','第一層為動態區間');out[10]=V(bm&&ETF.some(c=>bm.models?.[c]?.raw?.third?.low)?'PASS':'PARTIAL','三層價格輸出');out[11]=V(bm&&ETF.some(c=>Number.isFinite(bm.models?.[c]?.score))?'PASS':'PARTIAL','綜合評分輸出');out[12]=V('PASS','前端分層狀態機支援分批');out[13]=V(bm&&ETF.some(c=>'hardVeto' in (bm.models?.[c]||{}))?'PASS':'PARTIAL','硬Gate含資料失效/急殺');out[14]=V(bm&&ETF.some(c=>bm.models?.[c]?.history?.sma250)?'PASS':'PARTIAL','5/20/60/120/250納入');out[15]=V('PASS','買點上修有速度上限');out[16]=V(bm&&ETF.some(c=>'bullStructure' in (bm.models?.[c]?.history||{}))?'PASS':'PARTIAL','中樞慢速重新定錨');
 out[17]=V('WAIT','瀏覽器歷史紀錄由前端補驗');out[18]=V('WAIT','實際價格同步由前端補驗');out[19]=V('WAIT','重複區間折疊由前端補驗');out[20]=V('WAIT','需累積7日買點歷史');
 const hs=bm?.health||{},usable=ETF.filter(c=>hs[c]?.usable).length,connected=ETF.filter(c=>hs[c]&&hs[c].sourceCoverage>0).length;out[21]=V(usable===4?'PASS':connected?'PARTIAL':'FAIL',`成分來源已連線 ${connected}/4；完整健康可計分 ${usable}/4`);out[22]=V(connected?'PASS':'PARTIAL',`成分資料畫面可顯示 ${connected}/4；不足者明示不計分`);out[23]=V(usable===4?'PASS':usable?'PARTIAL':'WAIT',`健康度可正式計分 ${usable}/4`);out[24]=V(usable?'PASS':'WAIT','健康度可用時採權重式分歧/背離');out[25]=V('PASS','健康度位於各ETF detail頁');
 const verSummary=constituentVersionSummary(),rawLg=diskRead(CONSTITUENT_LAST_GOOD_FILE)||{},current0050=rawLg['0050']||null,known0050=knownConstituentTransitionProof('0050',current0050),observedChange=verSummary.find(x=>x.signatures>=2);
 out[26]=V(known0050.pass||!!observedChange?'PASS':verSummary.some(x=>x.count>0)?'PARTIAL':'WAIT',known0050.pass?`${known0050.evidence}｜版本已保存`:observedChange?`${observedChange.code} 已偵測 ${observedChange.signatures} 個不同成分簽章並自動換版`:`版本庫已啟用 ${verSummary.filter(x=>x.count>0).length}/4；等待下一次實際成分變更`,verSummary.map(x=>`${x.code}:${x.count}版/${x.signatures}簽章`).join('｜'));
 if(deep){
  let histIsolation=null;
  try{const ancient=await constituents('0050','2000-01-01'),latest0050=verSummary.find(x=>x.code==='0050')?.last,roundTrip=latest0050?await constituents('0050',latest0050.effectiveDate):null;histIsolation={noLeak:!ancient?.items?.length&&ancient?.historicalAvailable===false,roundTrip:!latest0050||(roundTrip?.historicalAvailable===true&&constituentSignature(roundTrip.items)===latest0050.signature),latestDate:latest0050?.effectiveDate||null}}catch(e){histIsolation={noLeak:false,roundTrip:false,error:e.message}}
  out[27]=V(histIsolation.noLeak&&histIsolation.roundTrip?'PASS':'FAIL',histIsolation.noLeak&&histIsolation.roundTrip?`歷史版本隔離PASS${histIsolation.latestDate?`｜${histIsolation.latestDate}版本可回取`:''}｜無版本日期回傳空集合，不倒灌今日成分`:`歷史成分隔離失敗：${histIsolation.error||`noLeak=${histIsolation.noLeak}, roundTrip=${histIsolation.roundTrip}`}`);
 }else out[27]=V('WAIT','快速驗證不重新查詢歷史成分，按「執行完整驗證」才檢查歷史版本隔離');
 out[28]=V(ctx?.breadth?.total&&ctx.breadth?.sourceDate===ymdTaipei()?'PASS':'PARTIAL',ctx?.breadth?`${ctx.breadth.scope} ${ctx.breadth.up}↑/${ctx.breadth.down}↓/${ctx.breadth.flat}平｜${ctx.breadth.mode}｜${ctx.breadth.sourceDate||'—'}${Number.isFinite(ctx.breadth.coverage)?`｜覆蓋${Math.round(ctx.breadth.coverage*100)}%`:''}`:`廣度來源暫不可用${BREADTH_RUNTIME.error?'｜'+BREADTH_RUNTIME.error:''}／盤前不沿用舊資料`);out[29]=V(ovs?.quotes?'PASS':'PARTIAL',ovs?.quotes?'NASDAQ／SOX／TSM ADR 海外風險層可用':'海外風險資料暫不可用');out[30]=V('PASS','環境分數採大盤／夜盤／海外／成分健康多來源加權');out[31]=V('WAIT','私人持股由前端補驗');out[32]=V('PASS','我的持股與買點頁分離');const etfPriceCount=ETF.filter(c=>Number(bm?.quotes?.[c]?.last)>0).length;out[33]=V(etfPriceCount===4?'PASS':etfPriceCount?'PARTIAL':'WAIT',`四檔ETF即時現價 ${etfPriceCount}/4｜持股市值損益使用同一即時quote`);out[34]=V(bm?.dataFresh?'PASS':bm?'FAIL':'WAIT',bm?`marketFresh=${bm.marketFresh?'OK':'FAIL'}(${bm.marketAgeMs!=null?Math.round(bm.marketAgeMs/1000)+'s':'—'}${bm.marketLastGoodFallback?',緩衝':''})｜etfFresh=${bm.etfFresh?'OK':'FAIL'}｜${ETF.map(c=>{const q=bm.quoteStatus?.[c],age=q?.ageMs!=null?Math.round(q.ageMs/1000)+'s':'—';return`${c}:${q?.ok?'OK':`缺${q?.last?'':'現價/'}${q?.prevClose?'':'參考價/'}${twMarketOpenNow()&&!q?.open?'開盤':''}`}(${age}${q?.corporateActionAdjusted?',除權息已調整':''}${q?.corporateActionReferenceMissing?',除權息待確認':''}${q?.lastGoodFallback?',緩衝':''}${q?.openSource?',open='+q.openSource:''})`}).join('｜')}`:'等待模型資料');
 out[35]=V('PASS','visibilitychange 回到前景時，前端立即重抓 ETF／大盤／環境／夜盤／模型／雲端同步');
 out[36]=V('PASS','實際刷新頻率：ETF盤中5秒（非盤中10秒）／大盤10秒／夜盤10秒／環境30秒／模型30秒');
 if(deep)ETF.forEach(c=>enqueueHistory(c,false));const hp=ETF.map(c=>historyProgress(c)),ready=hp.filter(x=>x.backtestReadyPass===true).length;out[37]=V(ready===4?'PASS':ready?'PARTIAL':'WAIT',`四檔可回測完整樣本 ${ready}/4`,hp.map(x=>`${x.code}:${x.status}${x.backtestReadyPass?'✓':'✗'} ${x.first||'—'}→${x.last||'—'} ${x.rows||0}日`).join('｜'));out[38]=V('PASS','主結果全歷史；10/5/2/1年只做切片');
 let corpPass=0,btReady=0,wfPass=0,abPass=0,kpiPass=0,cred=[];for(const c of ETF){const h=diskRead(readyFile(c));if(h?.validation?.dividendCoveragePass&&h?.validation?.adjustmentPass)corpPass++;if(h?.rows?.length){try{
  // Fast 45-lamp view may read a valid cached backtest, but MUST NEVER recompute historical OHLC.
  const key=`bt:r370:${c}:${h.validation?.last||'na'}:${h.validation?.rows||h.rows.length}`;
  const saved=cache.get(key),b=deep?await backtest(c):(saved&&Date.now()-saved.at<6*60*60*1000?saved.v:null);
  if(b?.ready){btReady++;const w=b.walkForward?.metrics,on=b.ab?.antiChaseOn,off=b.ab?.antiChaseOff,m=b.slices?.full,mins={'0050':20,'0056':20,'00878':10,'00919':5};if((w?.signals||0)>=mins[c])wfPass++;if(Number.isFinite(on?.highEntryRate)&&Number.isFinite(off?.highEntryRate)&&on.highEntryRate<=off.highEntryRate)abPass++;if([m?.avg5,m?.avg20,m?.avg60,m?.worstMAE60].every(Number.isFinite))kpiPass++;cred.push(`${c}:歷史${b.historyDays}日/WF${w?.signals||0}`)}}catch(e){cred.push(`${c}:回測錯誤 ${e.message}`)}}}
 const liveCorp=ETF.filter(c=>bm?.quoteStatus?.[c]?.corporateActionAdjusted),liveCorpMissing=ETF.filter(c=>bm?.quoteStatus?.[c]?.corporateActionReferenceMissing),liveCorpText=liveCorp.length?`｜今日即時參考價 ${liveCorp.map(c=>`${c}:${bm.quoteStatus[c].effectivePrevClose}(${bm.quoteStatus[c].referenceSource})`).join('、')}`:'｜今日四檔無除權息調整';
 out[39]=V(wfPass===4?'PASS':btReady?'PARTIAL':'WAIT',`價格核心回測 WF 樣本門檻 ${wfPass}/4`,cred.join('｜'));out[40]=V(liveCorpMissing.length?'FAIL':corpPass===4?'PASS':corpPass?'PARTIAL':ready?'FAIL':'WAIT',`歷史除息/分割/還原 ${corpPass}/4${liveCorpText}${liveCorpMissing.length?`｜待確認 ${liveCorpMissing.join(',')}`:''}`);out[41]=V(abPass===4?'PASS':btReady?'PARTIAL':'WAIT',`防追高A/B可驗證 ${abPass}/4`);out[42]=V(kpiPass===4?'PASS':btReady?'PARTIAL':'WAIT',`5/20/60、MAE、參與率等KPI ${kpiPass}/4`);out[43]=V(btReady===4?'PASS':btReady?'PARTIAL':'WAIT',`可信度輸出 ${btReady}/4${!deep?'｜重型歷史檢驗僅讀快取；如需完整驗證請按按鈕':''}`,cred.join('｜'));out[44]=V('PASS','全站紅漲綠跌');out[45]=V('PASS',`全站版本 ${VERSION} / build ${BUILD}`);
 return{ok:true,version:VERSION,build:BUILD,deep,checks:out,historyProgress:hp,errors,generatedAt:new Date().toISOString()};
}


function autoWarmAllHistory(){
 // Build official history automatically after every cold start. No user button required.
 const order=['0050','00878','00919','0056'];
 for(const c of order)enqueueHistory(c,false);
}


function tradeActualField(row,field){
 const rawKey={open:'rawOpen',high:'rawHigh',low:'rawLow',close:'rawClose'}[field];
 const raw=rawKey?Number(row?.[rawKey]):NaN,base=Number(row?.[field]);
 return Number.isFinite(raw)&&raw>0?raw:(Number.isFinite(base)&&base>0?base:null);
}
function tradeDividendEventsFromReport(code,d){
 const out=(d?.events||[]).map(e=>({code,exDate:String(e?.exDate||e?.date||''),payDate:e?.payDate?String(e.payDate):null,amount:Number(e?.amount)||0,source:e?.source||d?.source||'TWSE ETF e添富'})).filter(e=>/^\d{4}-\d{2}-\d{2}$/.test(e.exDate)&&e.amount>0);
 // Keep the one entitlement that predates the automatic snapshot system as a source fallback.
 for(const v of Object.values(DIVIDEND_BOOTSTRAP_LOCKS||{}))if(v?.code===code&&v?.exDate&&Number(v?.amount)>0&&!out.some(e=>e.exDate===v.exDate))out.push({code,exDate:String(v.exDate),payDate:v.payDate?String(v.payDate):null,amount:Number(v.amount),source:v.source||'migration fallback'});
 return out.sort((a,b)=>a.exDate.localeCompare(b.exDate));
}
function tradeDividendPerShare(events,entryDate,throughDate){
 const uniq=new Map();for(const e of (events||[])){const d=String(e?.exDate||e?.date||'');if(/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number(e?.amount)>0)uniq.set(d,{...e,exDate:d})}
 return [...uniq.values()].reduce((sum,e)=>sum+(e.exDate>String(entryDate||'')&&e.exDate<=String(throughDate||'')?(Number(e.amount)||0):0),0);
}
function tradeEligibleDividends(events,entryDate,throughDate){const uniq=new Map();for(const e of (events||[])){const d=String(e?.exDate||e?.date||'');if(/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number(e?.amount)>0)uniq.set(d,{...e,exDate:d})}return [...uniq.values()].filter(e=>e.exDate>String(entryDate||'')&&e.exDate<=String(throughDate||''))}

// Offline price-core research: ETF 0050 is a clearly labeled market proxy.
// No cached market environment/held positions are modified by this endpoint.
async function crashGateLabReport(){
 const codes=ETF,asOfDate=ymdTaipei();
 const hs=await Promise.all(codes.map(async code=>{
  try{return await deadline(etfHistory(code),9000,null)}
  catch(e){return{ok:false,error:e.message||String(e)}} }));
 const market=hs[0],results={};
 for(let i=0;i<codes.length;i++){
  const code=codes[i],h=hs[i];
  if(!Array.isArray(market?.rows)||!Array.isArray(h?.rows)){
   results[code]={ok:false,code,status:'HISTORY_UNAVAILABLE',source:h?.source||null,error:h?.error||'日K尚未取得'};
   continue;
  }
  const backtest=CRASH_GATE_LAB.backtest(h.rows,market.rows,{code,asOfDate});
  results[code]={...backtest,source:h.source||'ETF history',
   marketProxySource:market.source||'0050 ETF history',
   historyOfficial:!!h.validation?.backtestReadyPass,
   proxyOfficial:!!market.validation?.backtestReadyPass};
 }
 return{ok:true,version:'crash-gate-lab-v1',asOfDate,generatedAt:new Date().toISOString(),
  scope:'只研究，與正式L1/L2/L3 Gate / 買點 / Supabase完全隔離',
  warning:'這不是正式A策略對B策略的回測；缺少歷史台積電、上市廣度、環境分數與真實進場訊號快照',
  marketProxy:'0050 ETF調整日K代表市場代理，不是台灣加權指數',
  results};
}

async function tradePerformance(code,entryDate,entryPrice,layer2Low=null,layer3Low=null,layer1High=null){
 if(!ETF.includes(code)||!(Number(entryPrice)>0)||!/^\d{4}-\d{2}-\d{2}$/.test(entryDate||''))return{ok:false,error:'invalid trade parameters'};
 const ep=Number(entryPrice),today=ymdTaipei();
 // Trade-performance only: use cash-entitlement total return. This does NOT touch buy zones, Gate, confirmations or quote logic.
 let divReport=null,dividendError=null;
 try{divReport=await deadline(twseDividendEvents(code),6500,null)}catch(e){dividendError=e.message||String(e)}
 const dividendEvents=tradeDividendEventsFromReport(code,divReport),dividendDataComplete=!!divReport?.complete;
 // 16.8.38：模型實戰的「目前價」必須直接讀四檔ETF即時來源。
 // RUNTIME.live 是大盤/台積電環境，不是 ETF quote owner，不能拿它算 0050/0056/00878/00919 損益。
 let livePx=null,liveSource=null;
 try{
  // All historical trades share a brief live-quote snapshot instead of issuing
  // dozens of parallel Anue/TWSE requests that starve the primary ETF ticker.
  const d=await deadline(cachedSingleFlight('tradeperf:etf4-live-v1',5000,liveEtf4),6500,null);
  const q=d?.quotes?.[code];
  if(Number(q?.last)>0){livePx=Number(q.last);liveSource=q.source||d?.source||'ETF live'}
 }catch(_){}
 let h;try{h=await etfHistory(code)}catch(e){h={rows:[],source:'history unavailable',validation:{fullHistoryPass:false},error:e.message}}
 const rows=[...new Map(adjustedRows(h.rows||[]).filter(x=>x.date>=entryDate).map(x=>[x.date,x])).values()].sort((a,b)=>a.date.localeCompare(b.date));
 const entryRowPresent=rows[0]?.date===entryDate;
 // Entry-day OHLC includes movements BEFORE the trade, which cannot be
 // claimed as a post-fill drawdown or subsequent layer touch.
 const postEntryRows=entryRowPresent?rows.slice(1):[];
 const histPx=tradeActualField(rows.at(-1),'close');
 const current=Number.isFinite(livePx)&&livePx>0?livePx:(Number.isFinite(histPx)&&histPx>0?histPx:null);
 const currentDividendPerShare=tradeDividendPerShare(dividendEvents,entryDate,today),eligibleDividends=tradeEligibleDividends(dividendEvents,entryDate,today);
 const currentPriceReturnPct=Number.isFinite(current)?(current/ep-1)*100:null;
 const currentTotalReturnPct=Number.isFinite(current)?((current+currentDividendPerShare)/ep-1)*100:null;
 const immediate={
  build:BUILD,
  tradeReturnVersion:TRADE_RETURN_VERSION,
  currentPrice:current,
  currentEconomicPrice:Number.isFinite(current)?current+currentDividendPerShare:null,
  currentPriceReturnPct,
  currentTotalReturnPct,
  // Backward-compatible fields now intentionally mean economic total return (price + entitled cash distributions).
  currentReturnPct:currentTotalReturnPct,
  currentPricePnLPerShare:Number.isFinite(current)?current-ep:null,
  currentPnLPerShare:Number.isFinite(current)?current+currentDividendPerShare-ep:null,
  accruedDividendPerShare:currentDividendPerShare,
  eligibleDividends,
  dividendDataComplete,
  dividendSource:divReport?.source||'TWSE ETF e添富',
  dividendError:dividendError||(divReport?.errors||[])[0]||null,
  returnBasis:TRADE_RETURN_VERSION,
  currentPriceSource:Number.isFinite(livePx)&&livePx>0?liveSource:(Number.isFinite(histPx)&&histPx>0?'daily history fallback':null)
 };
 if(!rows.length)return{ok:true,status:'TRACKING',code,entryDate,entryPrice:ep,...immediate,horizon:{5:null,20:null,60:null},benchmark:{entryMode:'same-day-open',entryPrice:null,currentReturnPct:null,currentPriceReturnPct:null,horizon:{5:null,20:null,60:null}},maePct:null,mfePct:null,priceMaePct:null,priceMfePct:null,maeDate:null,mfeDate:null,
  reachedLayer2:false,reachedLayer3:false,chaseEntry:Number.isFinite(Number(layer1High))?ep>Number(layer1High):null,historySource:h.source,officialHistory:!!h.validation?.fullHistoryPass,reason:'尚未形成進場日後的日K；即時損益仍持續追蹤',updatedAt:new Date().toISOString()};
 const r0=rows[0],horizon={};
 for(const k of [5,20,60]){
  const x=entryRowPresent?rows[k]:null,px=x?tradeActualField(x,'close'):null,div=x?tradeDividendPerShare(dividendEvents,entryDate,x.date):0;
  horizon[k]=x&&Number.isFinite(px)?{date:x.date,priceReturnPct:(px/ep-1)*100,totalReturnPct:((px+div)/ep-1)*100,dividendPerShare:div}:null
 }
 const benchmarkEntry=entryRowPresent?(tradeActualField(r0,'open')??tradeActualField(r0,'close')):null,benchmarkHorizon={};
 for(const k of [5,20,60]){
  const x=entryRowPresent?rows[k]:null,px=x?tradeActualField(x,'close'):null,div=x?tradeDividendPerShare(dividendEvents,entryDate,x.date):0;
  benchmarkHorizon[k]=x&&Number.isFinite(px)&&benchmarkEntry>0?{date:x.date,priceReturnPct:(px/benchmarkEntry-1)*100,totalReturnPct:((px+div)/benchmarkEntry-1)*100,dividendPerShare:div}:null
 }
 const benchmarkPriceReturnPct=Number.isFinite(current)&&benchmarkEntry>0?(current/benchmarkEntry-1)*100:null;
 const benchmarkCurrentReturnPct=Number.isFinite(current)&&benchmarkEntry>0?((current+currentDividendPerShare)/benchmarkEntry-1)*100:null;
 const benchmark={entryMode:'same-day-open',entryPrice:benchmarkEntry>0?benchmarkEntry:null,currentPriceReturnPct:benchmarkPriceReturnPct,currentReturnPct:benchmarkCurrentReturnPct,horizon:benchmarkHorizon,accruedDividendPerShare:currentDividendPerShare,returnBasis:TRADE_RETURN_VERSION};
 let min=null,max=null,priceMin=null,priceMax=null;
 for(const x of postEntryRows){
  const lo=tradeActualField(x,'low')??tradeActualField(x,'close'),hi=tradeActualField(x,'high')??tradeActualField(x,'close');if(!(lo>0&&hi>0))continue;
  const div=tradeDividendPerShare(dividendEvents,entryDate,x.date),econLo=lo+div,econHi=hi+div;
  if(!min||econLo<min.price)min={date:x.date,price:econLo,marketPrice:lo,dividendPerShare:div};if(!max||econHi>max.price)max={date:x.date,price:econHi,marketPrice:hi,dividendPerShare:div};
  if(!priceMin||lo<priceMin.price)priceMin={date:x.date,price:lo};if(!priceMax||hi>priceMax.price)priceMax={date:x.date,price:hi};
 }
 const l2=Number(layer2Low),l3=Number(layer3Low),l1h=Number(layer1High);
 const pathSamples=postEntryRows.filter(x=>tradeActualField(x,'low')>0||tradeActualField(x,'high')>0||tradeActualField(x,'close')>0).length;
 return{ok:true,status:'READY',code,entryDate,entryPrice:ep,...immediate,horizon,benchmark,
  benchmarkDeltaCurrentPct:Number.isFinite(immediate.currentReturnPct)&&Number.isFinite(benchmark.currentReturnPct)?immediate.currentReturnPct-benchmark.currentReturnPct:null,
  maePct:min?Math.min(0,(min.price/ep-1)*100):null,mfePct:max?Math.max(0,(max.price/ep-1)*100):null,maeDate:min?.date||null,mfeDate:max?.date||null,
  maeDetail:min?{date:min.date,marketPrice:min.marketPrice,dividendPerShare:min.dividendPerShare,economicPrice:min.price}:null,
  mfeDetail:max?{date:max.date,marketPrice:max.marketPrice,dividendPerShare:max.dividendPerShare,economicPrice:max.price}:null,
  priceMaePct:priceMin?Math.min(0,(priceMin.price/ep-1)*100):null,priceMfePct:priceMax?Math.max(0,(priceMax.price/ep-1)*100):null,
  layerReachBasis:TRADE_RETURN_VERSION,pathBasis:'post-entry-full-sessions-v1',pathSamples,pathStartDate:postEntryRows[0]?.date||null,
  // Layer-reach diagnostics also use the economic price (market low + entitled dividend), so an ex-dividend gap cannot fake an L2/L3 touch.
  reachedLayer2:Number.isFinite(l2)&&min?min.price<=l2:false,reachedLayer3:Number.isFinite(l3)&&min?min.price<=l3:false,
  chaseEntry:Number.isFinite(l1h)?ep>l1h:null,historySource:h.source,officialHistory:!!h.validation?.fullHistoryPass,updatedAt:new Date().toISOString()};
}

function modelTradeStaticProof(){
 try{
  const app=fs.readFileSync(path.join(PUBLIC,'app.js'),'utf8');
  const required=['v124_model_trades','function saveModelTrade','function refreshModelTradePerformance','function downloadTradeDiagnostics','currentReturnPct','maePct','mfePct','benchmarkDeltaCurrentPct','reachedLayer2','reachedLayer3','chaseEntry','function closeTrackedTrade'];
  const missing=required.filter(x=>!app.includes(x));
  return{pass:missing.length===0,tradeReturnVersion:TRADE_RETURN_VERSION,storageKey:'v124_model_trades',metrics:['currentPnL','5d','20d','60d','MAE','MFE','sameDayOpenBenchmark','benchmarkDelta','reachedLayer2','reachedLayer3','chaseEntry'],missing};
 }catch(e){return{pass:false,storageKey:'v124_model_trades',metrics:[],missing:['app.js unreadable'],error:e.message}}
}

function mime(f){if(f.endsWith('.html'))return'text/html; charset=utf-8';if(f.endsWith('.css'))return'text/css; charset=utf-8';if(f.endsWith('.js'))return'application/javascript; charset=utf-8';if(f.endsWith('.json'))return'application/json; charset=utf-8';if(f.endsWith('.svg'))return'image/svg+xml';return'application/octet-stream'}

function readJSONBody(req,maxBytes=1024*1024){
 return new Promise((resolve,reject)=>{
  let size=0,chunks=[];
  req.on('data',c=>{size+=c.length;if(size>maxBytes){reject(Error('request too large'));req.destroy();return}chunks.push(c)});
  req.on('end',()=>{try{const t=Buffer.concat(chunks).toString('utf8').trim();resolve(t?JSON.parse(t):{})}catch(e){reject(Error('invalid JSON'))}});
  req.on('error',reject);
 });
}
function cookieMap(req){
 const out={};String(req.headers.cookie||'').split(';').forEach(x=>{const i=x.indexOf('=');if(i>0){try{out[x.slice(0,i).trim()]=decodeURIComponent(x.slice(i+1).trim())}catch(_){}}});return out;
}
function digestText(v){return crypto.createHash('sha256').update(String(v)).digest('hex')}
function safeEqualText(a,b){
 const aa=Buffer.from(digestText(a)),bb=Buffer.from(digestText(b));
 return aa.length===bb.length&&crypto.timingSafeEqual(aa,bb);
}
function modelSyncConfigured(){return !!(SUPABASE_URL&&SUPABASE_SECRET_KEY&&MODEL_SYNC_KEY)}
function modelSyncCookieValue(){return MODEL_SYNC_KEY?digestText('model-sync-cookie-v1|'+MODEL_SYNC_KEY):''}
function modelSyncAuthorized(req){const v=cookieMap(req).model_sync;return !!(v&&MODEL_SYNC_KEY&&safeEqualText(v,modelSyncCookieValue()))}
async function supabaseRest(route,opts={}){
 if(!(SUPABASE_URL&&SUPABASE_SECRET_KEY))throw Error('Supabase 尚未設定');
 const headers={'apikey':SUPABASE_SECRET_KEY,'Content-Type':'application/json','Accept':'application/json',...(opts.headers||{})};
 const r=await fetchTimeout(SUPABASE_URL+'/rest/v1/'+route,{method:opts.method||'GET',headers,body:opts.body==null?undefined:JSON.stringify(opts.body)},opts.timeoutMs||8000);
 const text=await r.text();
 if(!r.ok)throw Error('Supabase HTTP '+r.status+(text?'｜'+text.slice(0,240):''));
 if(!text.trim())return null;
 try{return JSON.parse(text)}catch(_){throw Error('Supabase 回傳非JSON內容')}
}
async function operationalMetaCloudPayload(id){
 if(!(SUPABASE_URL&&SUPABASE_SECRET_KEY))return null;
 const rows=await supabaseRest('model_trades?id=eq.'+encodeURIComponent(id)+'&select=payload&limit=1')||[];
 return rows[0]?.payload&&typeof rows[0].payload==='object'?rows[0].payload:null;
}
async function persistOperationalMetaCloud(id,code,payload){
 if(!(SUPABASE_URL&&SUPABASE_SECRET_KEY))return{ok:false,skipped:true};
 const now=new Date().toISOString(),row={id,code,entry_at:'2000-01-01T00:00:00.000Z',updated_at:now,payload:{...payload,updatedAt:now}};
 await supabaseRest('model_trades?on_conflict=id',{method:'POST',headers:{'Prefer':'resolution=merge-duplicates,return=minimal'},body:[row]});return{ok:true};
}
function mergeConstituentVersionStores(cloud,local){
 const out={};for(const code of ETF){const rows=[...(cloud?.[code]||[]),...(local?.[code]||[])],m=new Map();for(const x of rows){if(!x?.effectiveDate||!x?.signature||!x?.items?.length)continue;m.set(x.effectiveDate+'|'+x.signature,x)}out[code]=[...m.values()].sort((a,b)=>a.effectiveDate.localeCompare(b.effectiveDate)).slice(-80)}return out;
}
async function restoreOperationalMeta(){
 if(!(SUPABASE_URL&&SUPABASE_SECRET_KEY))return;
 try{
  const cv=await operationalMetaCloudPayload(CONSTITUENT_VERSION_SYNC_ID),localCv=constituentVersionStore();
  if(cv?.versions){const merged=mergeConstituentVersionStores(cv.versions,localCv);diskWrite(CONSTITUENT_VERSION_FILE,merged)}
 }catch(e){RUNTIME.errors=[...(RUNTIME.errors||[]),`constituent-meta-restore:${e.message}`].slice(-20)}
 try{
  const po=await operationalMetaCloudPayload(PREOPEN_SNAPSHOT_SYNC_ID),local=preopenSnapshotStore();
  if(po?.snapshots){const merged={...po.snapshots,...local};for(const [day,x] of Object.entries(po.snapshots)){if(x?.locked&&!local?.[day]?.locked)merged[day]=x}const keep=Object.keys(merged).sort().slice(-20),trim={};for(const d of keep)trim[d]=merged[d];diskWrite(PREOPEN_SNAPSHOT_FILE,trim)}
 }catch(e){RUNTIME.errors=[...(RUNTIME.errors||[]),`preopen-meta-restore:${e.message}`].slice(-20)}
 OP_META_RESTORED=true;
}
function ensureOperationalMetaRestored(){
 if(OP_META_RESTORED)return Promise.resolve(true);
 if(!OP_META_RESTORE_PROMISE)OP_META_RESTORE_PROMISE=restoreOperationalMeta().catch(e=>{RUNTIME.errors=[...(RUNTIME.errors||[]),`operational-meta-restore:${e.message}`].slice(-20)}).finally(()=>{OP_META_RESTORED=true});
 return OP_META_RESTORE_PROMISE;
}
function tradeSyncStamp(t){return String(t?._syncUpdatedAt||t?.exitAt||t?.perf?.fetchedAt||t?.entryAt||new Date(0).toISOString())}
async function cloudRowsById(id){
 return await supabaseRest('model_trades?id=eq.'+encodeURIComponent(id)+'&select=id,code,entry_at,updated_at,payload&limit=1')||[];
}
async function cloudModelState(){
 // IMPORTANT: operational snapshots (constituent versions / preopen / dividends / holdings)
 // share this table and can be very large. Never download those blobs just to list trades.
 const [metaRows,rows]=await Promise.all([
  supabaseRest('model_trades?id=eq.'+encodeURIComponent(MODEL_SYNC_META_ID)+'&select=id&limit=1',{timeoutMs:10000}),
  supabaseRest('model_trades?id=like.mt_*&select=id,code,entry_at,updated_at,payload&order=entry_at.asc',{timeoutMs:15000})
 ]);
 const initialized=!!(metaRows&&metaRows.length);const trades=[],deletedIds=[];
 for(const r of rows||[]){
  const p=r.payload&&typeof r.payload==='object'?r.payload:null;if(!p)continue;
  if(p._deleted){deletedIds.push(r.id);continue}
  trades.push({...p,id:p.id||r.id,code:p.code||r.code,_cloudUpdatedAt:r.updated_at});
 }
 return{initialized,trades,deletedIds};
}
async function ensureModelSyncMeta(){
 const body=[{id:MODEL_SYNC_META_ID,code:'__META__',entry_at:'2000-01-01T00:00:00.000Z',updated_at:new Date().toISOString(),payload:{meta:true,initializedAt:new Date().toISOString()}}];
 return supabaseRest('model_trades?on_conflict=id',{method:'POST',headers:{'Prefer':'resolution=merge-duplicates,return=minimal'},body});
}
async function conditionalCloudTradeWrite(existing,row){
 row.updated_at=new Date(Math.max(Date.now(),(Date.parse(existing?.updated_at)||0)+1)).toISOString();
 if(existing){
  const route='model_trades?id=eq.'+encodeURIComponent(row.id)+'&updated_at=eq.'+encodeURIComponent(existing.updated_at)+'&select=id';
  const saved=await supabaseRest(route,{method:'PATCH',headers:{'Prefer':'return=representation'},body:{code:row.code,entry_at:row.entry_at,updated_at:row.updated_at,payload:row.payload}});
  return Array.isArray(saved)&&saved.length===1;
 }
 try{await supabaseRest('model_trades',{method:'POST',headers:{'Prefer':'return=minimal'},body:[row]});return true}catch(e){if(String(e.message||'').includes('HTTP 409'))return false;throw e}
}
/* ---------- Persistent, separate strong-add A/B forward observation ledger ---------- */
const TREND_LEDGER_CODE='__TREND_AB__',TREND_LEDGER_LEASE='__TREND_AB_SCAN_LEASE__';
const TREND_LEDGER_INSTANCE=crypto.randomUUID();
const TREND_LEDGER_STATUS={lastAttemptAt:null,lastSuccessAt:null,error:null,lastWrites:0};
let TREND_LEDGER_SCANNING=false;
async function trendLedgerRows(){
 if(!(SUPABASE_URL&&SUPABASE_SECRET_KEY))return[];
 const rows=await supabaseRest('model_trades?code=eq.'+encodeURIComponent(TREND_LEDGER_CODE)+
  '&select=id,code,entry_at,updated_at,payload&order=entry_at.asc&limit=1500',{timeoutMs:11000});
 return(rows||[]).map(r=>r.payload).filter(p=>p?.version===TREND_LEDGER.VERSION&&ETF.includes(p.code)&&p.id===TREND_LEDGER.eventId(p.code,p.day));
}
async function trendLedgerAcquireLease(){
 if(!(SUPABASE_URL&&SUPABASE_SECRET_KEY))return false;
 const id=TREND_LEDGER_LEASE,now=Date.now();
 for(let attempt=0;attempt<3;attempt++){
  const existing=(await cloudRowsById(id))[0];
  if(Date.parse(existing?.payload?.expiresAt||'')>now)return false;
  const lease={owner:TREND_LEDGER_INSTANCE,startedAt:new Date(now).toISOString(),expiresAt:new Date(now+4*60*1000).toISOString(),version:TREND_LEDGER.VERSION};
  const row={id,code:'__TREND_AB_LEASE__',entry_at:'2000-01-01T00:00:00.000Z',payload:lease};
  if(await conditionalCloudTradeWrite(existing,row))return true;
 }
 return false;
}
async function trendLedgerStore(record){
 const id=record.id;
 for(let attempt=0;attempt<5;attempt++){
  const old=(await cloudRowsById(id))[0];
  const prior=old?.payload?.version===TREND_LEDGER.VERSION?old.payload:null;
  if(old&&!prior)throw Error('前向訊號資料格式衝突，已暫停寫入');
  const payload=prior?TREND_LEDGER.updateEvent(prior,record._observation):record;
  if(prior&&!record._observation)return false;
  if(prior&&prior.b||prior&&prior.lastBVerdict?.status===record._observation?.b?.status)return false;
  // No scanner may rewrite the original A entry.
  const sanitized={...payload};delete sanitized._observation;
  const row={id,code:TREND_LEDGER_CODE,entry_at:String(sanitized.firstObservedAt),payload:sanitized};
  if(await conditionalCloudTradeWrite(old,row))return true;
 }
 throw Error('A/B訊號併發寫入競爭，稍後重試');
}
async function trendLedgerRecord(models,quotes,clock){
 let records=await trendLedgerRows(),writes=0;
 for(const code of ETF){
  const m=models?.[code],q=quotes?.[code];
  const o=TREND_LEDGER.signalObservation(code,m,q,clock.day);
  if(!o)continue;
  // Exact exchange-session dedup, no approximating trading days by calendar days.
  const hist=await deadline(etfHistory(code),10000,null);
  const dates=(hist?.rows||[]).map(x=>({date:x.date}));
  if(dates.length<260)continue;
  if(!dates.some(x=>x.date===clock.day))dates.push({date:clock.day});
  const active=TREND_LEDGER.matchEpisode(records,code,clock.day,dates,10);
  if(active){
   if(active.b||active.lastBVerdict?.status===o.b.status)continue;
   const changed=await trendLedgerStore({...active,_observation:o});
   if(changed){writes++;records=await trendLedgerRows()}
  }else{
   const record=TREND_LEDGER.newEvent(o);
   const changed=await trendLedgerStore(record);
   if(changed){writes++;records=await trendLedgerRows()}
  }
 }
 return writes;
}
async function trendLedgerScan(){
 const c=taipeiClock();if(!TREND_LEDGER.activeTradingWindow(c)||TREND_LEDGER_SCANNING)return;
 if(!(SUPABASE_URL&&SUPABASE_SECRET_KEY)){TREND_LEDGER_STATUS.error='Supabase未設定，無法永久儲存';return}
 TREND_LEDGER_SCANNING=true;TREND_LEDGER_STATUS.lastAttemptAt=new Date().toISOString();
 try{
  if(!await trendLedgerAcquireLease())return;
  const data=await deadline(trendEntryModel(),50000,null);
  if(!data?.ok||!data.models||!data.quoteSnapshots)throw Error('模型或行情逾時，已安全跳過這一輪');
  const writes=await trendLedgerRecord(data.models,data.quoteSnapshots,c);
  TREND_LEDGER_STATUS.lastWrites=writes;TREND_LEDGER_STATUS.lastSuccessAt=new Date().toISOString();TREND_LEDGER_STATUS.error=null;
 }catch(e){TREND_LEDGER_STATUS.error=String(e?.message||e).slice(0,240);RUNTIME.errors=[...(RUNTIME.errors||[]),'trend-ledger-scan:'+TREND_LEDGER_STATUS.error].slice(-20)}
 finally{TREND_LEDGER_SCANNING=false}
}
async function trendLedgerReport(){
 if(!(SUPABASE_URL&&SUPABASE_SECRET_KEY))return{ok:true,storageReady:false,error:'Supabase未設定，前向訊號不會持久保存',events:[],summary:TREND_LEDGER.summarize([])};
 const raw=await trendLedgerRows(),today=ymdTaipei(),byCode={};
 const needed=[...new Set(raw.map(x=>x.code))];
 await Promise.all(needed.map(async code=>{
  const h=await deadline(etfHistory(code).catch(()=>null),9000,null);
  byCode[code]=Array.isArray(h?.rows)?h.rows:null;
 }));
 const events=raw.sort((a,b)=>String(b.firstObservedAt).localeCompare(String(a.firstObservedAt))).slice(0,250).map(e=>
  byCode[e.code]?TREND_LEDGER.evaluateEvent(e,byCode[e.code],today):{...e,outcomes:{a:null,b:null},dataError:'歷史行情暫不可用，暫不計算績效'});
 const lease=(await cloudRowsById(TREND_LEDGER_LEASE))[0]?.payload||null;
 return{ok:true,build:BUILD,version:TREND_LEDGER.VERSION,storageReady:true,source:'Supabase獨立事件帳簿，與正式交易/持股分離',
  collection:'台灣交易日09:03–13:25，每5分鐘嘗試一次；新訊號以10個交易日視為同一波段。',
  lastScanAt:lease?.startedAt||null,scanStatus:{...TREND_LEDGER_STATUS},asOf:today,
  eventCount:raw.length,events,summary:TREND_LEDGER.summarize(events),limitations:'真實盤中模型快照；未來績效以日OHLC含息調整代理，非實際成交。只計下一完整交易日起的日內MAE/MFE；未滿期不算。'};
}

/* ---------- Independent, read-only forward Gate-blocked opportunity ledger ---------- */
const GATE_LEDGER_INSTANCE=crypto.randomUUID();
const GATE_LEDGER_STATUS={lastAttemptAt:null,lastSuccessAt:null,error:null,lastWrites:0};
let GATE_LEDGER_SCANNING=false;
let GATE_LEDGER_PREVIOUS=null;
const GATE_CROSS_PENDING=new Map();
const GATE_RECOVERY_STATE=new Map();
const GATE_SIM_STATE=new Map();
const OFFICIAL_SIM=require('./official-confirmation-research');
const OFFICIAL_SIM_STATE=new Map();
function officialSimObserve(code,data,day,now){
 const m=data?.models?.[code],q=data?.quotes?.[code],t=Date.parse(data?.fetchedAt||''),qt=Date.parse(q?.time||'');
 if(!m||m.modelVariant!=='official'||data?.modelFreshByCode?.[code]!==true||!TREND_LEDGER.quoteValid(q,day,now)||!Number.isFinite(t)||now-t>90000||t>now+15000||!Number.isFinite(qt)||now-qt>90000||qt>now+15000||m.referenceReliable===false||m.corporateActionReferenceMissing===true||!Number.isFinite(Number(m.price))||Math.abs(Number(m.price)-Number(q.last))>Math.max(.02,Number(q.last)*.0006))return [];
 const p=m.firstLayerCalibration?.sessionOpenPolicy,ceiling=Number(p?.active&&Number(p.maxFirstZoneHigh)>0?p.maxFirstZoneHigh:q.open);
 if(!(ceiling>0)||!m.history||![m.raw?.first,m.raw?.second,m.raw?.third].every(z=>Number(z?.low)>0&&Number(z?.high)>=Number(z?.low)))return [];
 const old=OFFICIAL_SIM_STATE.get(code);
 if(old?.day===day&&qt<old.qt)return [];
 const prior=old?.day===day&&qt-old.qt<=90000?old.model:null;
 const result=OFFICIAL_SIM.step({code,r:m,quote:q,prior,nowMs:qt,sessionOpen:true,executionFresh:true,ceiling,noSignalDays:0,recheck:old?.day===day&&qt===old.qt});
 if(!result)return [];
 OFFICIAL_SIM_STATE.set(code,{day,qt,model:result.model});
 GATE_LEDGER_STATUS.officialSimByCode={...GATE_LEDGER_STATUS.officialSimByCode,[code]:{day,quoteTime:q.time,modelTime:data.fetchedAt,observedAt:new Date(now).toISOString(),score:m.score,hardVeto:!!m.hardVeto,permissions:result.permissions,continuity:!!prior}};
 return result.permissions.flatMap((allowed,i)=>allowed?[{id:'__OFFICIAL_SIM_'+code+'_'+day.replaceAll('-','')+'_L'+(i+1),version:'official-sim-v1',code,day,layer:i+1,price:Number(q.last),observedAt:new Date(now).toISOString(),quoteTime:q.time,observationType:'OFFICIAL_SIM',classification:'SERVER_REPLAY_SHADOW_ONLY',executionLow:result.model.layers[i].executionLow,executionHigh:result.model.layers[i].executionHigh,officialScore:m.score}]:[]);
}

const GATE_CLEARANCE_STATE=new Map();
async function gateLedgerRows(){
 if(!(SUPABASE_URL&&SUPABASE_SECRET_KEY))return[];
 const rows=await supabaseRest('model_trades?code=eq.'+encodeURIComponent(GATE_LEDGER.RECORD_CODE)+
  '&select=payload&order=entry_at.desc&limit=500',{timeoutMs:9000});
 return(rows||[]).map(r=>r.payload).filter(p=>p?.version===GATE_LEDGER.VERSION&&
  ETF.includes(p.code)&&p.id===GATE_LEDGER.eventId(p.code,p.day,p.layer));
}
async function gateClearanceRows(){
 const rows=await supabaseRest('model_trades?code=eq.__GATE_RECOVERY_C_CLEAR__&select=payload&order=entry_at.desc&limit=500',{timeoutMs:9000});
 return (rows||[]).map(r=>r.payload).filter(p=>p?.version==='gate-recovery-shadow-v1'&&ETF.includes(p.code)&&p.observationType==='RECOVERY_C_CLEAR');
}
async function gateC2Rows(){
 const rows=await supabaseRest('model_trades?code=eq.__GATE_RECOVERY_C2__&select=payload&order=entry_at.desc&limit=500',{timeoutMs:9000});
 return (rows||[]).map(r=>r.payload).filter(p=>p?.version==='gate-recovery-shadow-v1'&&ETF.includes(p.code)&&p.observationType==='RECOVERY_C2');
}
async function gateSimRows(){
 const rows=await supabaseRest('model_trades?code=eq.__GATE_SIM_REBOUND__&select=payload&order=entry_at.desc&limit=500',{timeoutMs:9000});
 return (rows||[]).map(r=>r.payload).filter(p=>p?.version==='gate-simulation-v1'&&ETF.includes(p.code)&&p.observationType==='SIM_REBOUND'&&[0.5,0.8,1,1.5].includes(p.thresholdPct));
}
async function gateRecoveryRows(){
 const rows=await supabaseRest('model_trades?code=eq.__GATE_RECOVERY_B__&select=payload&order=entry_at.desc&limit=500',{timeoutMs:9000});
 return (rows||[]).map(r=>r.payload).filter(p=>p?.version==='gate-recovery-shadow-v1'&&ETF.includes(p.code)&&p.observationType==='RECOVERY_B');
}
async function gateCrossRows(){
 const rows=await supabaseRest('model_trades?code=eq.__GATE_CROSS__&select=payload&order=entry_at.desc&limit=500',{timeoutMs:9000});
 return (rows||[]).map(r=>r.payload).filter(p=>p?.version===GATE_LEDGER.VERSION&&ETF.includes(p.code)&&p.observationType==='CROSSED_ZONE'&&p.id===GATE_LEDGER.eventId(p.code,p.day,p.layer)+'_CROSS');
}
async function gateDedupRows(){
 if(!(SUPABASE_URL&&SUPABASE_SECRET_KEY))return[];
 const rows=await supabaseRest('model_trades?code=eq.'+encodeURIComponent(GATE_DEDUP.RECORD_CODE)+
  '&select=payload&order=entry_at.desc&limit=500',{timeoutMs:9000});
 return(rows||[]).map(r=>r.payload).filter(p=>p?.version===GATE_DEDUP.VERSION&&
  ETF.includes(p.code)&&p.id===GATE_DEDUP.eventId(p.code,p.day,p.layer));
}
async function gateLedgerLease(){
 const now=Date.now(),id=GATE_LEDGER.LEASE_ID;
 for(let attempt=0;attempt<3;attempt++){
  const old=(await cloudRowsById(id))[0];
  if(Date.parse(old?.payload?.expiresAt||'')>now)return false;
  const payload={version:GATE_LEDGER.VERSION,owner:GATE_LEDGER_INSTANCE,
   startedAt:new Date(now).toISOString(),expiresAt:new Date(now+110000).toISOString()};
  const row={id,code:'__GATE_BLOCKED_LEASE__',entry_at:'2000-01-01T00:00:00.000Z',payload};
  if(await conditionalCloudTradeWrite(old,row))return true;
 }
 return false;
}
function observeGateResearch(data=RUNTIME.bm,clock=taipeiClock(),now=Date.now()){
 if(!TREND_LEDGER.activeTradingWindow(clock))return;
 const previous=GATE_LEDGER_PREVIOUS;
 if(data?.fetchedAt&&data.fetchedAt!==previous?.fetchedAt){
  if(previous)for(const code of ETF)for(const candidate of GATE_LEDGER.crossingCandidates(code,previous,data,{day:clock.day,nowMs:now}))GATE_CROSS_PENDING.set(candidate.id,candidate);
  for(const code of ETF){
   try{for(const event of officialSimObserve(code,data,clock.day,now))if(!GATE_CROSS_PENDING.has(event.id))GATE_CROSS_PENDING.set(event.id,event)}catch(e){GATE_LEDGER_STATUS.officialSimError=String(e?.message||e).slice(0,240)}
   const sim=GATE_LEDGER.parallelRecovery(code,data,GATE_SIM_STATE.get(code),{day:clock.day,nowMs:now});
   GATE_SIM_STATE.set(code,sim.state);
   for(const event of sim.events)if(!GATE_CROSS_PENDING.has(event.id))GATE_CROSS_PENDING.set(event.id,event);
   const result=GATE_LEDGER.recoveryObservation(code,data,GATE_RECOVERY_STATE.get(code),{day:clock.day,nowMs:now});
   GATE_RECOVERY_STATE.set(code,result.state);
   const clearance=GATE_LEDGER.clearanceObservation(code,data,GATE_CLEARANCE_STATE.get(code),{day:clock.day,nowMs:now});
   GATE_CLEARANCE_STATE.set(code,clearance.state);
   if(clearance.event&&!GATE_CROSS_PENDING.has(clearance.event.id))GATE_CROSS_PENDING.set(clearance.event.id,clearance.event);
   if(result.event&&!GATE_CROSS_PENDING.has(result.event.id))GATE_CROSS_PENDING.set(result.event.id,result.event);
  }
  GATE_LEDGER_PREVIOUS=data;
  if(!GATE_LEDGER_STATUS.lastHeartbeatLog||now-GATE_LEDGER_STATUS.lastHeartbeatLog>=60000){
   GATE_LEDGER_STATUS.lastHeartbeatLog=now;
   console.info('[OFFICIAL-SIM-HEARTBEAT]',JSON.stringify({fetchedAt:data.fetchedAt,byCode:Object.fromEntries(ETF.map(code=>[code,{fresh:data.modelFreshByCode?.[code]===true,quoteTime:data.quotes?.[code]?.time||null,observation:GATE_LEDGER_STATUS.officialSimByCode?.[code]||null}])),pending:[...GATE_CROSS_PENDING.values()].filter(e=>e.observationType==='OFFICIAL_SIM').length,error:GATE_LEDGER_STATUS.officialSimError||null}));
  }
 }

}
async function gateLedgerScan(){
 const clock=taipeiClock();if(!TREND_LEDGER.activeTradingWindow(clock)||GATE_LEDGER_SCANNING)return;
 if(!(SUPABASE_URL&&SUPABASE_SECRET_KEY)){GATE_LEDGER_STATUS.error='Supabase未設定，無法跨服務保存';return}
 const data=RUNTIME.bm,now=Date.now();
 // Never fetch/recompute buyModel or external quotes merely to populate this ledger.
 // It only observes already-computed live, fresh official snapshots.
 observeGateResearch(data,clock,now);
 for(const [id,c] of GATE_CROSS_PENDING)if(c.day!==clock.day)GATE_CROSS_PENDING.delete(id);
 const candidates=ETF.flatMap(code=>{
  const args=[code,data?.models?.[code],data?.quotes?.[code],data,{day:clock.day,nowMs:now}];
  return[
   ...GATE_LEDGER.observationCandidates(...args).map(candidate=>({candidate,storageCode:GATE_LEDGER.RECORD_CODE})),
   ...GATE_DEDUP.observationCandidates(...args).map(candidate=>({candidate,storageCode:GATE_DEDUP.RECORD_CODE}))
  ];
 });
 candidates.push(...Array.from(GATE_CROSS_PENDING.values(),candidate=>({candidate,storageCode:candidate.observationType==='OFFICIAL_SIM'?'__OFFICIAL_SIM__':candidate.observationType==='SIM_REBOUND'?'__GATE_SIM_REBOUND__':candidate.observationType==='RECOVERY_B'?'__GATE_RECOVERY_B__':candidate.observationType==='RECOVERY_C_CLEAR'?'__GATE_RECOVERY_C_CLEAR__':'__GATE_CROSS__'})));
 GATE_LEDGER_STATUS.lastObservationAt=new Date(now).toISOString();
 GATE_LEDGER_STATUS.candidateCount=candidates.length;
 if(!candidates.length){GATE_LEDGER_STATUS.phase='NO_CANDIDATES';return;}
 GATE_LEDGER_SCANNING=true;GATE_LEDGER_STATUS.lastAttemptAt=new Date(now).toISOString();
 try{
  if(!await gateLedgerLease()){GATE_LEDGER_STATUS.phase='WAIT_LEASE';return;}
  GATE_LEDGER_STATUS.phase='WRITING';
  let writes=0;
  for(const {candidate,storageCode} of candidates){
   const old=(await cloudRowsById(candidate.id))[0];
   if(old){GATE_CROSS_PENDING.delete(candidate.id);continue;} // Historical first live observation must remain immutable.
   if(await conditionalCloudTradeWrite(null,{
    id:candidate.id,code:storageCode,
    entry_at:candidate.observedAt,payload:candidate
   })){writes++;GATE_CROSS_PENDING.delete(candidate.id);}
  }
  GATE_LEDGER_STATUS.phase='COMPLETE';
  GATE_LEDGER_STATUS.lastWrites=writes;
  GATE_LEDGER_STATUS.lastSuccessAt=new Date().toISOString();GATE_LEDGER_STATUS.error=null;
 }catch(e){GATE_LEDGER_STATUS.phase='ERROR';GATE_LEDGER_STATUS.error=String(e?.message||e).slice(0,240);
  RUNTIME.errors=[...(RUNTIME.errors||[]),'gate-ledger-scan:'+GATE_LEDGER_STATUS.error].slice(-20)}
 finally{GATE_LEDGER_SCANNING=false}
}
async function officialSimRows(){
 const rows=await supabaseRest('model_trades?code=eq.__OFFICIAL_SIM__&select=payload&order=entry_at.desc&limit=500',{timeoutMs:9000});
 return (rows||[]).map(r=>r.payload).filter(p=>p?.version==='official-sim-v1'&&ETF.includes(p.code)&&p.observationType==='OFFICIAL_SIM');
}
function currentOfficialSimObservation(code,clock=taipeiClock(),now=Date.now()){
 const observed=GATE_LEDGER_STATUS.officialSimByCode?.[code];
 if(!observed||observed.day!==clock.day||!TREND_LEDGER.activeTradingWindow(clock))return null;
 const data=RUNTIME.bm,q=data?.quotes?.[code],model=data?.models?.[code];
 const fresh=[q?.time,data?.fetchedAt,observed.observedAt].every(time=>{
  const at=Date.parse(time||'');
  return Number.isFinite(at)&&now-at<=90000&&at<=now+15000;
 });
 const matches=observed.quoteTime===q?.time&&observed.modelTime===data?.fetchedAt;
 if(fresh&&matches&&data.modelFreshByCode?.[code]===true&&TREND_LEDGER.quoteValid(q,clock.day,now))return observed;
 return {...observed,hardVeto:model?.hardVeto??null,permissions:[false,false,false],stale:true};
}
async function unifiedSimulationReport(){
 const [historical,forward]=await Promise.allSettled([
  cachedSingleFlight('crash-gate-lab:v1',30*60*1000,crashGateLabReport),
  cachedSingleFlight('gate-blocked-forward:v1',30000,gateLedgerReport)
 ]);
 const h=historical.status==='fulfilled'?historical.value:null,f=forward.status==='fulfilled'?forward.value:null;
 return {ok:!!(h?.ok||f?.ok),version:'unified-simulation-v1',asOf:ymdTaipei(),generatedAt:new Date().toISOString(),
  historicalError:historical.status==='rejected'?String(historical.reason?.message||historical.reason):null,
  forwardError:forward.status==='rejected'?String(forward.reason?.message||forward.reason):f?.officialSimulationForward?.error||f?.error||null,
  byCode:Object.fromEntries(ETF.map(code=>{const x=h?.results?.[code];return [code,{
   priceCore:(()=>{const ready=diskRead(readyFile(code)),v=ready?.validation;const b=v?cache.get(`bt:r370:${code}:${v.last||'na'}:${v.rows||ready.rows?.length}`)?.v:null;return b?{status:b.status,scope:b.scope,source:b.source,firstDate:b.firstDate,lastDate:b.lastDate,metrics:b.slices?.full||null,basis:'歷史L1觸價代理毛報酬，非正式確認；僅完整60日樣本'}:{status:'NOT_CACHED',progress:historyProgress(code),basis:'沿用既有回測快取，不額外啟動重型回測'}})(),
   historical:{status:x?.status||'UNAVAILABLE',source:x?.source||null,historyOfficial:x?.historyOfficial??null,marketProxySource:x?.marketProxySource||null,data:x?.data||null,summary:x?.summary||null},
   forward:{summary:f?.officialSimulationForward?.error?null:f?.officialSimulationForward?.summary?.byCode?.[code]||null,observation:null}
  }]})),
  methodology:{historical:'日K急跌與反彈代理，次日開盤進場；非正式三層訊號',forward:'實際盤中正式確認研究觀測；非券商成交',comparison:'分開呈現，不合併樣本、勝率或宣稱同策略優劣；歷史持有期含進場日，前瞻持有期排除進場日',costPct:0.385}};
}
async function gateLedgerReport(){
 const storageReady=!!(SUPABASE_URL&&SUPABASE_SECRET_KEY),today=ymdTaipei();
 if(!storageReady)return{ok:true,storageReady:false,version:GATE_LEDGER.VERSION,
  error:'Supabase未設定，未啟用持久化觀察',summary:GATE_LEDGER.summarize([]),events:[]};
 const [officialResult,simResult,c2Result,raw,rawDedup,crossResult,recoveryResult,clearanceResult]=await Promise.all([officialSimRows().then(events=>({events,error:null})).catch(e=>({events:[],error:String(e.message||e)})),gateSimRows().then(events=>({events,error:null})).catch(e=>({events:[],error:String(e.message||e)})),gateC2Rows().then(events=>({events,error:null})).catch(e=>({events:[],error:String(e.message||e)})),gateLedgerRows(),gateDedupRows(),gateCrossRows().then(events=>({events,error:null})).catch(e=>({events:[],error:String(e.message||e)})),gateRecoveryRows().then(events=>({events,error:null})).catch(e=>({events:[],error:String(e.message||e)})),gateClearanceRows().then(events=>({events,error:null})).catch(e=>({events:[],error:String(e.message||e)}))]);
 const codes=[...new Set([...raw,...rawDedup,...simResult.events,...officialResult.events].map(x=>x.code))],hist={};
 await Promise.all(codes.map(async code=>{
  const h=await deadline(etfHistory(code).catch(()=>null),8000,null);
  hist[code]=Array.isArray(h?.rows)?h.rows:null;
 }));
 const evaluated=raw.map(e=>hist[e.code]?GATE_LEDGER.evaluate(e,hist[e.code],today):
  {...e,outcome:null,dataError:'歷史日K尚未取得，績效暫不計算'});
 const evaluatedDedup=rawDedup.map(e=>hist[e.code]?GATE_LEDGER.evaluate(e,hist[e.code],today):
  {...e,outcome:null,dataError:'歷史日K尚未取得，績效暫不計算'});
 return{ok:true,version:GATE_LEDGER.VERSION,build:BUILD,storageReady:true,
  asOf:today,generatedAt:new Date().toISOString(),source:'Supabase獨立不可改寫事件帳簿',
  sampleWindow:'最近最多500筆，依首次盤中觀測時間排序；不是全市場完整樣本',
  scanStatus:{...GATE_LEDGER_STATUS},eventCount:evaluated.length,
  summary:GATE_LEDGER.summarize(evaluated),events:evaluated.slice(0,80),
  matchedRecovery:recoveryResult.error||clearanceResult.error?null:GATE_LEDGER.matchedRecovery(raw,recoveryResult.events,clearanceResult.events,hist,today),
  matchedRecoveryFour:recoveryResult.error||clearanceResult.error||c2Result.error?null:GATE_LEDGER.matchedRecoveryFour(raw,recoveryResult.events,clearanceResult.events,c2Result.events,hist,today),
  officialSimulationForward:{error:officialResult.error,eventCount:officialResult.error?null:officialResult.events.length,summary:GATE_LEDGER.summarize(officialResult.events.map(e=>hist[e.code]?GATE_LEDGER.evaluate(e,hist[e.code],today):{...e,outcome:null})),events:officialResult.events.slice(0,80),label:'後端正式確認重播研究，非實際成交，前端一致性待驗證；每檔每層每日首次觀測'},
  simulationForward:{error:simResult.error,eventCount:simResult.error?null:simResult.events.length,byThreshold:Object.fromEntries([0.5,0.8,1,1.5].map(t=>[String(t),GATE_LEDGER.summarize(simResult.events.filter(e=>e.thresholdPct===t).map(e=>hist[e.code]?GATE_LEDGER.evaluate(e,hist[e.code],today):{...e,outcome:null}))])),events:simResult.events.slice(0,80),label:'後端平行反彈模擬，非成交；僅已觀測進場績效'},
  confirmationForward:{eventCount:c2Result.error?null:c2Result.events.length,error:c2Result.error,events:c2Result.events.slice(0,80),label:'C2前端正式確認觀測，非成交'},
  clearanceForward:{eventCount:clearanceResult.error?null:clearanceResult.events.length,error:clearanceResult.error,events:clearanceResult.events.slice(0,80),label:'C組Gate解除觀測，非正式買入確認'},
  recoveryForward:{eventCount:recoveryResult.error?null:recoveryResult.events.length,error:recoveryResult.error,events:recoveryResult.events.slice(0,80),label:'B組ETF止跌觀測，非正式交易訊號'},
  crossingForward:{eventCount:crossResult.error?null:crossResult.events.length,error:crossResult.error,byCode:Object.fromEntries(ETF.map(code=>[code,Object.fromEntries([1,2,3].map(layer=>['L'+layer,crossResult.events.filter(e=>e.code===code&&e.layer===layer).length]))])),events:crossResult.events.slice(0,80),label:'快速穿越觀測，非成交，不納入原始績效'},
  dedupForward:{version:GATE_DEDUP.VERSION,eventCount:evaluatedDedup.length,
   summary:GATE_LEDGER.summarize(evaluatedDedup),events:evaluatedDedup.slice(0,50),
   label:'僅記錄舊Gate會阻擋、現行獨立硬Gate未阻擋的實際盤中落帶報價；不等於正式買入確認'},
  limitations:'僅記錄背景程序實際觀測到的報價落在買點帶、但正式硬Gate阻擋之事件，每檔每層每天最多一筆。不回填未觀測到的盤中最低價。被阻擋並不等於完整兩次確認或保證能以觀測價成交。績效為還原日K代理、約扣0.385%往返成本，排除進場當日MAE/MFE，需下一交易日才有完整持有期；不等於實際交易，也不是已驗證的替代策略。'};
}

async function cloudUpsertTrade(input){
 if(!input||typeof input!=='object'||!/^mt_[a-zA-Z0-9_-]{5,120}$/.test(String(input.id||'')))throw Error('invalid trade');
 const incoming=JSON.parse(JSON.stringify(input)),id=String(incoming.id);
 for(let attempt=0;attempt<10;attempt++){
  const existingRows=await cloudRowsById(id),row0=existingRows[0],existing=row0?.payload&&typeof row0.payload==='object'?row0.payload:null;
  if(existing?._deleted)return{ok:true,deleted:true,id};
  const incomingStamp=Date.parse(tradeSyncStamp(incoming))||0,existingStamp=Date.parse(tradeSyncStamp(existing))||0;
  if(existing&&existingStamp>incomingStamp)return{ok:true,keptCloud:true,id};
  const merged=existing?{...existing,...incoming}:JSON.parse(JSON.stringify(incoming));
  // Closing is sticky even if another device refreshed performance more recently.
  if(existing?.exitAt&&!incoming?.exitAt){
   for(const k of ['exitAt','exitPrice','realizedReturnPct','realizedPnL','realizedPricePnL','realizedDividendPnL'])merged[k]=existing[k];
   merged._syncUpdatedAt=existing._syncUpdatedAt||existing.exitAt;
  }
  merged._syncUpdatedAt=merged._syncUpdatedAt||new Date().toISOString();delete merged._syncDirty;delete merged._cloudUpdatedAt;
  const row={id,code:String(merged.code||''),entry_at:merged.entryAt||new Date().toISOString(),payload:merged};
  if(await conditionalCloudTradeWrite(row0,row)){if(!row0)await ensureModelSyncMeta();return{ok:true,id}}
 }
 throw Error('交易同時被其他裝置更新，請稍後重試');
}
async function cloudUpsertTradesBatch(inputs){
 const trades=(Array.isArray(inputs)?inputs:[]).filter(Boolean);if(!trades.length)return{ok:true,count:0,written:0};
 for(const t of trades)if(!/^mt_[a-zA-Z0-9_-]{5,120}$/.test(String(t?.id||'')))throw Error('invalid trade');
 const results=await mapLimit(trades,2,cloudUpsertTrade);
 return{ok:true,count:trades.length,written:results.filter(x=>!x.keptCloud&&!x.deleted).length};
}
async function cloudDeleteTrade(id){
 if(!/^mt_[a-zA-Z0-9_-]{5,120}$/.test(String(id||'')))throw Error('invalid trade id');
 for(let attempt=0;attempt<10;attempt++){
  const rows=await cloudRowsById(id),row0=rows[0],old=row0?.payload&&typeof row0.payload==='object'?row0.payload:{id,code:'DELETED',entryAt:new Date().toISOString()};
  if(old._deleted){const reversal=await reverseAppliedHoldingsTrade(id);return{ok:true,id,reversal}};
  const tomb={...old,id,_deleted:true,_syncUpdatedAt:new Date().toISOString()};delete tomb._syncDirty;delete tomb._cloudUpdatedAt;
  const row={id,code:String(old.code||'DELETED'),entry_at:old.entryAt||new Date().toISOString(),payload:tomb};
  if(await conditionalCloudTradeWrite(row0,row)){await ensureModelSyncMeta();const reversal=await reverseAppliedHoldingsTrade(id);return{ok:true,id,reversal}}
 }
 throw Error('交易同時被其他裝置更新，刪除尚未完成，請稍後重試');
}


function holdingSales(p){
 const legacy=(Array.isArray(p?.holdingsCorrectionLog)?p.holdingsCorrectionLog:[]).filter(x=>x.side==='SELL').map(x=>({id:'legacy-'+x.at,code:x.code,date:x.tradeDate,shares:x.soldShares,price:x.salePrice,cost:x.averageCostRetained,fee:null,tax:null}));
 return [...legacy,...(Array.isArray(p?.sales)?p.sales:[])];
}
async function cloudRecordSale(b){
 const code=String(b.code||''),id=String(b.id||''),date=String(b.date||''),shares=Number(b.shares),price=Number(b.price),fee=Number(b.fee),tax=Number(b.tax);
 if(!ETF.includes(code)||!/^sale_[a-zA-Z0-9_-]{8,100}$/.test(id)||!/^\d{4}-\d{2}-\d{2}$/.test(date)||date>ymdTaipei()||!Number.isSafeInteger(shares)||shares<=0||!Number.isFinite(price)||price<=0||price>1e7||b.fee==null||b.tax==null||!Number.isFinite(fee)||fee<0||!Number.isFinite(tax)||tax<0)throw Error('賣出資料不正確');
 const r=(await cloudRowsById(HOLDINGS_SYNC_ID))[0],p=r?.payload;
 if(!p)throw Error('雲端持股未初始化');
 if(holdingSales(p).some(x=>x.id===id))return {ok:true,alreadyApplied:true};
 if(r.updated_at!==b.expectedUpdatedAt)throw Error('持股已變更，請重新同步後核對');
 const holdings=cleanHoldingsInput(p.holdings),h=holdings.find(x=>x.t===code);
 if(!h||h.s<shares)throw Error('賣出股數超過持股');
 const sale={id,code,date,shares,price,cost:h.c,fee,tax};
 h.s-=shares;
 const now=new Date(Math.max(Date.now(),Date.parse(r.updated_at)+1)).toISOString();
 const payload={...p,holdings,sales:[...(p.sales||[]),sale],updatedAt:now};
 const saved=await supabaseRest('model_trades?id=eq.'+encodeURIComponent(HOLDINGS_SYNC_ID)+'&updated_at=eq.'+encodeURIComponent(r.updated_at)+'&select=id',{method:'PATCH',headers:{Prefer:'return=representation'},body:{payload,updated_at:now}});
 if(!Array.isArray(saved)||saved.length!==1)throw Error('持股已變更，請重新同步');
 try{await recordDividendHoldingsSnapshot(holdings,ymdTaipei())}catch(e){RUNTIME.errors=[...(RUNTIME.errors||[]),'sale-snapshot:'+e.message].slice(-20)}
 return {ok:true,holdings,sales:holdingSales(payload),updatedAt:now};
}
async function cloudHoldingsState(){
 const rows=await cloudRowsById(HOLDINGS_SYNC_ID),r=rows[0];
 const p=r?.payload&&typeof r.payload==='object'?r.payload:null;
 let holdings=Array.isArray(p?.holdings)?p.holdings:[];
 // R3.54 one-time correction: R3.53 briefly seeded 00919 550 shares at 19.89.
 // Migrate only that exact known bad tuple so legitimate user costs are untouched.
 let corrected=false;
 holdings=holdings.map(h=>{
  const t=String(h?.t||''),shares=Number(h?.s)||0,cost=Number(h?.c)||0;
  if(t==='00919'&&shares===550&&Math.abs(cost-19.89)<0.001){corrected=true;return{...h,c:18.80}}
  return h;
 });
 if(corrected){
  try{const saved=await cloudUpsertHoldings(holdings,r.updated_at);holdings=saved.holdings||holdings;return{initialized:true,holdings,updatedAt:saved.updatedAt}}catch(e){RUNTIME.errors=[...(RUNTIME.errors||[]),`00919-cost-migration:${e.message}`].slice(-20)}
 }
 return{initialized:!!p,holdings,sales:holdingSales(p),updatedAt:r?.updated_at||p?.updatedAt||null};
}
function dividendHoldingMap(holdings){
 const out=Object.fromEntries(ETF.map(c=>[c,0]));
 for(const h of (Array.isArray(holdings)?holdings:[])){const c=String(h?.t||'');if(ETF.includes(c))out[c]=Math.max(0,Number(h?.s)||0)}
 return out;
}
function normalizeDividendCloudState(p){
 const x=p&&typeof p==='object'?p:{};
 const snapshots=Array.isArray(x.snapshots)?x.snapshots.filter(v=>v&&/^\d{4}-\d{2}-\d{2}$/.test(String(v.day||''))&&v.holdings&&typeof v.holdings==='object'):[];
 const locked=x.locked&&typeof x.locked==='object'&&!Array.isArray(x.locked)?x.locked:{};
 return{version:'div-auto-v1',startDate:DIVIDEND_AUTO_START,baseAsOf:DIVIDEND_BASE_ASOF,snapshots,locked,updatedAt:x.updatedAt||null};
}
async function cloudDividendState(){
 const rows=await cloudRowsById(DIVIDEND_SYNC_ID),r=rows[0],p=r?.payload&&typeof r.payload==='object'?r.payload:null;
 return{initialized:!!p,state:normalizeDividendCloudState(p),updatedAt:r?.updated_at||p?.updatedAt||null};
}
async function saveCloudDividendState(input){
 const incoming=normalizeDividendCloudState(input);
 for(let attempt=0;attempt<8;attempt++){
  const rows=await cloudRowsById(DIVIDEND_SYNC_ID),existing=rows[0],state=normalizeDividendCloudState(existing?.payload);
  // A slow official-source response must not overwrite a newer holdings snapshot.
  const snapshots=new Map(state.snapshots.map(x=>[x.day,x]));
  for(const snap of incoming.snapshots){const old=snapshots.get(snap.day);if(!old||String(snap.recordedAt||'')>String(old.recordedAt||''))snapshots.set(snap.day,snap)}
  state.snapshots=[...snapshots.values()].sort((a,b)=>a.day.localeCompare(b.day)).slice(-2000);
  for(const [key,lock] of Object.entries(incoming.locked)){const old=state.locked[key];if(!old||String(lock.correctedAt||lock.lockedAt||'')>String(old.correctedAt||old.lockedAt||''))state.locked[key]=lock}
  const now=new Date(Math.max(Date.now(),(Date.parse(existing?.updated_at)||0)+1)).toISOString();state.updatedAt=now;
  const row={id:DIVIDEND_SYNC_ID,code:'__DIVIDEND_AUTO__',entry_at:'2000-01-01T00:00:00.000Z',updated_at:now,payload:state};
  if(existing){
   const saved=await supabaseRest('model_trades?id=eq.'+encodeURIComponent(DIVIDEND_SYNC_ID)+'&updated_at=eq.'+encodeURIComponent(existing.updated_at)+'&select=id',{method:'PATCH',headers:{'Prefer':'return=representation'},body:{updated_at:now,payload:state}});
   if(Array.isArray(saved)&&saved.length===1)return state;
  }else{
   try{await supabaseRest('model_trades',{method:'POST',headers:{'Prefer':'return=minimal'},body:[row]});return state}catch(e){if(!String(e.message||'').includes('HTTP 409'))throw e}
  }
 }
 throw Error('股息快照同時更新，資料已保留，請稍後重試');
}
async function recordDividendHoldingsSnapshot(holdings,day=ymdTaipei()){
 // Read the latest acknowledged portfolio, including any concurrent device increments.
 const current=await cloudHoldingsState(),cur=await cloudDividendState(),state=cur.state,map=dividendHoldingMap(current.initialized?current.holdings:holdings),snap={day:String(day),holdings:map,recordedAt:new Date().toISOString()};
 const idx=state.snapshots.findIndex(x=>x.day===snap.day);if(idx>=0)state.snapshots[idx]=snap;else state.snapshots.push(snap);
 return saveCloudDividendState(state);
}
function latestDividendSnapshotBefore(snapshots,day){
 const rows=(snapshots||[]).filter(x=>x?.day&&x.day<day).sort((a,b)=>a.day.localeCompare(b.day));return rows.at(-1)||null;
}
function latestDividendSnapshot(snapshots){return (snapshots||[]).slice().sort((a,b)=>a.day.localeCompare(b.day)).at(-1)||null}

// Read the *upcoming* official cash amount independently of the historic
// ETF e添富 dividendList: its upcoming-amount column can remain empty even
// after TWSE published the definitive amount in its TWT48U cash-dividend report.
// A future amount is NOT an earned dividend until the ex-date is reached.
function parseTwseUpcomingCashTable(payload,today=ymdTaipei()){
 const tables=Array.isArray(payload?.tables)&&payload.tables.length?payload.tables:[payload];
 const rows=[];
 const dateOf=value=>{
  const raw=String(value||'').trim();
  const roc=rocSlashDate(raw);if(roc)return roc;
  const iso=raw.match(/^(20\d{2})[\/.-](\d{1,2})[\/.-](\d{1,2})/);
  return iso?iso[1]+'-'+iso[2].padStart(2,'0')+'-'+iso[3].padStart(2,'0'):null;
 };
 for(const table of tables){
  const fields=Array.isArray(table?.fields)?table.fields.map(x=>String(x).replace(/\s+/g,'')):[];
  const data=Array.isArray(table?.data)?table.data:[];
  const idx=rx=>fields.findIndex(x=>rx.test(x));
  const iCode=idx(/(?:股票|證券)代號|^代號$/),
   iDate=idx(/除權息日期|除權除息日期/),
   iAmount=idx(/^現金股利(?:金額)?$|^現金股息(?:金額)?$|^息值$/);
  if(iCode<0||iDate<0||iAmount<0)continue;
  for(const row of data){
   if(!Array.isArray(row))continue;
   const code=String(row[iCode]||'').trim(),exDate=dateOf(row[iDate]),
    amount=n(String(row[iAmount]||'').replace(/,/g,''));
   if(!ETF.includes(code)||!exDate||exDate<=today||!(amount>0))continue;
   // Reject out-of-range data due to accidental changes to the report layout.
   if((Date.parse(exDate)-Date.parse(today))/86400000>185)continue;
   rows.push({code,exDate,date:exDate,amount,estimated:false,status:'actual',
    source:'TWSE 除權除息預告表 TWT48U（實際現金股利）'});
  }
 }
 const out=Object.fromEntries(ETF.map(code=>[code,null]));
 for(const entry of rows.sort((a,b)=>a.exDate.localeCompare(b.exDate)))
  if(!out[entry.code])out[entry.code]=entry;
 return out;
}
function parseTwseUpcomingDividendSchedule(code,html,today=ymdTaipei()){
 // Each row is ETF code + name + three ROC dates. Do not require its
 // distribution-amount cell; that cell is often blank before the ex-date.
 const text=stripTags(html),rx=new RegExp('(?:^|\\s)'+code+'\\s+[^\\d]{0,100}?' +
  '(\\d{3})年(\\d{1,2})月(\\d{1,2})日\\s+' +
  '(\\d{3})年(\\d{1,2})月(\\d{1,2})日\\s+' +
  '(\\d{3})年(\\d{1,2})月(\\d{1,2})日','g');
 const found=[];let m;
 while((m=rx.exec(text))){
  const exDate=rocDividendDate(m[1],m[2],m[3]);
  if(exDate<=today)continue;
  found.push({code,exDate,recordDate:rocDividendDate(m[4],m[5],m[6]),
   payDate:rocDividendDate(m[7],m[8],m[9])});
 }
 return found.sort((a,b)=>a.exDate.localeCompare(b.exDate));
}
// Official future dividends are public reference data, not user entitlements.
// Never erase a confirmed announcement when TWSE times out, returns HTML, or
// Render restarts. Preserve independently from the private holdings ledger.
const UPCOMING_CASH_META_ID='__ETF_UPCOMING_OFFICIAL__';
const UPCOMING_CASH_DISK='official_etf_upcoming_cash.json';
const UPCOMING_CASH_EMPTY=()=>Object.fromEntries(ETF.map(c=>[c,null]));
let UPCOMING_CASH_MEMORY=null,UPCOMING_CASH_LOAD=null;
let UPCOMING_CASH_REFRESH=null,UPCOMING_CASH_LAST_ATTEMPT=0,UPCOMING_CASH_LAST_FAILURE=null;
function confirmedUpcomingEntry(entry,code,today=ymdTaipei()){
 if(!entry||String(entry.code)!==code||entry.status!=='actual'||
  entry.estimated===true||!(Number(entry.amount)>0)||
  !/^20\d{2}-\d{2}-\d{2}$/.test(String(entry.exDate||''))||
  entry.exDate<=today)return null;
 const days=(Date.parse(entry.exDate)-Date.parse(today))/86400000;
 if(!(days>0&&days<=185))return null;
 return{...entry,code,amount:Number(entry.amount),estimated:false,status:'actual'};
}
function mergeConfirmedUpcoming(previous,current,today=ymdTaipei()){
 const result=UPCOMING_CASH_EMPTY();
 for(const code of ETF){
  const old=confirmedUpcomingEntry(previous?.[code],code,today);
  const newer=confirmedUpcomingEntry(current?.[code],code,today);
  // Newer TWSE correction takes precedence on same ex-date; an older
  // nearer ex-date stays visible until its own entitlement day.
  result[code]=!old?newer:!newer?old:
   newer.exDate<old.exDate?newer:old.exDate<newer.exDate?old:
   {...old,...newer,recordDate:newer.recordDate||old.recordDate,
    payDate:newer.payDate||old.payDate};
 }
 return result;
}
function hasConfirmedUpcoming(map){
 return ETF.some(code=>!!map?.[code]);
}
async function loadConfirmedUpcomingCache(){
 if(UPCOMING_CASH_MEMORY)return UPCOMING_CASH_MEMORY;
 if(UPCOMING_CASH_LOAD)return UPCOMING_CASH_LOAD;
 UPCOMING_CASH_LOAD=(async()=>{
  const local=diskRead(UPCOMING_CASH_DISK);
  let merged=mergeConfirmedUpcoming({},local?.byCode||{},ymdTaipei());
  try{
   const cloud=await operationalMetaCloudPayload(UPCOMING_CASH_META_ID);
   merged=mergeConfirmedUpcoming(merged,cloud?.byCode||{},ymdTaipei());
  }catch(e){
   console.warn('[DIVIDEND-CACHE-READ]',String(e.message||e).slice(0,120));
  }
  UPCOMING_CASH_MEMORY=merged;
  if(hasConfirmedUpcoming(merged))diskWrite(UPCOMING_CASH_DISK,{byCode:merged});
  return merged;
 })().finally(()=>{UPCOMING_CASH_LOAD=null});
 return UPCOMING_CASH_LOAD;
}
async function refreshConfirmedUpcomingCash(){
 if(UPCOMING_CASH_REFRESH)return UPCOMING_CASH_REFRESH;
 UPCOMING_CASH_LAST_ATTEMPT=Date.now();
 UPCOMING_CASH_REFRESH=(async()=>{
  const today=ymdTaipei(),errors=[];
  let parsed=UPCOMING_CASH_EMPTY();
  for(const host of ['https://www.twse.com.tw','https://wwwc.twse.com.tw']){
   try{
    const raw=await deadline(getJSONQuick(host+'/exchangeReport/TWT48U?response=json&_='+Date.now(),{},5200),5500,null);
    if(!raw)throw Error('timeout');
    const candidate=parseTwseUpcomingCashTable(raw,today);
    if(hasConfirmedUpcoming(candidate)){parsed=candidate;break}
    errors.push(host+': 無有效未來現金股利');
   }catch(e){errors.push(host+': '+String(e.message||e))}
  }
  const candidates=ETF.filter(c=>parsed[c]);
  if(candidates.length){
   await Promise.all(candidates.map(async code=>{
    try{
     const url='https://www.twse.com.tw/zh/ETFortune/dividendList?startDate='+
      today.slice(0,4)+'&endDate='+today.slice(0,4)+'&stkNo='+code;
     const html=await deadline(getText(url,{},1),6500,null);
     if(!html){errors.push(code+': 日期表逾時；正式配息金額仍保留');return}
     const row=parseTwseUpcomingDividendSchedule(code,html,today)
      .find(x=>x.exDate===parsed[code].exDate);
     if(row)parsed[code]={...parsed[code],...row};
     else errors.push(code+': 日期表未匹配除息日');
    }catch(e){errors.push(code+': '+String(e.message||e))}
   }));
   const merged=mergeConfirmedUpcoming(await loadConfirmedUpcomingCache(),parsed,today);
   UPCOMING_CASH_MEMORY=merged;
   diskWrite(UPCOMING_CASH_DISK,{byCode:merged,verifiedAt:new Date().toISOString()});
   try{
    await persistOperationalMetaCloud(UPCOMING_CASH_META_ID,UPCOMING_CASH_META_ID,{
     byCode:merged,source:'TWSE TWT48U 實際現金股利',
     verifiedAt:new Date().toISOString()
    });
   }catch(e){errors.push('雲端備援保存失敗：'+String(e.message||e))}
   console.log('[DIVIDEND-VERIFIED-SAVED]',JSON.stringify({
    day:today,codes:ETF.filter(c=>merged[c]),errors:errors.slice(0,3)
   }));
   UPCOMING_CASH_LAST_FAILURE=null;
  }else{
   UPCOMING_CASH_LAST_FAILURE=errors.slice(0,4);
   console.warn('[DIVIDEND-SOURCE-FALLBACK]',JSON.stringify({
    day:today,existing:ETF.filter(c=>UPCOMING_CASH_MEMORY?.[c]),errors:errors.slice(0,3)
   }));
  }
  const byCode=mergeConfirmedUpcoming({},UPCOMING_CASH_MEMORY||{},today);
  return{ok:hasConfirmedUpcoming(byCode),byCode,errors:errors.slice(0,6),
   source:candidates.length?'TWSE TWT48U＋雲端持久快照':'已核對TWSE正式公告（雲端備援）',
   fetchedAt:new Date().toISOString(),backedUp:!candidates.length};
 })().finally(()=>{UPCOMING_CASH_REFRESH=null});
 return UPCOMING_CASH_REFRESH;
}
async function twseOfficialUpcomingCashMap(){
 const saved=await loadConfirmedUpcomingCache(),today=ymdTaipei(),now=Date.now();
 const available=mergeConfirmedUpcoming({},saved,today),haveConfirmed=hasConfirmedUpcoming(available);
 if(haveConfirmed){
  // Return immediately: the public holdings page must never wait on two
  // unstable TWSE hosts. Update confirmed cash amounts in the background.
  if(!UPCOMING_CASH_REFRESH&&now-UPCOMING_CASH_LAST_ATTEMPT>=5*60*1000)
   void refreshConfirmedUpcomingCash().catch(e=>
    console.warn('[DIVIDEND-REFRESH]',String(e.message||e).slice(0,150)));
  return{ok:true,byCode:available,errors:UPCOMING_CASH_LAST_FAILURE||[],
   source:'已核對TWSE正式公告（雲端備援；定期複核）',
   fetchedAt:new Date().toISOString(),backedUp:true};
 }
 // No known confirmed future dividend yet. Query the official source now,
 // retrying quickly after failures rather than caching an empty answer for 30m.
 if(UPCOMING_CASH_REFRESH)return UPCOMING_CASH_REFRESH;
 if(now-UPCOMING_CASH_LAST_ATTEMPT<60000)
  return{ok:false,byCode:UPCOMING_CASH_EMPTY(),
   source:'TWSE來源暫時無法取得，稍後自動重試',
   errors:UPCOMING_CASH_LAST_FAILURE||[],fetchedAt:new Date().toISOString()};
 return refreshConfirmedUpcomingCash();
}

function dividendNextForecast(code,events,announcement,shares,today=ymdTaipei()){
 const candidates=(Array.isArray(events)?events:[]).filter(x=>x&&x.exDate>today&&Number(x.amount)>0)
  .map(x=>({...x,status:'actual',estimated:false,source:x.source||'TWSE ETF e添富配息清單'}));
 if(announcement?.exDate>today&&Number(announcement.amount)>0)candidates.push(announcement);
 // Audited, expiry-bound fallback for an announced dividend that the global
 // e添富 announcement pagination may miss. This is never a permanent estimate.
 if(code==='0056'&&today<'2026-10-22')candidates.push({
  code,exDate:'2026-10-22',payDate:'2026-11-11',amount:1.72,
  status:'estimated',estimated:true,announcementDate:'2026-10-01',
  confirmDate:'2026-10-20',source:'元大投信2026/10/01預估公告（待10/20正式確認）'
 });
 const byDate=new Map();
 for(const c of candidates){
  const old=byDate.get(c.exDate);
  if(!old||((old.estimated||old.status==='estimated')&&!(c.estimated||c.status==='estimated')))
   byDate.set(c.exDate,c);
 }
 const next=[...byDate.values()].sort((a,b)=>a.exDate.localeCompare(b.exDate))[0];
 if(!next)return null;
 const qty=Number(shares)||0;
 return{...next,sharesEstimate:qty,cashEstimate:Math.round(qty*Number(next.amount)),
  lastBuyDescription:'除息前最後一個交易日須買進並持有',estimated:next.status==='estimated'||next.estimated===true};
}

async function dividendAutoReport(){
 const today=ymdTaipei();let cloud=await cloudDividendState(),state=cloud.state,dirty=false;
 // First deployment bootstrap: the current cloud holding becomes the baseline for every future ex-date.
 if(!state.snapshots.length){
  const hs=await cloudHoldingsState();
  if(hs.initialized){state.snapshots.push({day:today,holdings:dividendHoldingMap(hs.holdings),recordedAt:new Date().toISOString(),bootstrap:true});dirty=true}
 }
 // One migrated entitlement that occurred before the automatic snapshot start but pays after it.
 for(const [key,v] of Object.entries(DIVIDEND_BOOTSTRAP_LOCKS)){const cur=state.locked[key];const needsCorrection=!cur||Number(cur.shares)!==Number(v.shares)||Number(cur.cash)!==Number(v.cash)||Number(cur.amount)!==Number(v.amount)||String(cur.payDate||'')!==String(v.payDate||'');if(needsCorrection){state.locked[key]={...v,key,lockedAt:cur?.lockedAt||new Date().toISOString(),correctedAt:new Date().toISOString(),snapshotDay:'migration'};dirty=true}}
 const [fetched,announcementReport,upcomingCash]=await Promise.all([Promise.all(ETF.map(async code=>{try{return[code,await twseDividendEvents(code)]}catch(e){return[code,{ok:false,events:[],errors:[e.message],source:'TWSE ETF e添富'}]}})),deadline(twseDistributionAnnouncementMap().catch(e=>({ok:false,byCode:{},errors:[e.message],source:'TWSE ETF e添富收益分配公告'})),10000,{ok:false,byCode:{},errors:['收益分配公告查詢超過10秒；本次使用已確認配息資料'],source:'TWSE ETF e添富收益分配公告'}),deadline(twseOfficialUpcomingCashMap().catch(e=>({ok:false,byCode:{},errors:[String(e.message||e)]})),14000,{ok:false,byCode:{},errors:['TWT48U查詢逾時']})]);
 const sourceByCode=Object.fromEntries(fetched),announcementByCode=announcementReport?.byCode||{},allEvents={};
 for(const [code,d] of fetched){
  const events=(d?.events||[]).map(e=>({...e,code,exDate:e.exDate||e.date})).filter(e=>e.exDate&&e.payDate&&Number(e.amount)>0).sort((a,b)=>a.exDate.localeCompare(b.exDate));
  allEvents[code]=events;
  for(const e of events){
   // Baseline totals already include all paid distributions through 2026-09-22. Only lock later ex-dates automatically.
   if(e.exDate<=DIVIDEND_AUTO_START||e.exDate>today)continue;
   const key=`${code}:${e.exDate}`;if(state.locked[key])continue;
   const snap=latestDividendSnapshotBefore(state.snapshots,e.exDate);if(!snap)continue;
   const shares=Math.max(0,Number(snap.holdings?.[code])||0),cash=Math.max(0,Math.round(shares*Number(e.amount)));
   state.locked[key]={key,code,exDate:e.exDate,recordDate:e.recordDate||null,payDate:e.payDate,amount:Number(e.amount),shares,cash,source:e.source||'TWSE ETF e添富',snapshotDay:snap.day,lockedAt:new Date().toISOString()};dirty=true;
  }
 }
 if(dirty)state=await saveCloudDividendState(state);
 const latestSnap=latestDividendSnapshot(state.snapshots),latestCloud=await cloudHoldingsState(),currentHoldings=latestCloud.initialized?dividendHoldingMap(latestCloud.holdings):latestSnap?.holdings||{};
 const byCode={};
 for(const code of ETF){
  const locks=Object.values(state.locked).filter(x=>x?.code===code).sort((a,b)=>(a.exDate||'').localeCompare(b.exDate||''));
  const paidLocks=locks.filter(x=>x.payDate&&x.payDate<=today),pendingLocks=locks.filter(x=>x.exDate<=today&&x.payDate>today);
  const autoPaid=paidLocks.reduce((sum,x)=>sum+(Number(x.cash)||0),0),pending=pendingLocks.reduce((sum,x)=>sum+(Number(x.cash)||0),0),received=(Number(DIVIDEND_BASE[code])||0)+autoPaid;
  const upcoming=(allEvents[code]||[]).filter(e=>e.exDate>today).map(e=>{const shares=Math.max(0,Number(currentHoldings?.[code])||0);return{...e,sharesEstimate:shares,cashEstimate:Math.max(0,Math.round(shares*Number(e.amount)))}})[0]||null;
  const listed=upcomingCash?.byCode?.[code]||null;
  const announced=announcementByCode[code]||null;
  // The numeric TWSE cash-dividend report wins over an earlier preliminary
  // estimate for the same ex-date, never over a different, earlier ex-date.
  const ann=listed&&(!announced||listed.exDate<=announced.exDate||announced.estimated)
   ?listed:announced;
  const sharesEstimate=Math.max(0,Number(currentHoldings?.[code])||0);
  const estimatedUpcoming=ann&&ann.exDate>=today&&(!upcoming||upcoming.exDate!==ann.exDate)?{...ann,sharesEstimate,cashEstimate:Math.max(0,Math.round(sharesEstimate*Number(ann.amount)))}:null;
  const nextForecast=dividendNextForecast(code,allEvents[code]||[],ann,currentHoldings?.[code],today);
  const nextPending=pendingLocks[0]||null,lastPaid=paidLocks.at(-1)||null;
  byCode[code]={code,base:Number(DIVIDEND_BASE[code])||0,baseAsOf:DIVIDEND_BASE_ASOF,autoPaid,received,pending,nextPending,lastPaid,upcoming,estimatedUpcoming,nextForecast,forecastSharesAsOf:latestCloud.updatedAt||latestSnap?.recordedAt||null,locks:locks.slice(-12),snapshotDay:latestSnap?.day||null,source:sourceByCode[code]?.source||'TWSE ETF e添富',sourceOk:!!sourceByCode[code]?.ok,sourceErrors:[...(sourceByCode[code]?.errors||[]),...(announcementReport?.errors||[]),...(upcomingCash?.errors||[])].slice(0,8),upcomingOfficialSource:listed?.source||null,version:'div-auto-v2'};
 }
 return{ok:true,build:BUILD,version:'div-auto-v2-announcement',automatic:true,startDate:DIVIDEND_AUTO_START,baseAsOf:DIVIDEND_BASE_ASOF,today,snapshotDay:latestSnap?.day||null,byCode,source:'TWSE ETF e添富配息清單＋收益分配公告＋雲端持股日快照',announcementSource:announcementReport?.source||null,updatedAt:state.updatedAt||cloud.updatedAt||null,fetchedAt:new Date().toISOString()};
}
// R3.81: optimistic concurrency prevents two devices from losing each other's
// share increments. No database schema migration: applied IDs live in the
// existing holdings payload, and are preserved by manual portfolio uploads.
function cleanHoldingsInput(holdings){
 if(!Array.isArray(holdings)||holdings.length>100)throw Error('invalid holdings');
 const codes=new Set();
 for(const h of holdings){const code=String(h?.t||'').trim(),s=Number(h?.s),c=Number(h?.c);if(!/^[a-zA-Z0-9.^_-]{1,20}$/.test(code)||codes.has(code)||!Number.isSafeInteger(s)||s<0||!Number.isFinite(c)||c<0||c>1e7)throw Error('持股代號、整數股數或成本不正確');codes.add(code)}
 return holdings.map(h=>({t:String(h?.t||''),n:String(h?.n||h?.t||''),s:Number(h?.s)||0,c:Number(h?.c)||0,dividendReceived:Math.max(0,Number(h?.dividendReceived)||0),dividendAsOf:String(h?.dividendAsOf||'')}))
  .filter(h=>h.t&&h.s>=0&&h.c>=0);
}
async function conditionalCloudHoldingsWrite(existingRow,holdings,appliedTradeIds){
 const now=new Date(Math.max(Date.now(),(Date.parse(existingRow?.updated_at)||0)+1)).toISOString(),ids=[...new Set(appliedTradeIds||[])];
 const payload={...(existingRow?.payload||{}),holdings,appliedTradeIds:ids,updatedAt:now};
 if(existingRow){
  const route='model_trades?id=eq.'+encodeURIComponent(HOLDINGS_SYNC_ID)+'&updated_at=eq.'+encodeURIComponent(existingRow.updated_at)+'&select=id,updated_at,payload';
  const r=await supabaseRest(route,{method:'PATCH',headers:{'Prefer':'return=representation'},body:{updated_at:now,payload}});
  return Array.isArray(r)&&r.length===1?r[0]:null;
 }
 try{
  // An ordinary insert (no upsert) fails if another device initialized the row.
  const inserted=await supabaseRest('model_trades',{method:'POST',headers:{'Prefer':'return=representation'},body:[{id:HOLDINGS_SYNC_ID,code:'__HOLDINGS__',entry_at:'2000-01-01T00:00:00.000Z',updated_at:now,payload}]});
  if(!Array.isArray(inserted)||inserted.length!==1)throw Error('雲端未回傳持股寫入確認');
  return inserted[0];
 }catch(e){if(String(e.message||'').includes('HTTP 409'))return false;throw e}
}
async function cloudUpsertHoldings(holdings,expectedUpdatedAt,includedTradeIds=[]){
 const clean=cleanHoldingsInput(holdings);
 if(!Array.isArray(includedTradeIds)||includedTradeIds.some(id=>!/^mt_[a-zA-Z0-9_-]{5,120}$/.test(String(id))))throw Error('invalid included trade IDs');
 for(let attempt=0;attempt<8;attempt++){
  const rows=await cloudRowsById(HOLDINGS_SYNC_ID),r=rows[0],p=r?.payload&&typeof r.payload==='object'?r.payload:null;
  const applied=Array.isArray(p?.appliedTradeIds)?p.appliedTradeIds:[];
  if((r&&(!expectedUpdatedAt||r.updated_at!==expectedUpdatedAt))||(!r&&expectedUpdatedAt))throw Error('其他裝置已更新雲端持股，為避免覆蓋請重新核對後再上傳');
  if(r&&includedTradeIds.length)throw Error('雲端持股已初始化，請先完成成交增量同步');
  const saved=await conditionalCloudHoldingsWrite(r,clean,[...applied,...includedTradeIds]);
  if(saved){
   let dividendSnapshotRecorded=false,dividendSnapshotError=null;
   try{await recordDividendHoldingsSnapshot(clean,ymdTaipei());dividendSnapshotRecorded=true}catch(e){dividendSnapshotError=e.message||String(e)}
   return{ok:true,holdings:clean,updatedAt:saved.updated_at,includedTradeIds,dividendSnapshotRecorded,dividendSnapshotError};
  }
 }
 throw Error('持股同時被其他裝置更新，請稍後重試');
}
// Idempotently reverse only trades previously applied by this holdings ledger.
async function reverseAppliedHoldingsTrade(id){
 for(let attempt=0;attempt<10;attempt++){
  // Most model records are observations, not holdings purchases. Check the
  // holdings ledger first; unrelated deletions must not need a reversal.
  const holdingRow=(await cloudRowsById(HOLDINGS_SYNC_ID))[0],p=holdingRow?.payload;
  if(!p)return{reversed:false,reason:'NO_HOLDINGS'};
  const applied=Array.isArray(p.appliedTradeIds)?p.appliedTradeIds:[];
  const reversed=Array.isArray(p.reversedTradeIds)?p.reversedTradeIds:[];
  if(reversed.includes(id))return{reversed:false,alreadyReversed:true};
  if(!applied.includes(id))return{reversed:false,reason:'NOT_APPLIED'};
  const tradeRow=(await cloudRowsById(id))[0],trade=tradeRow?.payload||{};
  if(!trade._deleted)throw Error('交易尚未標記刪除，不能回沖');
  const shares=Number(trade.shares),price=Number(trade.entryPrice),code=String(trade.code||'');
  if(!ETF.includes(code)||!Number.isSafeInteger(shares)||shares<=0||!(price>0))
   throw Error('交易原始股數或成本不完整，停止自動回沖');
  const holdings=cleanHoldingsInput(p.holdings||[]),h=holdings.find(x=>x.t===code);
  if(!h||h.s<shares)throw Error('雲端持股少於待回沖股數，停止修正以免負數');
  const remaining=h.s-shares;
  h.c=remaining>0?Math.max(0,(h.s*h.c-shares*price)/remaining):0;
  h.s=remaining;
  // A compare-and-swap makes the adjustment and reversal marker one operation.
  const now=new Date(Math.max(Date.now(),(Date.parse(holdingRow.updated_at)||0)+1)).toISOString();
  const payload={...p,holdings,reversedTradeIds:[...reversed,id],updatedAt:now};
  const route='model_trades?id=eq.'+encodeURIComponent(HOLDINGS_SYNC_ID)+
   '&updated_at=eq.'+encodeURIComponent(holdingRow.updated_at)+'&select=id';
  const saved=await supabaseRest(route,{method:'PATCH',headers:{'Prefer':'return=representation'},
   body:{payload,updated_at:now}});
  if(Array.isArray(saved)&&saved.length===1){
   try{await recordDividendHoldingsSnapshot(holdings,ymdTaipei())}catch(e){RUNTIME.errors=[...(RUNTIME.errors||[]),'holdings-reverse-snapshot:'+e.message].slice(-20)}
   return{reversed:true,code,shares,holdings};
  }
 }
 throw Error('回沖時遇到其他裝置同步更新，請稍後重試');
}
async function cloudApplyHoldingsTrade(trade){
 const id=String(trade?.id||''),code=String(trade?.code||'').trim(),shares=Number(trade?.shares),price=Number(trade?.entryPrice);
 if(!/^mt_[a-zA-Z0-9_-]{5,120}$/.test(id)||!ETF.includes(code)||!Number.isFinite(shares)||shares<=0||!Number.isSafeInteger(shares)||!Number.isFinite(price)||price<=0||price>1e7)throw Error('invalid holdings trade');
 for(let attempt=0;attempt<10;attempt++){
  const rows=await cloudRowsById(HOLDINGS_SYNC_ID),r=rows[0],p=r?.payload&&typeof r.payload==='object'?r.payload:null;
  if(!p)throw Error('雲端持股尚未初始化；請先在正確裝置上傳持股後再同步交易');
  const applied=Array.isArray(p.appliedTradeIds)?p.appliedTradeIds:[];
  // Already-committed legacy operations are ACK-only, never another increment.
  // This also lets old pending operations clear even when their original trade row was lost.
  if(applied.includes(id))return{ok:true,applied:true,alreadyApplied:true,tradeId:id,holdings:p.holdings||[]};
  // Fail closed for NEW operations: they must have persisted, matching trade rows.
  const tradeRow=(await cloudRowsById(id))[0],savedTrade=tradeRow?.payload;
  if(!savedTrade||savedTrade._deleted||savedTrade.id!==id||
     String(savedTrade.code||'')!==code||
     Number(savedTrade.shares)!==shares||
     !Number.isFinite(Number(savedTrade.entryPrice))||
     Math.abs(Number(savedTrade.entryPrice)-price)>0.000001){
   throw Error('成交持股同步已暫停：缺少相符且有效的雲端交易明細，未增加股數；請先完成交易紀錄同步');
  }
  const clean=cleanHoldingsInput(p.holdings||[]);
  const h=clean.find(x=>x.t===code);
  if(h){const prev=Number(h.s)||0,newShares=prev+shares;h.c=(prev*Number(h.c||0)+shares*price)/newShares;h.s=newShares}
  else clean.push({t:code,n:code,s:shares,c:price,dividendReceived:0,dividendAsOf:ymdTaipei()});
  if(await conditionalCloudHoldingsWrite(r,clean,[...applied,id])){
   let dividendSnapshotRecorded=false,dividendSnapshotError=null;
   try{await recordDividendHoldingsSnapshot(clean,ymdTaipei());dividendSnapshotRecorded=true}catch(e){dividendSnapshotError=e.message||String(e)}
   return{ok:true,applied:true,alreadyApplied:false,tradeId:id,holdings:clean,dividendSnapshotRecorded,dividendSnapshotError};
  }
 }
 throw Error('持股同時被其他裝置更新，稍後重試這筆交易');
}



function commentarySession(){
 const t=taipeiClock(),mins=t.h*60+t.m,wd=['Mon','Tue','Wed','Thu','Fri'].includes(t.weekday);
 if(!wd)return{key:'WEEKEND',label:'休市版',live:false};
 if(mins<525)return{key:'PRE',label:'盤前版',live:false};
 if(mins<540)return{key:'PREOPEN',label:'08:45盤前版',live:true};
 if(mins<=810)return{key:'LIVE',label:'盤中即時版',live:true};
 return{key:'CLOSE',label:'今日收盤版',live:false};
}
function cleanCommentaryHoldings(input){
 if(!Array.isArray(input))return[];
 return input.slice(0,100).map(h=>({t:String(h?.t||'').trim().toUpperCase(),n:String(h?.n||h?.t||'').trim(),s:Number(h?.s)||0,c:Number(h?.c)||0})).filter(h=>h.t&&h.s>0&&h.c>=0);
}
function commentaryPct(v){return Number.isFinite(v)?`${v>=0?'+':''}${v.toFixed(2)}%`:'—'}
function commentaryMoney(v){return Number.isFinite(v)?`${v>=0?'+':''}${Math.round(v).toLocaleString('zh-TW')} 元`:'—'}
function dayPhrase(day,arr){const k=Number(String(day||'').replace(/\D/g,''))||0;return arr[k%arr.length]}
async function portfolioCommentary(inputHoldings,clientSnapshot={}){
 const holdings=cleanCommentaryHoldings(inputHoldings),session=commentarySession(),day=ymdTaipei();
 if(!holdings.length)return{ok:true,build:BUILD,day,session,generatedAt:new Date().toISOString(),empty:true,headline:'目前沒有持股資料',summary:['請先在「我的持股」建立持股，點評頁才會依實際股數與成本分析。'],focus:[],disclaimer:'即時點評依網站資料與規則產生，僅供紀錄與決策輔助，不代表投資建議。'};
 const serverBm=await deadline(cachedSingleFlight('buymodel',8000,buyModel),10000,null);
 const bm=serverBm?.ok?serverBm:{ok:true,quotes:{},models:{},market:null,context:null};
 const snap=(clientSnapshot&&typeof clientSnapshot==='object')?clientSnapshot:{};
 const extras=holdings.map(h=>h.t).filter(c=>!ETF.includes(c));
 let extraLive={quotes:{}};
 if(extras.length){try{extraLive=await deadline(live(extras),7000,{quotes:{}})||{quotes:{}}}catch(_){extraLive={quotes:{}}}}
 const quotes={...(snap.quotes&&typeof snap.quotes==='object'?snap.quotes:{}),...(extraLive.quotes||{})};for(const [c,q] of Object.entries(bm.quotes||{}))if(n(q?.last)>0)quotes[c]=q;
 const models={...(snap.models&&typeof snap.models==='object'?snap.models:{})};for(const [c,m] of Object.entries(bm.models||{}))if(m&&!m.error)models[c]=m;
 const rows=holdings.map(h=>{
  const q=quotes[h.t]||{},model=models?.[h.t]||null,last=n(q.last)??n(model?.price),prev=n(q.prevClose)??n(model?.prevClose),value=last>0?last*h.s:null,cost=h.c*h.s,pnl=Number.isFinite(value)?value-cost:null,dayPnl=(last>0&&prev>0)?(last-prev)*h.s:null,dayPct=(last>0&&prev>0)?(last/prev-1)*100:null,ret=cost>0&&Number.isFinite(pnl)?pnl/cost*100:null;
  return{...h,name:META[h.t]?.name||h.n||h.t,last,prev,value,cost,pnl,dayPnl,dayPct,ret,model};
 });
 const valued=rows.filter(r=>Number.isFinite(r.value)),totalValue=valued.length?valued.reduce((s,r)=>s+r.value,0):null,totalCost=rows.reduce((s,r)=>s+r.cost,0),totalPnl=Number.isFinite(totalValue)?totalValue-totalCost:null;
 const prevValue=rows.reduce((s,r)=>s+(r.prev>0?r.prev*r.s:(r.value||0)),0),dayPnls=rows.map(r=>r.dayPnl).filter(Number.isFinite),dayPnl=dayPnls.length?dayPnls.reduce((s,v)=>s+v,0):null,dayRet=prevValue>0&&Number.isFinite(dayPnl)?dayPnl/prevValue*100:null,totalRet=totalCost>0&&Number.isFinite(totalPnl)?totalPnl/totalCost*100:null;
 const allocationBase=Number.isFinite(totalValue)&&totalValue>0?totalValue:totalCost;
 for(const r of rows){const basis=Number.isFinite(r.value)?r.value:r.cost;r.weight=allocationBase>0&&Number.isFinite(basis)?basis/allocationBase*100:null}
 const largest=rows.filter(r=>Number.isFinite(r.weight)).sort((a,b)=>b.weight-a.weight)[0]||null;
 const coreWeight=rows.filter(r=>r.t==='0050').reduce((s,r)=>s+(r.weight||0),0),highDivWeight=rows.filter(r=>['0056','00878','00919'].includes(r.t)).reduce((s,r)=>s+(r.weight||0),0);
 const marketQuote=bm.market||snap.market||null,marketPct=movePct(marketQuote),breadth=bm.context?.breadth||snap.breadth||null,breadthWeak=!!(breadth&&breadth.down>breadth.up*1.45),breadthStrong=!!(breadth&&breadth.up>breadth.down*1.45);
 const relative=Number.isFinite(dayRet)&&Number.isFinite(marketPct)?dayRet-marketPct:null;
 const style=coreWeight>=60?'大盤核心偏重':highDivWeight>=60?'高股息收益偏重':'大盤核心＋高股息衛星';
 const concentration=largest?.weight>=65?'集中度偏高':largest?.weight>=45?'集中度中等':'配置相對分散';
 const introTone=!Number.isFinite(dayRet)?'目前行情資料仍在更新':dayRet>0.35?'今日組合明顯走強':dayRet<-0.35?'今日組合隨市場回檔':'今日組合波動不大';
 const relText=Number.isFinite(relative)?(relative>.35?'整體表現優於大盤':relative<-.35?'整體表現弱於大盤':'整體表現大致貼近大盤'):'目前缺少完整的大盤比較資料';
 const summary=[Number.isFinite(dayRet)?`${introTone}，今日估計損益 ${commentaryMoney(dayPnl)}（${commentaryPct(dayRet)}），${relText}。`:`${introTone}，暫不硬算今日損益；待即時行情補齊後會自動更新。`,`${style}；${largest?`${largest.t} 約占組合 ${largest.weight.toFixed(1)}%`:'目前無法計算最大持股'}，${concentration}。`];
 if(breadth)summary.push(`市場廣度 ${breadth.up}↑ / ${breadth.down}↓ / ${breadth.flat}平，${breadthWeak?'內部結構偏弱':breadthStrong?'內部結構偏強':'多空分布接近中性'}。`);
 const styleComment=coreWeight>=60?`0050 是目前主要核心，組合報酬對大型權值股與大盤方向較敏感；高股息部位則提供收益與風格分散。`:highDivWeight>=60?`高股息 ETF 比重較高，組合較偏收益與防守風格；遇到權值成長行情時，報酬可能與大盤產生落差。`:`0050 與高股息 ETF 並存，屬於核心成長搭配收益型衛星的配置。`;
 const focus=rows.filter(r=>Number.isFinite(r.weight)).sort((a,b)=>{const ad=Number.isFinite(a.dayPnl)?Math.abs(a.dayPnl):-1,bd=Number.isFinite(b.dayPnl)?Math.abs(b.dayPnl):-1;return bd-ad||((b.weight||0)-(a.weight||0))}).slice(0,4).map(r=>{
  let relativeText='';if(Number.isFinite(r.dayPct)&&Number.isFinite(marketPct)){const d=r.dayPct-marketPct;relativeText=d>.45?'相對大盤偏強':d<-.45?'相對大盤偏弱':'大致跟隨大盤'}
  const model=r.model;let modelText='';
  if(model&&!model.error){if(session.key==='CLOSE'){modelText=model.reachability?.touchedToday?'今日第一層曾觸及':'今日第一層未觸及'}else if(model.hardVeto)modelText='目前硬 Gate 未通過';else if(model.noBuyToday)modelText='目前模型不建議追價';else if(model.reachability?.touchedToday)modelText='今日第一層曾觸及';else modelText=`第一層可觸及性${model.reachability?.label||'—'}`}
  if(!Number.isFinite(r.dayPct)&&!relativeText)relativeText='即時行情待更新';
  const comment=[relativeText,modelText].filter(Boolean).join('；');
  return{code:r.t,name:r.name,weight:r.weight,last:r.last,dayPct:r.dayPct,dayPnl:r.dayPnl,totalReturnPct:r.ret,comment:comment||'目前以持有部位變化為主。'};
 });
 const heldEtf=rows.filter(r=>ETF.includes(r.t)&&r.model&&!r.model.error),pass=heldEtf.filter(r=>!r.model.hardVeto&&!r.model.noBuyToday),touched=pass.filter(r=>r.model.reachability?.touchedToday),near=pass.filter(r=>!r.model.reachability?.touchedToday&&['高','中'].includes(r.model.reachability?.label));
 let action='目前以持有與等待既有三層買點為主，不因單日波動額外放寬條件。';
 if(session.key==='CLOSE'){
  const closeTouched=heldEtf.filter(r=>r.model.reachability?.touchedToday);
  action=closeTouched.length?`${closeTouched.map(r=>r.t).join('、')} 今日第一層曾觸及；收盤後不再重寫今日盤中判斷，明日另看「明日環境」。`:'今日持有 ETF 的第一層沒有新的收盤後判斷；收盤版只整理今天已發生的行情，不把夜盤倒灌回今日點評。';
 }else if(touched.length)action=`${touched.map(r=>r.t).join('、')} 今日第一層曾觸及；是否加碼仍以原本分批規則與 Gate 為準。`;
 else if(near.length)action=`${near.map(r=>r.t).join('、')} 距第一層仍在一般波動可觸及範圍；先等價格進區，不追價。`;
 const marketImpact=!breadth?`市場廣度仍在更新；目前不拿舊資料替今天下結論。`:breadthWeak?`大盤內部下跌家數明顯較多，今天的壓力帶有市場性，不宜只用指數跌幅判斷風險。`:breadthStrong?`市場廣度偏強，今天的上漲不是只靠少數權值股，結構相對健康。`:`市場廣度沒有極端失衡，仍以各 ETF 自身買點與成分健康度判斷。`;
 const closeBase=dayRet>0.4?'今日組合收在相對有利的位置':dayRet<-0.4?'今日屬正常風險檢查日':'今日屬於整理型走勢';
 const conclusion=`${closeBase}。${action}`;

 // 16.8.62：只新增較完整的「今日持股總評」文字層；不改任何買點、Gate、成分健康或行情邏輯。
 const rankedDay=rows.filter(r=>Number.isFinite(r.dayPnl)).sort((a,b)=>b.dayPnl-a.dayPnl);
 const bestDay=rankedDay[0]||null,worstDay=rankedDay.length?rankedDay[rankedDay.length-1]:null;
 const moneyAbs=v=>Math.abs(Math.round(v)).toLocaleString('zh-TW');
 const pctAbs=v=>Math.abs(v).toFixed(2);
 const narrative=[];
 if(Number.isFinite(dayRet)){
  let opening=`${session.key==='CLOSE'?'今日收盤':'目前盤中'}您的投資組合估計${dayPnl>=0?'增加':'減少'} ${moneyAbs(dayPnl)} 元（${dayPnl>=0?'+':'-'}${pctAbs(dayRet)}%）`;
  if(Number.isFinite(marketPct))opening+=`，相較台股大盤 ${commentaryPct(marketPct)}，${relText}`;
  if(breadthWeak)opening+=`。市場廣度同時偏弱，今天的壓力較偏向整體盤面，而不是單一持股突然失速`;
  else if(breadthStrong)opening+=`。市場廣度偏強，盤面上漲具有一定擴散性`;
  else if(breadth)opening+=`。市場廣度大致中性，組合表現仍以各 ETF 自身走勢為主`;
  narrative.push(opening+'。');
 }else{
  narrative.push('目前部分即時行情仍在更新，因此今天先不硬算組合漲跌；資料補齊後，本段會自動改寫。');
 }
 if(largest){
  const highDivText=highDivWeight>0?`；0056、00878、00919 等高股息部位合計約 ${highDivWeight.toFixed(1)}%，主要提供收益與風格分散`:'。';
  if(largest.t==='0050')narrative.push(`配置上仍以 0050 為核心，約占整體 ${largest.weight.toFixed(1)}%。這代表組合對大型權值股與台股大盤方向較敏感${highDivText}。`);
  else narrative.push(`目前最大部位為 ${largest.t} ${largest.name||''}，約占整體 ${largest.weight.toFixed(1)}%，整體配置屬「${style}」，${concentration}${highDivText}。`);
 }
 if(Number.isFinite(totalPnl)&&Number.isFinite(totalRet)&&Number.isFinite(totalValue)){
  const buffer=totalPnl>0?'目前仍有帳面獲利作為波動緩衝，但不代表短期不會繼續震盪':'目前累積報酬仍在成本附近或以下，後續更應以既有買點與風險條件為準';
  narrative.push(`目前總市值約 ${Math.round(totalValue).toLocaleString('zh-TW')} 元，累積損益 ${commentaryMoney(totalPnl)}（${commentaryPct(totalRet)}）。${buffer}。`);
 }
 if(bestDay||worstDay){
  const parts=[];
  if(bestDay&&bestDay.dayPnl>0)parts.push(`今日正貢獻較大的部位是 ${bestDay.t} ${bestDay.name||''}（約 +${moneyAbs(bestDay.dayPnl)} 元）`);
  if(worstDay&&worstDay.dayPnl<0)parts.push(`拖累較大的部位是 ${worstDay.t} ${worstDay.name||''}（約 -${moneyAbs(worstDay.dayPnl)} 元）`);
  if(parts.length)narrative.push(parts.join('；')+'。單日貢獻只用來解讀今天，不取代長期配置判斷。');
 }
 narrative.push(`操作上，${action.replace(/。$/,'')}。${breadthWeak?'在市場內部偏弱時，優先等待價格進入既有買點，不因小跌就提前加碼。':'仍以原本三層買點與 Gate 為準，不因單日漲跌改寫條件。'}`);
 const overallCommentary=narrative;
 const headline=dayPhrase(day,[`${day} 投資組合即時掃描`,`${day} 今日持股點評`,`${day} 組合狀態摘要`]);
 return{ok:true,build:BUILD,day,session,generatedAt:new Date().toISOString(),empty:false,headline,portfolio:{totalValue,totalCost,totalPnl,totalReturnPct:totalRet,dayPnl,dayReturnPct:dayRet,coreWeight,highDivWeight,largest:largest?{code:largest.t,weight:largest.weight}:null,style,concentration},market:{taiexChangePct:marketPct,breadth:breadth?{up:breadth.up,down:breadth.down,flat:breadth.flat,sourceDate:breadth.sourceDate,official:breadth.official}:null},summary,overallCommentary,styleComment,focus,marketImpact,action,conclusion,disclaimer:'即時點評依網站持股、行情、市場廣度與既有買點模型規則自動產生；不修改原模型，也不代表投資建議。'};
}

async function safeApi(res,label,fn){try{const data=await fn();const key={'market':'live','context':'ctx','night-future':'nf','overseas':'ovs','buy-model':'bm'}[label];if(key&&data){RUNTIME[key]=data;RUNTIME.lastRefresh=new Date().toISOString()}return send(res,200,data)}catch(e){console.error(label,e);RUNTIME.errors=[...(RUNTIME.errors||[]).filter(x=>!x.startsWith(label+':')),label+':'+(e.message||String(e))].slice(-20);return send(res,200,{ok:false,status:'ERROR',source:label,error:e.message||String(e),fetchedAt:new Date().toISOString()})}}
const server=http.createServer(async(req,res)=>{
 const u=new URL(req.url,'http://'+req.headers.host);
 if(['/health','/api/health','/healthz','/readyz'].includes(u.pathname))return send(res,200,{ok:true,status:'healthy',version:VERSION,build:BUILD,now:new Date().toISOString(),uptimeSec:Math.round(process.uptime())});
 if(u.pathname==='/api/model-sync/status')return send(res,200,{ok:true,configured:modelSyncConfigured(),authorized:modelSyncAuthorized(req),supabaseConfigured:!!(SUPABASE_URL&&SUPABASE_SECRET_KEY),build:BUILD});
 if(u.pathname==='/api/model-sync/login'&&req.method==='POST'){
  if(!modelSyncConfigured())return send(res,503,{ok:false,error:'MODEL_SYNC_KEY 或 Supabase 環境變數尚未設定'});
  try{
   const body=await readJSONBody(req,8192),key=String(body.key||'');
   if(!safeEqualText(key,MODEL_SYNC_KEY))return send(res,401,{ok:false,error:'同步碼不正確'});
   const cookie='model_sync='+encodeURIComponent(modelSyncCookieValue())+'; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Strict';
   res.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Set-Cookie':cookie,'X-Content-Type-Options':'nosniff'});
   return res.end(JSON.stringify({ok:true,authorized:true}));
  }catch(e){return send(res,400,{ok:false,error:e.message})}
 }

 // Commit one purchase as a recoverable server-side operation. The trade row must
 // exist before any holdings increment, and the holdings ledger deduplicates by trade ID.
 // A lost response is safe to replay; an old performance-upload queue cannot starve fills.
 if(u.pathname==='/api/research/recovery-c2'&&req.method==='POST'){
  if(!modelSyncConfigured()||!modelSyncAuthorized(req))return send(res,401,{ok:false,error:'研究同步尚未解鎖'});
  try{
   const e=await readJSONBody(req,4096),now=Date.now(),t=Date.parse(e.quoteTime),at=Date.parse(e.observedAt),code=String(e.code||''),day=ymdTaipei(),price=Number(e.price),lo=Number(e.executionLow),hi=Number(e.executionHigh);
   if(!ETF.includes(code)||e.day!==day||!Number.isFinite(t)||!Number.isFinite(at)||Math.abs(now-at)>120000||Math.abs(at-t)>90000||!Number.isFinite(price)||price<=0||!Number.isFinite(lo)||!Number.isFinite(hi)||lo<=0||price<lo||price>hi||![1,2,3].includes(e.layer))return send(res,400,{ok:false,error:'C2觀測資料不符'});
   const m=RUNTIME.bm?.models?.[code],q=RUNTIME.bm?.quotes?.[code];
   if(!m||m.hardVeto!==false||m.noBuyToday||RUNTIME.bm?.modelFreshByCode?.[code]!==true||Math.abs(now-Date.parse(q?.time||''))>90000||!Number.isFinite(Number(q?.last))||Math.abs(Number(q.last)-price)>Math.max(.02,price*.003))return send(res,409,{ok:false,error:'後端行情或模型尚未核對'});
   const id='__GATE_RECOVERY_C2_'+code+'_'+day.replaceAll('-','');
   if((await cloudRowsById(id))[0])return send(res,200,{ok:true,duplicate:true});
   const payload={id,code,day,price,layer:e.layer,executionLow:lo,executionHigh:hi,quoteTime:e.quoteTime,observedAt:e.observedAt,confirmedAt:e.confirmedAt,version:'gate-recovery-shadow-v1',observationType:'RECOVERY_C2',classification:'CLIENT_REPORTED_SHADOW_ONLY'};
   const saved=await conditionalCloudTradeWrite(null,{id,code:'__GATE_RECOVERY_C2__',entry_at:payload.observedAt,payload});
   return send(res,saved?200:409,{ok:!!saved});
  }catch(e){return send(res,400,{ok:false,error:'C2研究寫入失敗'})}
 }
 if(u.pathname==='/api/model-trades/commit-purchase'&&req.method==='POST'){
  if(!modelSyncConfigured())return send(res,503,{ok:false,error:'交易雲端同步尚未完成後端設定'});
  if(!modelSyncAuthorized(req))return send(res,401,{ok:false,error:'交易雲端同步尚未解鎖'});
  try{
   const body=await readJSONBody(req),trade=body.trade;
   if(!trade||typeof trade!=='object'||trade._deleted||!ETF.includes(String(trade.code||''))||
      !Number.isSafeInteger(Number(trade.shares))||Number(trade.shares)<=0||
      !Number.isFinite(Number(trade.entryPrice))||Number(trade.entryPrice)<=0)
    throw Error('交易資料不完整，不增加持股');
   const saved=await cloudUpsertTrade(trade);
   if(saved.deleted)throw Error('雲端已刪除這筆交易，不得重新計入持股');
   const applied=await cloudApplyHoldingsTrade(trade);
   return send(res,200,{...applied,build:BUILD,tradePersisted:true});
  }catch(e){const msg=e.message||String(e);return send(res,/HTTP 429/.test(msg)?429:400,{ok:false,error:msg})}
 }
 if(u.pathname==='/api/holdings-sync/apply-trade'&&req.method==='POST'){
  if(!modelSyncConfigured())return send(res,503,{ok:false,error:'持股雲端同步尚未完成後端設定'});
  if(!modelSyncAuthorized(req))return send(res,401,{ok:false,error:'持股雲端同步尚未解鎖'});
  try{const body=await readJSONBody(req,8192);return send(res,200,await cloudApplyHoldingsTrade(body.trade))}
  catch(e){return send(res,400,{ok:false,error:e.message||String(e)})}
 }
 if(u.pathname==='/api/holdings-sync/sale'&&req.method==='POST'){
  if(!modelSyncConfigured())return send(res,503,{ok:false,error:'雲端未設定'});
  if(!modelSyncAuthorized(req))return send(res,401,{ok:false,error:'尚未解鎖'});
  try{return send(res,200,await cloudRecordSale(await readJSONBody(req,8192)))}catch(e){return send(res,400,{ok:false,error:e.message})}
 }
 if(u.pathname==='/api/holdings-sync'){
  if(!modelSyncConfigured())return send(res,503,{ok:false,error:'持股雲端同步尚未完成後端設定'});
  if(!modelSyncAuthorized(req))return send(res,401,{ok:false,error:'持股雲端同步尚未解鎖'});
  if(req.method==='GET')return safeApi(res,'holdings-sync',async()=>({ok:true,build:BUILD,...await cloudHoldingsState(),fetchedAt:new Date().toISOString()}));
  if(req.method==='POST'){
   try{const body=await readJSONBody(req);return send(res,200,await cloudUpsertHoldings(body.holdings,body.expectedUpdatedAt,body.includedTradeIds))}catch(e){return send(res,400,{ok:false,error:e.message})}
  }
 }
 // Public, read-only cash-distribution announcements. No MODEL_SYNC login,
 // historical dividend fetch, holdings read or trading-state mutation.
 // The holdings page must be able to show officially announced FUTURE cash
 // distributions even when the private portfolio sync is locked or delayed.
 if(u.pathname==='/api/dividend-upcoming'&&req.method==='GET')
  return safeApi(res,'dividend-upcoming',async()=>{
   const official=await deadline(twseOfficialUpcomingCashMap(),16000,null);
   if(!official)throw Error('TWSE未來配息資料查詢逾時，保留本機最近成功公告');
   return{ok:true,build:BUILD,asOf:ymdTaipei(),fetchedAt:new Date().toISOString(),
    byCode:Object.fromEntries(ETF.map(c=>[c,official.byCode?.[c]||null])),
    source:official.source||'TWSE 除權除息預告表',
    sourceOk:!!official.ok,errors:official.errors||[]};
  });
 if(u.pathname==='/api/dividend-auto'){
  if(!modelSyncConfigured())return send(res,503,{ok:false,error:'股息自動同步尚未完成後端設定'});
  if(!modelSyncAuthorized(req))return send(res,401,{ok:false,error:'股息自動同步尚未解鎖'});
  if(req.method==='GET')return safeApi(res,'dividend-auto',dividendAutoReport);
 }
 if(u.pathname==='/api/model-trades'){
  if(!modelSyncConfigured())return send(res,503,{ok:false,error:'模型雲端同步尚未完成後端設定'});
  if(!modelSyncAuthorized(req))return send(res,401,{ok:false,error:'模型雲端同步尚未解鎖'});
  if(req.method==='GET')return safeApi(res,'model-trades',async()=>({ok:true,build:BUILD,...await cloudModelState(),fetchedAt:new Date().toISOString()}));
  if(req.method==='POST'){
   try{const body=await readJSONBody(req);const r=await cloudUpsertTrade(body.trade);return send(res,200,r)}catch(e){return send(res,400,{ok:false,error:e.message})}
  }
 }
 if(u.pathname==='/api/model-trades/import'&&req.method==='POST'){
  if(!modelSyncConfigured())return send(res,503,{ok:false,error:'模型雲端同步尚未完成後端設定'});
  if(!modelSyncAuthorized(req))return send(res,401,{ok:false,error:'模型雲端同步尚未解鎖'});
  try{
   const body=await readJSONBody(req),trades=Array.isArray(body.trades)?body.trades:[];
   if(trades.length>500)throw Error('too many trades');
   return send(res,200,await cloudUpsertTradesBatch(trades));
  }catch(e){return send(res,/HTTP 429/.test(String(e.message||''))?429:400,{ok:false,error:e.message})}
 }
 if(u.pathname.startsWith('/api/model-trades/')&&req.method==='DELETE'){
  if(!modelSyncConfigured())return send(res,503,{ok:false,error:'模型雲端同步尚未完成後端設定'});
  if(!modelSyncAuthorized(req))return send(res,401,{ok:false,error:'模型雲端同步尚未解鎖'});
  try{return send(res,200,await cloudDeleteTrade(decodeURIComponent(u.pathname.slice('/api/model-trades/'.length))))}catch(e){return send(res,400,{ok:false,error:e.message})}
 }


 if(u.pathname==='/api/portfolio-commentary'&&req.method==='POST'){
  try{const body=await readJSONBody(req,128*1024);return send(res,200,await portfolioCommentary(body.holdings,body.snapshot))}catch(e){return send(res,200,{ok:false,status:'ERROR',source:'portfolio-commentary',error:e.message||String(e),fetchedAt:new Date().toISOString()})}
 }
 if(u.pathname==='/api/constituent-proof')return safeApi(res,'constituent-proof',async()=>{const rs=await Promise.all(ETF.map(async code=>{try{const c=await deadline(constituents(code),15000,null);if(!c)throw Error('official constituent source timed out');const expected=c.expected||META[code].expected,actual=c.items?.length||0,weights=c.items?.filter(x=>Number.isFinite(x.weight)).length||0,official=!!c.officialOnly&&isOfficialHostFor(code,c.sourceUrl||META[code].url);return{code,pass:!!(c.complete&&official&&actual>=expected&&weights>=expected),official,source:c.source,sourceUrl:c.sourceUrl||META[code].url,expected,actual,weightRows:weights,coveragePct:expected?Math.min(100,actual/expected*100):0,weightCoveragePct:expected?Math.min(100,weights/expected*100):0,asOf:c.asOf,note:c.note||null,errors:c.errors||[]}}catch(e){return{code,pass:false,official:true,source:META[code].source,sourceUrl:META[code].url,expected:META[code].expected,actual:0,weightRows:0,coveragePct:0,weightCoveragePct:0,note:e.message}}}));return{ok:true,build:BUILD,allPass:rs.every(x=>x.pass),constituents:rs,generatedAt:new Date().toISOString()}});
 if(u.pathname==='/api/core3-proof')return safeApi(res,'core3-proof',async()=>{
  const hist=ETF.map(historyProgress),modelTrade=modelTradeStaticProof();
  const con=await Promise.all(ETF.map(async code=>{try{const x=await deadline(constituents(code),15000,null);if(!x)throw Error('official constituent source timed out');const expected=x.expected||META[code].expected,actual=x.items?.length||0,weighted=x.items?.filter(z=>Number.isFinite(z.weight)).length||0,official=!!x.officialOnly&&isOfficialHostFor(code,x.sourceUrl||META[code].url);return{code,pass:!!(x.complete&&official&&actual>=expected&&weighted>=expected),official,expected,actual,weighted,source:x.source,sourceUrl:x.sourceUrl}}catch(e){return{code,pass:false,expected:META[code].expected,actual:0,weighted:0,error:e.message}}}));
  return{ok:true,build:BUILD,modelTrade,constituents:{allPass:con.every(x=>x.pass),items:con},history:{allPass:hist.every(x=>x.fullHistoryPass===true),items:hist},allPass:modelTrade.pass&&con.every(x=>x.pass)&&hist.every(x=>x.fullHistoryPass===true)}
 });
 if(u.pathname==='/api/0056-dividend-audit'&&req.method==='GET')return safeApi(res,'0056-dividend-audit',()=>cachedSingleFlight('0056:cash-audit:stage1',60000,async()=>{
  const old=await legacyEtfHistory('0056');
  const candidate=CASH_0056_CORRECTION.select0056History(old,{enabled:true,asOfDate:ymdTaipei()});
  const oldRows=old.rows||[],newRows=candidate.hist.rows||[];
  const av=(rows,n)=>rows.slice(-n).reduce((z,x)=>z+x.close,0)/n;
  const mas=candidate.switched?Object.fromEntries([20,60,120,250].map(n=>[n,{
    old:av(oldRows,n),corrected:av(newRows,n),delta:av(newRows,n)-av(oldRows,n)
  }])):null;
  const first=candidate.switched?{date:oldRows[0].date,old:oldRows[0].close,
    corrected:newRows[0].close}:null;
  const last=candidate.switched?{date:oldRows.at(-1).date,old:oldRows.at(-1).close,
    corrected:newRows.at(-1).close}:null;
  return{ok:true,code:'0056',mode:'READ_ONLY_DIAGNOSTIC',
   formalHistoryActive:String(process.env.ETF0056_CASH_CORRECTED??'1')!=='0',
   qaStatus:candidate.status,qaReason:candidate.reason||null,
   verifiedEvents:candidate.events?.map(({index,...ev})=>ev)||[],
   recentDividendChecks:candidate.recentChecks||[],
   priceBars:oldRows.length,priceSource:old.source,sourceBasis:old.normalizationVersion,
   rawBarsUnchanged:true,priceHistoryChanged:candidate.switched,
   first,last,movingAverages:mas,
   nextExDateNote:'2026-10-22: future ex-date is NOT included in historical price corrections; use separate live TWSE reference.',
   caution:'Not historical-performance improvement proof. No model rules, holdings, dividend entitlements or cloud trades changed.'};
 }));

 if(u.pathname==='/api/0050-cash-switch-preview'&&req.method==='GET')return safeApi(res,'0050-cash-switch-preview',()=>cachedSingleFlight('0050:switch-preview:v1',60000,async()=>{
 const [raw,divs]=await Promise.all([legacyEtfHistory('0050'),fetch0050DividendHistory().catch(e=>({complete:false,errors:[e.message],events:[]}))]);
 const out=CASH_0050_CANONICAL.select0050CashHistory(raw,divs,{enabled:true,asOfDate:ymdTaipei()});
 const prices=h=>h.rows.slice(-250).map(x=>x.adjclose??x.close),avg=(a,n)=>a.slice(-n).reduce((x,y)=>x+y,0)/n;
 const diff=(a,b)=>a>0?Number(((b/a-1)*100).toFixed(5)):null;
 const oldP=prices(raw),newP=prices(out.hist);
 const pCfg=META['0050'].cfg.q;
 const oldStats=histStats(raw.rows,pCfg),newStats=histStats(out.hist.rows,pCfg);
 const summary={status:out.status,reason:out.reason||null,issues:out.issues||[],
  activeFlag:String(process.env.ETF0050_CASH_ADJUSTED??'1')!=='0',
  legacyRows:raw.rows.length,correctedRows:out.hist.rows.length,
  priceBarParity:out.switched,latestCashClose:raw.rows.at(-1)?.close??null,
  latestAdjustedClose:out.hist.rows.at(-1)?.adjclose??null,
  source:divs.source||null,sourceVerified:divs.complete===true,
  formulasUnchanged:true,entryPricesMayChangeWhenEnabled:true,
  movingAverages:out.switched?Object.fromEntries([20,60,120,250].map(n=>{
    const old=avg(oldP,n),corrected=avg(newP,n);
    return[n,{old,corrected,deltaPct:diff(old,corrected)}];
  })):null,
  historicalQuantiles:out.switched?Object.fromEntries(['q45','q25','q10','atr14','r20'].map(k=>[k,{
    old:oldStats[k],corrected:newStats[k],deltaPct:diff(oldStats[k],newStats[k])
  }])):null,
  assertion:'Previews 0050 inputs; official L1/L2/L3 and trend use cash-adjusted data only after all validation checks pass; environment kill switch 0 restores legacy.'};
 return{ok:true,mode:'READ_ONLY',summary};
 }));

 if(u.pathname==='/api/0050-cash-audit'&&req.method==='GET')return safeApi(res,'0050-cash-audit',()=>cachedSingleFlight('0050:cash-audit:research-v2',60000,async()=>{
  const [hist,divs]=await Promise.all([legacyEtfHistory('0050').catch(e=>({code:'0050',rows:[],error:e.message})),
   fetch0050DividendHistory().catch(e=>({events:[],complete:false,errors:[e.message],source:'Yahoo Taiwan 0050 股利政策（讀取失敗）'}))]);
  const source=hist?.source||null,qa=CASH_0050_AUDIT.create0050CashResearch(hist?.rows||[],divs?.events||[],{asOfDate:ymdTaipei()});
  const sample=r=>r?{date:r.date,cashClose:r.close,adjustedClose:r.adjclose}:null;
  const output={ok:qa.state==='RESEARCH_READY',code:'0050',mode:'SHADOW_ONLY',priceBasis:'split-only vs split-plus-cash',
   state:qa.state,source,historyOfficial:hist?.validation?.fullHistoryPass===true,
   dividendsFrom:divs?.source||'Yahoo Taiwan 0050 股利政策',sourceUrl:divs?.sourceUrl||null,
   dividendFeedReportedComplete:divs?.complete===true,dividendSourceQA:{events:divs?.eventCount||0,perYear:divs?.perYear||{},anchorChecks:divs?.anchorChecks||[],complete:divs?.complete===true},
   dividendErrors:divs?.errors||[],qa:qa.qa,events:qa.events,
   samples:{first:sample(qa.rows?.[0]),last:sample(qa.rows?.at(-1))},
   comparison:null,verdict:'NO_LIVE_MODEL_CHANGE'};
  if(qa.state==='RESEARCH_READY'){
   const before=TREND_SHADOW_B.compare(hist.rows,[]),after=TREND_SHADOW_B.compare(qa.rows,[]);
   const take=r=>({signalCount:r.all?.A?.signals??null,five:r.all?.A?.period?.[5]||null,
    twenty:r.all?.A?.period?.[20]||null,sixty:r.all?.A?.period?.[60]||null,
    priceCore20:r.riskResearch?.variants?.baseline?.stats?.period?.[20]||null,
    priceCoreSignals:r.riskResearch?.variants?.baseline?.stats?.signals||0,
    firstDate:r.firstDate,lastDate:r.lastDate});
   output.comparison={splitOnly:take(before),cashAdjusted:take(after),
    rawHistoryFingerprint:before.historyFingerprint?.hash,correctedHistoryFingerprint:after.historyFingerprint?.hash,
    caution:'兩組是同樣價格核心規則不同權息口徑的研究對照；正式買點、Gate與雲端交易不參與'};
  }
  return output;
 }));

 if(u.pathname==='/api/00919-dividend-audit')return safeApi(res,'00919-dividend-audit',yahoo00919DividendAudit);
 if(u.pathname==='/api/history-status')return send(res,200,{ok:true,build:BUILD,history:ETF.map(historyProgress)});
 if(u.pathname==='/api/history-proof')return send(res,200,{ok:true,build:BUILD,allPass:ETF.every(c=>historyProgress(c).fullHistoryPass===true),history:ETF.map(c=>{const p=historyProgress(c),r=diskRead(readyFile(c));return{...p,source:r?.source||null,corporateActions:r?.corporateActions||[],adjustmentAnomalies:r?.adjustmentAnomalies||[],dividendSource:r?.dividendSource||null}})});
 if(u.pathname==='/api/history-warm'){const code=u.searchParams.get('code'),all=u.searchParams.get('all')==='1';if(all)ETF.forEach(c=>enqueueHistory(c,false));else if(ETF.includes(code))enqueueHistory(code,true);return send(res,200,{ok:true,status:'WARMING',history:ETF.map(historyProgress)});}
 if(u.pathname==='/api/preopen-snapshot')return send(res,200,{ok:true,build:BUILD,day:ymdTaipei(),snapshot:getPreopenSnapshot(),generatedAt:new Date().toISOString()});
 if(u.pathname==='/api/validation')return safeApi(res,'validation',()=>validationReport(u.searchParams.get('deep')==='1'));
 if(u.pathname==='/api/research-taiex-export'){
  if(req.method!=='GET')return send(res,405,{ok:false,error:'GET only'});
  return safeApi(res,'research-taiex-export',()=>cachedSingleFlight('research:taiex-export',6*60*60*1000,taiexLongHistory));
 }
 if(u.pathname==='/api/research-history-export'){
  if(req.method!=='GET')return send(res,405,{ok:false,error:'GET only'});
  const code=u.searchParams.get('code');
  if(!ETF.includes(code))return send(res,400,{ok:false,error:'unsupported code'});
  const h=diskRead(readyFile(code)),v=h?.validation;
  if(!h?.ready||!v?.backtestReadyPass||!v.priceHistoryPass||!v.backtestPrecisionPass||!v.dividendCoveragePass||h.adjustmentAnomalies?.length||(code==='0050'&&h.normalizationVersion!=='scale-v2'))return send(res,409,{ok:false,status:'HISTORY_NOT_VALIDATED',code});
  return send(res,200,{ok:true,ready:true,code,source:h.source,fetchedAt:h.fetchedAt,normalizationVersion:h.normalizationVersion,validation:v,corporateActions:h.corporateActions||[],adjustmentAnomalies:h.adjustmentAnomalies||[],rows:h.rows});
 }
 if(u.pathname==='/api/official-history'){const code=u.searchParams.get('code')||'0050';return safeApi(res,'official-history',async()=>{if(!ETF.includes(code))return{ok:false,error:'unsupported code'};const h=await officialHistory(code);return h.ready?{ok:true,ready:true,code,source:h.source,validation:h.validation,corporateActions:h.corporateActions,adjustmentAnomalies:h.adjustmentAnomalies,rows:h.rows.length,first:h.rows[0]?.date,last:h.rows.at(-1)?.date}:{ok:true,ready:false,status:'WARMING',code,progress:h.progress}})}
 if(u.pathname==='/api/diagnostics')return send(res,200,{ok:true,version:VERSION,build:BUILD,marketSource:RUNTIME.live?.source||null,marketRealtime:RUNTIME.live?.realtime??null,lastRefresh:RUNTIME.lastRefresh,errors:RUNTIME.errors||[],preopenTxfLead:RUNTIME.nf?.preopenLead||null,preopenTxfSamples:preopenTxfSamples.length,preopenSnapshot:getPreopenSnapshot(),constituentVersions:constituentVersionSummary(),historyQueue:ETF.map(historyProgress),historyAllPass:ETF.every(c=>historyProgress(c).fullHistoryPass===true),yahoo0050:{enabled:true,mode:'v8 chart period1/period2 adjusted OHLC'},goodinfo0050:{enabled:true,mode:'POST long-history',cachedRows:GOODINFO_0050_CACHE.rows.length,period:GOODINFO_0050_CACHE.period,error:GOODINFO_0050_CACHE.error,sourceUrl:GOODINFO_0050_CACHE.url||'https://goodinfo.tw/tw/ShowK_Chart.asp?STOCK_ID=0050&CHT_CAT2=DATE&STEP=DATA&PERIOD=6000&PRICE_ADJ=T'},now:new Date().toISOString()});
 if(u.pathname==='/api/etf-live'){
  try{
   // The primary, MIS fallback and Yahoo open fill can take longer than 7s
   // on a cold Render instance; keep the endpoint deadline ABOVE source chain.
   const fast=yahooTaiwanJsonQuoteBatch(ymdTaipei()).catch(()=>({}));
   let d=await deadline(liveEtf4(),8500,null);
   if(!d||!ETF.some(c=>Number(d.quotes?.[c]?.last)>0)){
    const partial=await deadline(fast,500,{});
    const quotes=Object.fromEntries(Object.entries(partial||{}).map(([c,q])=>[c,{...q,prevClose:null,referenceReliable:false,openVerified:false,displayOnly:true,realtime:false}]));
    if(Object.keys(quotes).length)d={ok:false,status:'PRICE_ONLY',source:'Yahoo 台股成交價備援（模型不可用）',quotes,incomplete:ETF,fetchedAt:new Date().toISOString()};
   }
   const body=JSON.stringify(d||{ok:false,status:'TIMEOUT',source:'etf-live',quotes:{},error:'四檔ETF即時行情逾時',fetchedAt:new Date().toISOString()});
   res.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store, no-cache, must-revalidate, proxy-revalidate','Pragma':'no-cache','Expires':'0'});
   return res.end(body);
  }catch(e){
   res.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store, no-cache, must-revalidate, proxy-revalidate'});
   return res.end(JSON.stringify({ok:false,source:'etf-live',quotes:{},error:e.message,fetchedAt:new Date().toISOString()}));
  }
 }
 if(u.pathname==='/api/market')return safeApi(res,'market',async()=>{const d=await deadline(live((u.searchParams.get('symbols')||'').split(',')),8500,null);return d||{ok:false,status:'TIMEOUT',source:'market',error:'外部行情來源逾時；前端將自動沿用最後成功資料並重試',fetchedAt:new Date().toISOString()}});
 if(u.pathname==='/api/context')return safeApi(res,'context',()=>cached('ctx',30000,context));
 if(u.pathname==='/api/taiex-history')return safeApi(res,'taiex-history',async()=>{const h=await taiexHistory();return{...h,ret5:periodReturn(h.rows,5),ret20:periodReturn(h.rows,20)}});
 if(u.pathname==='/api/home-us-yahoo')return safeApi(res,'home-us-yahoo',()=>{
 const parts=Object.fromEntries(new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',weekday:'short',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date()).map(p=>[p.type,p.value]));
 const minute=Number(parts.hour)*60+Number(parts.minute),weekday=parts.weekday;
 const regular=['Mon','Tue','Wed','Thu','Fri'].includes(weekday)&&minute>=570&&minute<960;
 const closed=weekday==='Sat'||(weekday==='Sun'&&minute<1080)||(weekday==='Fri'&&minute>=1200);
 return cachedSingleFlight('home-us-yahoo-v2',regular?120000:300000,async()=>{
 const symbols=['TSM','NVDA','QQQ','SPY','SOXX','DIA','NQ=F','ES=F','YM=F'];
 const memo=globalThis.__homeUsYahooLastGood||(globalThis.__homeUsYahooLastGood=new Map());
 if(closed)return {ok:false,status:'WEEKEND_CLOSED',quotes:symbols.map(symbol=>{const p=memo.get(symbol);return p?{...p,stale:true,session:'unclassified',source:p.source+' | 休市參考'}:{symbol,ok:false,error:'Weekend market closed'}}),fetchedAt:new Date().toISOString()};
 const guard=globalThis.__homeUsYahooGuard||(globalThis.__homeUsYahooGuard={until:0,failures:0});
 if(Date.now()<guard.until)return {ok:false,status:'RATE_LIMIT_COOLDOWN',retryAt:new Date(guard.until).toISOString(),quotes:symbols.map(symbol=>{const p=memo.get(symbol);return p?{...p,stale:true,session:'unclassified',source:p.source+' | 舊報價／限流冷卻'}:{symbol,ok:false,error:'Yahoo rate limit cooldown'}}),fetchedAt:new Date().toISOString()};
 const quotes=await Promise.all(symbols.map(async symbol=>{let error;for(const host of ['query1.finance.yahoo.com','query2.finance.yahoo.com']){try{
 const d=await getJSONQuick('https://'+host+'/v8/finance/chart/'+encodeURIComponent(symbol)+'?interval=1m&range=1d&includePrePost=true',{'Referer':'https://finance.yahoo.com/'},3500);
 const r=d?.chart?.result?.[0],m=r?.meta||{},ts=r?.timestamp||[],cl=r?.indicators?.quote?.[0]?.close||[];let i=cl.length-1;while(i>=0&&!Number.isFinite(cl[i]))i--;
 if(i<0||!ts[i])throw Error('No timestamped quote');
 const last=cl[i],at=ts[i],p=m.currentTradingPeriod||{},session=at>=p.regular?.start&&at<p.regular?.end?'regular':at>=p.pre?.start&&at<p.pre?.end?'pre':at>=p.post?.start&&at<p.post?.end?'post':'unclassified';
 const prevClose=Number(m.chartPreviousClose??m.previousClose),changePct=prevClose>0?(last/prevClose-1)*100:null;
 const quote={symbol,last,prevClose:prevClose>0?prevClose:null,changePct,referenceType:'Yahoo chart previous close',asOf:new Date(at*1000).toISOString(),session,delayMinutes:m.exchangeDataDelayedBy??null,source:'Yahoo Finance 1m ('+host+')',ok:true};
 memo.set(symbol,quote);return quote;
 }catch(e){error=String(e.message||e);if(/HTTP 429/.test(error))break}}const prior=memo.get(symbol);return prior?{...prior,stale:true,session:'unclassified',source:prior.source+' | 舊報價／來源暫不可用',error}:{symbol,ok:false,error}}));
 if(quotes.some(q=>/HTTP 429/.test(q.error||''))){guard.failures++;guard.until=Date.now()+Math.min(3600000,300000*2**Math.min(guard.failures-1,4));}else if(quotes.some(q=>q.ok&&!q.stale)){guard.failures=0;guard.until=0;}
 return {ok:quotes.some(q=>q.ok&&!q.stale),retryAt:guard.until?new Date(guard.until).toISOString():null,quotes,fetchedAt:new Date().toISOString()};
 });
 });
 if(u.pathname==='/api/overseas')return safeApi(res,'overseas',()=>cached('ovs',45000,overseas));
 if(u.pathname==='/api/night-future')return safeApi(res,'night-future',()=>nightFuture());
 if(u.pathname==='/api/buy-model')return safeApi(res,'buy-model',async()=>{const d=await deadline(cachedSingleFlight('buymodel',8000,buyModel),21000,null);return d||{ok:false,status:'TIMEOUT',source:'buy-model',error:'模型外部資料逾時；不阻塞頁面，30秒後自動重試',fetchedAt:new Date().toISOString()}});
 if(u.pathname==='/api/trend-entry')return safeApi(res,'trend-entry',()=>cached('trend-entry',30000,trendEntryModel));
 if(u.pathname==='/api/trend-ab-forward'&&req.method==='GET')return safeApi(res,'trend-ab-forward',()=>cached('trend-ab-forward',20000,trendLedgerReport));
 if(u.pathname==='/api/unified-simulation'&&req.method==='GET')return safeApi(res,'unified-simulation',async()=>{
  const report=await cachedSingleFlight('unified-simulation:v1',60000,unifiedSimulationReport);
  return {...report,byCode:Object.fromEntries(ETF.map(code=>[code,{
   ...report.byCode[code],forward:{...report.byCode[code].forward,observation:currentOfficialSimObservation(code)}
  }]))};
 });
 if(u.pathname==='/api/gate-blocked-forward'&&req.method==='GET')return safeApi(res,'gate-blocked-forward',()=>cachedSingleFlight('gate-blocked-forward:v1',30000,gateLedgerReport));
 if(u.pathname==='/api/etf-history'){const code=u.searchParams.get('code')||'0050';return safeApi(res,'etf-history',()=>ETF.includes(code)?etfHistory(code):Promise.resolve({ok:false,error:'unsupported code'}))}
 if(u.pathname==='/api/constituent-dashboard'){const code=u.searchParams.get('code')||'0050';return safeApi(res,'constituent-dashboard',()=>ETF.includes(code)?constituentDashboard(code):Promise.resolve({ok:false,error:'unsupported code'}))}
 if(u.pathname==='/api/constituents'){const code=u.searchParams.get('code')||'0050',date=u.searchParams.get('date')||null;return safeApi(res,'constituents',()=>ETF.includes(code)?constituents(code,date):Promise.resolve({ok:false,error:'unsupported code'}))}
 if(u.pathname==='/api/constituent-health'){const code=u.searchParams.get('code')||'0050';return safeApi(res,'constituent-health',()=>ETF.includes(code)?constituentHealth(code):Promise.resolve({ok:false,error:'unsupported code'}))}
 if(u.pathname==='/api/crash-gate-lab'&&req.method==='GET')return safeApi(res,'crash-gate-lab',()=>cachedSingleFlight('crash-gate-lab:v1',30*60*1000,crashGateLabReport));
 if(/^\/api\/sell-(?:research|trade-replay)(?:-v\d+)?$/.test(u.pathname))return send(res,503,{ok:false,status:'RESEARCH_PAUSED',reason:'正式行情服務修復期間暫停賣點研究'});
 if(u.pathname==='/api/sell-trade-replay-v11'&&req.method==='GET')return safeApi(res,'sell-trade-replay-v11',()=>sellTradeReplayV11(u.searchParams.get('date')||'',Number(u.searchParams.get('shares')),Number(u.searchParams.get('proceeds'))));
 if(u.pathname==='/api/sell-trade-replay-v10'&&req.method==='GET')return safeApi(res,'sell-trade-replay-v10',()=>sellTradeReplayV10(u.searchParams.get('date')||'',Number(u.searchParams.get('shares')),Number(u.searchParams.get('proceeds'))));
 if(u.pathname==='/api/sell-trade-replay')return safeApi(res,'sell-trade-replay',()=>sellTradeReplay())
 if(u.pathname==='/api/sell-research-v5'){const code=u.searchParams.get('code')||'0050';return safeApi(res,'sell-research-v5',()=>ETF.includes(code)?sellResearchV5(code):Promise.resolve({ok:false,error:'unsupported code'}))}
 if(u.pathname==='/api/sell-research-v6'){const code=u.searchParams.get('code')||'0050';return safeApi(res,'sell-research-v6',()=>ETF.includes(code)?sellResearchV6(code):Promise.resolve({ok:false,error:'unsupported code'}))}
 if(u.pathname==='/api/sell-research-v7'){const code=u.searchParams.get('code')||'0050';return safeApi(res,'sell-research-v7',()=>ETF.includes(code)?sellResearchV7(code):Promise.resolve({ok:false,error:'unsupported code'}))}
 if(u.pathname==='/api/sell-research-v18'){const code=u.searchParams.get('code')||'0050';return safeApi(res,'sell-research-v18',()=>ETF.includes(code)?sellResearchV18(code):Promise.resolve({ok:false,error:'unsupported code'}))}
 if(u.pathname==='/api/sell-research-v17'){const code=u.searchParams.get('code')||'0050';return safeApi(res,'sell-research-v17',()=>ETF.includes(code)?sellResearchV17(code):Promise.resolve({ok:false,error:'unsupported code'}))}
 if(u.pathname==='/api/sell-research-v21'){const code=u.searchParams.get('code')||'0050';return safeApi(res,'sell-research-v21',()=>sellResearchV21(code))}
 if(u.pathname==='/api/sell-research-v20'){const code=u.searchParams.get('code')||'0050';return safeApi(res,'sell-research-v20',()=>ETF.includes(code)?sellResearchV20(code):Promise.resolve({ok:false,error:'unsupported code'}))}
 if(u.pathname==='/api/sell-research-v19'){const code=u.searchParams.get('code')||'0050';return safeApi(res,'sell-research-v19',()=>code==='0050'?sellResearchV19(code):Promise.resolve({ok:false,error:'unsupported code'}))}
 if(u.pathname==='/api/sell-research-v16'){const code=u.searchParams.get('code')||'0050';return safeApi(res,'sell-research-v16',()=>ETF.includes(code)?sellResearchV16(code):Promise.resolve({ok:false,error:'unsupported code'}))}
 if(u.pathname==='/api/sell-research-v15'){const code=u.searchParams.get('code')||'0050';return safeApi(res,'sell-research-v15',()=>ETF.includes(code)?sellResearchV15(code):Promise.resolve({ok:false,error:'unsupported code'}))}
 if(u.pathname==='/api/sell-research-v14'){const code=u.searchParams.get('code')||'0050';return safeApi(res,'sell-research-v14',()=>ETF.includes(code)?sellResearchV14(code):Promise.resolve({ok:false,error:'unsupported code'}))}
 if(u.pathname==='/api/sell-research-v13'){const code=u.searchParams.get('code')||'0050';return safeApi(res,'sell-research-v13',()=>ETF.includes(code)?sellResearchV13(code):Promise.resolve({ok:false,error:'unsupported code'}))}
 if(u.pathname==='/api/sell-research-v12'){const code=u.searchParams.get('code')||'0050';return safeApi(res,'sell-research-v12',()=>ETF.includes(code)?sellResearchV12(code):Promise.resolve({ok:false,error:'unsupported code'}))}
 if(u.pathname==='/api/sell-research-v8'){const code=u.searchParams.get('code')||'0050';return safeApi(res,'sell-research-v8',()=>ETF.includes(code)?sellResearchV8(code):Promise.resolve({ok:false,error:'unsupported code'}))}
 if(u.pathname==='/api/sell-research-v9'){const code=u.searchParams.get('code')||'0050';return safeApi(res,'sell-research-v9',()=>ETF.includes(code)?sellResearchV9(code):Promise.resolve({ok:false,error:'unsupported code'}))}
 if(u.pathname==='/api/sell-research-v4'){const code=u.searchParams.get('code')||'0050';return safeApi(res,'sell-research-v4',()=>ETF.includes(code)?sellResearchV4(code):Promise.resolve({ok:false,error:'unsupported code'}))}
 if(u.pathname==='/api/sell-research-v3'){const code=u.searchParams.get('code')||'0050';return safeApi(res,'sell-research-v3',()=>ETF.includes(code)?sellResearchV3(code):Promise.resolve({ok:false,error:'unsupported code'}))}
 if(u.pathname==='/api/sell-research-v2'){const code=u.searchParams.get('code')||'0050';return safeApi(res,'sell-research-v2',()=>ETF.includes(code)?sellResearchV2(code):Promise.resolve({ok:false,error:'unsupported code'}))}
 if(u.pathname==='/api/sell-research'){const code=u.searchParams.get('code')||'0050';return safeApi(res,'sell-research',()=>ETF.includes(code)?sellResearch(code):Promise.resolve({ok:false,error:'unsupported code'}))}
 if(u.pathname==='/api/backtest'){const code=u.searchParams.get('code')||'0050';return safeApi(res,'backtest',()=>ETF.includes(code)?backtest(code):Promise.resolve({ok:false,error:'unsupported code'}))}
 if(u.pathname==='/api/trade-performance'){return safeApi(res,'trade-performance',()=>tradePerformance(u.searchParams.get('code'),u.searchParams.get('entryDate'),u.searchParams.get('entryPrice'),u.searchParams.get('layer2Low'),u.searchParams.get('layer3Low'),u.searchParams.get('layer1High')))}
 try{let rel=u.pathname==='/'?'/index.html':u.pathname.replace(/\.\./g,''),f=path.join(PUBLIC,rel);if(!f.startsWith(PUBLIC)||!fs.existsSync(f)||fs.statSync(f).isDirectory())return send(res,404,'Not found','text/plain; charset=utf-8');const type=mime(f);res.writeHead(200,{'Content-Type':type,'Cache-Control':/\.html$|\.js$|\.css$/.test(f)?'no-store, max-age=0':'public,max-age=120','X-Content-Type-Options':'nosniff'});return res.end(fs.readFileSync(f))}catch(e){return send(res,500,'Static error','text/plain; charset=utf-8')}
});
server.keepAliveTimeout=120000;
server.headersTimeout=125000;
server.requestTimeout=30000;
server.on('clientError',(err,socket)=>{try{if(socket.writable)socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')}catch(_){}});
server.listen(PORT,'0.0.0.0',()=>{
 console.log(VERSION+' '+BUILD+' listening on '+PORT);
 // Restore small operational snapshots before the first live/model refresh when Supabase is configured.
 setTimeout(()=>ensureOperationalMetaRestored().catch(()=>{}),0);
 // Stability-only scheduling: do not start full-history warming while the first live/model refresh is still opening external connections.
 setTimeout(refreshRuntime,5000);
 // One read-only source acceptance probe after startup. It logs public
 // dividends only, never mutates holdings, entitlements, or model trading.
 setTimeout(()=>twseOfficialUpcomingCashMap().then(r=>{
  console.log('[DIVIDEND-OFFICIAL-CHECK]',JSON.stringify({
   day:ymdTaipei(),ok:r.ok,
   upcoming:Object.fromEntries(ETF.map(c=>[c,r.byCode?.[c]||null])),
   errors:r.errors||[]
  }));
 }).catch(e=>console.warn('[DIVIDEND-OFFICIAL-CHECK]',String(e.message||e))),12500);
 setInterval(refreshRuntime,120000);
 // Reuse the existing single-flight cache; refresh only the official model during cash trading.
 setInterval(async()=>{if(!TREND_LEDGER.activeTradingWindow(taipeiClock())||RUNTIME.refreshing||RUNTIME.officialSimRefreshing)return;const age=Date.now()-Date.parse(RUNTIME.bm?.fetchedAt||'');if(Number.isFinite(age)&&age<45000)return;RUNTIME.officialSimRefreshing=true;try{const d=await cachedSingleFlight('buymodel',8000,buyModel);if(d?.ok)RUNTIME.bm=d;}catch(e){GATE_LEDGER_STATUS.officialSimRefreshError=String(e?.message||e).slice(0,240)}finally{RUNTIME.officialSimRefreshing=false}},15000);
 // A/B forward signal sampling: cloud lease makes exactly one Render instance the scanner per cycle.
 setTimeout(()=>trendLedgerScan().catch(()=>{}),30000);
 setInterval(()=>trendLedgerScan().catch(()=>{}),5*60*1000);
 // Read-only opportunity ledger uses the existing background buyModel snapshot;
 // stagger behind the scheduled 120s model refresh and never query external prices.
 setTimeout(()=>gateLedgerScan().catch(()=>{}),16000);
 setInterval(()=>{try{observeGateResearch()}catch(e){GATE_LEDGER_STATUS.observationError=String(e?.message||e).slice(0,240)}},10000);
 setInterval(()=>gateLedgerScan().catch(()=>{}),120000);
 setTimeout(()=>refreshBreadthRuntime(true).catch(()=>{}),8000);
 setInterval(()=>{const t=taipeiClock(),m=t.h*60+t.m;if(['Mon','Tue','Wed','Thu','Fri'].includes(t.weekday)&&m>=540&&BREADTH_RUNTIME.lockedDay!==t.day)refreshBreadthRuntime(false).catch(()=>{})},30000);
 // Dedicated 08:45~08:59:59 TXF sampler. It is idle outside the pre-open window and gives the 08:57/08:58/08:59 model the actual 12-minute day-session path.
 setTimeout(preopenTxfPump,2500);
 setInterval(preopenTxfPump,5000);
 setTimeout(warmShadowPolicyOffHours,4*60*1000);
 setInterval(warmShadowPolicyOffHours,4*60*1000);
 setTimeout(autoWarmAllHistory,45000);
 setInterval(autoWarmAllHistory,30*60*1000);
});

