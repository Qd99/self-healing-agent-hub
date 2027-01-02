import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access,mkdtemp,readFile,rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConsoleStore } from "../apps/healing-hub/src/console-store.mjs";

const seam=new URL("../apps/healing-hub/src/workflow-checkpoints.mjs",import.meta.url);
const has=await access(seam).then(()=>true,e=>{if(e.code==="ENOENT")return false;throw e;});
const api=has?await import(seam):{};
const hash=x=>createHash("sha256").update(JSON.stringify(x)).digest("hex");
const scope={project:{id:"qa-local",repo:"fixture/checkpoint"},workflowId:"offline-report-1"};
const stages=["A","B","C"],attempts={A:"A-1",B:"B-1",C:"C-1"};
const template={id:"offline-report",version:1,stages:[{id:"A",dependsOn:[]},{id:"B",dependsOn:["A"]},{id:"C",dependsOn:["B"]}]};
const templateDigest=hash(template);
const input={requirementRevision:1,contractDigest:hash(["复制草稿","显示副本"]),
  candidateSha:"a".repeat(40),candidateTree:"b".repeat(40),environmentDigest:hash("offline-map-v1"),
  toolDigest:hash("local-reader-v1"),policyRevision:1,approvalRevision:1};
const bodies={A:{revision:1,contractDigest:input.contractDigest},B:{name:"ordinary-copy-report",expected:"low",observed:"low"},
  C:{report:"ordinary-copy-report",observations:1}};
