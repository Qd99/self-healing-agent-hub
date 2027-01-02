import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createDemoSnapshot } from "../apps/console/public/data.js";
import {
  activityCsv, agentRanking, budgetState, costSeries, findingTaskText,
  initialOps99State, opsActivityRows, visibleFindings,
} from "../apps/console/public/ops99-model.js";
import {
  renderActivity99, renderEngines99, renderHealing99, renderMetrics99,
} from "../apps/console/public/ops99-views.js";

const NOW = Date.parse("2026-12-28T10:00:00Z");
const agents = [
  { id: "agent-a", name: "Alpha", status: "online", costTotal: 9 },
  { id: "agent-b", name: "Beta", status: "offline", costTotal: 0 },
];
const runs = [
  { id: "r1", agentId: "agent-a", status: "completed", cost: 3, createdAt: "2026-12-28T01:00:00Z" },
  { id: "r2", agentId: "agent-a", status: "running", cost: 2, createdAt: "2026-12-27T01:00:00Z" },
  { id: "r3", agentId: "agent-b", status: "completed", cost: 10, createdAt: "2026-11-01T01:00:00Z" },
];
const finding = {
  id: "123e4567-e89b-12d3-a456-426614174000", alertName: "HighCPU", severity: "critical",
  namespace: "prod", status: "firing", startsAt: "2026-12-28T00:00:00Z", endsAt: null,
  firstSeenAt: "2026-12-28T00:00:00Z", lastSeenAt: "2026-12-28T01:00:00Z",
  deliveries: 3, fingerprint: "fp1", groupKeyHash: "gh", taskId: null, taskStatus: null,
  buildNumber: null, events: [{ at: "2026-12-28T00:00:00Z", kind: "firing", count: 1 }],
};

function state(view = "metrics") {
  const snapshot = createDemoSnapshot(NOW);
  snapshot.activity = [
    { id: "a1", at: "2026-12-28T09:00:00Z", action: "approve", actor: "yang", message: "=cmd, x", level: "success", taskId: "t1" },
    { id: "a2", at: "2026-12-28T08:00:00Z", action: "toggle-rule", actor: "agent-a", message: "rule", level: "info", ruleId: "rule-1" },
  ];
  const s = { mode: "live", snapshot, view, ops99: initialOps99State(),
    activityFilters: { query: "", category: "all", level: "all", days: 0 },
    activityPage: 1, activityPageSize: 20, ruleFilters: { query: "", status: "all", engine: "all" },
    pendingAction: "", authRequired: false, workbench: null };
  s.ops99.agents = agents;
  s.ops99.runs = runs;
  s.ops99.superState = "ready";
  s.ops99.usageByAgent = { "agent-a": { dailySpend: 8.5, budgetDaily: 10, budgetPerRun: 5, costTotal: 9, runCount: 2 } };
  s.ops99.configByAgent = { "agent-a": { provider: "p", model: "m", keyMasked: "••••1234", keyStatus: "active", budgetDaily: 10 } };
  return s;
}

test("cost series, ranking, budget alert are honest", () => {
  const series = costSeries(runs, 7, NOW);
  assert.equal(series.total, 5);
  assert.equal(series.runCount, 2);
  assert.equal(series.buckets.length, 7);
  assert.deepEqual(agentRanking(agents, runs, 7, NOW).map((r) => [r.name, r.cost]),
    [["Alpha", 5], ["Beta", 0]]);
  assert.equal(budgetState({ dailySpend: 8.5, budgetDaily: 10 }, null).level, "warning");
  assert.equal(budgetState({ dailySpend: 11, budgetDaily: 10 }, null).level, "exceeded");
  assert.equal(budgetState({ dailySpend: 1, budgetDaily: null }, null).ratio, null);
  const html = renderMetrics99(state());
  for (const text of ["成本趋势", "预算告警 ≥80%", "Agent 成本排行", "Alpha", "完整性能监控", "o99-mobilebar"])
    assert.match(html, new RegExp(text));
});

