import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import test from "node:test";
import { mountConsole } from "../apps/console/public/v20/app/main.js";
import { createV20Client } from "../apps/console/public/v20/api/client.js";
import { renderActivityPage } from "../apps/console/public/administration-views.js";
import { snapshot, memoryStorage, json } from "../apps/console/test/helpers/snapshot.mjs";

const project={id:"birch",repo:"fixture/birch",defaultBranch:"main"};
const scope=JSON.stringify([project.id,project.repo]);
const foreign=JSON.stringify(["different",project.repo]);
const at=i=>new Date(Date.parse("2026-01-07T00:00:00.000Z")+i*1000).toISOString();
const text=s=>s.replace(/<[^>]*>/g," ").replace(/\s+/g," ").trim();
function row(i,kind="bound",action="update-rule"){
 const r={id:"fixture-row-"+i,at:at(i),action,level:"info",actor:"FIXTURE-ACTOR",message:"FIXTURE-MESSAGE"};
 if(kind!=="history")r.projectScope=kind==="bound"?scope:kind==="foreign"?foreign:"invalid-scope";
 return r;
}
const auto={source:"autoloop",observedAt:at(0),seq:1,totals:{},runs:[],cards:[],agents:[],lines:[],channels:[]};
function events(){
 const handlers=new Map();
 return {addEventListener(n,fn){handlers.set(n,fn);},removeEventListener(n){handlers.delete(n);},fire(n,target){return handlers.get(n)?.({target,preventDefault(){}});}};
}
async function mounted(t,data){
 const requests=[],root={...events(),innerHTML:"",ownerDocument:{activeElement:null,documentElement:{dataset:{}},getElementById:()=>null},querySelector:()=>null,querySelectorAll:()=>[],contains:()=>false};
 const host={...events(),location:{hash:"#audit"},localStorage:memoryStorage(),matchMedia:()=>({matches:false})};
 const api=createV20Client({fetch:async(path,init)=>{
   assert.equal(init.method,"GET"); const name=String(path).split("?")[0].split("/").at(-1);requests.push(name);
   if(name==="snapshot")return json(snapshot({project,generatedAt:at(150),activity:data}));
   if(name==="autoloop")return json(auto);
   throw Error("unexpected read");
 }});
 const app=mountConsole({root,detailDialog:{...events(),open:false,showModal(){},close(){}},host,storage:memoryStorage(),api});
 t.after(()=>app.dispose());await app.ready;await tick();await tick();
 const html=()=>root.innerHTML;
 const click=async ds=>{
   assert.ok(html().includes('data-action="'+ds.action+'"'),"actual visible link/control for "+ds.action);
   const attr=ds.scopeKey?'data-scope-key="'+ds.scopeKey+'"':'data-page="'+ds.page+'"';
   assert.ok(html().includes(attr),"actual control "+attr);
   await root.fire("click",{closest:sel=>sel==="[data-action]"?{dataset:ds}:null});await tick();
 };
 return {html,requests,click,filter:async query=>{await root.fire("submit",{id:"",dataset:{local:"audit"},fields:{query}});await tick();}};
}
function body(html){
 assert.match(html,/data-activity-ledger/);
 return html.slice(html.indexOf("data-activity-ledger")).split("Autoloop 执行记录")[0];
}
function pageTimes(html){
 const visible=text(body(html));const values=[...visible.matchAll(/(?:00|08):(\d\d):(\d\d)/g)].map(m=>Number(m[1])*60+Number(m[2]));
 return new Set(values);
}
test("control: the two existing source reads are independent and read-only",async t=>{
 const h=await mounted(t,[row(0)]);
 assert.deepEqual(h.requests,["snapshot","autoloop"]);
 assert.match(h.html(),/Hub 操作记录/);assert.match(h.html(),/Autoloop/);
});
test("the 101st current-project record is reachable through six actual local pages",async t=>{
 const h=await mounted(t,Array.from({length:101},(_,i)=>row(i)));
 const all=new Set();
 for(let n=1;n<=6;n++){
   if(n>1)await h.click({action:"audit-page",page:String(n)});
   const seen=pageTimes(h.html());
   assert.equal(seen.size,n===6?1:20);
   for(const v of seen){assert.ok(!all.has(v));all.add(v);}
 }
 assert.deepEqual([...all].sort((a,b)=>a-b),Array.from({length:101},(_,i)=>i));
 await h.click({action:"audit-page",page:"5"});assert.equal(pageTimes(h.html()).size,20);
 assert.deepEqual(h.requests,["snapshot","autoloop"]);
});
test("only the selected project is current; unbound history remains a separate explicit source",async t=>{
 const h=await mounted(t,[row(1),row(2,"history"),row(3,"foreign"),row(4,"bad")]);
 assert.deepEqual([...pageTimes(h.html())],[1]);
 await h.click({action:"audit-scope",scopeKey:"history"});
 assert.deepEqual([...pageTimes(h.html())],[2]);
 await h.click({action:"audit-scope",scopeKey:"current"});
 assert.deepEqual([...pageTimes(h.html())],[1]);
 assert.deepEqual(h.requests,["snapshot","autoloop"]);
});
test("the compact native ledger never returns private message, actor, raw action or linked identifiers",async t=>{
 const r=row(7,"bound","FIXTURE-UNKNOWN-EVENT");
 r.ruleId="FIXTURE-RULE-IDENTITY";r.taskId="FIXTURE-TASK-IDENTITY";
 const h=await mounted(t,[r]);
 assert.doesNotMatch(h.html(),/FIXTURE-ACTOR|FIXTURE-MESSAGE|FIXTURE-UNKNOWN-EVENT|FIXTURE-RULE-IDENTITY|FIXTURE-TASK-IDENTITY/);
 assert.ok(pageTimes(h.html()).has(7));
});
test("a local search only finds public presentation fields, and does not treat no match as an empty store",async t=>{
 t.mock.method(globalThis,"FormData",function(form){return {entries:()=>Object.entries(form.fields)};});
 const h=await mounted(t,[row(1)]);
 await h.filter("FIXTURE-MESSAGE");
 assert.equal(pageTimes(h.html()).size,0);
 assert.match(text(body(h.html())),/无匹配|没有匹配|没有符合|未匹配/);
 assert.doesNotMatch(body(h.html()),/FIXTURE-ACTOR/);
 await h.filter("");assert.equal(pageTimes(h.html()).size,1);
 assert.deepEqual(h.requests,["snapshot","autoloop"]);
});
test("switching from a late page resets the scope window without an external read",async t=>{
 const entries=[...Array.from({length:22},(_,i)=>row(i)),row(50,"history")];
 const h=await mounted(t,entries);await h.click({action:"audit-page",page:"2"});
 assert.equal(pageTimes(h.html()).size,2);
 await h.click({action:"audit-scope",scopeKey:"history"});assert.deepEqual([...pageTimes(h.html())],[50]);
 await h.click({action:"audit-scope",scopeKey:"current"});assert.equal(pageTimes(h.html()).size,20);
 assert.deepEqual(h.requests,["snapshot","autoloop"]);
});
test("legacy and compatibility summaries preserve visible historical scope without including a foreign row",()=>{
 const rows=[row(1),row(2,"history"),{...row(3,"foreign"),message:"FOREIGN-RECORD-MARKER",actor:"FOREIGN-ACTOR-MARKER"}];
 for(const presentation of ["classic","v20"]){
   const html=renderActivityPage({mode:"live",view:"activity",presentation,snapshot:snapshot({project,activity:rows})});
   assert.doesNotMatch(html,/FOREIGN-RECORD-MARKER|FOREIGN-ACTOR-MARKER/);
   assert.match(html,/data-activity-scope-summary/);
   assert.match(text(html),/归属未核|未绑定|历史未标注|历史来源/);
   assert.match(html,/activity-detail/);
 }
});
test("a verified zero-current page does not imply that no historical or connector events occurred",async t=>{
 const h=await mounted(t,[row(33,"history")]);
 assert.equal(pageTimes(h.html()).size,0);
 assert.match(text(body(h.html())),/当前项目|已绑定/);
 assert.doesNotMatch(text(body(h.html())),/全系统从未|全组织没有/);
 await h.click({action:"audit-scope",scopeKey:"history"});assert.deepEqual([...pageTimes(h.html())],[33]);
});

