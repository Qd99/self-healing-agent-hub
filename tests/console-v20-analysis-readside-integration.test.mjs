import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { renderKnowledge } from "../apps/console/public/v20/domains/knowledge/index.js";
import { renderRadar } from "../apps/console/public/v20/domains/radar/index.js";
import { renderTests } from "../apps/console/public/v20/domains/analysis/index.js";
import { evaluationSummary, reportSummary } from "../apps/console/public/workbench-model.js";

const ready = (value) => ({ state: "ready", value });
const listing = (items, history=false) => ready({ items, page:1, pageCount:1, pageSize:20, total:items.length, history });
const sha = (s) => createHash("sha256").update(s).digest("hex");
const at = "2026-02-12T01:02:03.000Z";
const ledger = (kind,key,version,payload) => ({ kind,key,version,payload,actor:"paper-editor",at,
  project:'["paper","fixture/paper"]', digest:sha(JSON.stringify(payload)) });
const attempt = (n,result) => ({ id:"paper-a", name:"paper format", attempt:n, result, durationMs:1, error:"" });
function report(key, results, mark) {
  return ledger("test-run",key,1,{runId:key,results,framework:"node:test",environment:"paper-"+mark,
    commitSha:sha(mark).slice(0,40),dirty:false,exitCode:0,startedAt:at,finishedAt:at});
}
const pair = (caseId,trial,baseline,candidate) => ({caseId,trial,baseline,candidate,baselineLatencyMs:null,candidateLatencyMs:null});
function evaluation(version, samples) {
  const payload={title:"纸张对照",note:"不应显示的纸样备注",samples};
  for(const name of ["datasetDigest","policyDigest","baselineConfig","candidateConfig"]) payload[name]=sha(name+"/"+version);
  return ledger("evaluation","paper-experiment",version,payload);
}
const plain=(s)=>s.replace(/<[^>]+>/g," ").replace(/\s+/g," ").trim();
function cellsFor(html,key,version) {
  const rows=[...html.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((m)=>
    [...m[1].matchAll(/<td>([\s\S]*?)<\/td>/g)].map((x)=>x[1])).filter((row)=>
      row.length===4 && (row[0]===key || row[0].startsWith(key+"<")) && plain(row[1])===String(version));
  assert.equal(rows.length,1,key+"@"+version);return rows[0];
}
const summaries=(cells)=>[...cells.join("").matchAll(/<summary\b[^>]*>([\s\S]*?)<\/summary>/g)].map((x)=>plain(x[1]));
const reports=[report("paper-run-mixed",[attempt(1,"fail"),attempt(2,"pass")],"one"), report("paper-run-none",[],"two")];
const evaluations=[evaluation(1,[pair("A",1,"pass","fail"),pair("A",2,"fail","pass"),pair("B",1,"pass","unknown"),pair("C",1,"pass","pass")]),
  evaluation(2,[pair("A",1,"skip","unknown")])];
const knowledge=ledger("knowledge","paper-note",1,{statement:"已记录纸样",status:"candidate"});
const denied={id:"paper-result",taskId:"paper-task",jobId:"paper-job",verdict:{verdict:"deny",reason:"本次纸样格式不一致"},at};

test("the two canonical legacy computations remain distinct for the same ordinary input records", () => {
  const r=reportSummary(reports[0].payload.results), e=evaluationSummary(evaluations[0].payload.samples);
  assert.deepEqual([r.total,r.distinct,r.flaky],[2,1,1]);assert.deepEqual([e.total,e.paired,e.unknown,e.improvements,e.regressions],[4,3,1,1,1]);
});

test("the Tests page binds historical evidence to its result cell and renders exactly one attempt summary in each report row", (t) => {
  const fetch=t.mock.method(globalThis,"fetch",()=>assert.fail("unexpected fetch"));
  const r={evidence:listing([denied]),reports:listing(reports),effects:listing([]),jobs:listing([]),cases:listing([])};
  const before=structuredClone(r),html=renderTests(r,1), evidence=html.match(/<tr><td>paper-result<\/td>([\s\S]*?)<\/tr>/);
  assert.ok(evidence);const result=[...evidence[1].matchAll(/<td>([\s\S]*?)<\/td>/g)].at(-1)[1];
  assert.match(plain(result),/历史记录：未通过/);assert.match(plain(result),/本次纸样格式不一致/);
  for(const [i,item] of reports.entries()) {
    const cells=cellsFor(html,item.key,item.version), row=plain(cells.join(" "));
    assert.deepEqual(cells.map((cell)=>summaries([cell])),[["尝试摘要"], [], [], []]);
    assert.deepEqual(summaries(cells),["尝试摘要"]); assert.ok(row.includes(item.payload.environment));
    assert.ok(!row.includes(reports[1-i].payload.environment));
    if(i===0) { assert.match(row,/总尝试：2/);assert.match(row,/疑似不稳定：1/); }
    else assert.match(row,/本条报告没有记录尝试/);
  }
  assert.doesNotMatch(html,/操作员导入的对照摘要/);
  assert.equal(fetch.mock.callCount(),0);assert.deepEqual(r,before);
});

test("a plain knowledge row and two imported versions keep their own A/B summaries, counts, and exact frozen fields", (t) => {
  const fetch=t.mock.method(globalThis,"fetch",()=>assert.fail("unexpected fetch"));
  const r={knowledge:listing([knowledge]),evaluation:listing(evaluations,true)}, before=structuredClone(r);
  const html=renderKnowledge(r);assert.deepEqual(summaries(cellsFor(html,knowledge.key,1)),[]);
  for(const [i,item] of evaluations.entries()) {
    const cells=cellsFor(html,item.key,item.version), row=plain(cells.join(" "));
    assert.deepEqual(cells.map((cell)=>summaries([cell])),[[], [], [], ["操作员导入的对照摘要"]]);
    assert.deepEqual(summaries(cells),["操作员导入的对照摘要"]);
    for(const key of ["datasetDigest","policyDigest","baselineConfig","candidateConfig"]) {
      assert.ok(row.includes(item.payload[key]));assert.ok(!row.includes(evaluations[1-i].payload[key]));
    }
    if(i===0) for(const text of ["试次总数：4","可比较：3","不可比较：1","改善：1","退化：1"]) assert.ok(row.includes(text),text);
    else {assert.match(row,/试次总数：1/);assert.match(row,/没有可比较试次/);}
  }
  assert.doesNotMatch(html,/尝试摘要|不应显示的纸样备注/);assert.deepEqual(r,before);assert.equal(fetch.mock.callCount(),0);
});

test("the I1/I2 Radar page keeps its bound previous-page link and never borrows a report or evaluation disclosure", () => {
  const value={items:[ledger("radar","paper-radar",1,{title:"纸样雷达"})],page:2,pageCount:2,pageSize:20,total:21,history:false};
  const bound=renderRadar({radar:{...ready(value), requestedRecordPage:2}},2);
  const unbound=renderRadar({radar:ready(value)},2);
  assert.match(bound,/href="#radar(?:\?record=1)?"[^>]*>上一页</);assert.doesNotMatch(unbound,/href="#radar/);
  for(const html of [bound,unbound]) {assert.deepEqual(summaries(cellsFor(html,"paper-radar",1)),[]);assert.doesNotMatch(html,/尝试摘要|操作员导入的对照摘要/);}
});
