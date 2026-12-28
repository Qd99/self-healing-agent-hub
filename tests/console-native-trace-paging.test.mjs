import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as settled } from "node:timers/promises";
import { mountConsole } from "../apps/console/public/v20/app/main.js";
import { createV20Client } from "../apps/console/public/v20/api/client.js";
import { deferred,json,memoryStorage,snapshot } from "../apps/console/test/helpers/snapshot.mjs";
const snap=snapshot({project:{id:"paper",repo:"paper/ui",defaultBranch:"main"}});
const scope=JSON.stringify(["paper","paper/ui"]), tracePath="/api/healing/advanced/trace";
const at="2026-05-17T02:33:44.000Z";
const row=(cursor,stage,extra={})=>({id:"event-"+cursor,project:scope,cursor,workflow:"wf-A",task:"wf-A",source:"worker",stage,state:"observed",at,receivedAt:at,...extra});
const graph={nodes:[],parents:[],links:[],missing:[],order:[],cycle:false,completeness:"partial"};
const first=()=>({items:Array.from({length:200},(_,n)=>row(n===0?1:n+3,n===0?"page-one-start":"phase-"+n)),cursor:202,visibleLatest:208,latest:208,hasMore:true,graph,graphTruncated:false,durable:true,completeness:"partial"});
const last=(patch={})=>({items:[row(205,"next-page-sample"),row(208,"final-page-sample")],cursor:208,visibleLatest:208,latest:230,hasMore:false,graph,graphTruncated:false,durable:true,completeness:"partial",...patch});
function hubEvents(){const map=new Map();return {addEventListener(k,f){map.set(k,f);},removeEventListener(k){map.delete(k);},fire(k,el={}){return map.get(k)?.({target:el,preventDefault(){}});}};}
async function mount(t,onTrace,hash="#trace?record=workflow%3Awf-A") {
  const calls=[],host={...hubEvents(),location:{hash},matchMedia:()=>({matches:false}),localStorage:memoryStorage()};
  const root={...hubEvents(),innerHTML:"",ownerDocument:{activeElement:null,documentElement:{dataset:{}},getElementById:()=>null},contains:()=>false,querySelector:()=>null,querySelectorAll:()=>[]};
  const api=createV20Client({fetch:async(raw,init)=>{
    const u=new URL(raw,"http://fixture.invalid"), p=u.pathname, q=Object.fromEntries(u.searchParams);
    calls.push({method:init.method,p,q});assert.equal(init.method,"GET");
    if(p==="/api/healing/snapshot")return json(snap);
    if(p===tracePath)return onTrace(q);
    if(p.endsWith("/advanced/profiles"))return json({enabled:true,profiles:[]});
    if(p.endsWith("/advanced/jobs"))return json({items:[]});
    if(p.endsWith("/workbench/autoloop"))return json({error:{code:"WORKBENCH_UNCONFIGURED",message:"fixture disabled"}},503);
    throw Error("unexpected read "+p);
  }});
  const app=mountConsole({root,host,api,storage:memoryStorage(),detailDialog:{...hubEvents(),open:false}});
  t.after(()=>app.dispose()); const idle=async()=>{await settled();await settled();};await app.ready;await idle();
  const click=async name=>{const btn={dataset:{action:name},disabled:false};root.fire("click",{closest:s=>s==="[data-action]"?btn:null});await idle();};
  return {calls,html:()=>root.innerHTML,idle,click,trace:()=>calls.filter(x=>x.p===tracePath),go:async hash=>{host.location.hash=hash;host.fire("hashchange");await idle();}};
}
function hasAction(h,name){
  return [...h.matchAll(/<button\b([^>]+)>/g)].some(([,attrs])=>attrs.includes('data-action="'+name+'"')&&!/\bdisabled\b/.test(attrs));
}
const next="trace-page-next",reset="trace-page-first";
test("control: first batch retains the normal query and renders an actual collected row, without prefetch",async t=>{
  const h=await mount(t,()=>json(first()));assert.match(h.html(),/page-one-start/);assert.deepEqual(h.trace().map(x=>x.q),[{workflow:"wf-A"}]);
});
test("continuation is an explicit control and binds one read to old upper bound, not the new latest value",async t=>{
  const h=await mount(t,q=>json(q.after?last():first()));
  assert.ok(hasAction(h.html(),next),"a continuation note is not a continuation button");
  const initial=h.calls.length;await h.click(next);
  assert.deepEqual(h.calls.slice(initial),[{method:"GET",p:tracePath,q:{workflow:"wf-A",after:"202",until:"208"}}]);
  assert.match(h.html(),/next-page-sample/);assert.match(h.html(),/final-page-sample/);
  assert.ok(!hasAction(h.html(),next));assert.ok(hasAction(h.html(),reset));
  await h.click(reset);assert.match(h.html(),/page-one-start/);assert.doesNotMatch(h.html(),/next-page-sample/);
  assert.equal(h.calls.length,initial+1);
});
test("sparse global cursors are legal and a repeated click cannot issue the same in-flight read twice",async t=>{
  const pending=deferred();
  const h=await mount(t,q=>q.after?pending.promise:json(first()));
  await h.click(next);await h.click(next);
  assert.deepEqual(h.trace().map(c=>c.q),[{workflow:"wf-A"},{workflow:"wf-A",after:"202",until:"208"}]);
  pending.resolve(json(last()));await h.idle();assert.match(h.html(),/final-page-sample/);
});
test("foreign scope or unrelated workflow is never published as a valid continuation",async t=>{
  for(const extra of [{project:JSON.stringify(["other","paper/ui"])},{workflow:"wf-B",task:"wf-B"}]){
    const h=await mount(t,q=>json(q.after?last({items:[row(208,"foreign-stage",extra)]}):first()));
    await h.click(next);assert.equal(h.trace().length,2);
    assert.doesNotMatch(h.html(),/foreign-stage/);assert.match(h.html(),/未核验|无法核实|不一致|读取失败|未确认|无法确认|未能|无效/);
  }
});
test("a malformed next page cannot introduce repeated, decreasing or beyond-snapshot cursors",async t=>{
  for(const [cursor,ids] of [[208,[205,205,208]],[208,[206,205,208]],[209,[209]],[208,[202,208]],[208,[206,207]]]){
    const h=await mount(t,q=>json(q.after?last({items:ids.map(i=>row(i,"bad-next-row")),cursor}):first()));
    await h.click(next);assert.equal(h.trace().length,2);
    assert.doesNotMatch(h.html(),/bad-next-row/);assert.match(h.html(),/未核验|无法核实|不一致|读取失败|未确认|无法确认|未能|无效/);
  }
});
test("an empty hasMore continuation is not progress or an automatic read loop",async t=>{
  const h=await mount(t,q=>json(q.after?last({items:[],cursor:202,hasMore:true}):first()));
  await h.click(next);assert.equal(h.trace().length,2);await h.idle();assert.equal(h.trace().length,2);
  assert.doesNotMatch(h.html(),/final-page-sample/);assert.match(h.html(),/未核验|无法核实|不一致|读取失败|未确认|无法确认|未能|无效/);
});
test("late page from previous requested workflow cannot replace current workflow rows",async t=>{
  const p=deferred();
  const h=await mount(t,q=>q.after?p.promise:q.workflow==="wf-A"?json(first()):
    json(last({items:[row(208,"workflow-B-only",{workflow:"wf-B",task:"wf-B"})]})));
  await h.click(next);assert.equal(h.trace().length,2);await h.go("#trace?record=workflow%3Awf-B");
  p.resolve(json(last()));await h.idle();assert.match(h.html(),/workflow-B-only/);assert.doesNotMatch(h.html(),/next-page-sample|page-one-start/);
});
test("no more flag on an honest empty first batch offers no next request",async t=>{
  const h=await mount(t,()=>json({items:[],cursor:0,visibleLatest:0,latest:0,hasMore:false,graph,graphTruncated:false,durable:true,completeness:"partial"}));
  assert.ok(!hasAction(h.html(),next));assert.match(h.html(),/没有已采集事件|没有.*事件/);assert.equal(h.trace().length,1);
});