test("default and compatible shell export control follows the same scoped visible records",async()=>{
 const {renderShell}=await import("../apps/console/public/views.js");
 for(const presentation of ["classic","v20"]){
   for(const [input,enabled] of [[[],false],[[row(1,"foreign"),row(2,"bad")],false],[[row(3)],true],[[row(4,"history")],true]]){
     const state={mode:"live",presentation,view:"activity",snapshot:snapshot({project,activity:input})};
     const html=renderShell(state),tag=html.match(/<button\b[^>]*data-action="administration-export"[^>]*>/);
     assert.ok(tag);assert.equal(!/\bdisabled\b/.test(tag[0]),enabled);
   }
 }
});

test("the visible snapshot search label stays attached to its input and searches only the selected local scope",async t=>{
 t.mock.method(globalThis,"FormData",function(form){return {entries:()=>Object.entries(form.fields)};});
 const h=await mounted(t,[row(1),row(2,"bound","approve"),row(3,"history"),row(4,"foreign")]);
 const label=()=>{
   const form=body(h.html()).match(/<form\b[^>]*data-local="audit"[^>]*>([\s\S]*?)<\/form>/)?.[1];
   assert.ok(form,"native audit search form is rendered");
   const textLabel=form.match(/<label\b[^>]*>([^<]+)<input\b[^>]*name="query"[^>]*><\/label>/)?.[1]??"";
   assert.ok(textLabel.includes("搜索当前快照")&&textLabel.includes("范围"),"visible label names both the current snapshot and the selected scope");
 };
 await h.filter("变更路由规则");assert.deepEqual([...pageTimes(h.html())],[1]);label();
 await h.click({action:"audit-scope",scopeKey:"history"});await h.filter("变更路由规则");
 assert.deepEqual([...pageTimes(h.html())],[3]);label();
 assert.deepEqual(h.requests,["snapshot","autoloop"]);assert.doesNotMatch(body(h.html()),/FIXTURE-ACTOR|FIXTURE-MESSAGE/);
});
