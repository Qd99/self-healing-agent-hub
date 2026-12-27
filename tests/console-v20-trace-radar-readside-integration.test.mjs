import assert from "node:assert/strict";
import test from "node:test";
import { createWorkspaceLoader, workspaceRequests } from "../apps/console/public/v20/app/workspace-resources.js";
import { renderTrace } from "../apps/console/public/v20/domains/observability/index.js";
import { renderRadar } from "../apps/console/public/v20/domains/analysis/index.js";

const filter = (name) => ({ page: "trace", record: "workflow:" + name });
const radar = (n) => ({ page: "radar", record: String(n) });
const graph = () => ({nodes:[],parents:[],links:[],missing:[],order:[],cycle:false,completeness:"partial"});
const trace = () => ({items:[],cursor:0,latest:0,visibleLatest:0,hasMore:false,graph:graph(),graphTruncated:false,completeness:"partial",durable:true});
const records = () => ({
  items:[{kind:"radar",key:"paper-key-21",version:2,actor:"paper-editor",at:"2026-02-22T02:00:00.000Z"}],
  page:2,pageCount:2,pageSize:20,total:21,history:false,
});
const blank = /本图未记录\s*Span|节点\s*[：:]?\s*0/;
const prev = /href="#radar(?:\?record=1)?"[^>]*>上一页<\/a>/;
const pager = /href="#radar(?:\?record=\d+)?"/;
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve=done; }); return {promise,resolve}; };
function spec(route) {
  const chosen = workspaceRequests(route,{}).filter((x) => x.key === route.page);
  assert.equal(chosen.length,1); return chosen;
}
function setup(t) {
  const fetch = t.mock.method(globalThis,"fetch",()=>assert.fail("unexpected global fetch"));
  const calls = [];
  let current;
  const loader = createWorkspaceLoader({ api:{ readExisting(action,{query}) {
    const request=current; calls.push([action,structuredClone(query)]);
    request.started.resolve(); return request.reply.promise;
  } }, onChange:()=>current.done.resolve() });
  t.after(()=>{ loader.dispose(); assert.equal(fetch.mock.callCount(),0); });
  return { loader, calls, async begin(route) {
    current = {started:deferred(), reply:deferred(), done:deferred()};
    loader.change(route.page+":"+route.record,spec(route));
    await current.started.promise; return current;
  } };
}
async function settle(h, route, value) {
  const request=await h.begin(route);
  request.reply.resolve(value); await request.done.promise;
  return h.loader.state()[route.page];
}
const showTrace = (resource,name) => renderTrace({trace:resource},{record:filter(name).record});
const showRadar = (resource,n) => renderRadar({radar:resource},n);

test("the integration uses only the two existing read specifications, not a new endpoint", () => {
  assert.deepEqual(spec(filter("paper-A")),[{key:"trace",action:"traceRead",query:{workflow:"paper-A"}}]);
  assert.deepEqual(spec(radar(8)),[{key:"radar",action:"recordsRead",query:{kind:"radar",page:8}}]);
});

test("Trace A, Radar 2, Trace B and clamped Radar 8 each carry only their own actual query", async (t) => {
  const h=setup(t), ta=trace(), rb=records(), tb=trace(), before=structuredClone([ta,rb,tb]);
  const a=await settle(h,filter("paper-A"),ta);
  const r2=await settle(h,radar(2),rb);
  const pending=await h.begin(filter("paper-B"));
  assert.equal(h.loader.state().trace.state,"loading"); assert.equal(h.loader.state().radar,undefined);
  assert.doesNotMatch(showTrace(a,"paper-B"),blank);
  assert.doesNotMatch(showRadar(r2,8),pager);
  pending.reply.resolve(tb); await pending.done.promise; const b=h.loader.state().trace;
  const r8=await settle(h,radar(8),rb);
  assert.deepEqual(h.calls,[
    ["traceRead",{workflow:"paper-A"}],["recordsRead",{kind:"radar",page:2}],
    ["traceRead",{workflow:"paper-B"}],["recordsRead",{kind:"radar",page:8}],
  ]);
  assert.deepEqual([ta,rb,tb],before);
  assert.deepEqual([a.queryWorkflow,r2.requestedRecordPage,b.queryWorkflow,r8.requestedRecordPage],["paper-A",2,"paper-B",8]);
  for (const item of [a,b]) assert.ok(!Object.hasOwn(item,"requestedRecordPage"));
  for (const item of [r2,r8]) assert.ok(!Object.hasOwn(item,"queryWorkflow"));
  assert.match(showTrace(a,"paper-A"),blank); assert.match(showTrace(b,"paper-B"),blank);
  assert.doesNotMatch(showTrace({state:"ready",value:tb},"paper-B"),blank);
  assert.match(showRadar(r2,2),prev); assert.match(showRadar(r8,8),prev);
  assert.doesNotMatch(showRadar({state:"ready",value:rb},2),pager);
});

test("a late prior Trace reply does not replace the Radar page that settled after the switch", async (t) => {
  const h=setup(t), held=await h.begin(filter("paper-old"));
  const page=await settle(h,radar(8),records());
  held.reply.resolve(trace());
  await new Promise((done)=>setImmediate(done));
  assert.equal(h.loader.state().radar,page); assert.equal(h.loader.state().trace,undefined);
  assert.deepEqual(h.calls,[["traceRead",{workflow:"paper-old"}],["recordsRead",{kind:"radar",page:8}]]);
  assert.match(showRadar(page,8),prev);
});

test("the integrated Trace view distinguishes explicit unresolved references from contradictory resolved endpoints", () => {
  const name="paper-B", traceId="a".repeat(32), s1="1".repeat(16), missing="2".repeat(16);
  const node={source:"otlp",workflow:name,task:name,traceId,spanId:s1,parentSpanId:missing,links:[],partial:true,cursor:1,stage:"paper-span"};
  const edge={from:traceId+":"+missing,to:traceId+":"+s1,kind:"parent"};
  const value={...trace(),items:[node],cursor:1,latest:1,visibleLatest:1,graph:{...graph(),nodes:[node],order:[edge.to],missing:[edge]}};
  const bound={state:"ready",value,queryWorkflow:name};
  assert.match(showTrace(bound,name),/未解析引用[：:]\s*1/);
  const contradictory={...value,graph:{...value.graph,parents:[edge],missing:[]}};
  const html=showTrace({...bound,value:contradictory},name);
  assert.match(html,/关系数据不完整|无法统计/); assert.doesNotMatch(html,/已解析父关系[：:]\s*1/);
});
