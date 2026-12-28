import { reportSummary } from "../../shared/report-summary.js";
import { evaluationSummary } from "../../shared/evaluation-summary.js";
import { e, formatTime } from "../../shared/view.js";
import { renderReviewEvidence } from "./review-evidence.js";
export { reviewBinding } from "./review-evidence.js";
export {
  ensureGovernanceStyle,
  governanceTabFromKey,
  isGovernanceTab,
  renderGovernanceChoices,
  renderTestingGovernance,
} from "./testing-governance.js";
import {
  choices,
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
function records(source, title, noData, detail, detailColumn = 0) {
  return panel(
    title,
    sourceContent(
      source,
      (data) =>
        listTable(
          ["键", "版本", "操作者", "时间"],
          data.items.map((row) => {
            const cells = [text(row.key), text(row.version), text(row.actor), when(row.at)];
            if (detail) cells[detailColumn] += detail(row);
            return cells;
          }),
          noData,
        ) +
        `<p class="v-note">第 ${text(data.page)} 页 / ${text(data.pageCount)} · 共 ${text(data.total)} 项。</p>`,
    ),
    "来源：Hub 项目账本 · 当前只读。",
  );
}
export const requirementRecord = ({
  mode,
  state,
  page,
  number,
  commentsPage,
  reviewPage = 1,
}) =>
  `${mode}:${state}:${page}${number ? `:${number}:${commentsPage ?? 1}${mode === "issues" && reviewPage > 1 ? `:${reviewPage}` : ""}` : ""}`;
export function renderRequirements(r, selected, s, taskHref, fresh = true) {
  const { mode, state, page, number, commentsPage } = selected;
  const href = (updated) =>
    `#requirements?record=${encodeURIComponent(requirementRecord({ ...selected, ...updated }))}`;
  const controls = `<form class="v-inline" data-local="requirements">${choices("mode", "类型", { issues: "Issues", prs: "Pull requests" }, mode)}${choices("state", "状态", { open: "开放", closed: "已关闭", all: "全部" }, state)}${field("page", "页码", page, { type: "number", required: true })}${submit("查看")}</form>`;
  const list = sourceContent(
    r.items,
    (data) =>
      listTable(
        ["编号", "标题", "状态", "作者", "更新"],
        data.items.map((row) => [
          `<a href="${e(href({ number: row.number, commentsPage: 1, reviewPage: 1 }))}">#${text(row.number)}</a>`,
          text(row.title),
          text(row.draft ? "草稿" : row.state),
          text(row.author),
          when(row.updatedAt),
        ]),
        "此页没有结果",
      ) +
      `<footer class="v-pagination"><span>第 ${text(data.page, page)} 页 · 仅当前页，不推断全仓总数</span><div class="v-actions">${page > 1 ? `<a class="v-button" href="${e(href({ page: page - 1, number: null }))}">上一页</a>` : ""}${data.hasMore && page < 100 ? `<a class="v-button" href="${e(href({ page: page + 1, number: null }))}">下一页</a>` : ""}</div></footer>`,
  );
  const detail = number
    ? panel(
        `#${number} 详情`,
        sourceContent(
          r.detail,
          (data) =>
            `<h3>${text(data.item.title)}</h3>${properties([
              ["状态", text(data.item.state)],
              ["作者", text(data.item.author)],
              [
                "基线或 PR Head",
                text(data.item.baselineSha || data.item.headSha),
              ],
              ["契约摘要", text(data.item.contractHash)],
            ])}<pre class="v-code">${e(data.item.body)}</pre>${data.item.bodyTruncated || data.item.bodyRedacted ? '<p class="v-note">正文存在截断或脱敏，不可当作完整评审原文。</p>' : ""}<h4>评论 · 第 ${text(data.page, 1)} 页</h4>${listTable(
              ["作者", "时间", "内容"],
              data.comments.map((row) => [
                text(row.author),
                when(row.at),
                text(row.body),
              ]),
              "此页没有评论",
            )}<div class="v-actions">${commentsPage > 1 ? `<a class="v-button" href="${e(href({ commentsPage: commentsPage - 1 }))}">上一页评论</a>` : ""}${data.hasMore && commentsPage < 100 ? `<a class="v-button" href="${e(href({ commentsPage: commentsPage + 1 }))}">下一页评论</a>` : ""}</div>`,
        ),
        "来源：GitHub 项目读取连接器。",
        `<a href="${e(href({ number: null }))}">收起详情</a>`,
      )
    : "";
  const approvals = s.tasks.filter((entry) => entry.approvalFlow);
  return (
    panel(
      "任务审批",
      listTable(
        ["任务", "轮次", "审批状态"],
        approvals.map((entry) => [
          `<a href="${e(taskHref(entry.task.id))}">${text(entry.title)}</a>`,
          text(entry.approvalFlow.round),
          text(entry.approvalFlow.status),
        ]),
        "没有已登记的任务审批",
      ),
      "点击任务查看代码审阅与执行授权。与需求评审独立。",
    ) +
    panel(
      "GitHub 需求与 Pull Requests",
      controls + list,
      "现有 GitHub 项目范围 · 只读。",
    ) +
    detail +
    renderReviewEvidence(r, selected, s.project, href, fresh) +
    notConnected(
      "独立需求评审、可信授权、Reviews／Checks、REQ–AC–TC 关联尚无完整接口。本页不替 GitHub 写入。",
    )
  );
}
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

const evaluationOutcomes = new Set(["pass", "fail", "skip", "error", "timeout", "cancelled", "unknown"]);

function trialCounts(samples) {
  if (!Array.isArray(samples) || !samples.length || samples.length > 500) return null;
  const seen = new Set();
  for (const sample of samples) {
    if (!sample || typeof sample !== "object" || Array.isArray(sample) ||
        !["caseId", "trial", "baseline", "candidate"].every(k => Object.hasOwn(sample, k)) ||
        typeof sample.caseId !== "string" || !sample.caseId || sample.caseId.length > 200 ||
        sample.caseId !== sample.caseId.trim() || !Number.isInteger(sample.trial) || sample.trial < 1 || sample.trial > 1000 ||
        !evaluationOutcomes.has(sample.baseline) || !evaluationOutcomes.has(sample.candidate)) return null;
    const pair = JSON.stringify([sample.caseId, sample.trial]);
    if (seen.has(pair)) return null;
    seen.add(pair);
  }
  return evaluationSummary(samples);
}

function evaluationDetail(row) {
  if (!Object.hasOwn(row, "kind") || row.kind !== "evaluation") return "";
  if (!Object.hasOwn(row, "key") || typeof row.key !== "string" || !row.key.trim() ||
      row.key !== row.key.trim() || row.key.length > 120 || !Object.hasOwn(row, "version") ||
      !Number.isSafeInteger(row.version) || row.version < 1 || row.version > 1000) {
    return '<small>评估记录身份未确认，无法统计。</small>';
  }
  const p = Object.hasOwn(row, "payload") ? row.payload : null;
  const summary = p && Object.hasOwn(p, "samples") ? trialCounts(p.samples) : null;
  const counts = summary
    ? `试次总数：${summary.total} · 可比较：${summary.paired} · 不可比较：${summary.unknown} · 改善：${summary.improvements} · 退化：${summary.regressions}` +
      (summary.paired ? "" : "。没有可比较试次。")
    : "试次记录未提供或格式无效，无法统计。";
  const frozen = key => {
    const v = p && Object.hasOwn(p, key) ? p[key] : null;
    return typeof v === "string" && v.length === 64 && /^[a-f0-9]+$/.test(v) ? text(v) : "未提供";
  };
  return `<details><summary>操作员导入的对照摘要</summary><p>${counts}</p>${properties([
    ["数据集摘要", frozen("datasetDigest")], ["策略摘要", frozen("policyDigest")],
    ["基线配置标识", frozen("baselineConfig")], ["候选配置标识", frozen("candidateConfig")],
  ])}</details>`;
}

export function renderKnowledge(r) {
  return (
    records(r.knowledge, "知识记录", "没有已登记知识") +
    records(r.evaluation, "评估记录", "没有评估记录", evaluationDetail, 3) +
    notConnected(
      "尚不提供知识正文编辑、审核与注入记录、逐条样本明细对比和推广门禁。",
    )
  );
}
function radarPager(source, currentPage) {
  if (source?.state !== "ready" || !Number.isSafeInteger(currentPage) ||
      currentPage < 1 || currentPage > 10000 || currentPage !== source.requestedRecordPage) return "";
  const { page, pageCount, pageSize, total, history, items } = source.value;
  // The existing Radar route reads current keys, 20 per page.
  if (
    history !== false || pageSize !== 20 ||
    !Number.isSafeInteger(total) || total <= 0 ||
    page !== Math.min(currentPage, pageCount) ||
    pageCount !== Math.ceil(total / pageSize) || pageCount < 2 || pageCount > 10000 ||
    !Array.isArray(items) || items.length !== Math.min(pageSize, total - (page - 1) * pageSize)
  ) return "";
  const keys = new Set();
  for (const row of items) {
    if (row?.kind !== "radar" || !Object.hasOwn(row, "key") || typeof row.key !== "string" ||
        !row.key.trim() || keys.has(row.key)) return "";
    keys.add(row.key);
  }
  const link = (n, label) => `<a class="v-button" href="#radar?record=${n}">${label}</a>`;
  const prev = page > 1 ? link(page - 1, "上一页") : "";
  const next = page < pageCount ? link(page + 1, "下一页") : "";
  return `<nav class="v-actions" aria-label="技术雷达分页">${prev}${next}</nav>`;
}

export function renderRadar(r, currentPage) {
  return (
    records(r.radar, "技术雷达记录", "没有雷达记录") +
    radarPager(r.radar, currentPage) +
    notConnected(
      "可读现有账本；缺少雷达图和决策归档的完整数据，登记写入保持在旧版流程内。",
    )
  );
}
