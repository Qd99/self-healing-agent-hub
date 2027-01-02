import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access } from "node:fs/promises";
import { digest,projectScope } from "../apps/healing-hub/src/advanced-model.mjs";

const seam=new URL("../apps/healing-hub/src/workflow-handoff-report.mjs",import.meta.url);
const exists=await access(seam).then(()=>true,e=>{if(e.code==="ENOENT")return false;throw e;});
const api=exists?await import(seam):{};
const project={id:"qa-notebook",repo:"fixture/notebook"},ref="local-notebook-plan";
const sha=x=>createHash("sha256").update(JSON.stringify(x)).digest("hex");
const need=(nodeId,materialKind)=>({nodeId,materialKind});
function plan(requirementRevision=1){
  const nodes=[
    {id:"A",version:1,label:"需求摘要",role:"product",parents:[]},
    {id:"B",version:1,label:"材料核对",role:"qa",parents:[need("A","contract")]},
    {id:"C",version:1,label:"材料核对",role:"qa",parents:[need("A","contract")]},
    {id:"D",version:1,label:"汇总",role:"review",parents:[need("B","note"),need("C","note")]},
  ];
  return {project:{...project},requirementRevision,planRef:ref,nodes};
}
function select(p){return {project:{...p.project},requirementRevision:p.requirementRevision,planRef:p.planRef,planDigest:sha(p)};}
function observation(p,id,kind,status="provided",receiptRef="fixture:"+id+"-note"){
  return {...select(p),nodeId:id,nodeVersion:p.nodes.find(n=>n.id===id).version,materialKind:kind,status,receiptRef};
}
function lock(o){if(o&&typeof o==="object"&&!Object.isFrozen(o)){Object.values(o).forEach(lock);Object.freeze(o);}return o;}
function read(p,rows,s=select(p)){
  assert.equal(typeof api.describeHandoffGaps,"function","missing #7.1 read-only material report: describeHandoffGaps");
  const args=lock(structuredClone([s,p,rows])),before=JSON.stringify(args);const report=api.describeHandoffGaps(...args);
  assert.equal(JSON.stringify(args),before);assert.equal(report.authorizes,false);
  return report;
}
const key=r=>[r.from,r.to,r.materialKind].join("/");
const statuses=r=>Object.fromEntries(r.edges.map(e=>[key(e),e.status]));
const row=(r,from,to)=>{const e=r.edges.find(x=>x.from===from&&x.to===to);assert.ok(e);return e;};
const regular={"A/B/contract":"provided","A/C/contract":"provided","B/D/note":"provided","C/D/note":"missing"};