test("healing findings, dispatch drawer, replay, legacy", () => {
  assert.equal(visibleFindings({ items: [finding] }, "firing").length, 1);
  assert.equal(visibleFindings({ items: [finding] }, "resolved").length, 0);
  assert.match(findingTaskText(finding), /HighCPU/);
  const s = state("healing");
  s.ops99.findings = { items: [finding], enabled: true, total: 1 };
  s.ops99.findingsState = "ready";
  s.ops99.findingId = finding.id;
  const html = renderHealing99(s, () => "<p>旧自愈</p>");
  for (const text of ["HighCPU", "一键派给 Agent", "修复记录回放", "完整自愈", "旧自愈", "‹ 返回"])
    assert.match(html, new RegExp(text));
});

test("engines rules toggle + model/key drawer + legacy", () => {
  const s = state("engines");
  s.snapshot.capabilities = { ...s.snapshot.capabilities, updateRules: true };
  s.ops99.configAgent = "agent-a";
  const html = renderEngines99(s, () => "<p>旧执行器</p>");
  for (const text of ["路由规则", "toggle-rule", "每 Agent 模型", "••••1234", "轮换 Key", "撤销 Key", "完整执行器", "旧执行器"])
    assert.match(html, new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("activity actor/action filters + real CSV with formula guard", () => {
  const s = state("activity");
  assert.equal(opsActivityRows(s.snapshot, s.activityFilters, "yang", "all").length, 1);
  assert.equal(opsActivityRows(s.snapshot, s.activityFilters, "all", "toggle-rule").length, 1);
  const csv = activityCsv(opsActivityRows(s.snapshot, s.activityFilters, "all", "all"));
  assert.match(csv, /^\uFEFFid,at,action/);
  assert.match(csv, /"'=cmd, x"/);
  s.ops99.actor = "yang";
  const html = renderActivity99(s);
  for (const text of ["审计流", "导出 CSV", "完整操作记录", "o99-mobilebar"])
    assert.match(html, new RegExp(text));
});

test("existing Hub style + thumb rules in CSS", async () => {
  const css = await readFile(new URL("../apps/console/public/ops99.css", import.meta.url), "utf8");
  assert.match(css, /\.o99-page \{[^}]*font-size: 13\.5px/);
  assert.match(css, /background: var\(--nav-active\)/);
  assert.match(css, /\.o99-kpi \{[^}]*border-left: 1px solid var\(--line-soft\)/);
  assert.match(css, /\.o99-chip \{[^}]*min-height: 48px/);
  assert.match(css, /\.o99-mobilebar button \{[^}]*min-height: 56px/);
  assert.match(css, /\.o99-drawer \{ position: fixed; inset: 0/);
  assert.doesNotMatch(css, /font-size: 1[6-9]px; line-height: 1\.7/);
});

test("metrics distinguish missing observations from reported zero and empty intervals", () => {
  const s = state();
  s.ops99.superState = "error";
  const html = renderMetrics99(s);
  assert.match(html, /<span>预算告警<\/span><strong>未采集<\/strong>/);
  assert.match(html, /<span>范围成本<\/span><strong>未采集<\/strong>/);
  assert.equal(budgetState(null, { budgetDaily: 5 }).ratio, null);
  assert.equal(budgetState({ dailySpend: 0, budgetDaily: 0 }, null).level, "zero-limit");
  assert.equal(budgetState({ dailySpend: 1, budgetDaily: 0 }, null).level, "exceeded");
  assert.equal(budgetState({ dailySpend: 0, budgetDaily: 5 }, null).ratio, 0);
  const observations = [
    { createdAt: new Date(NOW).toISOString(), agentId: "a", cost: null },
    { createdAt: new Date(NOW).toISOString(), agentId: "b", cost: 0 },
    { createdAt: new Date(NOW + 1000).toISOString(), agentId: "c", cost: 1 },
  ];
  const totals = costSeries(observations, 1, NOW);
  assert.deepEqual([totals.runCount, totals.reported, totals.total], [2, 1, 0]);
  assert.equal(agentRanking([], observations, 1, NOW).find(row => row.agentId === "a").reported, 0);
});
