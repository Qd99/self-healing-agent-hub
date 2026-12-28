import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as settled } from "node:timers/promises";
import { json, deferred, snapshot, memoryStorage } from "../apps/console/test/helpers/snapshot.mjs";
import { mountConsole } from "../apps/console/public/v20/app/main.js";
import { createV20Client } from "../apps/console/public/v20/api/client.js";
import { workspaceRequests } from "../apps/console/public/v20/app/workspace-resources.js";
import { parseRoute } from "../apps/console/public/v20/app/routes.js";
import { formatTime } from "../apps/console/public/v20/shared/view.js";

const current = "#monitor", history = "#monitor?record=history";
const path = "/api/healing/advanced/alerts", snapPath="/api/healing/snapshot";
const livePaths = ["/api/healing/workbench/alerts","/api/healing/workbench/metrics"];
const base = snapshot({project:{id:"silk",repo:"fixture/silk",defaultBranch:"main"},monitoring:{namespaces:["blue"]}});
const project=JSON.stringify([base.project.id,base.project.repo]);
const at="2026-11-02T08:14:37.000Z";
const row = (fields={}) => ({project,key:"hub-queue",state:"resolved",at,...fields});
const page = (items=[],fields={})=>({page:1,pageSize:20,pageCount:Math.max(1,Math.ceil(items.length/20)),total:items.length,items,...fields});
const bodyText=h=>h.slice(h.indexOf("<main ")).replace(/<[^>]+>/g," ").replace(/\s+/g," ").trim();
function events() { const f=new Map(); return {addEventListener(k,v){f.set(k,v);},removeEventListener(k){f.delete(k);},fire(k){return f.get(k)?.({target:{},preventDefault(){}});}}; }
function fixtureClient(s,historyReply,calls) {
  return createV20Client({fetch:async(url,init)=>{
    const u=new URL(url,"http://fixture.invalid"), p=u.pathname;
    calls.push({method:init.method,p,q:Object.fromEntries(u.searchParams)});
    assert.equal(init.method,"GET");
    if(p===snapPath)return json(s);
    if(p===path)return historyReply();
    if(p===livePaths[0])return json({items:[],namespace:"blue",total:0,truncated:false});
    if(p===livePaths[1])return json({metric:"cpu",namespace:"blue",unit:"cores",points:[]});
    throw Error("unexpected fixture GET "+p);
  }});
}
async function mount(t,hash,reply) {
  const calls=[],api=fixtureClient(base,reply,calls);
  const root={...events(),innerHTML:"",ownerDocument:{activeElement:null,documentElement:{dataset:{}},getElementById:()=>null},querySelector:()=>null,querySelectorAll:()=>[],contains:()=>false};
  const host={...events(),location:{hash},matchMedia:()=>({matches:false}),localStorage:memoryStorage()};
  const app=mountConsole({root,host,api,detailDialog:{...events(),open:false},storage:memoryStorage()});
  t.after(()=>app.dispose()); const idle=async()=>{await settled();await settled();};await app.ready;await idle();
  return {calls,idle,html:()=>root.innerHTML,text:()=>bodyText(root.innerHTML),async go(hash){host.location.hash=hash;host.fire("hashchange");await idle();}};
}
const paths=c=>c.map(x=>x.p).sort();
const failure=(code,status)=>json({error:{code,message:"private fixture error must not escape"}},status);
test("default monitor retains the two current namespaced reads, and never requests the project ledger",()=>{
  const r=workspaceRequests(parseRoute(current),base);
  assert.deepEqual(r.map(x=>x.action),["metricsRead","alertsRead"]);
  assert.equal(r[1].query.namespace,"blue");
});
test("history is explicit and plans one manager read of local page one, not a current external query",()=>{
  const r=workspaceRequests(parseRoute(history),base);
  assert.deepEqual(r,[{key:"alertHistory",action:"alertHistoryRead",query:{page:1}}]);
});
test("current empty alert and a resolved historical row are distinct on the real native route",async t=>{
  const h=await mount(t,current,()=>json(page([row()])));
  assert.deepEqual(paths(h.calls),[snapPath,...livePaths].sort());
  assert.match(h.text(),/当前范围没有活动告警/);
  assert.ok(h.html().includes('href="#monitor?record=history"'));
  assert.doesNotMatch(h.text(),new RegExp(formatTime(at)));
  await h.go(history);
  assert.equal(h.calls.filter(x=>x.p===path).length,1);
  assert.deepEqual(h.calls.find(x=>x.p===path).q,{page:"1"});
  assert.match(h.text(),/历史/);assert.match(h.text(),/项目/);
  assert.match(h.text(),/解除|恢复/);assert.ok(h.text().includes(formatTime(at)) || h.text().includes(at));
  assert.doesNotMatch(h.text(),/当前范围没有活动告警/);
});
test("direct history link issues no connector or mutation requests and labels the returned empty page truthfully",async t=>{
  const h=await mount(t,history,()=>json(page()));
  assert.deepEqual(h.calls,[{method:"GET",p:snapPath,q:{}},{method:"GET",p:path,q:{page:"1"}}]);
  assert.match(h.text(),/本次.*(?:没有|无|未返回).*历史|此页没有.*历史/);
  assert.doesNotMatch(h.text(),/当前范围没有活动告警|从未发生/);
});
test("a mixed or wrong scope is never partially displayed as trusted history",async t=>{
  for(const rows of [[row({project:JSON.stringify(["other",base.project.repo])})],[row(),row({project:JSON.stringify([base.project.id,"fixture/other"])})]]){
    const h=await mount(t,history,()=>json(page(rows)));
    assert.match(h.text(),/无法核实|核对|未核验|读取失败|不匹配|不能核实/);
    assert.ok(!h.text().includes(formatTime(at)));
    assert.doesNotMatch(h.text(),/fixture\/other/);
  }
});
test("malformed state, timestamp or pagination cannot become a legitimate empty record set",async t=>{
  for(const raw of [page([row({state:"other-state"})]),page([row({at:"not-a-time"})]),page([row()],{total:0}),page([row()],{pageSize:99})]){
    const h=await mount(t,history,()=>json(raw));
    assert.match(h.text(),/读取失败|格式|无法核实|未核验/);
    assert.ok(!h.text().includes(formatTime(at)));assert.doesNotMatch(h.text(),/other-state|not-a-time/);
  }
});
test("raw scope and undeclared fields do not survive the client projection",async()=>{
  const calls=[],api=fixtureClient(base,()=>json(page([row({message:"fixture-private-message",node:"fixture-private-node"})])),calls);
  await api.read();
  try {
    const visible=await api.readExisting("alertHistoryRead",{query:{page:1}});
    assert.deepEqual(Object.keys(visible.items[0]).sort(),["at","key","state"]);
    assert.ok(!JSON.stringify(visible).includes("fixture-private") && !JSON.stringify(visible).includes("fixture/silk"));
  } catch(err) {
    assert.ok(["INVALID_RESPONSE","ALERT_HISTORY_SCOPE_UNVERIFIED"].includes(err.code),"must reject invalid data, not hide missing support");
  }
  assert.deepEqual(paths(calls),[snapPath,path].sort());
});
test("unrecognized keys cannot leak or look like ordinary credible signals",async t=>{
  const h=await mount(t,history,()=>json(page([row({key:"fixture-private-sentinel"})])));
  assert.doesNotMatch(h.text(),/fixture-private-sentinel/);
  assert.match(h.text(),/读取失败|格式|无法核实|未识别|未知|未核验/);
});
test("disabled, forbidden and unavailable are different from empty history and each other",async t=>{
  const outputs=[];
  for(const [code,status,re] of [["ADVANCED_DISABLED",403,/未启用|未开启/],["FORBIDDEN",403,/无权|权限不足|没有权限/],["UPSTREAM_ERROR",503,/读取失败|不可用|无法读取/]]){
    const h=await mount(t,history,()=>failure(code,status));
    assert.match(h.text(),re);assert.doesNotMatch(h.text(),/private fixture|从未发生/);
    assert.equal(h.calls.filter(x=>x.p===path).length,1);
    outputs.push(h.text());
  }
  assert.equal(new Set(outputs).size,3);
});
test("late history reply cannot replace a current monitor page",async t=>{
  const d=deferred(),h=await mount(t,history,()=>d.promise);
  assert.match(h.text(),/正在读取|加载/);
  assert.equal(h.calls.filter(x=>x.p===path).length,1);
  await h.go(current);
  d.resolve(json(page([row()])));await h.idle();
  assert.match(h.text(),/当前范围没有活动告警/);
  assert.ok(!h.text().includes(formatTime(at)));
});

test("a denied history read stays on its opt-in panel with no rows, no repeated reads and no global session reset",async t=>{
  const h=await mount(t,history,()=>failure("AUTH_REQUIRED",401));
  assert.deepEqual(h.calls,[{method:"GET",p:snapPath,q:{}},{method:"GET",p:path,q:{page:"1"}}]);
  assert.match(h.text(),/Hub 项目告警历史|项目告警历史|历史告警/);
  assert.match(h.text(),/尚未认证|未获认证|需要认证|重新认证|核对会话|会话.{0,8}确认|登录状态/);
  assert.doesNotMatch(h.html(),/id="v20-login-form"/);
  assert.ok(!h.text().includes(formatTime(at)));
  assert.doesNotMatch(h.text(),/private fixture error/);
});
