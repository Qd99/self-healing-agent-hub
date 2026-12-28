import assert from "node:assert/strict";
import test from "node:test";
import {setImmediate as tick} from "node:timers/promises";
import {mountConsole} from "../apps/console/public/v20/app/main.js";
import {createV20Client} from "../apps/console/public/v20/api/client.js";
import {renderShell} from "../apps/console/public/views.js";
import {json,memoryStorage,snapshot} from "../apps/console/test/helpers/snapshot.mjs";

const project={id:"flint",repo:"fixture/flint",defaultBranch:"main"};
const scope=JSON.stringify([project.id,project.repo]),older="2026-01-15T00:10:00.000Z",latest="2026-01-15T00:20:00.000Z";
const one={agent:"FIXTURE-SAME-NAME",at:"2026-01-15T00:19:10.000Z",rssBytes:13579,cpuMs:97531};
const auto={source:"autoloop",observedAt:"2026-01-15T00:21:00.000Z",seq:4,totals:{},runs:[],cards:[],agents:[{id:one.agent,online:true,totals:{}}],lines:[],channels:[]};
const snap=()=>snapshot({project,rules:[],generatedAt:latest,engines:[{id:one.agent,name:one.agent,type:"fixture",status:"idle",model:"FIXTURE-MODEL-X"}]});
const sample=(at,workers)=>({project:scope,at,...(workers===undefined?{}:{workers})});
const paged=(items,page=1,total=items.length)=>({items,total,page,pageSize:20,pageCount:Math.max(1,Math.ceil(total/20))});
const plain=x=>x.replace(/<[^>]*>/g," ").replace(/\s+/g," ").trim();
const unknown=/未知|未提供|未核|未取得|未读取|未采集|无法|未确认|无法判定|未观测/;
const privateFields=/FIXTURE-SAME-NAME|FIXTURE-MODEL-X|FIXTURE-NOTE-X|FIXTURE-FOREIGN/;
const events=()=>({addEventListener(){},removeEventListener(){}});
function lane(html,id){
 const section=html.match(/<section\b[^>]*\bdata-worker-observations\b[^>]*>([\s\S]*?)<\/section>/);
 assert.ok(section,"a single read-only source summary is visible");
 assert.doesNotMatch(section[1],privateFields);
 const row=section[1].match(new RegExp('<([a-z][a-z0-9]*)\\b[^>]*data-worker-source="'+id+'"[^>]*>([\\s\\S]*?)<\\/\\1>'));
 assert.ok(row,id+" observation is distinct");return plain(row[2]);
}
async function mount(t,{data=paged([]),record="",roster=auto,runner={state:"ready",reason:"FIXTURE-NOTE-X"}}={}){
 const gets=[];
 const api=createV20Client({fetch:async(path,init)=>{
   assert.equal(init.method,"GET");const u=new URL(path,"https://fixture.invalid"),end=u.pathname.split("/").at(-1);gets.push(end);
   if(end==="snapshot")return json(snap());if(end==="autoloop")return json(roster);
   if(end==="samples")return json(data);if(end==="runner")return json(runner);throw Error("unexpected read");
 }});
 const root={...events(),innerHTML:"",ownerDocument:{activeElement:null,documentElement:{dataset:{}},getElementById:()=>null},querySelector:()=>null,querySelectorAll:()=>[],contains:()=>false};
 const storage=memoryStorage(),host={...events(),location:{hash:"#workers"+(record?"?record="+record:"")},localStorage:storage,matchMedia:()=>({matches:false})};
 const app=mountConsole({root,detailDialog:{...events(),open:false,showModal(){},close(){}},host,api,storage});
 t.after(()=>app.dispose());await app.ready;await tick();await tick();return {html:root.innerHTML,gets};
}
test("native keeps only snapshot and the same three read-only inputs",async t=>{
 const h=await mount(t);assert.deepEqual(h.gets.sort(),["snapshot","autoloop","runner","samples"].sort());
 assert.match(h.html,/已采集样本/);
});
test("legacy and compatible engines distinguish Hub registration from the three unread sources",()=>{
 for(const presentation of ["classic","v20"]){
   const h=renderShell({view:"engines",mode:"live",presentation,snapshot:snap()});
   assert.match(lane(h,"hub"),/(?:^|\D)1(?:\D|$)/);
   for(const id of ["heartbeat","runner","sample"])assert.match(lane(h,id),unknown);
 }
});
test("same display name is never a join key across registration, heartbeat, readiness and measurements",async t=>{
 const {html}=await mount(t,{data:paged([sample(latest,[one])])});
 for(const id of ["hub","heartbeat","runner","sample"])lane(html,id);
 const s=lane(html,"sample");assert.match(s,/RSS|字节/i);assert.match(s,/累计.*CPU|CPU.*累计/i);
 assert.match(s,/毫秒|ms/i);assert.match(s,/13,?579/);assert.match(s,/97,?531/);
 assert.doesNotMatch(s,/%|容量已核验|资源槽已就绪/);
});
test("missing workers and an explicitly empty sample do not borrow older measurements",async t=>{
 for(const workers of [undefined,[]]){
   const h=await mount(t,{data:paged([sample(older,[{...one,at:older}]),sample(latest,workers)])});
   const s=lane(h.html,"sample");
   assert.match(s,/08:20:00|00:20:00/);assert.doesNotMatch(s,/13,?579|97,?531/);
   if(workers===undefined)assert.match(s,unknown);else assert.match(s,/未采到|没有采到|未采集|0\s*条/);
 }
});
test("each resource metric keeps its denominator, real zero and units",async t=>{
 const workers=[{...one,rssBytes:0,cpuMs:null},{...one,agent:"fixture-other",rssBytes:-1,cpuMs:73}];
 const s=lane((await mount(t,{data:paged([sample(latest,workers)])})).html,"sample");
 assert.match(s,/\b0\b/);assert.match(s,/\b73\b/);assert.match(s,/1\s*\/\s*2/);
 assert.doesNotMatch(s,/73\s*%|-1(?:\D|$)/);
});
test("invalid or post-sample observation times cannot supply metrics",async t=>{
 const workers=[{...one,at:"2026-01-15T00:20:01.000Z"},{...one,at:"not-a-time"}];
 const s=lane((await mount(t,{data:paged([sample(latest,workers)])})).html,"sample");
 assert.doesNotMatch(s,/13,?579|97,?531/);assert.match(s,unknown);
});
test("conflicting newest timestamps, invalid identities and wrong page do not provide an accepted summary",async t=>{
 for(const data of [
   paged([sample(latest,[one]),sample(latest,[])]),
   paged([{...sample(latest,[one]),project:JSON.stringify(["other",project.repo])}]),
   {...paged([sample(latest,[one])]),page:3},
 ]){
   const {html}=await mount(t,{data});const s=lane(html,"sample");
   assert.match(s,unknown);assert.doesNotMatch(s,/13,?579|97,?531/);
 }
});
test("a historical page is explicitly a page observation, never the globally latest or live capacity",async t=>{
 const data=paged([sample(latest,[one])],2,21),s=lane((await mount(t,{data,record:"2"})).html,"sample");
 assert.match(s,/本页|当前页/);assert.match(s,/13,?579/);
 assert.doesNotMatch(s,/全局最新|实时容量|节点数已核验/);
});

