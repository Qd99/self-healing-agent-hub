import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access } from "node:fs/promises";
import { appendCheckpointFact,inspectCheckpointFacts } from "../apps/healing-hub/src/workflow-checkpoints.mjs";

const url=new URL("../apps/healing-hub/src/workflow-template-catalog.mjs",import.meta.url);
const exists=await access(url).then(()=>true,e=>{if(e.code==="ENOENT")return false;throw e;});
const api=exists?await import(url):{};
const sha=x=>createHash("sha256").update(JSON.stringify(x)).digest("hex");
const ids=["bug-fix","feature-development","offline-report"];
// Historical fixture from the already signed checkpoint contract; not a second production catalogue.
const old={id:"offline-report",version:1,stages:[{id:"A",dependsOn:[]},{id:"B",dependsOn:["A"]},{id:"C",dependsOn:["B"]}]};
const oldDigest="73c10a5424f54277ee7823c4ceac3c1ea7888c51313aa2d467244f8e10e8186c";
function freeze(x){if(x&&typeof x==="object"&&!Object.isFrozen(x)){Object.values(x).forEach(freeze);Object.freeze(x);}return x;}
const pin=freeze({template:old,templateDigest:oldDigest});
function catalog(){
  assert.equal(typeof api.listWorkflowTemplates,"function","missing #6.2 static catalog: listWorkflowTemplates");
  for(const key of ["describeWorkflowTemplate","validateWorkflowTemplateDescriptor"])assert.equal(typeof api[key],"function",key);
  return api;
}
const select=(id,v,ref)=>catalog().describeWorkflowTemplate(id,v,ref);
const key=x=>x.id+"@"+x.version;
test("#6.2 control: the supplied historical pin still binds an actual #6.1 local A observation",()=>{
  assert.equal(sha(old),oldDigest);const scope={project:{id:"qa",repo:"fixture/catalog"},workflowId:"ordinary-readback"};
  const selection={...scope,attempts:{A:"A-1",B:"B-1",C:"C-1"}},input={requirementRevision:1,contractDigest:sha("ordinary example")};
  const output={revision:1,contractDigest:input.contractDigest},row={...scope,stage:"A",attemptId:"A-1",templateId:old.id,
    templateVersion:1,templateDigest:oldDigest,inputFingerprint:sha(["A",[1,input.contractDigest],[]]),dependencyFingerprint:sha([]),
    outputDigest:sha(output),status:"verified",cleanup:"verified",externalEffect:"none"};
  const document={attestor:"local:independent-observer",...row,output},ref="fixture:catalog-A",digest=sha(document);
  const trust={...pin,input,attestations:[{ref,digest,document}]},state={workflowCheckpoints:[]};
  assert.equal(appendCheckpointFact(state,selection,{...row,evidenceRef:ref,evidenceDigest:digest},trust).changed,true);
  assert.deepEqual(inspectCheckpointFacts(state,selection,trust).stages.map(s=>s.eligibility),["eligible","unknown","unknown"]);
});
test("#6.2 static catalog enumerates precisely three versioned IDs with no implicit latest selection",()=>{
  const items=catalog().listWorkflowTemplates();
  assert.deepEqual(items.map(key).sort(),ids.map(id=>id+"@1"));assert.deepEqual(catalog().listWorkflowTemplates(),items);
  for(const [id,v] of [["feature-development",undefined],["feature-development",2],["unpublished-workflow",1],["bug-fix","latest"]]){
    const x=select(id,v);assert.equal(x.state,"unknown");assert.equal(x.descriptor??null,null);
  }
});
test("#6.2 ordinary feature and fix descriptions are finite evidence DAGs with independent human QA and review gates",()=>{
  for(const id of ["feature-development","bug-fix"]){
    const x=select(id,1);assert.equal(x.state,"known");const d=x.descriptor;assert.equal(key(d),id+"@1");
    assert.equal(x.digest,sha(d));assert.equal(catalog().validateWorkflowTemplateDescriptor(d),true);
    const by=new Map(d.stages.map(s=>[s.id,s]));assert.ok(by.size>=2);assert.equal(by.size,d.stages.length);
    const seen=new Set(),visiting=new Set();
    function visit(k){assert.ok(by.has(k));assert.ok(!visiting.has(k),"cycle: "+k);if(seen.has(k))return;
      visiting.add(k);const deps=by.get(k).dependsOn;assert.ok(Array.isArray(deps));assert.equal(new Set(deps).size,deps.length);
      deps.forEach(visit);visiting.delete(k);seen.add(k);}
    d.stages.forEach(s=>visit(s.id));assert.ok(d.stages.some(s=>s.dependsOn.length>0));
    const required=d.gates.filter(g=>g.required===true&&g.independentOf==="author");
    for(const role of ["qa","review"])assert.ok(required.some(g=>g.role===role&&by.has(g.stageId)),role);
    assert.equal(new Set(d.gates.map(g=>g.id)).size,d.gates.length);
    for(const g of d.gates){assert.ok(by.has(g.stageId));assert.ok(!Object.hasOwn(g,"verdict")&&!Object.hasOwn(g,"passed"));}
    assert.equal(x.authorizes,false);
  }
});
test("#6.2 offline report resolves only the supplied historical checkpoint pin, never a fallback graph",()=>{
  for(const bad of [undefined,{template:old},{template:old,templateDigest:sha("another record")}]){
    const x=select("offline-report",1,bad);assert.ok(["unknown","conflict"].includes(x.state));assert.equal(x.descriptor??null,null);}
  const x=select("offline-report",1,pin);
  assert.equal(x.state,"known");assert.equal(x.sourceDigest,oldDigest);assert.deepEqual(x.descriptor.stages,old.stages);
  assert.equal(x.authorizes,false);assert.equal(x.digest,sha(x.descriptor));
  assert.equal(sha(pin.template),pin.templateDigest);assert.deepEqual(select("offline-report",1,pin),x);
});
test("#6.2 structural validation distinguishes ordinary incomplete stage graphs, cycles and missing gate references",()=>{
  const d=select("feature-development",1).descriptor;assert.equal(catalog().validateWorkflowTemplateDescriptor(d),true);
  for(const change of [
    c=>c.stages.push(structuredClone(c.stages[0])),
    c=>{c.stages[0].dependsOn=["not-defined"];},
    c=>{c.stages[0].dependsOn=[c.stages[1].id];c.stages[1].dependsOn=[c.stages[0].id];},
    c=>{c.gates[0].stageId="not-defined";},
    c=>{c.gates=c.gates.filter(g=>g.role!=="review");},
  ]){const broken=structuredClone(d);change(broken);const serialized=JSON.stringify(broken);
    assert.equal(catalog().validateWorkflowTemplateDescriptor(freeze(broken)),false);assert.equal(JSON.stringify(broken),serialized);}
});
test("#6.2 a conflicting same-version description cannot replace or mutate the original fixed fact",()=>{
  const got=select("bug-fix",1),snapshot=structuredClone(got),saved=freeze({template:structuredClone(got.descriptor),templateDigest:got.digest});
  assert.deepEqual(select("bug-fix",1,saved),snapshot);
  const other=structuredClone(saved.template);other.stages.push({id:"later-note",dependsOn:[other.stages[0].id]});
  const drift=select("bug-fix",1,freeze({template:other,templateDigest:sha(other)}));assert.equal(drift.state,"conflict");
  assert.equal(drift.descriptor??null,null);assert.equal(select("bug-fix",2).state,"unknown");
  try{got.descriptor.stages[0].id="caller-note";}catch(e){assert.ok(e instanceof TypeError);}
  assert.deepEqual(select("bug-fix",1),snapshot);assert.deepEqual(select("bug-fix",1,saved),snapshot);
});

test("#6.2 unfilled form positions do not count as independent gates or dependency references",()=>{
  const {descriptor:d}=select("feature-development",1),validate=catalog().validateWorkflowTemplateDescriptor;
  assert.equal(validate(d),true);const actual={};
  for(const role of ["qa","review"]){
    const draft=structuredClone(d),n=draft.gates.findIndex(g=>g.role===role);assert.ok(n>=0);
    delete draft.gates[n];assert.equal(draft.gates.length,2);assert.equal(Object.hasOwn(draft.gates,n),false);
    actual["missing-"+role]=validate(draft);
  }
  const draft=structuredClone(d),s=draft.stages.find(stage=>stage.dependsOn.length>0);
  assert.ok(s);const size=s.dependsOn.length;delete s.dependsOn[0];
  assert.equal(s.dependsOn.length,size);assert.equal(Object.hasOwn(s.dependsOn,0),false);
  actual["missing-dependency"]=validate(draft);assert.equal(validate(d),true);
  assert.deepEqual(actual,{"missing-qa":false,"missing-review":false,"missing-dependency":false},
    "an empty form position is not a gate decision or a dependency reference");
});
