import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as settled } from "node:timers/promises";
import { mountConsole } from "../apps/console/public/v20/app/main.js";
import { createV20Client } from "../apps/console/public/v20/api/client.js";
import { renderShell } from "../apps/console/public/views.js";
import { snapshot, memoryStorage, json } from "../apps/console/test/helpers/snapshot.mjs";

const project={id:"paper",repo:"paper/fixture",defaultBranch:"main"};
const scope=JSON.stringify([project.id,project.repo]),foreign=JSON.stringify(["other",project.repo]);
const a="2026-10-13T01:00:00.000Z",b="2026-10-13T02:00:00.000Z";
function task(id,state="completed",binding=scope,repo=project.repo) {
  return {task:{id,type:"ci-failure",metadata:{createdAt:a},payload:{repo,branch:"main"}},revision:1,
    title:"title-"+id,engineId:"test-engine",deliveryBinding:{projectScope:binding,policyHash:null},
    execution:{phase:"done",cancelRequested:false},status:{status:state,progress:100,message:"ordinary state"}};
}
function event(id,taskId,fields={}) {
  return {id,action:"monitoring-repair",at:a,taskId,projectScope:scope,
    message:"private-event-description",actor:"private-actor",namespace:"private-namespace",...fields};
}
const data=(tasks,activity)=>snapshot({project,tasks,activity});
const standard = () => data([task("local-A","completed",scope,"another/source"),task("ordinary-B")],[event("link-A","local-A")]);
const heading="已关联的告警修复任务";
const plain=s=>s.replace(/<[^>]*>/g," ").replace(/\s+/g," ").trim();
function section(html){
  const at=html.indexOf(heading);
  assert.ok(at>=0,"missing separately labeled, scope-bound linked repair panel");
  const end=html.indexOf("</section>",at);assert.ok(end>at);
  return html.slice(at,end);
}
const shell=(snap,presentation="legacy")=>renderShell({view:"healing",mode:"live",presentation,theme:"light",loading:false,snapshot:snap});
function events(){return {addEventListener(){},removeEventListener(){}};}
async function native(t,snap) {
  const calls=[],root={...events(),innerHTML:"",ownerDocument:{activeElement:null,documentElement:{dataset:{}},getElementById:()=>null},querySelector:()=>null,querySelectorAll:()=>[],contains:()=>false};
  const host={...events(),location:{hash:"#healing"},localStorage:memoryStorage(),matchMedia:()=>({matches:false})};
  const api=createV20Client({fetch:async(raw,init)=>{
    const p=new URL(raw,"http://fixture.invalid").pathname;calls.push([init.method,p]);assert.equal(init.method,"GET");
    if(p==="/api/healing/snapshot")return json(snap);
    if(p==="/api/healing/workbench/autoloop")return json({error:{code:"WORKBENCH_UNCONFIGURED",message:"fixture"}},503);
    throw Error("unexpected synthetic request");
  }});
  const app=mountConsole({root,host,api,detailDialog:{...events(),open:false},storage:memoryStorage()});
  t.after(()=>app.dispose());await app.ready;await settled();await settled();
  return {html:root.innerHTML,calls};
}
async function projectRows(s){const mod=await import("../apps/console/public/v20/shared/repair-associations.js");return mod.repairAssociations(s);}
test("control: default and compatible attention sections remain present before adding any new association",()=>{
  for(const mode of ["legacy","v20"])assert.match(shell(standard(),mode),/需要处理的任务/);
});
test("both default and compatible paths disclose one confirmed association, not all completed work",()=>{
  for(const mode of ["legacy","v20"]){
    const block=section(shell(standard(),mode));
    assert.match(block,/local-A/);assert.doesNotMatch(block,/ordinary-B/);
    assert.match(plain(block),/任务状态|当前状态/);
    assert.match(plain(block),/不代表已恢复|恢复.{0,6}未核验|不证明.*恢复/);
    assert.doesNotMatch(block,/private-event-description|private-actor|private-namespace/);
  }
});
test("native application adds the same evidence-only panel without another resource read",async t=>{
  const out=await native(t,standard());
  assert.deepEqual(out.calls,[["GET","/api/healing/snapshot"],["GET","/api/healing/workbench/autoloop"]]);
  const block=section(out.html);assert.match(block,/local-A/);assert.doesNotMatch(block,/ordinary-B/);
  assert.match(out.html,/任务执行记录/);assert.doesNotMatch(out.html,/已登记的修复任务/);
  assert.match(out.html,/Autoloop 待处理事项/);
});
test("actual event action, scope and a unique task reference are all necessary",async()=>{
  const s=data([task("A"),task("B","pending",foreign),task("C"),task("C")],[
    event("X","A",{action:"trigger"}), event("Y","A",{projectScope:foreign}),event("Z","B"),event("dup","C"),event("missing","D")]);
  const q=await projectRows(s);assert.equal(q.available,true);assert.equal(q.total,0);assert.deepEqual(q.rows,[]);
});
test("idempotent duplicates count one occurrence, different activity IDs add to one task",async()=>{
  const one=event("one","A"),later=event("later","A",{at:b});
  const s=data([task("A")],[one,{...one},later]);
  const q=await projectRows(s);assert.equal(q.total,1);assert.equal(q.rows.length,1);
  assert.deepEqual([q.rows[0].taskId,q.rows[0].count,q.rows[0].at],["A",2,b]);
});
test("conflicting activity identities do not decide ownership or latest time",async()=>{
  const q=await projectRows(data([task("A"),task("B")],[
    event("conflict","A"),event("conflict","B"),event("times","A"),event("times","A",{at:b}),event("valid","B")]));
  assert.equal(q.total,1);assert.equal(q.rows[0].taskId,"B");assert.equal(q.rows[0].count,1);
});
test("an unavailable projection differs from valid empty data; date failures do not invent instants",async()=>{
  for(const s of [{tasks:[]},{project,tasks:[]},{project,activity:[]}]){
    const q=await projectRows(s); assert.equal(q.available,false); assert.deepEqual(q.rows,[]);
  }
  const none=await projectRows(data([],[]));assert.equal(none.available,true);assert.equal(none.total,0);
  const one=await projectRows(data([task("A")],[event("one","A",{at:"2026-02-30T01:00:00.000Z"})]));
  assert.equal(one.total,1);assert.equal(one.rows[0].at,null);
});
test("visible rows stay bounded with a truthful unique total, descending times then deterministic IDs",async()=>{
  const many=Array.from({length:22},(_,i)=>"T"+String(i).padStart(2,"0"));
  const tasks=many.map(id=>task(id));
  const activity=many.map((id,i)=>event("e"+i,id,{at:i===21?b:i===20?"bad-time":a}));
  const q=await projectRows(data(tasks,activity));assert.equal(q.total,22);assert.equal(q.rows.length,20);
  assert.deepEqual(q.rows.map(x=>x.taskId),["T21",...many.slice(0,19)]);
  const reversed=await projectRows(data([...tasks].reverse(),[...activity].reverse()));assert.deepEqual(q,reversed);
});
test("the new local projection cannot surface arbitrary message, actor, namespace or task metadata",async()=>{
  const q=await projectRows(standard());assert.equal(q.rows.length,1);
  assert.deepEqual(Object.keys(q.rows[0]).sort(),["at","count","state","taskId"]);
  assert.doesNotMatch(JSON.stringify(q),/private-event-description|private-actor|private-namespace|another\/source|title-local-A/);
});