function makeFixture(patch={}){
  const documents={},rows=[];
  for(const stage of stages){
    const dependencies=stage==="A"?[]:stage==="B"?[["A",hash(bodies.A)]]:[["B",hash(bodies.B),"verified"]];
    const pins=stage==="A"?[input.requirementRevision,input.contractDigest]:stage==="B"?
      [input.candidateSha,input.candidateTree,input.environmentDigest,input.toolDigest,input.policyRevision,input.approvalRevision]:[];
    // SHA-256 over the ordered JSON tuple. A has no candidate/tool binding; C depends on B output AND status.
    const subject={...scope,stage,attemptId:attempts[stage],templateId:template.id,templateVersion:1,templateDigest,
      inputFingerprint:hash([stage,pins,dependencies]),dependencyFingerprint:hash(dependencies),outputDigest:hash(bodies[stage])};
    const obs={...subject,status:"verified",cleanup:"verified",externalEffect:"none",...patch[stage]};
    const doc={attestor:"local:independent-observer",...obs,output:bodies[stage]},evidenceRef="fixture:"+stage+"-report";
    documents[stage]=doc;
    rows.push({...obs,evidenceRef,evidenceDigest:hash(doc)});
  }
  return {rows,trusted:{template,templateDigest,input,attestations:rows.map(r=>({ref:r.evidenceRef,digest:r.evidenceDigest,document:documents[r.stage]}))}};
}
function base(){return {schemaVersion:1,revision:0,events:[],jobs:[],effects:[],workflowCheckpoints:[]};}
function requireApi(){
  assert.equal(typeof api.appendCheckpointFact,"function","missing #6.1 metadata feature: appendCheckpointFact");
  assert.equal(typeof api.inspectCheckpointFacts,"function","missing #6.1 metadata feature: inspectCheckpointFacts");
}
const selection={...scope,attempts};
function record(state,index,f){
  requireApi();return api.appendCheckpointFact(state,selection,f.rows[index],f.trusted);
}
function inspect(state,f,updates={}){
  requireApi();const st=structuredClone(state),t=structuredClone({...f.trusted,...updates});
  const before=JSON.stringify([st,t]);const r=api.inspectCheckpointFacts(st,selection,t);
  assert.equal(JSON.stringify([st,t]),before,"query cannot mutate history or trusted evidence");
  assert.deepEqual(r.stages.map(x=>x.stage),stages);return r.stages;
}
function recorded(f){const s=base();for(let i=0;i<3;i++)assert.equal(record(s,i,f).changed,true);return s;}
async function storeFixture(t){
  const dir=await mkdtemp(join(tmpdir(),"hub-qa-checkpoints-"));const opened=[];
  t.after(async()=>{for(const s of opened)await s.close();await rm(dir,{recursive:true,force:true});});
  function open(){const s=createConsoleStore({dataDir:dir,initialState:base(),validate(x){
    assert.equal(x.schemaVersion,1);assert.ok(Number.isSafeInteger(x.revision));
    for(const k of ["events","jobs","effects","workflowCheckpoints"])assert.ok(Array.isArray(x[k]));
  }});opened.push(s);return s;}
  return {open,bytes:()=>readFile(join(dir,"console-state.json"))};
}
test("#6.1 control: existing console store reopens a real isolated metadata commit without changing its bytes",async t=>{
  const f=await storeFixture(t),writer=f.open();await writer.transact(s=>{s.fixtureNote="existing benign observation";return {changed:true};});
  await writer.close();const before=await f.bytes(),reader=f.open();const r=await reader.read();await reader.close();
  assert.equal(r.revision,1);assert.equal(r.fixtureNote,"existing benign observation");assert.deepEqual(await f.bytes(),before);
});
test("#6.1 new store instance reads exact stage evidence and does not replay or update records",async t=>{
  requireApi();const x=makeFixture(),f=await storeFixture(t),writer=f.open();
  for(let i=0;i<3;i++)await writer.transact(s=>record(s,i,x));
  await writer.close();const bytes=await f.bytes(),reader=f.open(),state=await reader.read();
  const a=inspect(state,x),b=inspect(await reader.read(),x);assert.deepEqual(a,b);
  assert.deepEqual(a.map(s=>s.eligibility),["eligible","eligible","eligible"]);
  for(const [i,row] of a.entries()){assert.equal(row.historicalStatus,"verified");assert.equal(row.attemptId,x.rows[i].attemptId);
    assert.equal(row.evidenceRef,x.rows[i].evidenceRef);assert.equal(row.evidenceDigest,x.rows[i].evidenceDigest);}
  const after=await reader.read();assert.deepEqual(after,state);assert.equal(after.revision,3);
  assert.equal(after.workflowCheckpoints.length,3);for(const k of ["events","jobs","effects"])assert.deepEqual(after[k],[]);
  await reader.close();assert.deepEqual(await f.bytes(),bytes);
});
test("#6.1 changed source, policy, environment, approval or requirement propagates only along frozen dependencies",()=>{
  const x=makeFixture(),s=recorded(x);
  for(const change of [{candidateSha:"d".repeat(40)},{candidateTree:"c".repeat(40)},{environmentDigest:hash("env2")},
    {toolDigest:hash("tool2")},{policyRevision:2},{approvalRevision:2},{requirementRevision:2},{contractDigest:hash("requirement changed")}]){
    const rows=inspect(s,x,{input:{...input,...change}});
    const all="requirementRevision" in change||"contractDigest" in change;
    assert.deepEqual(rows.map(v=>v.eligibility),all?["stale","stale","stale"]:["eligible","stale","stale"],JSON.stringify(change));
    assert.deepEqual(rows.map(v=>v.historicalStatus),["verified","verified","verified"]);
  }
  assert.deepEqual(inspect(s,x).map(v=>v.eligibility),["eligible","eligible","eligible"]);
});
test("#6.1 unavailable evidence, legacy missing fingerprints, and unknown template never establish current eligibility",()=>{
  const f=makeFixture(),s=recorded(f),without=inspect(s,f,{attestations:f.trusted.attestations.filter(x=>x.ref!==f.rows[1].evidenceRef)});
  assert.equal(without[0].eligibility,"eligible");assert.equal(without[1].eligibility,"unknown");assert.notEqual(without[2].eligibility,"eligible");
  const old=structuredClone(s);delete old.workflowCheckpoints[0].inputFingerprint;
  const legacy=inspect(old,f);assert.equal(legacy[0].eligibility,"unknown");assert.ok(legacy.every(x=>x.eligibility!=="eligible"));
  const v2={...template,version:2};const changed=inspect(s,f,{template:v2,templateDigest:hash(v2)});
  assert.ok(changed.every(x=>["unknown","blocked","stale"].includes(x.eligibility)));
  const missing=inspect(s,f,{input:{...input,policyRevision:null}});assert.notEqual(missing[1].eligibility,"eligible");
  assert.deepEqual(inspect(s,f).map(x=>x.historicalStatus),["verified","verified","verified"]);
});
test("#6.1 recorded cancellation, pending external effect, or unknown cleanup blocks reuse with no action",()=>{
  for(const patch of [{status:"canceled"},{externalEffect:"unknown"},{cleanup:"unknown"}]){
    const f=makeFixture({B:patch}),s=base();record(s,0,f);record(s,1,f);
    const rows=inspect(s,f);assert.equal(rows[0].eligibility,"eligible");
    assert.equal(rows[1].eligibility,"blocked");assert.notEqual(rows[2].eligibility,"eligible");
    const v=rows[1];assert.equal(v.historicalStatus,patch.status??"verified");assert.equal(v.evidenceDigest,f.rows[1].evidenceDigest);
    assert.deepEqual([s.jobs,s.events,s.effects],[[],[],[]]);
  }
});
test("#6.1 identical fact is an actual store no-op; conflicting same identity cannot replace historical bytes",async t=>{
  requireApi();const f=makeFixture(),fx=await storeFixture(t),s=fx.open();
  await s.transact(next=>record(next,0,f));const before=await fx.bytes();
  const again=await s.transact(next=>record(next,0,f));assert.equal(again.state.revision,1);assert.deepEqual(await fx.bytes(),before);
  const other=makeFixture({A:{cleanup:"unknown"}});
  await assert.rejects(s.transact(next=>record(next,0,other)),e=>e?.status===409);
  assert.deepEqual(await fx.bytes(),before);const after=await s.read();
  assert.equal(after.revision,1);assert.equal(after.workflowCheckpoints[0].evidenceDigest,f.rows[0].evidenceDigest);
});

