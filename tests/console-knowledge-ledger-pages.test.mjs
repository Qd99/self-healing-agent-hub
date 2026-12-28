import assert from "node:assert/strict";
import test from "node:test";
import {setImmediate as tick} from "node:timers/promises";
import {mountConsole} from "../apps/console/public/v20/app/main.js";
import {createV20Client} from "../apps/console/public/v20/api/client.js";
import {snapshot,json,memoryStorage,deferred} from "../apps/console/test/helpers/snapshot.mjs";
import {appendWorkbenchRecord,listWorkbenchRecords} from "../apps/healing-hub/src/workbench-records.mjs";

const project={id:"willow",repo:"fixture/willow",defaultBranch:"main"};
const stamp=n=>new Date(Date.parse("2026-01-06T03:00:00Z")+n*1000).toISOString();
const secret=/FIXTURE-(BODY|REVIEW|TITLE|REF|ACTOR|KEY|SAMPLE|NOTE)-/;
const help=/无权|读取失败|未核|不一致|不完整|无法|无效|未确认|未取得/;
const plain=html=>html.replace(/<[^>]*>/g," ").replace(/\s+/g," ").trim();

function state(knowledge=21,evaluation=21){
 const s={workbenchRecords:[]};const post=(kind,i,p)=>appendWorkbenchRecord(s,project,{kind,key:"FIXTURE-KEY-"+kind+i,expectedVersion:0,payload:p},"FIXTURE-ACTOR-1",stamp(i));
 for(let i=0;i<knowledge;i++){
   const p={title:"FIXTURE-TITLE-"+i,statement:"FIXTURE-BODY-"+i,category:i===0?"decision":"fact",sourceRefs:["FIXTURE-REF-a","FIXTURE-REF-b"],baselineSha:"abcdef01".repeat(5),status:"candidate",reviewNote:""};
   post("knowledge",i,p);
   if(i===0)appendWorkbenchRecord(s,project,{kind:"knowledge",key:"FIXTURE-KEY-knowledge0",expectedVersion:1,payload:{...p,status:"approved",reviewNote:"FIXTURE-REVIEW-1"}},"FIXTURE-ACTOR-2",stamp(i));
 }
 for(let i=0;i<evaluation;i++)post("evaluation",i,{title:"FIXTURE-TITLE-"+i,datasetDigest:"a".repeat(64),policyDigest:"b".repeat(64),baselineConfig:"c".repeat(64),candidateConfig:"d".repeat(64),note:"FIXTURE-NOTE-"+i,samples:[{caseId:"FIXTURE-SAMPLE-"+i,trial:1,baseline:i===0?"skip":"fail",candidate:i===0?"unknown":"pass",baselineLatencyMs:null,candidateLatencyMs:null}]});
 return s;
}
const listen=()=>{const all=new Map();return {addEventListener(n,f){all.set(n,f);},removeEventListener(n){all.delete(n);},fire(n){all.get(n)?.({});}};};
const ready=async()=>{await tick();await tick();};
const leaf=(html,k)=>{
 const start=html.indexOf('data-knowledge-ledger="'+k+'"');
 assert.ok(start>=0,"real native "+k+" ledger has its own presentation");
 const end=html.indexOf('data-knowledge-ledger="',start+1);
 return html.slice(start,end<0?undefined:end);
};
function links(html){
 return [...html.matchAll(/href="(#knowledge[^"]*)"/g)].map(m=>decodeURIComponent(m[1].replaceAll("&amp;","&")));
}
async function mount(t,{record="",db=state(),adjust}={}){
 const calls=[],root={...listen(),innerHTML:"",ownerDocument:{activeElement:null,documentElement:{dataset:{}},getElementById:()=>null},querySelector:()=>null,querySelectorAll:()=>[],contains:()=>false};
 const host={...listen(),location:{hash:"#knowledge"+(record?"?record="+encodeURIComponent(record):"")},localStorage:memoryStorage(),matchMedia:()=>({matches:false})};
 const api=createV20Client({fetch:async(path,init)=>{
   assert.equal(init.method,"GET");const u=new URL(path,"https://fixture.invalid");
   if(u.pathname.endsWith("/snapshot")){calls.push("snapshot");return json(snapshot({project}));}
   assert.ok(u.pathname.endsWith("/workbench/records"));const kind=u.searchParams.get("kind"),n=Number(u.searchParams.get("page"));
   assert.ok(["knowledge","evaluation"].includes(kind));assert.ok(!u.searchParams.has("history"));calls.push(kind+":"+n);
   const real=listWorkbenchRecords(db.workbenchRecords,project,{kind,page:n});
   return adjust?adjust(kind,real,n):json(real);
 }});
 const app=mountConsole({root,detailDialog:{...listen(),innerHTML:"",open:false,showModal(){},close(){}},host,api,storage:memoryStorage()});
 t.after(()=>app.dispose());await app.ready;await ready();
 return {calls,html:()=>root.innerHTML,select:async rec=>{host.location.hash="#knowledge?record="+encodeURIComponent(rec);host.fire("hashchange");await ready();}};
}
test("control: existing numeric links still select the same page in each local ledger",async t=>{
 const h=await mount(t,{record:"2"});assert.deepEqual(h.calls.slice().sort(),["knowledge:2","evaluation:2","snapshot"].sort());
});
test("two real pagers navigate their own lane, keep the sibling selection and issue only two explicit record reads",async t=>{
 const h=await mount(t),all=links(h.html());
 assert.ok(all.includes("#knowledge?record=2:1"));assert.ok(all.includes("#knowledge?record=1:2"));
 await h.select("2:1");assert.deepEqual(h.calls.slice(-2).sort(),["knowledge:2","evaluation:1"].sort());
 assert.match(plain(leaf(h.html(),"knowledge")),/第\s*2\s*(?:页|\/)/);
 assert.match(plain(leaf(h.html(),"evaluation")),/第\s*1\s*(?:页|\/)/);
 assert.ok(links(h.html()).includes("#knowledge?record=2:2"));
});
test("knowledge's expanded evidence is bounded to enumerated metadata, not raw content or identity",async t=>{
 const h=await mount(t,{record:"2:1"}),row=leaf(h.html(),"knowledge").match(/<details\b[^>]*\bdata-knowledge-metadata\b[^>]*>([\s\S]*?)<\/details>/);
 assert.ok(row,"safe details for the observed stored record");assert.match(plain(row[1]),/决策/);assert.match(plain(row[1]),/已审核|已批准|已审/);
 assert.match(plain(row[1]),/来源[^。；]{0,14}2|引用[^。；]{0,14}2/);
 assert.match(plain(row[1]),/abcdef0/);assert.doesNotMatch(row[1],secret);
 assert.doesNotMatch(row[1],/<a\b|<form\b|data-command|已注入/);
});
test("foreign and mixed-kind rows cannot replace one lane or contaminate its good sibling",async t=>{
 for(const mutation of [row=>({...row,project:JSON.stringify(["foreign",project.repo])}),row=>({...row,kind:"radar"})]){
   const h=await mount(t,{db:state(1,1),adjust:(kind,r)=>json(kind==="knowledge"?{...r,items:r.items.map(mutation)}:r)});
   const k=leaf(h.html(),"knowledge"),v=leaf(h.html(),"evaluation");
   assert.match(plain(k),help);assert.doesNotMatch(k,/FIXTURE-KEY-knowledge0|data-knowledge-metadata/);
   assert.match(plain(v),/可比较|不可比较/);
 }
});
test("partial pages, history and out-of-range server metadata are rejected, unlike true zero",async t=>{
 for(const wrong of [r=>({...r,items:[]}),r=>({...r,history:true}),r=>({...r,page:7})]){
   const h=await mount(t,{db:state(1,0),adjust:(kind,r)=>json(kind==="knowledge"?wrong(r):r)});
   assert.match(plain(leaf(h.html(),"knowledge")),help);
 }
 const h=await mount(t,{db:state(0,0)});
 assert.match(plain(leaf(h.html(),"knowledge")),/没有|暂无|无记录|未返回/);
});
test("legitimately clamped independent last pages keep their own row and link evidence",async t=>{
 const h=await mount(t,{record:"999:4",db:state(21,1)});
 assert.deepEqual(h.calls.slice(-2).sort(),["knowledge:999","evaluation:4"].sort());
 assert.match(plain(leaf(h.html(),"knowledge")),/第\s*2\s*(?:页|\/)/);
 assert.match(plain(leaf(h.html(),"evaluation")),/第\s*1\s*(?:页|\/)/);
 assert.match(leaf(h.html(),"knowledge"),/data-knowledge-metadata/);
});
test("a late response for the previous pair never replaces the current knowledge page",async t=>{
 const gate=deferred(),db=state();let stale;
 const h=await mount(t,{db,adjust:(kind,r,n)=>{if(kind==="knowledge"&&n===1&&!stale){stale=r;return gate.promise;}return json(r);}});
 t.after(()=>gate.resolve(json(stale)));await h.select("2:1");
 const before=leaf(h.html(),"knowledge");assert.match(plain(before),/第\s*2\s*(?:页|\/)/);
 gate.resolve(json(stale));await ready();
 assert.equal(leaf(h.html(),"knowledge"),before);
});
test("no paired results mean no estimate of improvement rate or permission to act",async t=>{
 const h=await mount(t,{record:"1:2",db:state(0,21)}),v=leaf(h.html(),"evaluation");
 assert.match(plain(v),/不可比较|没有可比较|无法比较/);
 assert.doesNotMatch(v,/\d+(?:\.\d+)?%|已自动推广|FIXTURE-SAMPLE-|FIXTURE-NOTE-/);
});
