import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as settled } from "node:timers/promises";
import { mountConsole } from "../apps/console/public/v20/app/main.js";
import { governanceHref } from "../apps/console/public/v20/app/routes.js";
import { createV20Client } from "../apps/console/public/v20/api/client.js";
import { snapshot, json, memoryStorage } from "../apps/console/test/helpers/snapshot.mjs";
import { buildSourceLedger } from "../apps/healing-hub/src/testing-governance-sources.mjs";
import { deriveDraft } from "../apps/healing-hub/src/testing-governance-model.mjs";
import { appendTestingGovernanceDraft } from "../apps/healing-hub/src/workbench-records.mjs";
import { createWorkbenchService } from "../apps/healing-hub/src/workbench-service.mjs";

const endpoint="/api/healing/workbench/testing-governance",project={id:"qa-desk",repo:"example/desk",defaultBranch:"main"};
const ref="example/desk#45";
function fixture(){
  const r={projectId:project.id,repo:project.repo,requirementRef:ref,revision:1,title:"表单选择",contractHash:"a".repeat(64),
    baselineSha:"b".repeat(40),treeSha:"c".repeat(40),asOf:"2026-12-27",ruleVersion:"1",allowedPaths:["docs/"],
    budget:{perFileBytes:512,totalReadBytes:1024,contextBytes:128}};
  const state={tasks:[],workbenchRecords:[]};
  const ledger=buildSourceLedger(r,[],[]), draft=deriveDraft(r,["copy"],{records:[],budgetBytes:6000});
  const id=appendTestingGovernanceDraft(state,project,{ledger,draft,knowledgeBudgetBytes:6000},0,"manual",
    "2026-12-27T01:00:00.000Z").value.record.key;
  const service=createWorkbenchService({store:{read:async()=>structuredClone(state)},loadConfig:async()=>({project})});
  return {id,read:q=>service.testingGovernanceRead(q)};
}
const sorted=xs=>[...xs].sort((a,b)=>Number(!!a.batchId)-Number(!!b.batchId));
const events=()=>({addEventListener(){},removeEventListener(){}});
async function mount(t,hash,reply){
  const requests=[],success=[];
  const root={...events(),innerHTML:"",ownerDocument:{activeElement:null,documentElement:{dataset:{}},getElementById:()=>null},
    contains:()=>false,querySelector:()=>null,querySelectorAll:()=>[]};
  const dialog={...events(),innerHTML:"",open:false,showModal(){this.open=true;},close(){this.open=false;}};
  const host={...events(),location:{hash},localStorage:memoryStorage(),matchMedia:()=>({matches:false})};
  const api=createV20Client({fetch:async (path,init)=>{
    const u=new URL(path,"http://fixture.invalid");assert.equal(init.method,"GET");
    if(u.pathname==="/api/healing/snapshot")return json(snapshot({project,capabilities:{testingGovernanceRead:true}}));
    assert.equal(u.pathname,endpoint);
    requests.push(Object.fromEntries(u.searchParams));
    const {status,value}=await reply(u.searchParams);if(status===200)success.push(value);
    return json(value,status);
  }});
  const app=mountConsole({root,detailDialog:dialog,host,api,storage:memoryStorage()});t.after(()=>app.dispose());
  await app.ready;await settled();await settled();
  return {requests,success,text:root.innerHTML.replace(/<[^>]*>/g," ").replace(/\s+/g," ")};
}
test("normal current-project list and exact detail carry the configured project and show its accepted ref",async t=>{
  const f=fixture(),read=async q=>({status:200,value:await f.read(q)});
  const list=await mount(t,governanceHref(1),read),detail=await mount(t,governanceHref(1,f.id,1),read);
  assert.deepEqual(list.requests,[{page:"1",pageSize:"20"}]);
  assert.deepEqual(sorted(detail.requests),[{page:"1",pageSize:"20"},{batchId:f.id,revision:"1"}]);
  for(const v of [list,detail]){
    for(const q of v.requests){assert.equal(q.projectId,undefined);assert.equal(q.repo,undefined);}
    assert.ok(v.text.includes(ref),"same-project record should remain visible");
  }
  for (const v of [...list.success,...detail.success]) assert.deepEqual([v.projectId,v.repo],[project.id,project.repo]);
  assert.equal(list.success.length,1);assert.equal(detail.success.length,2);
});

test("missing saved revision is shown only when the normal detail service reports GOVERNANCE_NOT_FOUND",async t=>{
  const f=fixture();
  const h=await mount(t,governanceHref(1,f.id,2),async q=>{
    try {return {status:200,value:await f.read(q)};}catch(e){
      assert.equal(e.status,404);assert.equal(e.code,"GOVERNANCE_NOT_FOUND");
      return {status:e.status,value:{error:{code:e.code,message:e.message}}};
    }
  });
  assert.deepEqual(sorted(h.requests),[{page:"1",pageSize:"20"},{batchId:f.id,revision:"2"}]);
  assert.match(h.text,/没有该(?:批次)?修订|未找到.*(?:修订|版本)|没有.*版本.*记录/);
});

test("after the feature is switched off an ordinary NOT_FOUND does not assert a missing saved revision",async t=>{
  const f=fixture();
  const h=await mount(t,governanceHref(1,f.id,1),async()=>({status:404,value:{error:{code:"NOT_FOUND",message:"API route not found."}}}));
  assert.deepEqual(sorted(h.requests),[{page:"1",pageSize:"20"},{batchId:f.id,revision:"1"}]);
  assert.doesNotMatch(h.text,/没有该(?:批次)?修订|未找到.*(?:修订|版本)|没有.*版本.*记录/);
  assert.match(h.text,/未启用|未接入|入口.*不可用|无法(?:核实|读取)|尚未核验|暂不可用|读取失败/);
});