test("#6.1 later independent cancellation for the same stage attempt stops current reuse without rewriting history",async t=>{
  requireApi();const first=makeFixture(),late=makeFixture({B:{status:"canceled"}}),idx=1;
  const previous=first.rows[idx],canceled=late.rows[idx];
  canceled.evidenceRef="fixture:B-cancellation-report";late.trusted.attestations[idx].ref=canceled.evidenceRef;
  assert.notEqual(canceled.evidenceRef,previous.evidenceRef);assert.notEqual(canceled.evidenceDigest,previous.evidenceDigest);
  assert.equal(hash(late.trusted.attestations[idx].document),canceled.evidenceDigest);
  assert.deepEqual([canceled.project,canceled.workflowId,canceled.stage,canceled.attemptId],
    [previous.project,previous.workflowId,previous.stage,previous.attemptId]);
  const fx=await storeFixture(t),writer=fx.open();for(let i=0;i<3;i++)await writer.transact(s=>record(s,i,first));
  const before=await fx.bytes();const historical=await writer.read();
  const both=[...first.trusted.attestations,late.trusted.attestations[idx]];
  await assert.rejects(writer.transact(s=>api.appendCheckpointFact(s,selection,canceled,{...first.trusted,attestations:both})),e=>e?.status===409);
  await writer.close();assert.deepEqual(await fx.bytes(),before);
  const reader=fx.open(),saved=await reader.read();assert.deepEqual(saved,historical);
  assert.deepEqual(inspect(saved,first).map(x=>x.eligibility),["eligible","eligible","eligible"]);
  const rows=inspect(saved,first,{attestations:both}),reverse=inspect(saved,first,{attestations:[...both].reverse()});
  assert.deepEqual(rows,reverse);assert.equal(rows[0].eligibility,"eligible");
  assert.deepEqual(rows.map(x=>x.historicalStatus),["verified","verified","verified"]);
  assert.equal(rows[idx].evidenceDigest,previous.evidenceDigest);assert.equal(rows[idx].evidenceRef,previous.evidenceRef);
  assert.deepEqual([saved.jobs,saved.events,saved.effects],[[],[],[]]);assert.equal(saved.revision,3);
  await reader.close();assert.deepEqual(await fx.bytes(),before);
  const current=rows.slice(1).map(x=>x.eligibility);
  assert.ok(current.every(x=>["blocked","unknown"].includes(x)),
    "conflicting B evidence must stop reuse of B and C; actually "+current.join("/"));
});
