import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { renderShell } from "../apps/console/public/views.js";
import { mountConsole } from "../apps/console/public/v20/app/main.js";
import { createV20Client } from "../apps/console/public/v20/api/client.js";
import { snapshot, memoryStorage, json } from "../apps/console/test/helpers/snapshot.mjs";
import { publicTask } from "../apps/healing-hub/src/console-domain.mjs";
import { projectOf } from "../apps/healing-hub/src/workbench-records.mjs";

const project={id:"maple",repo:"fixture/maple",defaultBranch:"main"};
const hubAt="2026-01-05T01:11:22.000Z",connectorAt="2026-01-05T02:33:44.000Z";
const hubTime=/09:11:22|01:11:22/, connectorTime=/10:33:44|02:33:44/;
const absent=/未知|未提供|未取得|未采集|未读取|尚未读取|没有读|不可核|未核|无法核|未确认|不可用/;
const unavailable=/未配置|尚未配置|未启用/;
const privacy=/FIXTURE-DETAIL-PRIVATE|fixture\/maple|fixture\/other|fixture\/cross/;
const count=n=>new RegExp("(?:^|[^0-9])"+n+"\\s*项|任务[^。·]{0,16}[:： ]"+n+"(?:[^0-9]|$)");
function task(id,source=project.repo,scope=projectOf(project)){
  return publicTask({projectScope:scope,task:{id,type:"lint-error",payload:{repo:source,files:[],errorDetails:{message:""},context:{retryCount:0}},metadata:{createdAt:hubAt}},title:"FIXTURE-DETAIL-PRIVATE",status:{status:"pending"},trace:[],diff:[]});
}
function snap(tasks=[],overrides={}) {return snapshot({project,tasks,generatedAt:hubAt,...overrides});}
function auto(at=connectorAt){return {source:"autoloop",observedAt:at,seq:11,totals:{done:2,attention:0},runs:[],cards:[],agents:[],lines:[],channels:[]};}
function classic(s,overrides={}){
 return ["classic","v20"].map(presentation=>renderShell({mode:"live",view:"overview",presentation,authRequired:false,days:7,overviewTab:"focus",snapshot:s,...overrides}));
}
const plain=x=>x.replace(/<[^>]*>/g," ").replace(/\s+/g," ").trim();
function rows(html){
 const block=html.match(/<section\b[^>]*\bdata-overview-sources\b[^>]*>([\s\S]*?)<\/section>/i);
 assert.ok(block,"overview exposes a single source-aware data summary");
 assert.doesNotMatch(block[1],privacy);
 assert.doesNotMatch(block[1],/<(?:form|button|input)\b|全部在线|综合在线|整体健康/);
 const row=id=>{
   const m=block[1].match(new RegExp('<([a-z][a-z0-9]*)\\b[^>]*data-overview-source="'+id+'"[^>]*>([\\s\\S]*?)<\\/\\1>','i'));
   assert.ok(m,id+" source is independently identifiable"); return plain(m[2]);
 };
 return {hub:row("hub"),auto:row("autoloop")};
}
function events(){return {addEventListener(){},removeEventListener(){}};}
async function native(t,reply,overrides={}){
 const requests=[];
 const api=createV20Client({fetch:async(path,init)=>{
   assert.equal(init.method,"GET");
   const name=String(path).split("?")[0].split("/").at(-1);
   requests.push(name);
   if(name==="snapshot")return json(snap([],overrides));
   if(name==="autoloop")return reply();
   throw Error("unexpected read");
 }});
 const storage=memoryStorage(), root={...events(),innerHTML:"",ownerDocument:{activeElement:null,documentElement:{dataset:{}},getElementById:()=>null},querySelector:()=>null,querySelectorAll:()=>[],contains:()=>false};
 const dialog={...events(),innerHTML:"",showModal(){},close(){}};
 const app=mountConsole({root,detailDialog:dialog,host:{...events(),location:{hash:"#overview"},localStorage:storage,matchMedia:()=>({matches:false})},storage,api});
 t.after(()=>app.dispose()); await app.ready;await tick();await tick();
 return {html:root.innerHTML,requests};
}
test("control: native overview retains its preexisting read-only plan",async t=>{
 const h=await native(t,()=>json(auto()));assert.deepEqual(h.requests,["snapshot","autoloop"]);assert.match(h.html,/执行态势/);
});
test("classic and compatible shells identify the Hub's true zero and unread separate source",()=>{
 for(const html of classic(snap())){
   const r=rows(html);assert.match(r.hub,count(0));assert.match(r.hub,hubTime);
   assert.match(r.auto,absent);assert.doesNotMatch(r.auto,hubTime);
 }
});
test("a scoped task from another business source counts; same-repo unbound and foreign scopes do not",()=>{
 const tasks=[task("m1"),task("m2","fixture/cross"),task("m3",project.repo,null),task("m4",project.repo,projectOf({...project,id:"another"}))];
 for(const html of classic(snap(tasks))){const r=rows(html);assert.match(r.hub,count(2));assert.doesNotMatch(r.hub,count(4));assert.match(r.auto,absent);}
});
test("duplicate bound task IDs are not converted to independent project records",()=>{
 for(const html of classic(snap([task("m1"),task("ambiguous"),task("ambiguous")])))assert.match(rows(html).hub,count(1));
});
test("stale or demo shells cannot mark cached data as fresh current project evidence",()=>{
 for(const flags of [{error:"Fixture stale"},{mode:"demo"}]){
   for(const html of classic(snap([task("m1")]),flags)){
     if(!html.includes("data-overview-sources"))continue;
     const r=rows(html);assert.doesNotMatch(r.hub,count(1));assert.match(r.hub,absent);
   }
 }
});
test("native source clocks remain independent and do not invent a shared live state",async t=>{
 const h=await native(t,()=>json(auto())),r=rows(h.html);
 assert.deepEqual(h.requests,["snapshot","autoloop"]);
 assert.match(r.hub,hubTime);assert.match(r.hub,count(0));assert.match(r.auto,connectorTime);
 assert.doesNotMatch(r.hub,connectorTime);assert.doesNotMatch(r.auto,hubTime);
});
test("an unconfigured connector is not a successful zero or a failed Hub read",async t=>{
 const h=await native(t,()=>json({error:{code:"WORKBENCH_UNCONFIGURED",message:"fixture"}},422)),r=rows(h.html);
 assert.match(r.hub,count(0));assert.match(r.hub,hubTime);
 assert.match(r.auto,unavailable);assert.doesNotMatch(r.auto,hubTime);
});
test("invalid and epoch-fallback connector times are not read as genuine observation times",async t=>{
 for(const at of ["not-a-date","1970-01-01T00:00:00.000Z"]){
  const r=rows((await native(t,()=>json(auto(at)))).html);
  assert.match(r.auto,absent);assert.doesNotMatch(r.auto,/1970|08:00:00|00:00:00/);assert.match(r.hub,hubTime);
 }
});
test("absent or rejected connector response does not borrow the Hub timestamp",async t=>{
 for(const response of [()=>json({code:"READ_FAILED",message:"FIXTURE-DETAIL-PRIVATE"},503),()=>json({...auto(),source:"other"})]){
  const h=await native(t,response),r=rows(h.html);
  assert.match(r.auto,/读取失败|无效|不可用|未取得|未核|未提供|无法/);
  assert.doesNotMatch(r.auto,hubTime);assert.deepEqual(h.requests,["snapshot","autoloop"]);
 }
});

test("a non-contract error payload cannot declare that the connector is unconfigured",async t=>{
 const h=await native(t,()=>json({code:"WORKBENCH_UNCONFIGURED",message:"fixture"},503)),r=rows(h.html);
 assert.match(r.auto,/读取失败|不可用/); assert.doesNotMatch(r.auto,unavailable); assert.match(r.hub,count(0));
 assert.deepEqual(h.requests,["snapshot","autoloop"]);
});
