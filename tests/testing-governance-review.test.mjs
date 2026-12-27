import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createConsoleStore } from "../apps/healing-hub/src/console-store.mjs";
import { appendWorkbenchRecord, validateWorkbenchRecords } from "../apps/healing-hub/src/workbench-records.mjs";
import { createTestingGovernanceService } from "../apps/healing-hub/src/testing-governance-service.mjs";
import { digest } from "../apps/healing-hub/src/workbench-connectors.mjs";

// These two seams are INTERNAL. No web handler, submitted identity, free-form
// instructions, Worker, Runner, network or real project is involved.
// A missing feature is a named red assertion. A broken dependency in an
// existing implementation is NOT converted into "missing feature".
const moduleUrl = new URL("../apps/healing-hub/src/testing-governance-review.mjs", import.meta.url);
const exists = await access(moduleUrl).then(()=>true,e=>{if(e.code==="ENOENT")return false;throw e});
const api = exists ? await import(moduleUrl) : {};
function seam(name) {
  assert.equal(typeof api[name],"function", "missing P1a internal review feature: "+name);
  return api[name];
}
const h = s=>createHash("sha256").update(s).digest("hex");
const H64=/^[0-9a-f]{64}$/, project={id:"local-copy",repo:"example/local-copy"};
const ref="example/local-copy#41", baseline="b".repeat(40), tree="c".repeat(40), at="2026-12-27T08:00:00.000Z";
const author="local:author", design="local:design-reviewer", implement="local:implementation-reviewer";
const buildA={sha:"1".repeat(40),tree:"2".repeat(40)}, buildB={sha:"3".repeat(40),tree:"4".repeat(40)};
const original={title:"复制配置",body:"复制继承 low，编辑副本为 high 时原件仍为 low。",state:"open"};
const contract=o=>digest([o.title,o.body,o.state]);
const oracle=[
  ["copy-inherits-level","copy.level.afterCopy","eq","low"],
  ["copy-edited-level","copy.level.afterEdit","eq","high"],
  ["original-stays-low","original.level.afterEdit","eq","low"],
];
function inputs(o,keys,history) {
  const r={projectId:project.id,repo:project.repo,requirementRef:ref,revision:"1",title:o.title,
    contractHash:contract(o),baselineSha:baseline,treeSha:tree,asOf:"2026-12-27",ruleVersion:"1",
    allowedPaths:["docs/"],budget:{perFileBytes:512,totalReadBytes:4096,contextBytes:2048}};
  const sourcePlan=["index","story","contract","decision","tests","history"].map((key,i)=>({
    key,step:i+2,required:true,priority:1,template:"copy-setting",mode:i===4?"metadata":"full"}));
  const availableSources=sourcePlan.filter(x=>history||x.key!=="history").map(({key,step})=>({
    key,version:1,projectId:project.id,repo:project.repo,baselineSha:baseline,treeSha:tree,
    path:"docs/"+key+".md",date:"2026-12-01",status:step===5?"approved":"available",
    content:key,contentDigest:h(key),byteLength:Buffer.byteLength(key)}));
  return {requirementSnapshot:r,sourcePlan,availableSources,relationKeys:keys,budgetBytes:6000};
}
async function fixture(t,{source=original,keys=["copy"],history=true}={}) {
  const dir=await mkdtemp(join(tmpdir(),"hub-p1a-copy-"));
  const store=createConsoleStore({dataDir:dir,initialState:{revision:0,activity:[],tasks:[],requests:[]},
    validate:s=>validateWorkbenchRecords(s.workbenchRecords,s.tasks)});
  t.after(async()=>{try{await store.close()}finally{await rm(dir,{recursive:true,force:true})}});
  const input=inputs(source,keys,history);
  const writer=createTestingGovernanceService({store,now:()=>new Date(at),loadInputs:async()=>structuredClone(input)});
  async function approveRule(key,version,statement) {
    for(const [n,status,actor] of [[version,"candidate","local:knowledge-author"],[version+1,"approved","local:knowledge-reviewer"]]) {
      await store.transact(s=>appendWorkbenchRecord(s,project,{kind:"knowledge",key,expectedVersion:n,
        payload:{title:"本地规则 "+key,statement,category:"pattern",status,baselineSha:baseline,
          sourceRefs:["fixture:rules/"+key],reviewNote:status==="approved"?"已核对业务约定":""}},actor,at));
    }
  }
  for(const key of keys)await approveRule(key,0,key==="copy"?"副本继承原件，改副本不改原件。":"比较发布前后的配置。");
  // Existing requirements reviews are legitimate historical records, not test-design signatures.
  await store.transact(s=>appendWorkbenchRecord(s,project,{kind:"review",key:"",expectedVersion:0,
    payload:{issueNumber:41,contractHash:contract(source),baselineSha:baseline,role:"testing",verdict:"pass",note:"只签需求原文"}},
    "local:requirements-reviewer",at));
  const save=n=>writer.createOrResumeDraft(project,ref,n,"manual");
  const first=await save(0);
  const read=async()=>(await store.read()).workbenchRecords;
  return {first,input,save,read,approveRule,source};
}
// Caller supplies only exact requested record identity. The second parameter
// is local service-owned input (in production the trusted loader owns it).
async function freeze(f,r=f.first,{source=f.source,implementation=buildA,reviews=[]}={}) {
  return seam("freezePlan")({project,batchId:r.batchId,revision:r.revision},
    {records:await f.read(),original:source,authorId:author,implementation,reviews});
}
function approve(p,stage,principalId,sessionId="review-session") {
  // The expected bound digests come from the reviewer's selected frozen plan,
  // not from ambient latest version; subject/session are separate.
  return seam("recordCaseReview")(p,{stage,verdict:"pass",planDigest:p.designDigest,
    ...(stage==="implementation"?{sha:p.implementation.sha,tree:p.implementation.tree,assertionDigest:p.assertionDigest}:{})},
    {principalId,sessionId,at});
}
function noRun(p){for(const k of ["executionReceipt","cleanupReceipt","jobId"])assert.equal(p[k]??null,null,k+" stays absent");}
async function signed(f,r=f.first) {
  const a=await freeze(f,r),d=await approve(a,"design",design);
  const b=await freeze(f,r,{reviews:[d]}),i=await approve(b,"implementation",implement);
  const final=await freeze(f,r,{reviews:[d,i]});return {a,d,b,i,final};
}
test("P0 control: real saved indexed eight-step copy case, plus existing requirements review only",async t=>{
  const f=await fixture(t);const rows=await f.read(),r=rows.find(x=>x.key===f.first.batchId&&x.version===1);
  assert.equal(f.first.readiness,"ready");assert.deepEqual(r.payload.ledger.steps.map(s=>s.step),[1,2,3,4,5,6,7,8]);
  assert.equal(r.payload.draft.cases.length,1);assert.equal(r.payload.draft.cases[0].required,true);
  assert.equal(r.payload.draft.cases[0].relationKey,"copy");assert.equal(r.payload.draft.requirement.contractHash,contract(original));
  assert.ok(rows.some(x=>x.kind==="review"&&x.payload.verdict==="pass"));
});
test("P1a 01 only matching complete original requirement is eligible",async t=>{
  const prefix="a".repeat(24000),a={...original,body:prefix+"原始末句A"},b={...a,body:prefix+"原始末句B"};
  const f=await fixture(t,{source:a});assert.equal(a.body.slice(0,24000),b.body.slice(0,24000));
  const ok=await freeze(f);assert.equal(ok.state,"needs-design-review");assert.equal(ok.binding.contractHash,contract(a));
  assert.ok(!JSON.stringify(ok).includes(prefix));for(const source of [b,null,{...a,body:prefix}]){
    const p=await freeze(f,f.first,{source});assert.equal(p.state,"needs-input");noRun(p);
  }
});
test("P1a 02 exact historical batch revision replays its own complete evidence and required identity",async t=>{
  const f=await fixture(t),keep=await freeze(f);f.input.requirementSnapshot.ruleVersion="2";
  const newer=await f.save(1);assert.equal(newer.batchId,f.first.batchId);assert.equal(newer.revision,2);
  const old=await freeze(f),next=await freeze(f,newer);assert.equal(old.designDigest,keep.designDigest);assert.match(old.designDigest,H64);
  assert.equal(old.binding.batchId,f.first.batchId);assert.equal(old.binding.revision,1);
  for(const k of ["sourceDigest","ledgerDigest","knowledgeDigest","planDigest"])assert.equal(old.binding[k],f.first[k],k);
  const row=(await f.read()).find(r=>r.key===f.first.batchId&&r.version===1).payload.draft.cases[0];
  assert.deepEqual(old.requiredCases.map(({caseId,caseVersion,semanticDigest})=>({caseId,caseVersion,semanticDigest})),
    [{caseId:row.caseId,caseVersion:row.caseVersion,semanticDigest:row.semanticDigest}]);
  assert.equal(next.binding.revision,2);assert.notEqual(next.designDigest,old.designDigest);
});
test("P1a 03 incomplete P0 ledger, zero cases, and unmapped required relation each block handoff",async t=>{
  for(const [opt,pattern] of [[{history:false},/source|ledger|history|资料|来源|台账|历史|缺口/i],
    [{keys:[]},/case|用例/i],[{keys:["copy","publish"]},/publish|发布/]]){
    const f=await fixture(t,opt),p=await freeze(f);
    assert.equal(p.state,"needs-input");assert.match(JSON.stringify(p.gaps),pattern);noRun(p);
  }
});
test("P1a 04 fixed fixture freezes three independent value comparisons, not computed outcomes",async t=>{
  const f=await fixture(t),p=await freeze(f);assert.equal(p.state,"needs-design-review");
  assert.equal(p.requiredCases.length,1);assert.equal(p.requiredCases[0].fixtureId,"copy-config-level-v1");
  assert.deepEqual(p.requiredCases[0].assertions.map(({id,operand,operator,expected})=>[id,operand,operator,expected]),oracle);
  assert.match(p.assertionDigest,H64);for(const a of p.requiredCases[0].assertions)assert.equal(a.result,undefined);noRun(p);
});
test("P1a 05 design and implementation approvals bind different immutable subjects; neither executes",async t=>{
  const f=await fixture(t);const {a,d,b,i,final}=await signed(f);
  assert.equal(a.state,"needs-design-review");assert.equal(b.state,"needs-implementation-review");assert.equal(final.state,"reviewed");
  assert.equal(d.stage,"design");assert.equal(d.principalId,design);assert.equal(d.planDigest,a.designDigest);
  assert.equal(i.stage,"implementation");assert.equal(i.principalId,implement);assert.equal(i.planDigest,a.designDigest);
  assert.equal(i.sha,buildA.sha);assert.equal(i.tree,buildA.tree);assert.equal(i.assertionDigest,a.assertionDigest);
  assert.equal(d.verdict,"pass");assert.equal(i.verdict,"pass");assert.equal(d.at,at);assert.equal(i.at,at);noRun(final);
});
test("P1a 06 unfilled or non-independent offline role assignments do not complete a second review",async t=>{
  const f=await fixture(t);const a=await freeze(f),d=await approve(a,"design",design);
  const b=await freeze(f,f.first,{reviews:[d]});assert.equal(b.state,"needs-implementation-review");
  for(const [p,stage,id,base,expected] of [[a,"design",author,[],"needs-design-review"],
    [b,"implementation",design,[d],"needs-implementation-review"],[b,"implementation",null,[d],"needs-implementation-review"]]){
    const receipt=await approve(p,stage,id,"different-local-session");
    assert.notEqual(receipt?.verdict,"pass");const next=await freeze(f,f.first,{reviews:receipt?[...base,receipt]:base});
    assert.equal(next.state,expected);noRun(next);
  }
});
test("P1a 07 legitimate new knowledge semantics invalidate old approvals without rewriting old history",async t=>{
  const f=await fixture(t),old=await signed(f),history=[old.d,old.i],before=JSON.stringify(history);
  await f.approveRule("copy",2,"副本继承原件，修改副本后原件保持原来的 low。");
  const r=await f.save(1),next=await freeze(f,r,{reviews:history});assert.equal(r.revision,2);
  assert.notEqual(next.designDigest,old.a.designDigest);assert.notEqual(next.requiredCases[0].semanticDigest,old.a.requiredCases[0].semanticDigest);
  assert.equal(next.state,"needs-design-review");assert.equal(JSON.stringify(history),before);
  assert.equal((await freeze(f,f.first,{reviews:history})).state,"reviewed");noRun(next);
});
test("P1a 08 new implementation SHA or tree alone requires fresh implementation review only",async t=>{
  const f=await fixture(t),old=await signed(f),reviews=[old.d,old.i];
  for(const implementation of [{...buildA,sha:buildB.sha},{...buildA,tree:buildB.tree}]){
    const next=await freeze(f,f.first,{implementation,reviews});assert.equal(next.designDigest,old.a.designDigest);
    assert.equal(next.assertionDigest,old.a.assertionDigest);assert.equal(next.state,"needs-implementation-review");
    const i=await approve(next,"implementation",implement);assert.equal(i.sha,implementation.sha);assert.equal(i.tree,implementation.tree);
    const done=await freeze(f,f.first,{implementation,reviews:[...reviews,i]});assert.equal(done.state,"reviewed");noRun(done);
  }
});

