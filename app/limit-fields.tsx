"use client";
import {useId} from "react";
import {LIMIT_FIELDS,UNLIMITED,limitCents,limitDollars,limitLabel,toDollars,type Limits} from "./app-api-client";
/** Editable dollar limits. Values are text so partial typing works; parse with parseLimits. */
export type LimitText=Record<keyof Limits,string>;
export const limitText=(l:Limits):LimitText=>({per_operation_cents:limitDollars(l.per_operation_cents),daily_cents:limitDollars(l.daily_cents),lifetime_cents:limitDollars(l.lifetime_cents)});
/** -1 (unlimited) is accepted only for a field whose max is -1; finite values then obey optional ceiling in cents. */
export function parseLimits(t:LimitText,max:Limits,ceiling=Number.MAX_SAFE_INTEGER,opts:{positive?:boolean}={}):{limits?:Limits;error?:string}{
 const out={} as Limits;
 for(const f of LIMIT_FIELDS){
  const c=limitCents(t[f.key]),m=max[f.key];
  if(c===null)return {error:f.label+" must be dollars, like 25 or 25.50"+(m===UNLIMITED?", or -1 for unlimited.":".")};
  if(c===UNLIMITED){if(m!==UNLIMITED)return {error:f.label+" cannot be unlimited here."};}
  else{
   if(opts.positive&&c<=0)return {error:f.label+" must be above zero, or -1 for unlimited."};
   const cap=m===UNLIMITED?ceiling:m;if(c>cap)return {error:f.label+" can be at most "+toDollars(cap)+" dollars."};
  }
  out[f.key]=c;
 }
 if(!Object.values(max).includes(UNLIMITED)&&(out.per_operation_cents>out.daily_cents||out.daily_cents>out.lifetime_cents))return {error:"Keep per operation at or below per day, and per day at or below total."};
 return {limits:out};
}
export default function LimitFields({value,max,onChange,disabled,legend="Spending limits"}:{value:LimitText;max:Limits;onChange:(v:LimitText)=>void;disabled?:boolean;legend?:string}){
 const id=useId(),unl=LIMIT_FIELDS.filter(f=>max[f.key]===UNLIMITED).map(f=>f.label.toLowerCase());
 return <fieldset className="app-limits" disabled={disabled}><legend>{legend}</legend>
  {LIMIT_FIELDS.map(f=><label key={f.key} htmlFor={id+f.key}><span>{f.label}</span><span className="input-wrap"><span aria-hidden="true">$</span><input id={id+f.key} type="text" inputMode="decimal" autoComplete="off" value={value[f.key]} onChange={e=>onChange({...value,[f.key]:e.target.value})} aria-describedby={id+"max"}/></span></label>)}
  <small id={id+"max"}>Most allowed: {LIMIT_FIELDS.map((f,i)=>["per operation","per day","total"][i]+" "+limitLabel(max[f.key])).join(", ")}.{unl.length?" Enter -1 for unlimited ("+unl.join(", ")+"). -1 never raises a capped field.":""}</small>
 </fieldset>;
}
