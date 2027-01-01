// Pure helpers for the minimalist R&D group (HUB-UI-07-B / #98):
// trace waterfall, tests, delivery gate, Jenkins. Existing APIs only;
// unknown facts stay unknown (no coverage / deploy receipt is invented).
import { observationSpans, stageLabels } from "./workbench-model.js";
import { deliveryList } from "./v20/shared/delivery-model.js";
import { buildStatus, stageStatus } from "./jenkins-workspace-model.js";

export function initialRnd98State() {
  return {
    traceView: "list", testsView: "runs",
    profiles: null, jobsPage: 1, casesPage: 1, runFilter: "all",
    enqueueIntent: null, enqueueReceipt: null, enqueuePending: false,
    traceKind: "all", traceSpanId: "",
    quality: null, qualityState: "idle", qualityError: "",
    qualityToken: "", mergeIntent: null, mergeReceipt: null,
    retention: null, retentionState: "idle", retentionError: "", retentionToken: "",
    retentionDetailId: "", retentionDetail: null, retentionDetailState: "idle", retentionDetailError: "",
    governancePending: false, governanceNotice: "", governanceView: "",
    jobs: null, jobsState: "idle", jobsError: "",
    jobId: "", job: null, jobState: "idle", jobError: "",
    caseId: "", resultFilter: "all",
    deliveryConfirm: "", deliveryNote: "",
  };
}

export const TRACE_KINDS = Object.freeze([
  ["all", "全部"], ["model", "模型"], ["checks", "检查"],
  ["prepare", "准备"], ["deliver", "交付"], ["resource", "资源"],
  ["other", "其他"], ["slow", "慢调用"], ["anomaly", "异常"],
]);

export function spanKind(stage) {
  if (["model", "model-usage"].includes(stage)) return "model";
  if (["baseline-checks", "candidate-checks", "base-check"].includes(stage)) return "checks";
  if (["checkout", "prepare", "worker"].includes(stage)) return "prepare";
  if (["proposal", "publish", "apply", "receipt"].includes(stage)) return "deliver";
  if (stage === "worker-resource") return "resource";
  return "other";
}

export const spanLabel = (span) =>
  Object.hasOwn(stageLabels, span.stage) ? stageLabels[span.stage] : span.title || span.stage || "未命名阶段";

/**
 * Unified spans for one task: real observation events when present,
 * otherwise the task's own trace steps laid out sequentially
 * (labelled as steps, never as causal observation).
 */
export function traceSpans(item) {
  const observed = observationSpans(item || {});
  if (observed.spans.length) return { ...observed, source: "observation" };
  let start = 0;
  const spans = (item?.trace || []).map((step, index) => {
    const duration = Number.isFinite(step.durationMs) && step.durationMs >= 0
      ? step.durationMs : 0;
    const span = {
      id: `step:${index}`, stage: step.stage || "", title: step.title,
      state: step.status, start, duration,
      reportedDurationMs: duration || null, gapMs: null,
      durationSource: duration ? "reported" : "none",
      at: null, workerId: null, attempt: null, sequence: index,
      detail: step.detail || "", usage: null, resource: null, event: step,
    };
    start += duration;
    return span;
  });
  return { spans, total: Math.max(1, start), groups: [], source: "steps" };
}

/** Slow = at least 20% of the whole window (and the single slowest span). */
export function slowSpanIds(spans, total) {
  const ids = new Set();
  if (!spans.length || !(total > 0)) return ids;
  const slowest = Math.max(...spans.map((s) => s.duration || 0));
  for (const span of spans)
    if (span.duration > 0 && (span.duration >= total * 0.2 || span.duration === slowest))
      ids.add(span.id);
  return ids;
}

export const ANOMALY_STATES = new Set(["error", "warning", "failed"]);

export function visibleSpans(spans, total, kind) {
  if (!kind || kind === "all") return spans;
  if (kind === "slow") {
    const slow = slowSpanIds(spans, total);
    return spans.filter((s) => slow.has(s.id));
  }
  if (kind === "anomaly") return spans.filter((s) => ANOMALY_STATES.has(s.state));
  return spans.filter((s) => spanKind(s.stage) === kind);
}