test("a missing or invalid visible boundary never infers a next request from the newer latest counter",async t=>{
  for(const bound of ["absent",null,-1,"208",2**53]){
    const f=first();f.latest=999;
    if(bound==="absent") delete f.visibleLatest; else f.visibleLatest=bound;
    const h=await mount(t,()=>json(f));
    assert.match(h.html(),/page-one-start/,"keep already scoped rows without claiming a continuation boundary");
    assert.ok(!hasAction(h.html(),next),"do not infer the visible upper bound from latest");
    assert.match(h.html(),/无法核实|未核验|未确认|未提供|缺少|不可继续|不能继续|无法继续/);
    await h.click(next);assert.equal(h.trace().length,1);
  }
});
test("an explicit valid visible boundary wins even when newer data is reported",async t=>{
  const f=first();f.latest=999;
  const h=await mount(t,q=>json(q.after?last():f));
  assert.ok(hasAction(h.html(),next));await h.click(next);
  assert.deepEqual(h.trace().map(c=>c.q),[{workflow:"wf-A"},{workflow:"wf-A",after:"202",until:"208"}]);
  assert.match(h.html(),/final-page-sample/);
});

function oneSpan(cursor) {
  const traceId="a".repeat(32),spanId="b".repeat(16);
  return {...graph,nodes:[row(cursor,"old-span",{traceId,spanId,source:"otlp",status:0})],order:[traceId+":"+spanId]};
}
test("a later page cannot count a graph node from beyond its frozen visible boundary",async t=>{
  for(const cursor of [209,0,null]){
    const h=await mount(t,q=>json(q.after?last({graph:oneSpan(cursor)}):first()));
    await h.click(next);assert.equal(h.trace().length,2);
    assert.doesNotMatch(h.html(),/Span 节点：1/,"an unbound span is not a verified point-in-window");
  }
});
test("graph nodes from an earlier page in the same frozen interval remain countable",async t=>{
  const h=await mount(t,q=>json(q.after?last({graph:oneSpan(4)}):first()));
  await h.click(next);assert.match(h.html(),/final-page-sample/);
  assert.match(h.html(),/Span 节点：1/);
});
