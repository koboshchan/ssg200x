/** Shared read-only mark valuation. Extracted unchanged from lib/finance.ts. */
import {closingFeeReserve,closingFeeCents} from "./perp-fee-policy.mjs";
export function pnl(p,mark){if(p.fx)return Math.floor(p.fx.units*(mark-p.entry)/1e6*(p.symbol.startsWith("USD/")?1e6/mark:p.fx.quoteUsd)*(p.side==="long"?1:-1));return Math.floor(p.margin*p.leverage*(mark-p.entry)/p.entry*(p.side==="long"?1:-1));}
export function liqPrice(p){if(p.liquidationOverride!=null)return p.liquidationOverride;const m=(p.maintenance||0)+closingFeeReserve(p);if(p.fx){const sign=p.side==="long"?1:-1,Q=p.fx.units,C=p.collateral??p.margin;if(p.symbol.startsWith("USD/")){const d=C+sign*Q-m*Q;return d===0?Infinity:Math.max(0,sign*Q*p.entry/d);}const k=Q*p.fx.quoteUsd/1e6;return Math.max(0,(sign*k*p.entry-C)/(k*(sign-m)));}return p.side==="long"?p.entry*(1-(p.collateral??p.margin)/(p.margin*p.leverage))/(1-m):p.entry*(1+(p.collateral??p.margin)/(p.margin*p.leverage))/(1+m);}
export function liquidatable(p,mark){return p.side==="long"?mark<=liqPrice(p):mark>=liqPrice(p);}
export function netPnl(p,mark){const gross=equity(p,mark),fee=closingFeeCents(p,mark,pnl(p,mark),liquidatable(p,mark));return (liquidatable(p,mark)?0:Math.max(0,gross-fee))-(p.postedMargin??p.margin)-(p.collateral===undefined?(p.openingFee||0):0);}
export function equity(p,mark){return Math.max(0,(p.collateral??p.margin)+pnl(p,mark));}

/** Read-only cache valuation is not permission to trade or settle. A cached
 * native pair price is not a USD conversion; preserve the claim if either is
 * missing or invalid. In particular forexQuotes can be empty on weekends. */
function quoteMark(room,symbol){
 const mark=room.quotes?.[symbol]?.micro;
 return Number.isSafeInteger(mark)&&mark>0?mark:undefined;
}
export function holdingValue(room,holding){
 const nativeMark=quoteMark(room,holding.symbol);
 if(nativeMark===undefined)return holding.cost;
 const forex=holding.symbol.includes("/")||(room.marketSymbols?.forex??[]).includes(holding.symbol);
 const mark=forex?room.forexQuotes?.[holding.symbol]?.usdMicro:nativeMark;
 return Number.isSafeInteger(mark)&&mark>0?Number(BigInt(holding.units)*BigInt(mark)/1_000_000_000_000n):holding.cost;
}
export function positionEquity(room,position){
 const mark=quoteMark(room,position.symbol);
 return mark===undefined?(position.collateral??position.margin):equity(position,mark);
}
export function positionValuation(room,position){
 const mark=quoteMark(room,position.symbol);
 return mark===undefined?{pnl:-(position.openingFee||0),equity:position.collateral??position.margin}:
  {pnl:netPnl(position,mark),equity:equity(position,mark)};
}