/** Trace-quality summary; score fields are shown only when the API sent them. */
export function qualitySummary(quality) {
  const runs = Array.isArray(quality?.runs) ? quality.runs : [];
  const scored = runs.filter((r) => Number.isFinite(r.score));
  return {
    runs: runs.length,
    scored: scored.length,
    average: scored.length
      ? Math.round((scored.reduce((sum, r) => sum + r.score, 0) / scored.length) * 10) / 10
      : null,
    missed: quality?.missedSinceStartup ?? null,
    recent: runs.slice(-5).reverse(),
  };
}

const RESULT_LABELS = {
  pass: "通过", fail: "失败", skip: "跳过", error: "异常",
  timeout: "超时", cancelled: "取消", unknown: "未知",
};
export const resultLabel = (r) => RESULT_LABELS[r] || r || "未知";

/** All case results of an advanced job (run, or red/green pair). */
export function jobResults(job) {
  const result = job?.result || {};
  const runs = [["run", "执行报告", result.run],
    ["baseline", "修复前 · 红", result.baseline],
    ["candidate", "修复后 · 绿", result.candidate]]
    .filter(([, , run]) => Array.isArray(run?.results));
  return runs.flatMap(([key, label, run]) =>
    run.results.map((row) => ({ ...row, runKey: key, runLabel: label })));
}

/**
 * Pass rate from real case results. Coverage is NOT collected by any
 * existing API, so it is reported as null and labelled 未采集 in the UI.
 */
export function testSummary(job) {
  const rows = jobResults(job);
  const counts = {};
  for (const row of rows) counts[row.result] = (counts[row.result] || 0) + 1;
  const decided = (counts.pass || 0) + (counts.fail || 0) + (counts.error || 0) + (counts.timeout || 0);
  return {
    total: rows.length, counts,
    failed: (counts.fail || 0) + (counts.error || 0) + (counts.timeout || 0),
    passRate: decided ? Math.round(((counts.pass || 0) / decided) * 100) : null,
    coverage: null,
  };
}

/** Failed cases grouped by suite prefix (id before the first separator). */
export function failureGroups(job) {
  const groups = new Map();
  for (const row of jobResults(job)) {
    if (!["fail", "error", "timeout"].includes(row.result)) continue;
    const key = String(row.id || "未知用例").split(/[/:.]/)[0] || "未知用例";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return [...groups.entries()]
    .map(([key, items]) => ({ key, count: items.length, items }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

/**
 * This checklist covers the stored task snapshot. The separate canvas reads
 * deployment evidence on demand. Promotion and rollback remain disabled.
 */
export function deliveryGate(row) {
  const { target, ci } = row;
  const sha = (v) => typeof v === "string" && /^[a-f0-9]{40}$/i.test(v);
  const items = [
    { label: "PR 已创建", ok: Number.isSafeInteger(target.prNumber) && target.prNumber > 0,
      note: target.prNumber ? `#${target.prNumber}` : "未生成 PR" },
    { label: "Head 提交已固定", ok: sha(target.headCommitSha),
      note: sha(target.headCommitSha) ? target.headCommitSha.slice(0, 12) : "未提供" },
    { label: "CI 核验通过", ok: ci.state === "passed",
      note: ci.reason || ci.state },
    { label: "独立 QA / Review", ok: false, note: "未核验" },
    { label: "制品与发布回执", ok: false, note: "快照未接可信部署回执 · 在上方画布选择本任务核对" },
  ];
  return {
    items,
    passed: items.filter((i) => i.ok).length,
    canPromote: false,
    blockedReason: "任务快照未接可信部署回执。可在上方画布核对当前候选。晋级或回滚需单独授权。",
  };
}

export function deliveryRows(snapshot) {
  return deliveryList(snapshot || { tasks: [] }).rows;
}

export const buildKey = (build) => `${build?.number}:${build?.timestampMs}`;

/** Failed Jenkins builds grouped by their first failed stage. */
export function jenkinsFailureGroups(builds) {
  const groups = new Map();
  for (const build of builds || []) {
    if (buildStatus(build).key !== "FAILURE" && buildStatus(build).key !== "UNSTABLE") continue;
    const failed = (build.stages || []).find((s) => stageStatus(s).tone === "error");
    const key = failed?.name || "阶段未采集";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(build);
  }
  return [...groups.entries()]
    .map(([key, items]) => ({ key, count: items.length, items }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

export function jenkinsSummary(builds) {
  const list = builds || [];
  const count = (key) => list.filter((b) => buildStatus(b).key === key).length;
  return {
    total: list.length, success: count("SUCCESS"), failure: count("FAILURE"),
    running: count("running"), unstable: count("UNSTABLE"),
  };
}