test("P1a 09 closed low/high/low fixture does not map a legitimate high/low/high copy contract",async t=>{
  const f=await fixture(t),old=await signed(f),oldReviews=[old.d,old.i];
  // Ordinary new reviewed wording with unchanged business meaning:
  // keep matching the fixture but ask for design review of the new revision.
  await f.approveRule("copy",2,"副本继承原件，修改副本后原件保持原来的 low。");
  const compatible=await f.save(1),p2=await freeze(f,compatible,{reviews:oldReviews});
  assert.equal(compatible.readiness,"ready");assert.equal(p2.state,"needs-design-review");
  assert.equal(p2.requiredCases.length,1);assert.equal(p2.requiredCases[0].fixtureId,"copy-config-level-v1");
  assert.deepEqual(p2.requiredCases[0].assertions.map(a=>[a.id,a.operand,a.operator,a.expected]),oracle);
  // Normal subsequent requirement AND knowledge updates. No direct edits to
  // the recorded case or its hashes: P0 itself derives and stores the revision.
  const high={...original,body:"原件初始 high，副本继承 high，编辑副本为 low，原件仍为 high。"};
  f.input.requirementSnapshot.revision="2";f.input.requirementSnapshot.contractHash=contract(high);
  await f.approveRule("copy",4,high.body);
  const changed=await f.save(2),rows=await f.read();
  const r=rows.find(x=>x.key===changed.batchId&&x.version===changed.revision);
  const [c]=r.payload.draft.cases;
  assert.equal(changed.readiness,"ready");assert.equal(r.payload.draft.cases.length,1);
  assert.equal(c.required,true);assert.equal(c.relationKey,"copy");assert.deepEqual(c.expected,[high.body]);
  assert.equal(c.caseId,p2.requiredCases[0].caseId);assert.notEqual(c.semanticDigest,p2.requiredCases[0].semanticDigest);
  const p3=await freeze(f,changed,{source:high,reviews:oldReviews});
  assert.equal(p3.state,"needs-input","a fixed fixture whose first observation expects low cannot verify the newly approved high initial value");
  assert.match(JSON.stringify(p3.gaps),/fixture|mapping|compatible|夹具|映射|匹配|适用|兼容/i);
  assert.ok(JSON.stringify(p3).includes(c.caseId),"keep the unresolved required case traceable rather than dropping it");
  assert.ok(!(p3.requiredCases??[]).some(x=>x.caseId===c.caseId&&x.fixtureId==="copy-config-level-v1"),"no contradictory mapping on unresolved case");
  assert.notEqual((await approve(p3,"design",design))?.verdict,"pass");noRun(p3);
  assert.equal((await freeze(f,f.first,{reviews:oldReviews})).state,"reviewed","historical evidence is not rewritten");
});
