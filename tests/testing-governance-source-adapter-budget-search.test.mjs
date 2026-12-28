import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { resolvePinnedSources } from "../apps/healing-hub/src/testing-governance-source-adapter.mjs";
import { buildSourceLedger } from "../apps/healing-hub/src/testing-governance-sources.mjs";

const pin = {projectId:"fixture-calendar", repo:"example/calendar", baselineSha:"b".repeat(40), treeSha:"c".repeat(40)};
const H = (type, data) => createHash(type).update(data).digest("hex");
const shared = "业务约定\n字段 label 表示标签名。\n保存后重新显示。";
const size = Buffer.byteLength(shared);
const form = (step, key, mode, sourceKeys, keywords = []) =>
  ({step,key,mode,sourceKeys,keywords,required:true,priority:1,template:"calendar"});
const viewPlan = [form(3,"labels","full",["spec"]),form(4,"labels","section",["spec"],["字段"])];
function fixture(docs, totalReadBytes) {
  const calls=[];
  const request = {...pin, requirementRef:"REQ-35",revision:"1",title:"日历标签",ruleVersion:"1",
    contractHash:"a".repeat(64),asOf:"2026-12-12",allowedPaths:["docs/"],
    budget:{perFileBytes:1024,totalReadBytes,contextBytes:12}};
  const files = docs.map(([sourceKey,businessKey,body]) => {
    const value=Buffer.from(body), header=Buffer.concat([Buffer.from("blob "+value.length),Buffer.from([0]),value]);
    return {sourceKey,businessKeys:[businessKey],version:1,date:"2026-12-01",status:"approved",
      path:"docs/"+sourceKey+".md",byteLength:value.length,contentDigest:H("sha256",value),blobSha:H("sha1",header)};
  });
  const bodies = new Map(docs.map(([id,,s])=>[id,Buffer.from(s)]));
  const reader = {...pin,files,read:async id=>{calls.push(id);assert.ok(bodies.has(id));return bodies.get(id);}};
  return {calls,request,async run(plan) {
    const out=await resolvePinnedSources(request,plan,reader);
    const l=buildSourceLedger(request,plan,out.availableSources);
    return {out,l};
  }};
}
const picked=(l,n)=>l.steps.find(s=>s.step===n).items.filter(e=>e.decision==="adopted");
const gap=(out,step,key)=>out.gaps.some(g=>g.step===step && g.key===key && g.required);
const readBytes=(out)=>out.readReceipts.reduce((a,r)=>a+r.readBytes,0);

test("the exact physical budget admits both the full and section views of one specification", async () => {
  const f=fixture([["spec","labels",shared]],size);
  const {out,l}=await f.run(viewPlan);
  assert.deepEqual(f.calls,["spec"]);
  assert.equal(readBytes(out),size);
  assert.deepEqual(out.gaps,[]);
  assert.equal(gap(l,3,"labels"),false);
  assert.equal(gap(l,4,"labels"),false,"the cached section must not consume a second physical read budget");
  assert.deepEqual(picked(l,3).map(e=>e.readState),["full"]);
  assert.deepEqual(picked(l,4).map(e=>[e.readState,e.startLine,e.endLine]),[["section",2,2]]);
  const used=l.steps.flatMap(s=>s.items).reduce((n,e)=>n+e.injectedBytes,0);
  assert.ok(used>0 && used<=f.request.budget.contextBytes && used<size);
});

test("one byte below the same whole-file cost makes both required views unavailable without a read", async () => {
  const f=fixture([["spec","labels",shared]],size-1),{out,l}=await f.run(viewPlan);
  assert.deepEqual(f.calls,[]);
  assert.equal(readBytes(out),0);
  for(const n of [3,4]) {
    assert.ok(gap(out,n,"labels"));
    assert.ok(gap(l,n,"labels"));
    assert.deepEqual(picked(l,n),[]);
  }
});

test("literal ADR search identifies an independent matching rule, not every unrelated rule version one", async () => {
  const p=[form(5,"display-choice","section",["arch-01","arch-02"],["排序"])];
  const independent=[["arch-01","label-font","统一字号。"],["arch-02","label-order","排序按创建时间。"]];
  const f=fixture(independent,1024), {out,l}=await f.run(p);
  assert.equal(gap(out,5,"display-choice"),false,"independent rule version numbers must not collide");
  assert.equal(gap(l,5,"display-choice"),false);
  const decisions=picked(l,5);
  assert.deepEqual(decisions.map(e=>[e.path,e.version]),[["docs/arch-02.md",1]]);
  assert.ok(f.calls.includes("arch-02"));
  // Distinct approved texts claiming the same explicit rule version are not
  // an opportunity to choose either text by catalogue order.
  const ambiguous=fixture([["arch-01","display-choice","排序按标题。"],["arch-02","display-choice","排序按日期。"]],1024);
  const {l:conflict}=await ambiguous.run(p);
  assert.deepEqual(picked(conflict,5),[]);
  assert.ok(gap(conflict,5,"display-choice"));
});
