import {test} from "node:test";
import assert from "node:assert/strict";
import {limitsSchema,mintLimitsSchema,budgetSchema,DEFAULT_LIMITS,PLATFORM_LIMITS,PLATFORM_MINT_LIMITS,minLimits,withinLimits,withinBudget,moneySchema} from "../lib/app-policy";
const U={per_operation_cents:-1,daily_cents:-1,lifetime_cents:-1};
test("sentinel-aware intersection never turns finite caps into unlimited",()=>{
 assert.deepEqual(minLimits(U,U),U);
 assert.deepEqual(minLimits(U,DEFAULT_LIMITS,U),DEFAULT_LIMITS);
 assert.deepEqual(minLimits({...U,per_operation_cents:0},U),{...U,per_operation_cents:0});
 assert.deepEqual(minLimits(PLATFORM_LIMITS,U),U);
 assert.deepEqual(minLimits(PLATFORM_LIMITS,DEFAULT_LIMITS),DEFAULT_LIMITS);
 assert.deepEqual(minLimits(PLATFORM_MINT_LIMITS,DEFAULT_LIMITS),DEFAULT_LIMITS);
 assert.throws(()=>minLimits());
});
test("unlimited can be reduced but finite consent never becomes unlimited",()=>{
 assert.equal(withinLimits(DEFAULT_LIMITS,U),true);
 assert.equal(withinLimits(U,DEFAULT_LIMITS),false);
 assert.equal(withinLimits({...DEFAULT_LIMITS,per_operation_cents:-1},DEFAULT_LIMITS),false);
 assert.equal(withinLimits(U,U),true);
 assert.equal(withinLimits({...DEFAULT_LIMITS,daily_cents:-2},U),false);
});
test("all debit, mint, and app budgets allow -1 unlimited while rejecting invalid sentinels",()=>{
 assert.equal(limitsSchema.safeParse({...DEFAULT_LIMITS,per_operation_cents:-1}).success,true);
 assert.equal(limitsSchema.safeParse(U).success,true);
 assert.equal(mintLimitsSchema.safeParse(U).success,true);
 assert.equal(limitsSchema.safeParse({...DEFAULT_LIMITS,per_operation_cents:-2}).success,false);
 for(const invalid of [-2,-1.01,Infinity,NaN,"-1",100_000_001]){
  assert.equal(budgetSchema.safeParse(invalid).success,false);
 }
 assert.equal(budgetSchema.safeParse(-1).success,true);
 assert.deepEqual(DEFAULT_LIMITS,{per_operation_cents:100000,daily_cents:500000,lifetime_cents:5000000});
});
test("unlimited policies retain nonnegative safe counters and positive bounded money amounts",()=>{
 for(const amount of [0,1,Number.MAX_SAFE_INTEGER])assert.equal(withinBudget(amount,-1),true);
 for(const amount of [-1,NaN,Infinity,Number.MAX_SAFE_INTEGER+1])assert.equal(withinBudget(amount,-1),false);
 assert.equal(withinBudget(1,0),false);assert.equal(withinBudget(0,0),true);
 assert.equal(withinBudget(1,-2),false);
 assert.equal(withinBudget(100,100),true);assert.equal(withinBudget(101,100),false);
 for(const amount_cents of [-1,0,100_000_001])assert.equal(moneySchema.safeParse({amount_cents,description:"Reward",external_reference:"raid"}).success,false);
});
