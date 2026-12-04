'use strict';
// Paper replay only. Event carries today's open and prior completed session signals.
function step(state,event){
 const s=state??{status:'IDLE',lastDate:null,cash:0,units:1,armed:true,age:0,sales:0,buys:0};
 const reject=()=>({...s,blocked:true,tradeAllowed:false});
 const {code,date,signalDate,previousSession,verified,open,signal,fast,slow}=event;
 if(code!=='0050'||verified!==true||!/^\d{4}-\d{2}-\d{2}$/.test(date)||!/^\d{4}-\d{2}-\d{2}$/.test(signalDate)||signalDate>=date||signalDate!==previousSession||(s.lastDate&&signalDate!==s.lastDate)||!Number.isFinite(open)||open<=0||[signal,fast,slow].some(x=>typeof x!=='boolean'))return reject();
 const n={...s,lastDate:date,blocked:false,tradeAllowed:false,armed:s.armed||!signal};
 if(s.cash===0&&signal&&n.armed){const sold=s.units*.3;n.units-=sold;n.cash=sold*open*(1-.002425);n.age=0;n.status='WAIT_REENTRY';n.armed=false;n.sales++;}
 else if(s.cash>0){n.age=s.age+1;const all=slow||n.age>=60;if(all||(fast&&s.status==='WAIT_REENTRY')){const amount=all?s.cash:s.cash/2;n.units+=amount/(open*1.001425);n.cash-=amount;n.status=all?'COMPLETED':'PARTIAL_REENTRY';if(all){n.armed=!signal;n.buys++;}}}
 else n.status='IDLE';
 return n;
}
module.exports={step};
