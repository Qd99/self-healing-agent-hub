import test from "node:test";
import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { buildSourceLedger } from "../apps/healing-hub/src/testing-governance-sources.mjs";
import { deriveDraft } from "../apps/healing-hub/src/testing-governance-model.mjs";
import { appendWorkbenchRecord,appendTestingGovernanceDraft } from "../apps/healing-hub/src/workbench-records.mjs";
import { freezePlan,recordCaseReview } from "../apps/healing-hub/src/testing-governance-review.mjs";
import { runCopyPilot,evaluateCopyPilot } from "../apps/healing-hub/src/testing-governance-pilot.mjs";
import { digest } from "../apps/healing-hub/src/workbench-connectors.mjs";

import { reconcileCopyRequest } from "../apps/healing-hub/src/testing-governance-reconcile.mjs";

const seamUrl=new URL("../apps/healing-hub/src/testing-governance-retest.mjs",import.meta.url);
const present=await access(seamUrl).then(()=>true,e=>{if(e.code==="ENOENT")return false;throw e});
const moduleApi=present?await import(seamUrl):{};
const project={id:"readback-copy",repo:"example/copy"},ref="example/copy#11",when="2026-12-27T12:00:00.000Z";
const original={title:"复制配置",body:"复制继承 low，编辑副本为 high 时原件仍为 low。",state:"open"};
const fixedArtifact=new URL("../apps/healing-hub/src/testing-governance-pilot.mjs",import.meta.url);
const hex=(alg,bytes)=>createHash(alg).update(bytes).digest("hex");
const obj=(kind,b)=>hex("sha1",Buffer.concat([Buffer.from(kind+" "+b.length+"\0"),b]));
// Independent, local test provenance of the actual fixture source bytes, never a release identity.
const inspected=async(label)=>{
  // Only closed local QA models or the exact, observed P1b source. No dynamic code execution.
  const bytes=label==="pilot"?await readFile(fixedArtifact):Buffer.from(qaObservation.toString()+"\n"+closedCopy[label].toString());
  const blob=obj("blob",bytes),tree=obj("tree",Buffer.concat([Buffer.from("100644 pilot.mjs\0"),Buffer.from(blob,"hex")]));
  return {sha:obj("commit",Buffer.from("tree "+tree+"\nauthor Fixture <qa@example.invalid> 0 +0000\ncommitter Fixture <qa@example.invalid> 0 +0000\n\n"+label+"\n")),tree};
};
function locked(o){if(o&&typeof o==="object"&&!Object.isFrozen(o)){Object.values(o).forEach(locked);Object.freeze(o);}return o;}
const keys=["index","story","contract","decision","tests","history"],baseline="b".repeat(40),treeSha="c".repeat(40);
async function setup(build,wording="副本继承原件，改副本不改原件。",authorId="local:author"){
  const relations=["copy"],revision=1;
  const state={workbenchRecords:[],tasks:[]};
  for(const key of relations)for(const [n,status,actor] of [[0,"candidate","local:knowledge-author"],[1,"approved","local:knowledge-reviewer"]]){
    appendWorkbenchRecord(state,project,{kind:"knowledge",key,expectedVersion:n,payload:{title:"本地规则 "+key,
      statement:key==="copy"?wording:"按发布约定比对配置。",
      category:"pattern",status,baselineSha:baseline,sourceRefs:["fixture:"+key],reviewNote:n?"已核对":""}},actor,when);
  }
  const req={projectId:project.id,repo:project.repo,requirementRef:ref,revision:"1",title:original.title,
    contractHash:digest([original.title,original.body,original.state]),baselineSha:baseline,treeSha,asOf:"2026-12-27",
    ruleVersion:"1",allowedPaths:["docs/"],budget:{perFileBytes:512,totalReadBytes:4096,contextBytes:2048}};
  const sp=keys.map((key,i)=>({key,step:i+2,mode:i===4?"metadata":"full",required:true,priority:1,template:"copy-setting"}));
  const sources=sp.map(({key,step})=>({key,version:1,projectId:project.id,repo:project.repo,baselineSha:baseline,treeSha,path:"docs/"+key+".md",
    date:"2026-12-01",status:step===5?"approved":"available",content:key,contentDigest:hex("sha256",key),byteLength:Buffer.byteLength(key)}));
  let row;
  for(let n=1;n<=revision;n++){req.ruleVersion=String(n);
    const ledger=buildSourceLedger(req,sp,sources),draft=deriveDraft(req,relations,{records:state.workbenchRecords,budgetBytes:6000});
    row=appendTestingGovernanceDraft(state,project,{ledger,draft,knowledgeBudgetBytes:6000},n-1,"manual",when).value.record;
  }
  const selection={project,batchId:row.key,revision:row.version},implementation=await inspected(build);
  const trusted={records:state.workbenchRecords,original,authorId,implementation,observedImplementation:await inspected(build),reviews:[]};
  let plan=freezePlan(selection,trusted);
  if(plan.state!=="needs-input")for(const [stage,principalId] of [["design","local:design-reviewer"],["implementation","local:implementation-reviewer"]]){
    const review=recordCaseReview(plan,{stage,verdict:"pass",planDigest:plan.designDigest,
      ...(stage==="implementation"?{...implementation,assertionDigest:plan.assertionDigest}:{})},{principalId,at:when});
    assert.equal(review.verdict,"pass");trusted.reviews.push(review);plan=freezePlan(selection,trusted);
  }
  return {selection,trusted,plan};
}
function intent(f,requestId){
  const b=f.plan.binding,required=f.plan.requiredCases;
  const key={projectId:project.id,repo:project.repo,batchId:b.batchId,revision:b.revision,requestId};
  // Agreed ordered intent encoding: it binds the reviewed plan and observed
  // implementation. A run ID is deliberately NOT an input to this digest.
  const intentDigest=digest(["copy-readback/v1",key.projectId,key.repo,key.batchId,key.revision,requestId,
    b.contractHash,b.ledgerDigest,b.knowledgeDigest,b.planDigest,f.plan.designDigest,f.plan.assertionDigest,
    f.trusted.observedImplementation.sha,f.trusted.observedImplementation.tree,
    required.map(c=>[c.caseId,c.caseVersion,c.semanticDigest,c.fixtureId])]);
  return {...key,intentDigest};
}
const target="original-stays-low", defaultEnv={fixtureId:"copy-config-level-v1",model:"in-process-map",version:1};
const closedCopy={
  shared:row=>({copy:row,edit(copy){copy.level="high";}}),
  stillShared:source=>({copy:source,edit(clone){Object.assign(clone,{level:"high"});}}),
  noEdit:row=>({copy:{...row},edit(){}}),
  normal:row=>({copy:{...row},edit(copy){copy.level="high";}}),
};
// A genuine metadata-only local rebuild: same source/tree, different commit message.
closedCopy.rebuiltShared=closedCopy.shared;
function qaObservation(f,model){
  const runId=randomUUID(),owner=runId,attemptId="manual-test",ids=[owner+"/original",owner+"/copy"];
  const objects=new Map();objects.set(ids[0],{level:"low"});
  const op=closedCopy[model](objects.get(ids[0]));objects.set(ids[1],op.copy);
  const levels=[objects.get(ids[1]).level];op.edit(objects.get(ids[1]));
  levels.push(objects.get(ids[1]).level,objects.get(ids[0]).level);
  const {binding:b,implementation,designDigest,assertionDigest}=f.plan,c=f.plan.requiredCases[0];
  const e={batchId:b.batchId,revision:b.revision,caseId:c.caseId,caseVersion:c.caseVersion,semanticDigest:c.semanticDigest,
    fixtureId:c.fixtureId,designDigest,assertionDigest,...implementation,runId,owner,attemptId,
    observations:c.assertions.map(({id,operand},n)=>({id,phase:n?"afterEdit":"afterCopy",operand,observed:true,actual:levels[n]}))};
  const removed=ids.filter(k=>objects.delete(k));
  const cl={runId,owner,attemptId,created:ids,removed,enumerated:true,remaining:[...objects.keys()]};
  const v=evaluateCopyPilot(f.plan,e,cl);assert.equal(v.cleanupVerdict,"verified");
  return {executionReceipt:e,cleanupReceipt:cl};
}
async function side(build,requestId,wording,authorId){
  const f=await setup(build,wording,authorId);assert.equal(f.plan.state,"reviewed");
  const run=build==="pilot"?runCopyPilot(f.selection,{...f.trusted,attemptId:"manual-test"}):qaObservation(f,build);
  const stamp=intent(f,requestId),link={...stamp,runId:run.executionReceipt.runId};
  return {f,run,stamp,link,storedEnv:{...link,semantics:{...defaultEnv}}};
}
async function pair(aModel="shared",bModel="pilot",wording,candidateAuthor){
  const a=await side(aModel,"baseline",undefined),b=await side(bModel,"candidate",wording,candidateAuthor);
  const trust={...b.f.trusted,implementationHistory:[{...a.stamp,implementation:a.f.trusted.implementation,
    observedImplementation:a.f.trusted.observedImplementation,reviews:a.f.trusted.reviews,authorId:a.f.trusted.authorId}],fixtureEnvironments:[a.storedEnv,b.storedEnv]};
  const sides=[b,a],snapshot={intents:sides.map(x=>x.stamp),associations:sides.map(x=>x.link),
    executions:sides.map(x=>x.run.executionReceipt),cleanups:sides.map(x=>x.run.cleanupReceipt)};
  const ref=x=>({requestId:x.stamp.requestId,runId:x.link.runId});
  const query={...b.f.selection,baseline:ref(a),candidate:ref(b),targetAssertionId:target};
  return {a,b,query,trust,snapshot};
}
function compare({query,trust,snapshot}){
  const args=locked(structuredClone([query,trust,snapshot])),before=JSON.stringify(args);
  assert.equal(typeof moduleApi.compareCopyRetest,"function","missing P2a offline evidence comparison: compareCopyRetest");
  const out=moduleApi.compareCopyRetest(...args);assert.equal(JSON.stringify(args),before);
  assert.equal(out.scope,"local-synthetic-fixture");assert.equal(out.humanDecision,"pending");return out;
}
function facts(out,s){
  assert.equal(out.requestId,s.stamp.requestId);assert.equal(out.runId,s.link.runId);
  assert.equal(out.sha,s.f.plan.implementation.sha);assert.equal(out.tree,s.f.plan.implementation.tree);
  const c=s.f.plan.requiredCases[0];
  for(const key of ["caseId","caseVersion","semanticDigest","fixtureId"])assert.equal(out[key],c[key]);
  assert.equal(out.assertionDigest,s.f.plan.assertionDigest);
  assert.deepEqual(out.checks.map(({id,phase,operand,expected})=>({id,phase,operand,expected})),
    c.assertions.map(({id,operand,expected},i)=>({id,phase:i?"afterEdit":"afterCopy",operand,expected})));
  assert.deepEqual(out.evidenceDigests.executions,[digest(s.run.executionReceipt)]);
  assert.deepEqual(out.evidenceDigests.cleanups,[digest(s.run.cleanupReceipt)]);assert.equal(out.cleanupVerdict,"verified");
}
test("P2a control: genuine separately approved local A red / B green paired by P1c with verified cleanup",async()=>{
  const z=await pair(),{a,b}=z,r=reconcileCopyRequest({...b.f.selection,requestId:b.stamp.requestId},z.trust,z.snapshot);
  assert.notEqual(a.link.runId,b.link.runId);assert.notEqual(a.f.plan.implementation.sha,b.f.plan.implementation.sha);
  assert.notEqual(a.f.plan.implementation.tree,b.f.plan.implementation.tree);assert.equal(a.f.plan.assertionDigest,b.f.plan.assertionDigest);
  const h=r.history.find(x=>x.runId===a.link.runId);assert.equal(h.businessVerdict,"fail");assert.equal(h.cleanupVerdict,"verified");
  assert.deepEqual(h.checks.map(c=>c.actual),["low","high","high"]);assert.equal(r.state,"verified");
  assert.deepEqual(r.attempts[0].checks.map(c=>c.actual),["low","high","low"]);assert.equal(r.attempts[0].cleanupVerdict,"verified");
});
test("P2a comparable full evidence yields only a human-pending synthetic retest, independent of record order",async()=>{
  const z=await pair(),r=compare(z);assert.equal(r.state,"retest-passed");facts(r.baseline,z.a);facts(r.candidate,z.b);
  assert.deepEqual(r.baseline.checks.map(c=>[c.actual,c.verdict]),[["low","pass"],["high","pass"],["high","fail"]]);
  assert.deepEqual(r.candidate.checks.map(c=>[c.actual,c.verdict]),[["low","pass"],["high","pass"],["low","pass"]]);
  for(const rows of Object.values(z.snapshot))rows.reverse();
  assert.deepEqual(compare(z),r,"same readback after reordering cannot create a new comparison or a new run");
});
test("P2a target still red or another required check red prevents a passing retest",async()=>{
  for(const [model,want] of [["stillShared",["pass","pass","fail"]],["noEdit",["pass","fail","pass"]]]){
    const z=await pair("shared",model),r=compare(z);assert.equal(r.state,"retest-failed");
    assert.deepEqual(r.candidate.checks.map(c=>c.verdict),want);assert.equal(r.baseline.checks[2].verdict,"fail");
  }
});
test("P2a a green baseline, missing observation, or missing cleanup alone is not a target business defect",async()=>{
  for(const gap of ["none","unobserved","cleanup"]){
    const z=await pair("normal");
    if(gap==="unobserved")z.snapshot.executions.find(x=>x.runId===z.a.link.runId).observations.pop();
    if(gap==="cleanup")z.snapshot.cleanups=z.snapshot.cleanups.filter(x=>x.runId!==z.a.link.runId);
    const r=compare(z);if(gap==="none")assert.equal(r.state,"no-baseline-defect");
    else assert.ok(["no-baseline-defect","needs-evidence"].includes(r.state));
    assert.notEqual(r.baseline.checks.find(c=>c.id===target)?.verdict,"fail");
  }
});
test("P2a absent review, run link or cleanup, or conflicting attempts never erases independently known red",async()=>{
  for(const gap of ["candidate-review","baseline-review","candidate-link","candidate-cleanup","baseline-cleanup","conflict"]){
    const z=await pair();
    if(gap==="candidate-review")z.trust.reviews=[];
    if(gap==="baseline-review")z.trust.implementationHistory[0].reviews=[];
    if(gap==="candidate-link")z.snapshot.associations=z.snapshot.associations.filter(x=>x.runId!==z.b.link.runId);
    if(gap.endsWith("cleanup"))z.snapshot.cleanups=z.snapshot.cleanups.filter(x=>x.runId!==(gap==="candidate-cleanup"?z.b:z.a).link.runId);
    if(gap==="conflict"){
      const second=await side("pilot","candidate");z.snapshot.associations.push(second.link);
      z.snapshot.executions.push(second.run.executionReceipt);z.snapshot.cleanups.push(second.run.cleanupReceipt);
    }
    const r=compare(z);assert.equal(r.state,"needs-evidence");
    const old=r.baseline.checks.find(c=>c.id===target);
    if(gap==="baseline-review")assert.notEqual(old?.verdict,"fail");
    else {assert.equal(old?.verdict,"fail");assert.equal(old.actual,"high");}
    if(gap==="baseline-cleanup")assert.notEqual(r.baseline.cleanupVerdict,"verified");
  }
});
test("P2a same implementation rerun or a separately reviewed changed case cannot establish a fix",async()=>{
  const same=await pair("shared","shared");
  assert.notEqual(same.a.link.runId,same.b.link.runId);
  assert.equal(compare(same).state,"not-comparable");
  const changed=await pair("shared","pilot","副本继承原件，修改副本后原件保持原来的 low。");
  assert.equal(changed.a.f.plan.requiredCases[0].caseId,changed.b.f.plan.requiredCases[0].caseId);
  assert.notEqual(changed.a.f.plan.requiredCases[0].semanticDigest,changed.b.f.plan.requiredCases[0].semanticDigest);
  assert.notEqual(changed.a.f.plan.assertionDigest,changed.b.f.plan.assertionDigest);
  assert.ok(["not-comparable","needs-evidence"].includes(compare(changed).state));
});
test("P2a unknown or nonmatching recorded fixture environment is not evidence of equivalent conditions",async()=>{
  const z=await pair();z.trust.fixtureEnvironments[0].semantics={...defaultEnv,version:2};
  assert.ok(["not-comparable","needs-evidence"].includes(compare(z).state));
  z.trust.fixtureEnvironments=[];assert.equal(compare(z).state,"needs-evidence");
});
test("P2a a new commit label with an unchanged tree is a repeat, not a distinct implementation",async()=>{
  const z=await pair("shared","rebuiltShared");
  assert.notEqual(z.a.f.plan.implementation.sha,z.b.f.plan.implementation.sha);
  assert.equal(z.a.f.plan.implementation.tree,z.b.f.plan.implementation.tree);
  assert.equal(compare(z).state,"not-comparable");
});

