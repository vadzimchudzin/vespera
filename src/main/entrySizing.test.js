const assert=require('node:assert/strict'),fs=require('fs'),os=require('os'),path=require('path');
const root=process.argv[2] || path.resolve(__dirname,"../.."); const {Engine}=require(root+'/src/main/engine'),{PolymarketAdapter}=require(root+'/src/main/brokers/polymarketAdapter');
const {addressFromPrivateKey,orderHash}=require(root+'/src/main/brokers/orderSigner');
const key='0x'+'11'.repeat(32), walletAddress=addressFromPrivateKey(key);
async function run({name,cap=0,budget=Infinity,maxPrice=1,asks=[{price:'0.50',size:'100'}],mode='market',want, wantLimit, retry=false, unproven=false, refresh, balance=100,base='1.00'}){
 const posts=[],dir=fs.mkdtempSync(path.join(os.tmpdir(),'ves-sizing-'));let e,reads=0;
 try {
  const live=new PolymarketAdapter({privateKey:key,walletAddress,apiKey:'k',apiSecret:'cw==',apiPassphrase:'p',slippage:.02,client:{configure(){},async balanceAllowance(){return {ok:true,json:{balance:String(balance*1e6)}}},async postOrder({order,orderType}){posts.push(order);if(retry&&posts.length===1)return {ok:false,status:400,json:{error:'no orders found to match'}};const id=orderHash(order);return {ok:true,json:{orderID:id,makingAmount:String(Number(order.makerAmount)/1e6),takingAmount:String(Number(order.makerAmount)/500000)}};}}});
  live.getQuote=async()=>{reads++;const levels=reads>1&&refresh?refresh:asks;return {ok:true,price:Number(levels[0].price),tickSize:.01,tokenId:'123',minOrderSize:5,acceptingOrders:true,asks:levels,slug:'fixture',side:'UP',feeRate:.07,feeExponent:1};};
  if(mode==='limit'){
   live.probeOrder=async()=>{
    const shares=Number(posts.at(-1).takerAmount)/1e6;
    return {ok:true,status:'MATCHED',size:shares,matched:shares};
   };
   live.settleResting=async({orderId})=>{
    const {makerAmount,takerAmount}=posts.at(-1);
    return {orderId,sizeUsd:(Number(makerAmount)/1e6).toFixed(6),price:Number(makerAmount)/Number(takerAmount),shares:Number(takerAmount)/1e6,feeUsd:.09,...(unproven?{}:{filled:true})};
   };
  }
  e=new Engine({userDataDir:dir,holdPollMs:1,settings:{mode:'auto',dryRun:false,baseUsd:base,maxStakeUsd:cap,maxEntryPrice:maxPrice,entryStyle:mode,maxSteps:6},market:{bars:[],on(){},start(){},stop(){}},live});
  e._entryBudget=()=>budget;e.running=true;
  await e._openFromSignal({signal:'UP',reason:'fixture'},{openTs:Date.now(),closeTs:Date.now()+299999,open:99,close:100,high:101,low:98});
  assert.deepEqual(posts.map(o=>o.makerAmount),want,`${name}: posted stakes; journal ${JSON.stringify(e.journal.entries.map(o=>[o.type,o.code,o.reason]))}`);
  for(const order of posts){assert.ok(Number(order.takerAmount)>=5e6,'signed shares minimum');if(wantLimit)assert.ok(Number(order.makerAmount)/Number(order.takerAmount)<=wantLimit+1e-5,'signed price below cap');}
  assert.equal(e.fundingSkips, name==='low funds'?1:0,'only actual insufficient balance counts');assert.equal(e.running,!unproven,`${name}: unexpected run state (${e.pauseReason})`);
  if(unproven){
   assert.match(e.pauseReason,/^order_outcome_unknown:/);
   assert.ok(e.journal.pendingOrder(),'unproven order stays pending');
  } else {
   assert.equal(e.journal.pendingOrder(),null);
   if(mode==='limit'&&want.length) assert.ok(e.journal.entries.some(row=>row.type==='order_closed'&&row.filled===true),'proven resting fill closes the order');
  }
  console.log('PASS',name, posts.map(o=>[o.makerAmount,o.takerAmount]));
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
}
(async()=>{let failed=0;for(const c of [
 {name:'minimum FAK',want:['2600000'],wantLimit:.52},
 {name:'minimum resting',mode:'limit',want:['2600000'],wantLimit:.52},
 {name:'unproven resting fill pauses',mode:'limit',unproven:true,want:['2600000']},
 {name:'stake cap under minimum',cap:2.59,want:[]},
 {name:'stake cap exact',cap:2.6,want:['2600000']},
 {name:'budget net of fee short',budget:2.69,want:[]},
 {name:'budget net of fee exact',budget:2.70,want:['2600000']},
 {name:'rounded price cap',maxPrice:.51,want:['2550000'],wantLimit:.51},
 {name:'low funds',base:'4',balance:2.65,want:[]},
 {name:'retry expands lot',retry:true,want:['2600000','2700000']},
 {name:'retry respects stake cap',retry:true,cap:2.69,want:['2600000']},
 {name:'refreshed metadata exceeds cap',cap:2.7,refresh:[{price:'0.60',size:'100'}],want:[]},
 {name:'swept book',asks:[{price:'0.50',size:'5.1'},{price:'0.60',size:'100'}],want:['3100000']},
])try{await run(c)}catch(e){failed++;console.error(e.message);}process.exitCode=failed?1:0;})();
