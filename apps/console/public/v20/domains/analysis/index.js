import { records } from "../../shared/ledger-table.js";
import { reportSummary } from "../../shared/report-summary.js";
import { e, formatTime } from "../../shared/view.js";
export {
  ensureGovernanceStyle,
  governanceTabFromKey,
  isGovernanceTab,
  renderGovernanceChoices,
  renderTestingGovernance,
} from "./testing-governance.js";
import {
  field,
  listTable,
  notConnected,
  panel,
  properties,
  sourceContent,
  submit,
  text,
} from "../../shared/workspace.js";

const when = (at) => e(formatTime(at));
const jobs = (data) =>
  listTable(
    ["作业", "类型", "状态", "创建", "详情"],
    data.items.map((row) => [
      text(row.id),
      text(row.kind),
      text(row.state),
      when(row.createdAt),
      typeof row.id === "string"
        ? `<a href="#trace?record=${encodeURIComponent(`job:${row.id}`)}">查看</a>`
        : text(null),
    ]),
    "当前项目没有 QA 作业",
  );

const verdictLabels = new Map([["pass", "通过"], ["deny", "未通过"], ["unknown", "未知"]]);
function recordedEvidenceResult(row) {
  const hasVerdict = Object.hasOwn(row, "verdict");
  const raw = hasVerdict ? row.verdict : row.status;
  const nested = hasVerdict && raw !== null && typeof raw === "object" && !Array.isArray(raw);
  const nonblank = (value) => typeof value === "string" && Boolean(value.trim());
  // Legacy scalar values are historical labels, not a new gate interpretation.
  const result = nested ? (verdictLabels.get(raw.verdict) ?? "未知")
    : nonblank(raw) || Number.isFinite(raw) ? raw : "未提供";
  const summary = `历史记录：${text(result)}`;
  const reason = nested && nonblank(raw.reason) ? text(raw.reason) : "本条未提供理由";
  const bindings = [
    ["基线提交", row.baseSha], ["候选树", row.treeSha], ["配置", row.profile],
    ["策略摘要", row.policyDigest], ["记录者", row.producer],
    ["审批轮次", Number.isSafeInteger(row.round) && row.round > 0 ? String(row.round) : null],
    ["记录时间", nonblank(row.at) ? formatTime(row.at) : null],
  ].filter(([, value]) => nonblank(value)).map(([label, value]) => [label, text(value)]);
  return `<details><summary>${summary}</summary><p>${reason}</p>${bindings.length ? properties(bindings) : ""}</details>`;
}

const outcomes = new Map(Object.entries({
  pass: "通过", fail: "失败", skip: "跳过", error: "错误", timeout: "超时",
  cancelled: "取消", unknown: "未知",
}));

// Only the exact records emitted by workbench-test-runner describe the report instead of a test attempt.
function reportNotice(row, framework) {
  if (framework !== "node:test" || row.attempt !== 1 || row.durationMs !== null) return "";
  if (row.id === "hub-runner:report-limit" && row.name === "Report capacity exceeded" &&
      row.result === "error" && row.error === "report-limit") return "报告因容量上限而截断，仅统计保留的尝试。";
  if (row.id === "hub-runner:incomplete" && row.name === "Runner / reporter incomplete" &&
      ((row.result === "timeout" && row.error === "timeout") ||
       (row.result === "cancelled" && row.error === "cancelled") ||
       (row.result === "error" && ["output-limit", "incomplete-reporter"].includes(row.error)))) return "报告收集不完整，仅统计保留的尝试。";
  return "";
}