test("#7.1 control: existing scope and digest helpers identify a pinned ordinary four-node document plan",()=>{
  const p=plan(),s=select(p);assert.equal(projectScope(project),'["qa-notebook","fixture/notebook"]');
  assert.equal(digest(p),s.planDigest);assert.notEqual(select(plan(2)).planDigest,s.planDigest);
  assert.equal(p.nodes[1].label,p.nodes[2].label);assert.notEqual(p.nodes[1].id,p.nodes[2].id);
});
test("#7.1 report accounts only for the four explicit material edges; two identically labeled notes stay distinct",()=>{
  const p=plan(),a=observation(p,"A","contract"),b=observation(p,"B","note");
  const r=read(p,[a,b]);assert.equal(r.status,"reported");assert.equal(r.planDigest,select(p).planDigest);
  assert.equal(r.edges.length,4);assert.deepEqual(statuses(r),regular);assert.equal(r.gapCount,1);
  assert.deepEqual(row(r,"B","D").evidence.map(e=>e.receiptRef),[b.receiptRef]);assert.deepEqual(row(r,"C","D").evidence,[]);
  const all=read(p,[a,b,observation(p,"C","note")]);assert.equal(all.gapCount,0);assert.ok(all.edges.every(e=>e.status==="provided"));
  assert.deepEqual(read(p,[b,a,b]),r,"input order and replaying the same observation do not create a new result");
});
test("#7.1 recorded failure stays explicit, while absent, different material or different node version stays missing",()=>{
  const p=plan(),a=observation(p,"A","contract"),b=observation(p,"B","note"),c=observation(p,"C","note","failed");
  const no=read(p,[a,b,observation(p,"C","outline"),{...c,nodeVersion:2}]);
  assert.equal(row(no,"C","D").status,"missing");assert.equal(no.gapCount,1);
  const r=read(p,[a,b,c]);assert.equal(row(r,"C","D").status,"recorded-failure");assert.equal(r.gapCount,1);
  assert.deepEqual(row(r,"C","D").evidence.map(x=>[x.receiptRef,x.status]),[[c.receiptRef,"failed"]]);
});
test("#7.1 a receipt from a prior requirement revision never satisfies the new plan and its historical result is unchanged",()=>{
  const old=plan(),next=plan(2),a=observation(next,"A","contract"),b=observation(next,"B","note"),oldC=observation(old,"C","note");
  const oldFacts=[observation(old,"A","contract"),observation(old,"B","note"),oldC],saved=read(old,oldFacts);
  assert.equal(saved.gapCount,0);const current=read(next,[...oldFacts,a,b]);assert.deepEqual(statuses(current),regular);
  assert.deepEqual(row(current,"C","D").evidence,[]);assert.deepEqual(read(old,[...oldFacts,a,b]),saved);
  const amended=plan();amended.nodes[3].label="汇总（修订说明）";assert.notEqual(select(amended).planDigest,select(old).planDigest);
  assert.equal(row(read(amended,oldFacts),"C","D").status,"missing","same requirement revision, different frozen plan");
});
test("#7.1 contradictory observations of one receipt remain inspectable without choosing the positive outcome",()=>{
  const p=plan(),a=observation(p,"A","contract"),b=observation(p,"B","note"),yes=observation(p,"C","note"),no={...yes,status:"failed"};
  const r=read(p,[a,b,yes,no]),edge=row(r,"C","D");assert.ok(["conflict","unknown"].includes(edge.status));
  assert.deepEqual(edge.evidence.map(x=>[x.receiptRef,x.status]).sort(),[[yes.receiptRef,"failed"],[yes.receiptRef,"provided"]]);
  assert.equal(r.gapCount,1);assert.deepEqual(read(p,[no,b,a,yes]),r);assert.equal(row(r,"B","D").status,"provided");
});
test("#7.1 mismatched frozen identity or incomplete ambiguous plan is unknown rather than an empty verified handoff",()=>{
  const clean=plan(),facts=[observation(clean,"A","contract"),observation(clean,"B","note"),observation(clean,"C","note")];
  const reportUnknown=r=>{assert.equal(r.status,"unknown");assert.equal(r.gapCount,null);};
  reportUnknown(read(clean,facts,{...select(clean),planDigest:sha("other plan version")}));
  for(const revise of [
    p=>{p.nodes[3].parents[0].nodeId="not-in-plan";},p=>{p.nodes.push(structuredClone(p.nodes[1]));},
    p=>{p.nodes[0].parents=[need("D","summary")];},
  ]){const p=plan();revise(p);reportUnknown(read(p,[]));}
});

test("#7.1 contradictory receipt is a known-plan conflict; absent or unbound plan is unknown",()=>{
  const p=plan(),s=select(p),yes=observation(p,"C","note"),no={...yes,status:"failed"};
  const logs=[observation(p,"A","contract"),observation(p,"B","note"),yes,no];
  const known=read(p,logs),edge=row(known,"C","D");
  assert.equal(known.status,"reported");assert.equal(known.gapCount,1);assert.equal(edge.status,"conflict");
  assert.deepEqual(edge.evidence.map(x=>[x.receiptRef,x.status]).sort(),[[yes.receiptRef,"failed"],[yes.receiptRef,"provided"]]);
  const invalid=plan();invalid.nodes[3].parents[0].nodeId="absent-parent";
  for(const unknown of [read(null,logs,s),read(p,logs,{...s,planDigest:sha("another revision")}),read(invalid,logs)]){
    assert.equal(unknown.status,"unknown");assert.equal(unknown.gapCount,null);assert.deepEqual(unknown.edges,[]);
  }
});
