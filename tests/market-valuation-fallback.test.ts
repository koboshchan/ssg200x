import {test} from "node:test";
import assert from "node:assert/strict";
import {freshRoom,register} from "./helpers/crypto-room";
import {assetsMarket,equity,netPnl,value} from "../lib/finance";
import {publicRoom} from "../lib/public";
import type {Position} from "../lib/finance";
// @ts-expect-error runtime JavaScript has no generated declarations
import {marketPayload} from "../runtime/market-payload.mjs";
const now=Date.parse("2026-12-05T20:00:00Z");
const who={id:"holder",name:"Holder",email:"holder@test",admin:true};
function fixture(symbol="USD/JPY"){
 const room=freshRoom();register(room,who);register(room,{...who,id:"other",name:"Other",admin:false});
 room.quotes={[symbol]:{micro:150_000_000,at:now}};
 room.forexQuotes={};
 for(const member of room.members){
  member.wallet=12000;member.spins=[];member.closedPositions=[];
  member.holdings=[{symbol,units:10_000_000_000,cost:5000}];
  member.positions=[{id:"position",symbol,side:"long",margin:1000,collateral:990,postedMargin:1000,openingFee:10,openingFeePpm:0,closingFeePpm:0,leverage:2,entry:150_000_000,opened:now}];
 }
 return room;
}
function check(room:ReturnType<typeof fixture>,holding:number,perpEquity:number,perpPnl:number){
 const before=JSON.stringify(room);
 const full=publicRoom(room,who),payload=marketPayload(room,who.id,now);
 const expected=12000+holding+perpEquity;
 for(const member of room.members)assert.equal(assetsMarket(room,member),holding+perpEquity);
 assert.equal(full.holdings[0].value,holding);
 assert.equal(full.positions[0].equity,perpEquity);assert.equal(full.positions[0].pnl,perpPnl);
 assert.equal(payload.holdings[0].value,holding);
 assert.equal(payload.positions[0].equity,perpEquity);assert.equal(payload.positions[0].pnl,perpPnl);
 assert.equal(payload.netWorth,expected);
 for(const admin of full.adminUsers){
  assert.equal(admin.holdings[0].value,holding);assert.equal(admin.netWorth,expected);
  assert.equal(admin.positions[0].equity,perpEquity);assert.equal(admin.positions[0].pnl,perpPnl);
 }
 for(const rows of [full.leaderboard,payload.leaderboard]){
  assert.equal(rows.length,2);
  for(const row of rows)assert.equal(row.netWorth,expected);
 }
 // Read-only valuation never changes persisted claims.
 for(const member of room.members){assert.equal(member.wallet,12000);assert.equal(member.holdings![0].cost,5000);assert.equal(member.positions![0].collateral,990);}
 assert.deepEqual(JSON.parse(JSON.stringify(room)),JSON.parse(before));
 assert.equal(JSON.stringify({full,payload}).includes('"equity":null'),false);
}
// Full and compact snapshots must both survive the real weekend shape: a native
// forex quote remains cached, but the executable USD conversion cache is empty.
for(const symbol of ["USD/JPY","EUR/USD"]){
 test(`weekend empty forexQuotes preserves ${symbol} holdings at cost`,()=>{
  const room=fixture(symbol),p=room.members[0].positions![0];
  check(room,5000,equity(p,150_000_000),netPnl(p,150_000_000));
 });
}
for(const invalid of [undefined,null,NaN,Infinity,-Infinity,0,-1,1.5,Number.MAX_SAFE_INTEGER+1,"1000000"]){
 test(`invalid USD conversion ${String(invalid)} falls back without BigInt errors`,()=>{
  const room=fixture(),p=room.members[0].positions![0];
  room.forexQuotes={"USD/JPY":{micro:150_000_000,at:now,source:"oanda",quoteCurrency:"JPY",usdMicro:invalid as number}};
  check(room,5000,equity(p,150_000_000),netPnl(p,150_000_000));
 });
 for(const symbol of ["USD/JPY","BTC"]){
  test(`invalid native ${symbol} mark ${String(invalid)} preserves cost and collateral`,()=>{
   const room=fixture(symbol);
   room.quotes![symbol]!.micro=invalid as number;
   room.forexQuotes={"USD/JPY":{micro:150_000_000,at:now,source:"oanda",quoteCurrency:"JPY",usdMicro:1_000_000}};
   check(room,5000,990,-10);
  });
 }
}
test("absent native quotes preserve legacy margin when collateral is absent",()=>{
 const room=fixture();room.quotes={};
 for(const member of room.members)delete member.positions![0].collateral;
 const full=publicRoom(room,who),payload=marketPayload(room,who.id,now);
 assert.equal(assetsMarket(room,room.members[0]),6000);
 assert.equal(full.positions[0].equity,1000);assert.equal(full.positions[0].pnl,-10);
 assert.equal(full.adminUsers[0].positions[0].equity,1000);
 assert.equal(payload.positions[0].equity,1000);assert.equal(payload.netWorth,18000);
});
for(const symbol of ["USD/JPY","EUR/USD","BTC"]){
 test(`valid ${symbol} marks retain actual market values`,()=>{
  const room=fixture(symbol),mark=165_000_000;
  room.quotes![symbol]!.micro=mark;
  room.forexQuotes={[symbol]:{micro:mark,at:now,source:"oanda",quoteCurrency:symbol.slice(4),usdMicro:2_000_000}};
  const p:Position=room.members[0].positions![0];
  if(symbol.includes("/"))for(const member of room.members)member.positions![0].fx={units:20,quoteUsd:1/150};
  check(room,value(10_000_000_000,symbol.includes("/")?2_000_000:mark),equity(p,mark),netPnl(p,mark));
 });
}
