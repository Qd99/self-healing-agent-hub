import assert from "node:assert/strict";
import test from "node:test";
import { renderTrace } from "../apps/console/public/v20/domains/trace/index.js";
import { renderMonitor } from "../apps/console/public/v20/domains/observability/index.js";
import { formatTime } from "../apps/console/public/v20/shared/view.js";

const ready = (value) => ({state:"ready",value});
const wf="paper-A", task="paper-sheet", received="2026-02-11T10:20:30.000Z", old="2026-02-11T09:00:00.000Z";
const otlp={source:"otlp",workflow:wf,task,cursor:10,stage:"index",traceId:"a".repeat(32),spanId:"b".repeat(16),
  parentSpanId:null,links:[],partial:true,status:2,receivedAt:received,at:old};
const worker={source:"worker",workflow:wf,task,cursor:11,stage:"write-report",state:"observed",observedAt:old,at:old};
const trace={...ready({items:[otlp,worker],cursor:11,latest:11,visibleLatest:11,hasMore:false,completeness:"partial",durable:true,
  graph:{nodes:[otlp],parents:[],links:[],missing:[],order:[otlp.traceId+":"+otlp.spanId],cycle:false,completeness:"partial"}}),queryWorkflow:wf};
const graphTitle=/已采集\s*Span\s*关系（部分）/g;
const plain=(html)=>html.replace(/<[^>]*>/g," ").replace(/\s+/g," ").trim();
const render=(record,job)=>renderTrace({trace,job:job === undefined ? {state:"missing"} : ready(job),jobs:ready({items:[]}),profiles:ready({enabled:false,profiles:[]})},{record});
function receivedRows(html) {
  return [...html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g)].map((m)=>
    [...m[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map((cell)=>plain(cell[1]))).filter((r)=>r[1]===task);
}
function run(mark,tree,exit,startedAt,finishedAt) {
  return {sha:mark.repeat(40),tree:tree.repeat(40),exitCode:exit,startedAt,finishedAt,clean:true,complete:true,
    suiteDigest:"a".repeat(64),environmentDigest:"b".repeat(64),harnessDigest:"c".repeat(64)};
}

test("the bound workflow keeps exactly one partial graph; a different workflow and a job selection get no graph claims", () => {
  const a=render("workflow:"+wf);assert.equal([...a.matchAll(graphTitle)].length,1);
  assert.match(a,/Span 节点：1/);
  for(const other of ["workflow:paper-B","job:paper-j"]) assert.doesNotMatch(render(other),/Span 节点：1|本图未记录 Span/);
});

test("within that same workflow graph, each event preserves both source-specific status and Hub receipt attribution", (t) => {
  const fetch=t.mock.method(globalThis,"fetch",()=>assert.fail("unexpected fetch"));
  const before=structuredClone(trace),html=render("workflow:"+wf);
  assert.match(html,graphTitle); assert.match(html,/Hub 接收时间/);
  assert.deepEqual(receivedRows(html),[
    ["10",task,"index","otlp","Span：错误（ERROR）",formatTime(received)],
    ["11",task,"write-report","worker","observed","未提供"],
  ]);
  assert.doesNotMatch(html,new RegExp(formatTime(old)));
  assert.equal(fetch.mock.callCount(),0);assert.deepEqual(trace,before);
});

test("the exact selected job has its own pair of runs, not a workflow graph, another job, or a fabricated candidate", () => {
  const baseline=run("a","b",1,"2026-02-12T01:00:00Z","2026-02-12T01:01:00Z");
  const candidate=run("c","d",0,"2026-02-12T02:00:00Z","2026-02-12T02:01:00Z");
  const job={id:"paper-j",kind:"red-green",state:"completed",profile:"paper",result:{baseline,candidate}};
  const html=render("job:paper-j",job), detail=html.match(/<details><summary>查看两次运行记录<\/summary>([\s\S]*?)<\/details>/);
  assert.ok(detail,"one collapsed pair for the selected job");assert.equal((html.match(/查看两次运行记录/g)||[]).length,1);
  const [base,changed]=detail[1].split("<h3>候选运行</h3>");assert.match(plain(base),/基线运行/);
  for(const [markup,own,other] of [[base,baseline,candidate],[changed,candidate,baseline]]) {
    const side=plain(markup);
    const cells=[...markup.matchAll(/<dt>([^<]+)<\/dt><dd>([^<]*)<\/dd>/g)];
    for(const [label,field] of [["提交 SHA","sha"],["树 SHA","tree"]]) {
      const actual=cells.filter((m)=>m[1]===label).map((m)=>m[2]);
      assert.deepEqual(actual,[own[field]],label);
      assert.notEqual(actual[0],other[field],label);
    }
    for(const value of [own.startedAt,own.finishedAt]) assert.ok(side.includes(value),value);
    assert.match(side,new RegExp("退出码\\s*"+own.exitCode+"(?!\\d)"));
  }
  assert.doesNotMatch(html,/已采集 Span 关系（部分）/);
  const partial=render("job:paper-j",{...job,result:{baseline}});
  const candidateSide=partial.match(/<h3>候选运行<\/h3>([\s\S]*?)<\/details>/);
  assert.ok(candidateSide);assert.match(plain(candidateSide[1]),/本次未提供/);assert.ok(!candidateSide[1].includes(baseline.sha));
  const mismatched=render("job:other-j",job);
  assert.doesNotMatch(mismatched,/查看两次运行记录|已采集 Span 关系（部分）/);assert.ok(!mismatched.includes(candidate.sha));
});

test("the same observation module retains the returned monitoring window rather than stretching actual samples to the endpoints", () => {
  const start=Date.parse("2026-03-01T10:00:00Z"),end=start+3600000;
  const value={metric:"cpu",range:"1h",namespace:"paper",source:"prometheus",unit:"cores",start,end,
    points:[[start+900000,2],[start+1800000,0]],partial:false};
  const html=renderMonitor({metrics:ready(value),alerts:ready({items:[],total:0,namespace:"paper"})},
    {metric:"cpu",range:"1h",namespace:"paper"},["paper"]);
  const axis=html.match(/<line x1="([^"]+)" y1="([^"]+)" x2="([^"]+)" y2="\2"[^>]*class="v-axis"/);assert.ok(axis);
  const lo=Number(axis[1]),width=Number(axis[3])-lo;
  const fractions=[...html.matchAll(/<circle\b[^>]*\bcx="([^"]+)"/g)].map((m)=>(Number(m[1])-lo)/width);
  assert.deepEqual(fractions,[0.25,0.5]);assert.match(html,/有效 2\/2/);
});
