import test from "node:test";
import assert from "node:assert/strict";
import { access, readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { digest } from "../apps/healing-hub/src/workbench-connectors.mjs";
import { createConsoleStore } from "../apps/healing-hub/src/console-store.mjs";
import { appendWorkbenchRecord, validateWorkbenchRecords } from "../apps/healing-hub/src/workbench-records.mjs";
import { createTestingGovernanceService } from "../apps/healing-hub/src/testing-governance-service.mjs";
import { freezePlan, recordCaseReview } from "../apps/healing-hub/src/testing-governance-review.mjs";

const url=new URL("../apps/healing-hub/src/testing-governance-pilot.mjs",import.meta.url);
const installed=await access(url).then(()=>true,e=>{if(e.code==="ENOENT")return false;throw e;});
const api=installed?await import(url):{};
function feature(k){assert.equal(typeof api[k],"function","missing internal P1b copy-pilot feature: "+k);return api[k];}
const project={id:"pilot-copy",repo:"example/fixture-pilot"},ref="example/fixture-pilot#31";
const original={title:"复制配置",body:"复制继承 low，编辑副本为 high 时原件仍为 low。",state:"open"};
const when="2026-12-27T08:00:00.000Z",authorId="local:author",fixtureId="copy-config-level-v1";
const checks=[
  ["copy-inherits-level","afterCopy","copy.level.afterCopy","low"],
  ["copy-edited-level","afterEdit","copy.level.afterEdit","high"],
  ["original-stays-low","afterEdit","original.level.afterEdit","low"],
];
const hash=(alg,b)=>createHash(alg).update(b).digest("hex");
// Local-only synthetic snapshot. When installed, BOTH sides independently
// inspect real, bounded pilot module bytes. The two Git-format identities are
// fixture provenance, never advertised as the current Hub HEAD or deployment.
function objectId(type,b){return hash("sha1",Buffer.concat([Buffer.from(type+" "+b.length+"\0"),b]));}
function identity(b){
  const blob=objectId("blob",b), tree=objectId("tree",Buffer.concat([Buffer.from("100644 copy-pilot.mjs\0"),Buffer.from(blob,"hex")]));
  return {tree,sha:objectId("commit",Buffer.from("tree "+tree+"\nauthor QA <fixture@example.invalid> 0 +0000\ncommitter QA <fixture@example.invalid> 0 +0000\n\nLocal fixture snapshot\n"))};
}
async function setup(t,{compatible=true}={}){
  const dir=await mkdtemp(join(tmpdir(),"hub-p1b-local-"));
  const store=createConsoleStore({dataDir:join(dir,"ledger"),initialState:{revision:0,activity:[],tasks:[],requests:[]},
    validate:s=>validateWorkbenchRecords(s.workbenchRecords,s.tasks)});
  t.after(async()=>{try{await store.close();}finally{await rm(dir,{recursive:true,force:true});}});
  // The red-baseline control can prepare a real P1a record even before a
  // pilot is installed. A missing module is never an observed implementation.
  const snapshot=join(dir,"reviewed-implementation.mjs");
  await writeFile(snapshot,installed?await readFile(url):Buffer.from("// synthetic red-baseline placeholder\n"));
  const impl=identity(await readFile(snapshot)),observed=installed?identity(await readFile(url)):null;
  const req={projectId:project.id,repo:project.repo,requirementRef:ref,revision:"1",title:original.title,
    contractHash:digest([original.title,original.body,original.state]),baselineSha:"b".repeat(40),treeSha:"c".repeat(40),asOf:"2026-12-27",
    ruleVersion:"1",allowedPaths:["docs/"],budget:{perFileBytes:512,totalReadBytes:4096,contextBytes:2048}};
  const sourcePlan=["index","story","contract","decision","tests","history"].map((key,i)=>({key,step:i+2,required:true,priority:1,template:"copy-setting",mode:i===4?"metadata":"full"}));
  const availableSources=sourcePlan.map(({key,step})=>({key,version:1,projectId:project.id,repo:project.repo,baselineSha:req.baselineSha,
    treeSha:req.treeSha,path:"docs/"+key+".md",date:"2026-12-01",status:step===5?"approved":"available",
    content:key,contentDigest:hash("sha256",key),byteLength:Buffer.byteLength(key)}));
  const statement=compatible?"副本继承原件，改副本不改原件。":"副本初始继承 high，修改副本到 low，原件仍为 high。";
  for(const [version,status,actor] of [[0,"candidate","local:knowledge-author"],[1,"approved","local:knowledge-reviewer"]])
    await store.transact(s=>appendWorkbenchRecord(s,project,{kind:"knowledge",key:"copy",expectedVersion:version,
      payload:{title:"复制设置",statement,category:"pattern",status,baselineSha:req.baselineSha,sourceRefs:["fixture:copy"],reviewNote:status==="approved"?"已核对":""}},actor,when));
  const service=createTestingGovernanceService({store,now:()=>new Date(when),loadInputs:async()=>({requirementSnapshot:req,sourcePlan,availableSources,relationKeys:["copy"],budgetBytes:6000})});
  const saved=await service.createOrResumeDraft(project,ref,0,"manual");assert.equal(saved.readiness,"ready");
  const selection={project,batchId:saved.batchId,revision:saved.revision},state=await store.read();
  const base={records:state.workbenchRecords,original,authorId,implementation:impl},reviews=[];
  let plan=freezePlan(selection,{...base,reviews});
  if(compatible){
    for(const [stage,principalId] of [["design","local:design-reviewer"],["implementation","local:implementation-reviewer"]]){
      const receipt=recordCaseReview(plan,{stage,verdict:"pass",planDigest:plan.designDigest,
        ...(stage==="implementation"?{...impl,assertionDigest:plan.assertionDigest}:{})},{principalId,sessionId:"local-session",at:when});
      assert.equal(receipt.verdict,"pass");reviews.push(receipt);plan=freezePlan(selection,{...base,reviews});
    }
    assert.equal(plan.state,"reviewed");assert.equal(plan.requiredCases.length,1);
    assert.deepEqual(plan.requiredCases[0].assertions.map(c=>[c.id,c.operand,c.expected]),checks.map(([i,,o,e])=>[i,o,e]));
  }else assert.equal(plan.state,"needs-input");
  return {plan,selection,trusted:{...base,reviews,observedImplementation:observed},stored:()=>store.read()};
}
const attemptId="pilot-fixture-01";
const pilot=(f,overrides={})=>feature("runCopyPilot")(f.selection,{...f.trusted,attemptId,...overrides});
function independentEvidence(plan,behavior){
  // Both deliberate ordinary defects live ONLY in this test helper, never in
  // the product's interface. Observations come from three separate Map reads.
  const owner=attemptId,objects=new Map(),o="pilot-fixture-01/original",c="pilot-fixture-01/copy";
  const before={level:"low",owner};objects.set(o,before);
  objects.set(c,behavior==="shared"?objects.get(o):{...objects.get(o)});
  const values=[objects.get(c).level];
  if(behavior!=="noop")objects.get(c).level="high";
  values.push(objects.get(c).level,objects.get(o).level);
  const observations=checks.map(([id,phase,operand],i)=>({id,phase,operand,actual:values[i],observed:true}));
  const item=plan.requiredCases[0],created=[o,c],removed=created.filter(k=>objects.delete(k));
  const remaining=[...objects].filter(([,v])=>v.owner===owner).map(([k])=>k);
  const executionReceipt={attemptId,owner,batchId:plan.binding.batchId,revision:plan.binding.revision,designDigest:plan.designDigest,
    assertionDigest:plan.assertionDigest,fixtureId,caseId:item.caseId,caseVersion:item.caseVersion,semanticDigest:item.semanticDigest,
    sha:plan.implementation.sha,tree:plan.implementation.tree,observations};
  const cleanupReceipt={attemptId,owner,created,removed,remaining,enumerated:true};
  return {executionReceipt,cleanupReceipt,values};
}
const evaluate=(plan,e,c)=>feature("evaluateCopyPilot")(plan,e,c);
const resultRows=r=>r.checks.map(x=>[x.id,x.phase,x.operand,x.expected,x.actual,x.observed,x.verdict]);
test("P1b control: the real P0/P1a flow yields an independently reviewed plan but no pilot receipt",async t=>{
  const f=await setup(t);assert.equal(f.plan.state,"reviewed");assert.equal(f.plan.executionReceipt??null,null);
  assert.notEqual(f.plan.designReview.principalId,f.plan.implementationReview.principalId);
  assert.deepEqual(independentEvidence(f.plan,"noop").values,["low","low","low"]);
  assert.deepEqual(independentEvidence(f.plan,"shared").values,["low","high","high"]);
});
test("P1b manual local pilot actually observes three fixed values, binds both records, and cleans its two named objects",async t=>{
  const f=await setup(t),before=await f.stored(),r=await pilot(f);
  assert.equal(r.verdict,"pass");assert.equal(r.state,"completed");assert.equal(r.businessVerdict,"pass");assert.equal(r.cleanupVerdict,"verified");
  assert.deepEqual(resultRows(r),checks.map(([id,phase,op,e])=>[id,phase,op,e,e,true,"pass"]));
  const a=r.executionReceipt,cl=r.cleanupReceipt,item=f.plan.requiredCases[0];
  for(const [k,v] of Object.entries({batchId:f.selection.batchId,revision:f.selection.revision,fixtureId,caseId:item.caseId,
    caseVersion:item.caseVersion,semanticDigest:item.semanticDigest,designDigest:f.plan.designDigest,assertionDigest:f.plan.assertionDigest,
    sha:f.trusted.observedImplementation.sha,tree:f.trusted.observedImplementation.tree,attemptId}))assert.equal(a[k],v,k);
  assert.deepEqual(a.observations.map(o=>[o.id,o.phase,o.operand,o.actual,o.observed]),checks.map(([id,p,op,e])=>[id,p,op,e,true]));
  assert.equal(cl.attemptId,attemptId);assert.ok(a.owner);assert.equal(cl.owner,a.owner);
  assert.equal(cl.created.length,2);assert.equal(new Set(cl.created).size,2);assert.ok(cl.created.every(k=>typeof k==="string"&&k.length));
  assert.deepEqual([...cl.removed].sort(),[...cl.created].sort());assert.equal(cl.enumerated,true);assert.deepEqual(cl.remaining,[]);
  assert.deepEqual(await f.stored(),before,"manual pilot must not enqueue or write back into the original ledger");
  const replay=await evaluate(f.plan,a,cl);assert.equal(replay.verdict,r.verdict);assert.deepEqual(resultRows(replay),resultRows(r));
});
test("P1b missing review, missing local observation, ordinary implementation drift or incompatible case blocks before execution",async t=>{
  const f=await setup(t),other=await setup(t,{compatible:false});
  const actions=[[f,{reviews:f.trusted.reviews.slice(0,1)}],[f,{observedImplementation:null}],
    [f,{observedImplementation:{...f.trusted.implementation,tree:"d".repeat(40)}}],[other,{}]];
  for(const [x,o] of actions){
    const before=await x.stored(),r=await pilot(x,o);assert.equal(r.state,"blocked");assert.equal(r.verdict,"blocked");
    assert.equal(r.createdCount,0);assert.equal(r.executionReceipt??null,null);assert.equal(r.cleanupReceipt??null,null);
    assert.deepEqual(await x.stored(),before);
  }
});
for(const [behavior,values,verdicts] of [["noop",["low","low","low"],["pass","fail","pass"]],["shared",["low","high","high"],["pass","pass","fail"]]]){
  test("P1b ordinary test-only "+behavior+" observation fails exactly one required business assertion with cleanup verified",async t=>{
    const f=await setup(t),{executionReceipt:a,cleanupReceipt:c}=independentEvidence(f.plan,behavior);
    assert.deepEqual(a.observations.map(x=>x.actual),values);assert.deepEqual(c.remaining,[]);
    const r=await evaluate(f.plan,a,c);assert.equal(r.verdict,"fail");assert.equal(r.businessVerdict,"fail");assert.equal(r.cleanupVerdict,"verified");
    assert.deepEqual(resultRows(r),checks.map(([id,p,op,e],i)=>[id,p,op,e,values[i],true,verdicts[i]]));
  });
}
test("P1b missing or skipped observation remains incomplete even if cleanup is complete",async t=>{
  const f=await setup(t),{executionReceipt:a,cleanupReceipt:c}=independentEvidence(f.plan,"ordinary");
  for(const observations of [a.observations.slice(0,2),a.observations.map((x,i)=>i===1?{...x,observed:false}:x)]){
    const r=await evaluate(f.plan,{...a,observations},c);assert.notEqual(r.verdict,"pass");assert.equal(r.businessVerdict,"incomplete");
    assert.equal(r.cleanupVerdict,"verified");
  }
});
test("P1b an incomplete cleanup never passes and never erases a real prior business failure",async t=>{
  const f=await setup(t),ok=independentEvidence(f.plan,"ordinary"),bad=independentEvidence(f.plan,"shared");
  for(const cleanup of [null,{...ok.cleanupReceipt,enumerated:false},{...ok.cleanupReceipt,remaining:[ok.cleanupReceipt.created[0]]}]){
    const r=await evaluate(f.plan,ok.executionReceipt,cleanup);assert.notEqual(r.verdict,"pass");
    assert.equal(r.businessVerdict,"pass");assert.notEqual(r.cleanupVerdict,"verified");
    const r2=await evaluate(f.plan,bad.executionReceipt,cleanup);assert.equal(r2.businessVerdict,"fail");assert.notEqual(r2.verdict,"pass");
    assert.equal(r2.checks.find(c=>c.id==="original-stays-low").verdict,"fail");
  }
});

test("P1b two explicit manual runs sharing a caller correlation remain distinct from rereading one receipt",async t=>{
  const f=await setup(t),before=await f.stored();
  const first=await pilot(f),second=await pilot(f);  // two actual invocations with identical input
  const actualId=r=>r.runId??r.actualAttemptId??r.attemptId;
  const callerId=r=>r.requestId??r.correlationId??r.attemptId;
  const view=r=>({actual:actualId(r.executionReceipt),caller:callerId(r.executionReceipt),owner:r.cleanupReceipt.owner,
    created:r.cleanupReceipt.created,removed:r.cleanupReceipt.removed,remaining:r.cleanupReceipt.remaining});
  t.diagnostic("actual manual calls "+JSON.stringify([view(first),view(second)]));
  for(const r of [first,second]){
    const a=r.executionReceipt,c=r.cleanupReceipt;assert.equal(r.verdict,"pass");
    assert.equal(callerId(a),attemptId);assert.equal(callerId(c),attemptId);
    assert.ok(actualId(a));assert.equal(actualId(a),actualId(c));assert.equal(a.owner,c.owner);
    assert.deepEqual([...c.created].sort(),[...c.removed].sort());assert.equal(c.created.length,2);assert.deepEqual(c.remaining,[]);
    const replay=await evaluate(f.plan,a,c),again=await evaluate(f.plan,a,c);
    assert.deepEqual(replay,again,"pure re-evaluation of one saved receipt is not a third run");
    assert.equal(replay.verdict,"pass");assert.equal(actualId(replay.executionReceipt),actualId(a));
    assert.deepEqual(resultRows(replay),resultRows(r));
  }
  assert.deepEqual(await f.stored(),before);
  const a=view(first),b=view(second);
  assert.notEqual(a.actual,b.actual,"two manual executions need two actual run identities, not the common request correlation");
  assert.notEqual(a.owner,b.owner,"each actual run owns its cleanup scope");
  assert.ok(a.created.every(k=>!b.created.includes(k)),"two actual local runs have disjoint named fixture objects");
  const mixed=await evaluate(f.plan,first.executionReceipt,second.cleanupReceipt);
  assert.notEqual(mixed.verdict,"pass");assert.notEqual(mixed.cleanupVerdict,"verified");
});
