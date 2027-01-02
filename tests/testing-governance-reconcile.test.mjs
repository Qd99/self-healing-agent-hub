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

const seamUrl=new URL("../apps/healing-hub/src/testing-governance-reconcile.mjs",import.meta.url);
const present=await access(seamUrl).then(()=>true,e=>{if(e.code==="ENOENT")return false;throw e});
const moduleApi=present?await import(seamUrl):{};
const project={id:"readback-copy",repo:"example/copy"},ref="example/copy#11",when="2026-12-27T12:00:00.000Z";
const original={title:"复制配置",body:"复制继承 low，编辑副本为 high 时原件仍为 low。",state:"open"};
const fixedArtifact=new URL("../apps/healing-hub/src/testing-governance-pilot.mjs",import.meta.url);
const hex=(alg,bytes)=>createHash(alg).update(bytes).digest("hex");
const obj=(kind,b)=>hex("sha1",Buffer.concat([Buffer.from(kind+" "+b.length+"\0"),b]));
// Independent, local test provenance of the actual fixture source bytes, never a release identity.
const inspected=async(label="local-pilot")=>{
  const blob=obj("blob",await readFile(fixedArtifact)),tree=obj("tree",Buffer.concat([Buffer.from("100644 pilot.mjs\0"),Buffer.from(blob,"hex")]));
  return {sha:obj("commit",Buffer.from("tree "+tree+"\nauthor Fixture <qa@example.invalid> 0 +0000\ncommitter Fixture <qa@example.invalid> 0 +0000\n\n"+label+"\n")),tree};
};
function locked(o){if(o&&typeof o==="object"&&!Object.isFrozen(o)){Object.values(o).forEach(locked);Object.freeze(o);}return o;}
const keys=["index","story","contract","decision","tests","history"],baseline="b".repeat(40),treeSha="c".repeat(40);
async function setup({relations=["copy"],revision=1,build="local-pilot"}={}){
  const state={workbenchRecords:[],tasks:[]};
  for(const key of relations)for(const [n,status,actor] of [[0,"candidate","local:knowledge-author"],[1,"approved","local:knowledge-reviewer"]]){
    appendWorkbenchRecord(state,project,{kind:"knowledge",key,expectedVersion:n,payload:{title:"本地规则 "+key,
      statement:key==="copy"?"副本继承原件，改副本不改原件。":"按发布约定比对配置。",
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
  const trusted={records:state.workbenchRecords,original,authorId:"local:author",implementation,observedImplementation:await inspected(build),reviews:[]};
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
const query=(f,id)=>({...f.selection,requestId:id});
const localRun=f=>{const r=runCopyPilot(f.selection,{...f.trusted,attemptId:"same-caller-correlation"});assert.equal(r.verdict,"pass");return r;};
const empty=()=>({intents:[],associations:[],executions:[],cleanups:[]});
function add(s,i,r){s.intents.push(i);s.associations.push({...i,runId:r.executionReceipt.runId});s.executions.push(r.executionReceipt);s.cleanups.push(r.cleanupReceipt);}
function read(f,id,s,override={}){
  const q=locked(structuredClone(query(f,id))),t=locked(structuredClone({...f.trusted,...override})),v=locked(structuredClone(s));
  const before=JSON.stringify([q,t,v]);assert.equal(typeof moduleApi.reconcileCopyRequest,"function","missing P1c pure manual readback feature: reconcileCopyRequest");
  const result=moduleApi.reconcileCopyRequest(q,t,v);
  assert.equal(JSON.stringify([q,t,v]),before,"reconciliation must be pure and leave snapshot/inputs untouched");
  return result;
}
const attempt=(result,id)=>{const x=result.attempts.find(a=>a.runId===id);assert.ok(x,"missing raw run identity "+id);return x;};
function rawIds(result,field){return result.attempts.flatMap(a=>a.evidenceDigests[field]);}
function redFixture(f){
  // A QA-only ordinary business defect captured in its own local observation;
  // a real green run is never relabelled as historical red.
  const p=f.plan,c=p.requiredCases[0],runId=randomUUID(),owner=runId,attemptId="same-caller-correlation";
  const ids=[owner+"/original",owner+"/copy"],m=new Map();m.set(ids[0],{level:"low"});m.set(ids[1],m.get(ids[0]));
  const values=[m.get(ids[1]).level];m.get(ids[1]).level="high";values.push(m.get(ids[1]).level,m.get(ids[0]).level);
  const observations=c.assertions.map(({id,operand},i)=>({id,phase:i?"afterEdit":"afterCopy",operand,actual:values[i],observed:true}));
  const e={batchId:p.binding.batchId,revision:p.binding.revision,designDigest:p.designDigest,assertionDigest:p.assertionDigest,
    fixtureId:c.fixtureId,caseId:c.caseId,caseVersion:c.caseVersion,semanticDigest:c.semanticDigest,...p.implementation,attemptId,runId,owner,observations};
  const removed=ids.filter(k=>m.delete(k)),cl={attemptId,runId,owner,created:ids,removed,enumerated:true,remaining:[...m.keys()]};
  const v=evaluateCopyPilot(p,e,cl);assert.equal(v.businessVerdict,"fail");assert.equal(v.cleanupVerdict,"verified");
  assert.deepEqual(v.checks.map(k=>k.verdict),["pass","pass","fail"]);return {executionReceipt:e,cleanupReceipt:cl};
}

test("P1c control: genuine P0/P1a review plus two actual distinct P1b runs; test-only red stays red",async()=>{
  const f=await setup();assert.equal(f.plan.state,"reviewed");const a=localRun(f),b=localRun(f),red=redFixture(f);
  assert.equal(a.executionReceipt.attemptId,b.executionReceipt.attemptId);assert.notEqual(a.executionReceipt.runId,b.executionReceipt.runId);
  assert.deepEqual(a.cleanupReceipt.remaining,[]);assert.notEqual(red.executionReceipt.runId,a.executionReceipt.runId);
});
test("P1c unique complete existing pair survives missing ACK; replay returns the same run and local 1/1 coverage",async()=>{
  const f=await setup(),id="req-initial",i=intent(f,id),s=empty(),p=localRun(f);add(s,i,p);
  const r=read(f,id,s);assert.equal(r.state,"verified");assert.equal(r.intentDigest,i.intentDigest);
  assert.deepEqual([r.coverage.required,r.coverage.verified,r.coverage.additionalMapped],[1,1,0]);
  assert.deepEqual(r.attempts.map(x=>x.runId),[p.executionReceipt.runId]);
  const a=attempt(r,p.executionReceipt.runId);assert.equal(a.businessVerdict,"pass");assert.equal(a.cleanupVerdict,"verified");
  assert.deepEqual(rawIds(r,"executions"),[digest(p.executionReceipt)]);assert.deepEqual(rawIds(r,"cleanups"),[digest(p.cleanupReceipt)]);
  assert.deepEqual(read(f,id,JSON.parse(JSON.stringify(s))),r,"rereading a copied snapshot must not allocate a run or change a verdict");
});
test("P1c intent alone or same caller correlation without an explicit observed association stays unknown",async()=>{
  const f=await setup(),id="same-caller-correlation",i=intent(f,id),s=empty();s.intents.push(i);
  for(const stage of [0,1]){if(stage){const run=localRun(f);s.executions.push(run.executionReceipt);s.cleanups.push(run.cleanupReceipt);}
    const r=read(f,id,s);assert.equal(r.state,"unknown");assert.equal(r.coverage.verified,0);assert.deepEqual(r.attempts,[]);}
});
test("P1c missing matching cleanup preserves the observed pass or fail but never fills from another run",async()=>{
  const f=await setup(),other=localRun(f);
  for(const [id,run,business] of [["req-a",localRun(f),"pass"],["req-b",redFixture(f),"fail"]]){
    const i=intent(f,id),s=empty();add(s,i,run);s.cleanups=[other.cleanupReceipt];
    const r=read(f,id,s),a=attempt(r,run.executionReceipt.runId);assert.notEqual(r.state,"verified");assert.equal(r.coverage.verified,0);
    assert.equal(a.businessVerdict,business);assert.notEqual(a.cleanupVerdict,"verified");assert.deepEqual(a.evidenceDigests.cleanups,[]);
    if(business==="fail")assert.deepEqual(a.checks.map(x=>x.verdict),["pass","pass","fail"]);
  }
});
test("P1c conflicting manual runs for one request are retained; repeated identical raw records are not conflicts",async()=>{
  const f=await setup(),id="req-both",i=intent(f,id),a=redFixture(f),b=localRun(f),s=empty();add(s,i,b);
  const dup=structuredClone(s);dup.intents.push(i);dup.associations.push(s.associations[0]);dup.executions.push(b.executionReceipt);dup.cleanups.push(b.cleanupReceipt);
  assert.equal(read(f,id,dup).state,"verified");add(s,i,a);const r=read(f,id,s);
  assert.equal(r.state,"conflict");assert.equal(r.coverage.verified,0);
  assert.deepEqual(new Set(r.attempts.map(x=>x.runId)),new Set([a.executionReceipt.runId,b.executionReceipt.runId]));
  assert.equal(attempt(r,a.executionReceipt.runId).businessVerdict,"fail");assert.equal(attempt(r,b.executionReceipt.runId).businessVerdict,"pass");
});
test("P1c conflicting saved evidence for one run and changed intent for same request never prefer green",async()=>{
  const f=await setup(),id="req-changed",i=intent(f,id),p=localRun(f),s=empty();add(s,i,p);
  // Two ordinary synthetic imports disagree about one read in the same run.
  const second=structuredClone(p.executionReceipt);second.observations[1].actual="low";s.executions.push(second);
  const r=read(f,id,s);assert.equal(r.state,"conflict");assert.equal(r.coverage.verified,0);
  assert.deepEqual(new Set(rawIds(r,"executions")),new Set([digest(p.executionReceipt),digest(second)]));
  const newBuild=await setup({build:"local-pilot-build-b"}),j=intent(newBuild,id);assert.notEqual(j.intentDigest,i.intentDigest);
  const changed=empty();add(changed,i,p);changed.intents.push(j);
  const v=read(f,id,changed);assert.equal(v.state,"conflict");assert.equal(v.coverage.verified,0);assert.deepEqual(new Set(v.intentDigests),new Set([i.intentDigest,j.intentDigest]));
});
test("P1c historical failed request remains queryable beside later green; a different revision is not counted",async()=>{
  const f=await setup(),old=redFixture(f),now=localRun(f),s=empty(),redId="req-red",greenId="req-green";
  add(s,intent(f,redId),old);add(s,intent(f,greenId),now);
  const current=read(f,greenId,s),past=read(f,redId,s);
  assert.equal(current.state,"verified");assert.equal(past.state,"failed");assert.equal(past.coverage.verified,0);
  assert.ok(current.history.some(x=>x.requestId===redId&&x.runId===old.executionReceipt.runId&&x.businessVerdict==="fail"));
  const next=await setup({revision:2}),i=intent(next,greenId);assert.equal(next.selection.batchId,f.selection.batchId);s.intents.push(i);
  const noCurrentRun=read(next,greenId,s);assert.equal(noCurrentRun.state,"unknown");assert.equal(noCurrentRun.coverage.verified,0);assert.deepEqual(noCurrentRun.attempts,[]);
  assert.equal(read(f,redId,s).state,"failed");
});
test("P1c empty or unmapped required set, missing review or missing independent identity never imply pass",async()=>{
  const f=await setup(),id="req-guard",s=empty(),p=localRun(f);add(s,intent(f,id),p);
  for(const f2 of [await setup({relations:[]}),await setup({relations:["copy","publish"]})]){
    assert.equal(f2.plan.state,"needs-input");const r=read(f2,id,empty());
    assert.equal(r.state,"needs-input");assert.equal(r.coverage.verified,0);assert.deepEqual(r.attempts,[]);
  }
  for(const override of [{reviews:[]},{observedImplementation:null}]){
    const r=read(f,id,s,override);assert.equal(r.state,"needs-input");assert.equal(r.coverage.verified,0);
  }
});

test("P1c previous approved implementation retains its own red history beside current verified build",async()=>{
  const earlier=await setup({build:"approved-A"}),current=await setup({build:"approved-B"}),idA="history-A",idB="current-B";
  // A separately pinned, inspected local fixture snapshot: the innocuous build
  // comment is part of its bytes, so this case differs by BOTH SHA and tree.
  const inspectB=async()=>{
    const bytes=Buffer.concat([await readFile(fixedArtifact),Buffer.from("\n// local approved build B\n")]);
    const t=obj("tree",Buffer.concat([Buffer.from("100644 pilot.mjs\0"),Buffer.from(obj("blob",bytes),"hex")]));
    return {tree:t,sha:obj("commit",Buffer.from("tree "+t+"\nauthor Fixture <qa@example.invalid> 0 +0000\ncommitter Fixture <qa@example.invalid> 0 +0000\n\nLocal approved B\n"))};
  };
  current.trusted.implementation=await inspectB();current.trusted.observedImplementation=await inspectB();current.trusted.reviews=[];
  current.plan=freezePlan(current.selection,current.trusted);
  for(const [stage,principalId] of [["design","local:design-reviewer"],["implementation","local:implementation-reviewer"]]){
    const receipt=recordCaseReview(current.plan,{stage,verdict:"pass",planDigest:current.plan.designDigest,
      ...(stage==="implementation"?{...current.trusted.implementation,assertionDigest:current.plan.assertionDigest}:{})},{principalId,at:when});
    assert.equal(receipt.verdict,"pass");current.trusted.reviews.push(receipt);current.plan=freezePlan(current.selection,current.trusted);
  }
  assert.equal(current.plan.state,"reviewed");assert.deepEqual(current.selection,earlier.selection);
  assert.notEqual(current.plan.implementation.sha,earlier.plan.implementation.sha);assert.notEqual(current.plan.implementation.tree,earlier.plan.implementation.tree);
  const iA=intent(earlier,idA),iB=intent(current,idB),old=redFixture(earlier),green=localRun(current),s=empty();
  add(s,iA,old);add(s,iB,green);
  const historyApproval={...iA,implementation:earlier.trusted.implementation,observedImplementation:earlier.trusted.observedImplementation,reviews:earlier.trusted.reviews};
  const readB=history=>read(current,idB,s,{implementationHistory:history});
  const result=readB([historyApproval]),a=result.history.find(x=>x.requestId===idA&&x.runId===old.executionReceipt.runId);
  assert.equal(result.state,"verified");assert.deepEqual([result.coverage.required,result.coverage.verified,result.coverage.additionalMapped],[1,1,0]);
  assert.deepEqual(result.attempts.map(x=>x.runId),[green.executionReceipt.runId]);assert.equal(result.attempts[0].businessVerdict,"pass");
  assert.ok(a);assert.ok(a.evidenceDigests.executions.includes(digest(old.executionReceipt)));
  const absent=readB([{...historyApproval,reviews:[]}]),unavailable=absent.history.find(x=>x.requestId===idA&&x.runId===old.executionReceipt.runId);
  assert.equal(absent.state,"verified");assert.equal(absent.coverage.verified,1);
  assert.ok(unavailable);assert.ok(!["pass","fail"].includes(unavailable.businessVerdict),"missing historical approval cannot establish a historical business outcome");
  tassertHistorical(a);
  function tassertHistorical(row){
    assert.equal(row.businessVerdict,"fail","historical run must be evaluated against its own approved SHA/tree, not the current implementation");
    assert.equal(row.cleanupVerdict,"verified");assert.equal(row.requestState,"failed");
    assert.deepEqual(row.checks.map(c=>c.verdict),["pass","pass","fail"]);
  }
});
