import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { renderShell, pages } from "../apps/console/public/views.js";
import { initialWorkbench, workbenchScope } from "../apps/console/public/workbench-model.js";
import { createTaskController } from "../apps/console/public/task-controller.js";
import { createAdministrationController } from "../apps/console/public/administration-controller.js";
import { mountConsole } from "../apps/console/public/v20/app/main.js";
import { createV20Client } from "../apps/console/public/v20/api/client.js";
import { registry } from "../apps/console/public/v20/app/routes.js";
import { snapshot, memoryStorage, json, deferred } from "../apps/console/test/helpers/snapshot.mjs";

const routes = ["overview","tasks","requirements","trace","tests","delivery","jenkins","monitor","healing","workers","audit","knowledge","radar","settings"];
const aliases = {monitor:"metrics", workers:"engines", audit:"activity"};
const legacyBody = [/历史任务/, /任务记录/, /需求列表/, /运行记录/, /禅道用例/, /PR 与 CI/, /失败构建/, /Prometheus/, /修复任务/, /执行引擎|引擎与任务/, /操作记录/, /版本化记录/, /版本化记录/, /服务连接/];
const nativeBody = [/最近执行/, /任务/, /GitHub 需求/, /执行事件/, /独立 QA 作业/, /PR 与 CI/, /最近构建/, /Prometheus/, /修复任务/, /Hub 执行引擎/, /Hub 操作记录/, /评估记录/, /技术雷达记录/, /服务来源/];
const project = {id:"fixture-ui", repo:"fixture/atlas", defaultBranch:"main"};
const binding = {configured:true, jobName:"offline-matrix", sourceId:"fixture", sourceFingerprint:"a".repeat(64)};
const stamp = "2026-01-01T00:01:00.000Z";
const snap = () => snapshot({project, capabilities:{testingGovernanceRead:true},rules:[],safety:{},integrations:{jenkins:binding},configRevisions:{monitoring:1}});
const main = html => html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/)?.[1] ?? "";
function events(){
  const handlers = new Map();
  return {addEventListener(k,v){handlers.set(k,v);}, removeEventListener(k){handlers.delete(k);}, fire(k){handlers.get(k)?.({});}};
}
for(const presentation of ["legacy","v20"]){
  test("all fourteen sidebar destinations render their module in the "+presentation+" shell", () => {
    for(const [i,route] of routes.entries()){
      const view = aliases[route] ?? route;
      const state = {presentation,view,mode:"live",theme:"light",snapshot:snap(),days:7,overviewTab:"focus",traceTab:"waterfall",traceCollapsed:{},jenkinsQuery:"",jenkinsStatus:"all",jenkinsPage:1,jenkinsPageSize:10};
      state.workbench = {...initialWorkbench(view), scope:workbenchScope(state)};
      createTaskController({state,bulkDialog:events()});
      createAdministrationController({state}).reconcile();
      const html = renderShell(state), body=main(html);
      assert.ok(html.includes('data-nav="'+view+'"'), view);
      assert.match(body,legacyBody[i],view+":"+pages[view].title);
      assert.doesNotMatch(body,/test-only-csrf|尚未连接管理服务|\[object Object\]/);
    }
  });
}
function buildFeed(){
  return {projectId:project.id,jobName:binding.jobName,sourceFingerprint:binding.sourceFingerprint,state:"ready",observedAt:stamp,
    items:[{number:517,building:false,timestampMs:Date.parse(stamp)-10000,result:"SUCCESS",durationMs:20,stagesState:"ready",
      stages:[{id:"x",name:"QA-seam-staged",status:"SUCCESS",durationMs:4}]}]};
}
function traceFeed(){
  return {items:[{id:"seam",project:JSON.stringify([project.id,project.repo]),cursor:1,workflow:"flow-A",task:"flow-A",source:"worker",stage:"QA-old-trace",state:"observed",at:stamp,receivedAt:stamp}],
    cursor:1,visibleLatest:1,latest:1,hasMore:false,graph:{nodes:[],parents:[],links:[],missing:[],order:[],cycle:false,completeness:"partial"},graphTruncated:false,durable:true,completeness:"partial"};
}
test("one native session crosses every sidebar module without writes, stale repaint or a spurious login", async t=>{
  const root={...events(),innerHTML:"",ownerDocument:{activeElement:null,documentElement:{dataset:{}},getElementById:()=>null},contains:()=>false,querySelector:()=>null,querySelectorAll:()=>[]};
  const host={...events(),location:{hash:"#overview"},localStorage:memoryStorage(),matchMedia:()=>({matches:false}),history:{replaceState(a,b,url){host.location.hash=url;}}};
  const calls=[], overview=deferred(), trace=deferred(); let awaitingOverview=true,awaitingTrace=true;
  const api=createV20Client({fetch:async(path,init)=>{
    assert.equal(init.method,"GET");assert.ok(path.startsWith("/")&&!path.startsWith("//"));
    const url=new URL(path,"https://fixture.invalid"),tag=url.pathname.split("/").at(-1);
    calls.push([host.location.hash,url.pathname+url.search]);
    if(tag==="snapshot")return json(snap());
    if(tag==="jenkins-builds")return json(buildFeed());
    if(tag==="trace"&&awaitingTrace){awaitingTrace=false;return trace.promise;}
    if(tag==="autoloop"&&awaitingOverview){awaitingOverview=false;return overview.promise;}
    return json({error:{code:"NOT_CONFIGURED",message:"Synthetic fixture"}},422);
  }});
  const dialog={...events(),innerHTML:"",open:false,showModal(){},close(){}};
  const app=mountConsole({root,host,detailDialog:dialog,api,storage:host.localStorage});
  t.after(()=>app.dispose());await app.ready;const settle=async()=>{await tick();await tick();};
  for(const [i,page] of routes.entries()){
    host.location.hash="#"+page;if(page!=="overview")host.fire("hashchange");await settle();
    const body=main(root.innerHTML);
    assert.ok(body.includes("<h1>"+registry[page].title+"</h1>"),page);
    assert.match(body.replace(/<header\b[\s\S]*?<\/header>/,""),nativeBody[i],page);
    assert.doesNotMatch(body,/test-only-csrf|\[object Object\]|v20-login-form/);
    if(page==="jenkins"){
      assert.match(body,/QA-seam-staged/);assert.match(body,/517/);
      assert.deepEqual(calls.filter(([p])=>p==="#jenkins").map(([,url])=>url),["/api/healing/workbench/jenkins-builds"]);
    }
    if(page==="tasks"){
      assert.equal(awaitingOverview,false);
      overview.resolve(json({source:"autoloop",observedAt:stamp,seq:1,totals:{},runs:[],cards:[],agents:[],lines:[],channels:[]}));
      await settle();assert.equal(main(root.innerHTML),body);
    }
    if(page==="tests"){
      assert.equal(awaitingTrace,false);trace.resolve(json(traceFeed()));await settle();
      assert.equal(main(root.innerHTML),body);assert.doesNotMatch(main(root.innerHTML),/QA-old-trace/);
    }
  }
  assert.equal(calls.filter(([,url])=>url.endsWith("/snapshot")).length,1);
});