test("P2a an independently reviewed author handoff with identical case semantics is comparable",async()=>{
  const z=await pair("shared","pilot",undefined,"local:next-author"),{a,b}=z;
  const pa=a.f.plan,pb=b.f.plan;
  assert.notEqual(pa.authorId,pb.authorId);assert.notEqual(pa.designDigest,pb.designDigest);
  assert.equal(pa.assertionDigest,pb.assertionDigest);assert.deepEqual(pa.requiredCases,pb.requiredCases);
  assert.deepEqual(a.storedEnv.semantics,b.storedEnv.semantics);assert.notEqual(a.link.runId,b.link.runId);
  assert.notEqual(pa.implementation.sha,pb.implementation.sha);assert.notEqual(pa.implementation.tree,pb.implementation.tree);
  for(const p of [pa,pb]){
    assert.equal(p.state,"reviewed");assert.equal(p.designReview.planDigest,p.designDigest);
    assert.equal(p.implementationReview.planDigest,p.designDigest);assert.equal(p.implementationReview.assertionDigest,p.assertionDigest);
    assert.equal(p.implementationReview.sha,p.implementation.sha);assert.equal(p.implementationReview.tree,p.implementation.tree);
  }
  const missing=compare({...z,trust:{...z.trust,reviews:[]}});
  assert.equal(missing.state,"needs-evidence");assert.equal(missing.baseline.checks.find(x=>x.id===target).verdict,"fail");
  const drift=await pair("shared","pilot","副本继承原件，修改副本后原件保持原来的 low。","local:next-author");
  assert.notEqual(drift.a.f.plan.assertionDigest,drift.b.f.plan.assertionDigest);
  assert.ok(["not-comparable","needs-evidence"].includes(compare(drift).state));
  const result=compare(z);facts(result.baseline,a);facts(result.candidate,b);
  assert.deepEqual(result.baseline.checks.map(c=>c.actual),["low","high","high"]);
  assert.deepEqual(result.candidate.checks.map(c=>c.actual),["low","high","low"]);
  assert.equal(result.state,"retest-passed","independently reviewed author handoff changes provenance, not the frozen business assertions");
});
