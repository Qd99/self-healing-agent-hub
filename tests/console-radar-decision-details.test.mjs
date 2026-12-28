import assert from "node:assert/strict";
import test from "node:test";
import {setImmediate as tick} from "node:timers/promises";
import {mountConsole} from "../apps/console/public/v20/app/main.js";
import {createV20Client} from "../apps/console/public/v20/api/client.js";
import {snapshot,memoryStorage,json,deferred} from "../apps/console/test/helpers/snapshot.mjs";
import {appendWorkbenchRecord,listWorkbenchRecords} from "../apps/healing-hub/src/workbench-records.mjs";

const project={id:"rowan",repo:"fixture/rowan",defaultBranch:"main"};
const decisions=["candidate","adopt","optimize","implemented","in-progress","reject","insufficient"];
const baseline="a1b2c3d4".repeat(5),commit="0123456789abcdef".repeat(2)+"01234567";
const stamp=i=>new Date(Date.parse("2026-01-20T03:11:00Z")+1000*i).toISOString();
const secret=/FIXTURE-(ACTOR|TITLE|SUMMARY|REASON|BRANCH|RESOURCE)|example\.org/;
const plain=x=>x.replace(/<[^>]*>/g," ").replace(/\s+/g," ").trim();
const invalid=/未核|无法|不一致|未知|无效|不完整|未取得/;
function make(count=7){
 const db={workbenchRecords:[]};
 for(let i=0;i<count;i++){
  const decision=decisions[i%7],sourceVersion=i===0?"v1.2.3":i===1?commit:i===2?"FIXTURE-BRANCH-LOCAL":"1.2."+i;
  const payload={title:"FIXTURE-TITLE-"+i,sourceUrl:"https://example.org/FIXTURE-RESOURCE-"+i,sourceVersion,baselineSha:baseline,summary:"FIXTURE-SUMMARY-"+i,decision,reason:"FIXTURE-REASON-"+i,issueNumber:i===0?null:201+i};
  appendWorkbenchRecord(db,project,{kind:"radar",expectedVersion:0,payload},"FIXTURE-ACTOR-1",stamp(i));
 }
 return db;
}
const parts=html=>[...html.matchAll(/<details\b[^>]*\bdata-radar-decision\b[^>]*>([\s\S]*?)<\/details>/gi)].map(m=>m[0]);
const events=()=>{const map=new Map();return {addEventListener(k,f){map.set(k,f);},removeEventListener(k){map.delete(k);},fire(k){map.get(k)?.({});}};};
async function mount(t,{database=make(),record="",adjust}={}){
 const calls=[];
 const root={...events(),innerHTML:"",ownerDocument:{activeElement:null,documentElement:{dataset:{}},getElementById:()=>null},querySelector:()=>null,querySelectorAll:()=>[],contains:()=>false};
 const host={...events(),location:{hash:"#radar"+(record?"?record="+record:"")},localStorage:memoryStorage(),matchMedia:()=>({matches:false})};
 const api=createV20Client({fetch:async(path,init)=>{
   assert.equal(init.method,"GET");const u=new URL(path,"https://fixture.invalid");
   if(u.pathname.endsWith("/snapshot")){calls.push("snapshot");return json(snapshot({project}));}
   assert.ok(u.pathname.endsWith("/workbench/records"));assert.equal(u.searchParams.get("kind"),"radar");
   const page=Number(u.searchParams.get("page"));calls.push("records:"+page);
   const r=listWorkbenchRecords(database.workbenchRecords,project,{kind:"radar",page});return adjust?adjust(r,page):json(r);
 }});
 const app=mountConsole({root,host,detailDialog:{...events(),innerHTML:"",open:false,showModal(){},close(){}},storage:memoryStorage(),api});
 t.after(()=>app.dispose());const idle=async()=>{await tick();await tick();};await app.ready;await idle();
 return {html:()=>root.innerHTML,calls,go:async n=>{host.location.hash="#radar?record="+n;host.fire("hashchange");await idle();}};
}
test("control: one local ledger read on the initial page, no external fetches",async t=>{
 const h=await mount(t);assert.deepEqual(h.calls,["snapshot","records:1"]);assert.match(h.html(),/技术雷达/);
});
test("each declared decision has a safe in-place disclosure, distinct from external publishing or Issue creation",async t=>{
 const db=make(),{html,calls}=await mount(t,{database:db}),rows=parts(html());
 assert.equal(rows.length,7);
 for(const r of rows){
   assert.doesNotMatch(r,secret);assert.doesNotMatch(r,/<a\b|<form\b|<button\b|已自动创建/);
   assert.match(plain(r),/决策/);assert.match(plain(r),/来源|网络来源/);
   assert.match(plain(r),/理由|依据/);assert.match(plain(r),/已留存|未公开/);assert.match(plain(r),/a1b2c3d/);
 }
 const all=plain(rows.join(" "));
 for(const v of [/候选|待评估/,/采用|采纳/,/优化/,/已实现|已实施/,/进行中|推进中/,/拒绝|不采用|不采纳/,/不足/])assert.match(all,v);
 assert.doesNotMatch(html(),secret);for(const x of db.workbenchRecords)assert.ok(!html().includes(x.key));
 assert.deepEqual(calls,["snapshot","records:1"]);
});
test("only strict public versions and truncated full SHAs appear; unstructured release names stay private",async t=>{
 const h=await mount(t,{database:make(3)}),rows=parts(h.html());
 assert.equal(rows.length,3);
 const all=plain(rows.join(" "));
 assert.match(all,/v?1\.2\.3/);assert.match(all,/0123456/);assert.ok(!all.includes(commit));
 assert.ok(!all.includes(baseline));assert.doesNotMatch(all,/FIXTURE-BRANCH/);assert.match(all,/未公开|不公开/);
});
test("ledger timestamp is marked as recording time, not the missing upstream publication date",async t=>{
 const h=await mount(t,{database:make(2)}),rows=parts(h.html());
 assert.equal(rows.length,2);
 for(const r of rows){
  assert.match(plain(r),/记录时间|登记时间|记录时刻/);assert.match(plain(r),/来源[^。；]{0,15}(?:发布日期|发布时间)[^。；]{0,12}(?:未提供|未记录|未知)/);
  assert.match(plain(r),/11:11:0[01]|03:11:0[01]/);
 }
 assert.match(plain(rows.join(" ")),/未关联|未提供/);assert.match(plain(rows.join(" ")),/202/);
});
test("a wrong-project or mixed-kind row cannot be treated as a current valid radar decision",async t=>{
 for(const mutate of [r=>({...r,project:JSON.stringify(["elsewhere",project.repo])}),r=>({...r,kind:"knowledge"})]){
   const h=await mount(t,{database:make(2),adjust:r=>json({...r,items:[r.items[0],mutate(r.items[1])]})});
   assert.equal(parts(h.html()).length,0);assert.match(plain(h.html()),invalid);assert.doesNotMatch(h.html(),secret);
 }
});
test("a duplicate key or an incomplete current page is unknown rather than a genuine empty ledger",async t=>{
 for(const mutate of [r=>({...r,items:[]}),r=>({...r,history:true}),r=>({...r,items:[r.items[0],r.items[0]]})]){
   const h=await mount(t,{database:make(2),adjust:r=>json(mutate(r))});
   assert.equal(parts(h.html()).length,0);assert.match(plain(h.html()),invalid);
   assert.doesNotMatch(h.html(),/没有雷达记录|本次未返回记录/);
 }
 const h=await mount(t,{database:make(0)});assert.equal(parts(h.html()).length,0);assert.match(plain(h.html()),/暂无|没有|未返回/);
});
test("valid returned last page remains actionable, and the shown rows never come from an earlier late response",async t=>{
 const db=make(21),gate=deferred();let old;
 const h=await mount(t,{database:db,adjust:(r,p)=>{if(p===1&&!old){old=r;return gate.promise;}return json(r);}});
 t.after(()=>gate.resolve(json(old)));await h.go(9);
 const result=parts(h.html());assert.equal(result.length,1);
 assert.match(h.html(),/href="#radar(?:\?record=1)?"/);assert.doesNotMatch(h.html(),/href="#radar\?record=(?:8|10)"/);
 gate.resolve(json(old));await tick();await tick();assert.deepEqual(parts(h.html()),result);
 assert.deepEqual(h.calls,["snapshot","records:1","records:9"]);
});
