import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createDemoSnapshot } from "../apps/console/public/data.js";
import {
  evalGate, evolutionTimeline, initialKr100State, issueUrl, knowledgeRows,
  lifecycleCounts, radarAge, radarCounts, radarRows, versionDiff,
} from "../apps/console/public/kr100-model.js";
import {
  renderKnowledge100, renderRadar100,
} from "../apps/console/public/kr100-views.js";

const NOW = Date.parse("2026-12-28T10:00:00Z");
const SHA = "a".repeat(40);
const knowledge = [
  { kind: "knowledge", key: "k1", version: 2, actor: "yang", at: "2026-12-27T10:00:00Z",
    payload: { title: "JWT 过期坑", statement: "正文", category: "pitfall",
      sourceRefs: ["https://example.com/a"], baselineSha: SHA,
      status: "approved", reviewNote: "证据充分" } },
  { kind: "knowledge", key: "k1", version: 1, actor: "agent-a", at: "2026-12-26T10:00:00Z",
    payload: { title: "JWT 过期坑", statement: "正文", category: "pitfall",
      sourceRefs: ["https://example.com/a"], baselineSha: SHA,
      status: "candidate", reviewNote: "" } },
  { kind: "knowledge", key: "k2", version: 1, actor: "agent-b", at: "2026-12-28T09:00:00Z",
    payload: { title: "候选知识", statement: "待审正文", category: "fact",
      sourceRefs: ["issue #89"], baselineSha: SHA, status: "candidate", reviewNote: "" } },
];
const radar = [
  { kind: "radar", key: "r1", version: 2, actor: "yang", at: "2026-12-20T10:00:00Z",
    payload: { title: "新框架", sourceUrl: "https://github.com/o/r", sourceVersion: "v1",
      baselineSha: SHA, summary: "摘要", decision: "adopt", reason: "值得",
      issueNumber: 100 } },
  { kind: "radar", key: "r1", version: 1, actor: "yang", at: "2026-10-01T10:00:00Z",
    payload: { title: "新框架", sourceUrl: "https://github.com/o/r", sourceVersion: "v1",
      baselineSha: SHA, summary: "摘要", decision: "candidate", reason: "先看看",
      issueNumber: null } },
  { kind: "radar", key: "r2", version: 1, actor: "yang", at: "2026-10-15T10:00:00Z",
    payload: { title: "老候选", sourceUrl: "https://github.com/o/x", sourceVersion: "v0",
      baselineSha: SHA, summary: "摘要", decision: "candidate", reason: "待定",
      issueNumber: null } },
];
const evaluations = [
  { kind: "evaluation", key: "e1", version: 1, actor: "yang", at: "2026-12-27T09:00:00Z",
    payload: { title: "晋升评估", samples: [
      { caseId: "c1", trial: 1, baseline: "fail", candidate: "pass" },
      { caseId: "c2", trial: 1, baseline: "pass", candidate: "pass" },
    ] } },
];

function state(view = "knowledge") {
  const snapshot = createDemoSnapshot(NOW);
  snapshot.project = { ...snapshot.project, repo: "Qd99/self-healing-agent-hub" };
  const s = { mode: "live", snapshot, view, kr100: initialKr100State(),
    pendingAction: "", authRequired: false, workbench: null };
  s.kr100.knowledge = knowledge;
  s.kr100.knowledgeTotal = knowledge.length;
  s.kr100.knowledgeState = "ready";
  s.kr100.evaluations = evaluations;
  s.kr100.radar = radar;
  s.kr100.radarTotal = radar.length;
  s.kr100.radarState = "ready";
  return s;
}

test("knowledge lifecycle, referenced stays uncollected, diff + timeline", () => {
  const counts = lifecycleCounts(knowledge);
  assert.deepEqual([counts.total, counts.candidate, counts.approved, counts.referenced],
    [2, 1, 1, null]);
  assert.equal(knowledgeRows(knowledge, "candidate")[0].key, "k2");
  assert.deepEqual(knowledgeRows(knowledge, "referenced"), []);
  const diff = versionDiff(knowledge[0], knowledge[1]);
  assert.deepEqual(diff.map((d) => d.field), ["status", "reviewNote"]);
  assert.equal(evolutionTimeline(knowledge)[0].key, "k2");
  const gate = evalGate(evaluations);
  assert.deepEqual([gate.baselinePass, gate.candidatePass, gate.improvements, gate.linked],
    [1, 2, 1, false]);
});

test("knowledge page: pipeline, promotion gate drawer, structured form, legacy", () => {
  const s = state();
  s.kr100.knowledgeKey = "k2";
  s.kr100.showNewKnowledge = true;
  const html = renderKnowledge100(s);
  for (const text of ["生命周期流水线", "候选 · 待审核", "被引用", "引用计数未采集",
    "晋升门禁 · eval 前后对比", "批准生效", "拒绝", "版本 diff",
    "进化时间线", "提交候选（待审核）", "结构化表单替代手写 JSON",
    "完整知识与评估", "k100-mobilebar", "‹ 返回"])
    assert.match(html, new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  s.kr100.stage = "referenced";
  assert.match(renderKnowledge100(s), /被引用计数未采集/);
});

test("radar aging, decision rows, issue link, honest scores", () => {
  assert.equal(radarAge(radar, "r2", NOW).level, "aging");
  assert.equal(radarAge(radar, "r1", NOW).level, "closed");
  assert.equal(radarRows(radar, "aging", NOW).length, 1);
  const counts = radarCounts(radar, NOW);
  assert.deepEqual([counts.total, counts.candidate, counts.adopted, counts.withIssue, counts.aging],
    [2, 1, 1, 1, 1]);
  assert.equal(issueUrl("Qd99/self-healing-agent-hub", 100),
    "https://github.com/Qd99/self-healing-agent-hub/issues/100");
  assert.equal(issueUrl("not a repo", 100), "");
});

test("radar page: candidate table, decision drawer, legacy", () => {
  const s = state("radar");
  s.kr100.radarKey = "r1";
  s.kr100.showNewRadar = true;
  const html = renderRadar100(s);
  for (const text of ["技术候选", "评分（价值/证据/成本）", "未采集", "老化",
    "保存决策", "暂缓 · 证据不足", "雷达记录无自动建单接口",
    "登记候选", "完整技术雷达", "k100-mobilebar", "#100"])
    assert.match(html, new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("empty / demo states and Hub style + thumb CSS", async () => {
  const demo = state();
  demo.mode = "demo";
  assert.match(renderKnowledge100(demo), /演示模式不读取知识库/);
  assert.match(renderRadar100(demo), /演示模式不读取技术雷达/);
  const css = await readFile(new URL("../apps/console/public/kr100.css", import.meta.url), "utf8");
  assert.match(css, /\.k100-page \{[^}]*font-size: 13\.5px/);
  assert.match(css, /background: var\(--nav-active\)/);
  assert.match(css, /\.k100-kpi \{[^}]*border-left: 1px solid var\(--line-soft\)/);
  assert.match(css, /\.k100-chip \{[^}]*min-height: 48px/);
  assert.match(css, /\.k100-mobilebar button \{[^}]*min-height: 56px/);
  assert.match(css, /\.k100-drawer \{ position: fixed; inset: 0/);
  assert.match(css, /\.k100-stage \{[^}]*min-height: 56px/);
});
