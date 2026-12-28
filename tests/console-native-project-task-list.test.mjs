import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as settled } from "node:timers/promises";
import * as domain from "../apps/console/public/v20/domains/tasks/index.js";
import { taskListSource } from "../apps/console/public/task-model.js";
import { mountConsole } from "../apps/console/public/v20/app/main.js";
import { createV20Client } from "../apps/console/public/v20/api/client.js";
import { parseRoute } from "../apps/console/public/v20/app/routes.js";
import { snapshot, memoryStorage, json } from "../apps/console/test/helpers/snapshot.mjs";
const project={id:"paper",repo:"fixture/paper",defaultBranch:"main"},scope=JSON.stringify([project.id,project.repo]),foreign=JSON.stringify(["other",project.repo]);
function row(id,bind=scope,repo=project.repo,state="pending") {
  const entry={title:"title-"+id,task:{id,type:"format-error",priority:"medium",payload:{repo,branch:"main"},metadata:{createdAt:"2026-10-11T01:00:00.000Z"}},
    revision:1,engineId:"local",status:{status:state,progress:10,message:"private-task-status-message"},execution:{phase:"diagnose",cancelRequested:false}};
  if(bind!=="omit")entry.deliveryBinding={projectScope:bind,policyHash:null};
  return entry;
}
const snap=(tasks)=>snapshot({project,tasks});
const mixed=()=>snap([row("current-local"),row("current-cross",scope,"private-source/repo"),row("legacy-one","omit"),row("foreign-one",foreign),row("legacy-elsewhere","omit","private-source/elsewhere")]);
const plain=h=>h.replace(/<[^>]*>/g," ").replace(/\s+/g," ").trim();
function events(){const map=new Map();return {addEventListener(k,v){map.set(k,v);},removeEventListener(k){map.delete(k);},fire(k,el={}){return map.get(k)?.({target:el,preventDefault(){}});}};}
async function mount(t,s,hash) {
  const calls=[],root={...events(),innerHTML:"",ownerDocument:{activeElement:null,documentElement:{dataset:{}},getElementById:()=>null},querySelector:()=>null,querySelectorAll:()=>[],contains:()=>false};
  const host={...events(),location:{hash},localStorage:memoryStorage(),matchMedia:()=>({matches:false})};
  const dialog={...events(),innerHTML:"",open:false,showModal(){this.open=true;},close(){this.open=false;}};
  const api=createV20Client({fetch:async(raw,init)=>{
    const p=new URL(raw,"http://fixture.invalid").pathname;calls.push([init.method,p]);
    assert.deepEqual([init.method,p],["GET","/api/healing/snapshot"]);return json(s);
  }});
  const app=mountConsole({root,host,api,detailDialog:dialog,storage:memoryStorage()});t.after(()=>app.dispose());
  await app.ready;await settled();await settled();
  return {calls,dialog,html:()=>root.innerHTML.slice(root.innerHTML.indexOf("<main "))};
}
test("control: old managed snapshot and its narrower same-repo legacy history are not redefined",()=>{
  const s=mixed();
  assert.deepEqual(taskListSource({snapshot:s}).map(x=>x.task.id),s.tasks.map(x=>x.task.id));
  assert.deepEqual(taskListSource({snapshot:s,taskHistoryScope:true}).map(x=>x.task.id),["current-local","legacy-one"]);
});
test("existing native running filter cannot declare the entire project empty when only pending tasks exist",async t=>{
  const h=await mount(t,snap([row("queued")]),"#tasks?scope=running");
  const out=plain(h.html());assert.doesNotMatch(out,/此项目的当前管理快照中没有任务/);
  assert.match(out,/筛选.{0,12}(没有|无|未匹配)|没有.{0,12}匹配|当前范围.{0,12}无/);
  assert.equal(h.calls.length,1);
});
test("genuinely empty management list and empty search still have different explanations",()=>{
  const zero=domain.renderTasks(domain.taskListModel(snap([]),{}));
  const miss=domain.renderTasks(domain.taskListModel(snap([row("live")]),{query:"does-not-exist"}));
  assert.match(plain(zero),/没有任务|暂无任务/);assert.match(plain(miss),/没有匹配任务|搜索.{0,8}无/);
  assert.notEqual(plain(zero),plain(miss));
});
test("the enabled project-only view is reachable without replacing the managed route",async t=>{
  const s=mixed(),old=await mount(t,s,"#tasks");assert.match(old.html(),/href="#tasks\?view=project"/);
  const active=await mount(t,s,"#tasks?view=project"),h=active.html();
  assert.match(h,/title-current-local/);assert.match(h,/title-current-cross/);assert.match(h,/跨来源/);
  assert.doesNotMatch(h,/title-legacy-one|title-foreign-one|title-legacy-elsewhere|private-source\/repo|private-task-status-message/);
  assert.match(h,/归属.{0,4}未核实|归属.{0,4}未核验/);
  assert.doesNotMatch(h,/data-select-task|data-command="taskBulk"|data-action="select-page"/);
  assert.ok(h.includes('href="#tasks"'));assert.deepEqual(active.calls,[["GET","/api/healing/snapshot"]]);
});
test("a project read-only deep link ignores an attached old task ID without opening a management drawer",async t=>{
  const route=parseRoute("#tasks?view=project&task=foreign-one");assert.equal(route.taskView,"project");assert.ok(!route.taskId);
  const h=await mount(t,mixed(),"#tasks?view=project&task=foreign-one");assert.equal(h.dialog.open,false);
  assert.equal(h.dialog.innerHTML,"");assert.doesNotMatch(h.html(),/title-foreign-one/);
});
test("exact current project can have different source repos, never infer ownership from a title or source alone",()=>{
  const m=domain.projectTaskList(mixed(),{});assert.equal(m.available,true);assert.equal(m.currentTotal,2);
  assert.equal(m.historyCount,1);assert.deepEqual(m.rows.map(x=>[x.id,x.source]),[["current-local","same-repo"],["current-cross","cross-source"]]);
  for(const r of m.rows)assert.deepEqual(Object.keys(r).sort(),["id","source","state","title"]);
});
test("ambiguous IDs are not resolved by order, even if one copy claims current project",()=>{
  for(const entries of [[row("same"),row("same",foreign)],[row("same",scope),row("same",scope)],[row("same","omit"),row("same",foreign)]]){
    const m=domain.projectTaskList(snap(entries),{});assert.equal(m.currentTotal,0);assert.equal(m.historyCount,0);assert.deepEqual(m.rows,[]);
  }
});
test("invalid scope is neither unbound history nor a current record; valid history is only a count",()=>{
  const m=domain.projectTaskList(snap([row("legacy","omit"),row("explicit-null",null),row("empty",""),row("numeric",7)]),{});
  assert.equal(m.historyCount,2);assert.equal(m.currentTotal,0);assert.deepEqual(m.rows,[]);
});
test("missing source is unknown, valid empty is zero, and no matches do not erase the unfiltered total",()=>{
  for(const s of [null,{tasks:[]},{project},{project:{id:"",repo:project.repo},tasks:[]}]){
    const m=domain.projectTaskList(s,{});assert.equal(m.available,false);assert.equal(m.currentTotal==null,true);assert.deepEqual(m.rows,[]);
  }
  const zero=domain.projectTaskList(snap([]),{}), miss=domain.projectTaskList(mixed(),{state:"running",query:"current"});
  assert.equal(zero.available,true);assert.equal(zero.currentTotal,0);assert.equal(miss.currentTotal,2);assert.equal(miss.matched,0);
});
test("local pagination clamps past the end, filters by title and ID, and does not mutate the source",()=>{
  const rows=Array.from({length:24},(_,i)=>row("task-"+i,scope,project.repo,i===23?"running":"pending")),s=snap(rows);
  const orig=structuredClone(s),m=domain.projectTaskList(s,{page:99});
  assert.equal(m.page,2);assert.equal(m.pageCount,2);assert.equal(m.rows.length,4);assert.deepEqual(m.rows.map(x=>x.id),rows.slice(20).map(x=>x.task.id));
  const found=domain.projectTaskList(s,{state:"running",query:"title-task-23"});assert.deepEqual(found.rows.map(x=>x.id),["task-23"]);assert.deepEqual(s,orig);
});