function attemptDescription(p) {
  const unavailable = "尝试记录不完整，无法统计。";
  if (!Array.isArray(p.results) || p.results.length > 2000) return unavailable;
  const attempts = [], notices = new Set(), seen = new Set();
  for (const row of p.results) {
    if (!row || typeof row.id !== "string" || !row.id.trim() || !outcomes.has(row.result) ||
        !Number.isSafeInteger(row.attempt) || row.attempt < 1 || row.attempt > 1000) return unavailable;
    const pair = JSON.stringify([row.id, row.attempt]);
    if (seen.has(pair)) return unavailable;
    seen.add(pair);
    const note = reportNotice(row, p.framework);
    if (note) notices.add(note);
    else attempts.push(row);
  }
  let summary = "本条报告没有记录尝试。";
  if (attempts.length) {
    const { total, distinct, flaky, counts } = reportSummary(attempts);
    const distribution = [...outcomes].map(([status, label]) => `${label}：${counts[status]}`).join(" · ");
    summary = `总尝试：${total} · 不同用例：${distinct} · 同 ID 结果不一致（疑似不稳定：${flaky}）<p>${distribution}</p>`;
  }
  return summary + [...notices].map(note => `<p class="v-note">${note}</p>`).join("");
}

function reportDetail(row) {
  if (row.kind !== "test-run") return "";
  const p = row.payload;
  if (!p || typeof row.key !== "string" || !row.key.trim() || row.key !== p.runId) {
    return '<small>报告身份未确认，无法统计。</small>';
  }
  const runTime = v => typeof v === "string" && Number.isFinite(Date.parse(v)) &&
    new Date(v).toISOString() === v ? text(v) : "未提供";
  const info = properties([
    ["报告框架", ["node:test", "junit", "pytest", "playwright"].includes(p.framework) ? text(p.framework) : "未提供"],
    ["提交 SHA", typeof p.commitSha === "string" && /^[0-9a-f]{40}$/.test(p.commitSha) ? text(p.commitSha) : "未提供"],
    ["报告环境", typeof p.environment === "string" && p.environment.trim() ? text(p.environment) : "未提供"],
    ["运行开始（UTC）", runTime(p.startedAt)], ["运行结束（UTC）", runTime(p.finishedAt)],
    ["工作区有未提交改动", p.dirty === true ? "是" : p.dirty === false ? "否" : "未提供"],
    ["退出码", Number.isInteger(p.exitCode) && p.exitCode >= 0 && p.exitCode <= 255 ? text(p.exitCode) : "未提供"],
  ]);
  return `<details><summary>尝试摘要</summary>${attemptDescription(p)}${info}<p class="v-note">导入记录，不独立证明执行环境或授权放行。</p></details>`;
}

export function renderTests(r, page) {
  const selectPage = `<form class="v-inline" data-local="advanced-page">${field("page", "回执页码", page, { required: true, type: "number" })}${submit("查看")}</form>`;
  return (
    panel(
      "独立 QA 作业",
      selectPage +
        sourceContent(
          r.jobs,
          (data) =>
            jobs(data) +
            `<p class="v-note">第 ${text(data.page)} 页 · 只读，不触发作业。</p>`,
        ),
    ) +
    panel(
      "证据与副作用",
      sourceContent(r.evidence, (data) =>
        listTable(
          ["证据", "任务", "作业", "结果"],
          data.items.map((row) => [
            text(row.id || row.digest),
            text(row.taskId),
            text(row.jobId),
            recordedEvidenceResult(row),
          ]),
          "没有独立证据",
        ),
      ) +
        sourceContent(r.effects, (data) =>
          listTable(
            ["副作用", "类型", "状态", "时间"],
            data.items.map((row) => [
              text(row.id),
              text(row.kind),
              text(row.state),
              when(row.at),
            ]),
            "没有副作用记录",
          ),
        ),
    ) +
    records(r.reports, "测试报告", "没有报告记录", reportDetail) +
    panel(
      "禅道用例",
      sourceContent(r.cases, (data) =>
        listTable(
          ["编号", "标题", "版本", "状态", "优先级"],
          data.items.map((row) => [
            text(row.id),
            text(row.title),
            text(row.version),
            text(row.status),
            text(row.priority),
          ]),
          "此页没有用例",
        ),
      ),
    ) +
    notConnected(
      "用例详情、计划与授权、禅道回写和报告附件待对接。只读取现有报告、作业和用例，未启用独立作业执行。",
    )
  );
}