test("an inconsistent project receipt cannot surface foreign worker observations in the mounted history panel",async t=>{
 const foreign=sample(latest,[{...one,agent:"FIXTURE-FOREIGN-WORKER-ROW",rssBytes:42424242}]);
 foreign.project=JSON.stringify(["another-project",project.repo]);
 const h=await mount(t,{data:paged([sample(older,[]),foreign])});
 assert.doesNotMatch(h.html,/FIXTURE-FOREIGN-WORKER-ROW|42,?424,?242/);
 assert.match(lane(h.html,"sample"),unknown);
 assert.deepEqual(h.gets.sort(),["snapshot","autoloop","runner","samples"].sort());
});

test("the historical detail qualifies or withholds metrics with an invalid observation clock too",async t=>{
  for(const at of ["not-a-time","2026-01-15T00:20:01.000Z"]){
    const suspect={...one,at,rssBytes:65877,cpuMs:58394};
    const valid={...one,agent:"fixture-valid",rssBytes:0,cpuMs:40961};
    const h=await mount(t,{data:paged([sample(latest,[suspect,valid])])});
    const raw=h.html.split("<h2>已采集样本</h2>")[1];
    assert.ok(raw);
    const cells=[...raw.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map(m=>m[1]).filter(r=>!r.includes("<tr>")).map(r=>r.replace(/<[^>]*>/g," ").replace(/(?<=\d),(?=\d{3})/g,"").replace(/\s+/g," "));
    const suspectRow=cells.find(c=>c.includes("65877")||c.includes("58394"));
    if(suspectRow)assert.match(suspectRow,/未核验|未经核对|不可采用|不可核对/);
    const validRow=cells.find(c=>c.includes("40961"));assert.ok(validRow);
    assert.match(validRow,/(?:^|\s)0(?:\s|$)/);
  }
});
