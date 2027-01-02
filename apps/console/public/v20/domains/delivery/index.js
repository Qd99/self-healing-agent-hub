import { renderDeliveryCanvas } from "./canvas.js";
export { renderDeliveryCanvas };
export { deliveryFreshnessMs } from "./environment-model.js";
import { e, empty, formatTime, status } from "../../shared/view.js";
import { choices, field, listTable, panel, properties, submit, text } from "../../shared/workspace.js";
import { deliveryList, deliveryLabels as labels, targetFields } from "../../shared/delivery-model.js";

const tones = { passed: "success", failed: "error", pending: "info", mismatch: "warning", error: "error" };
const badge = (ci) => status(labels[ci.state], tones[ci.state]);

function filters(query, state) {
  return '<form class="v-inline" data-local="delivery">' +
    field("deliveryQuery", "搜索任务、仓库、PR 或 SHA（数字搜 PR；text:921 搜文本）", query) +
    choices("deliveryStatus", "CI 状态", { all: "全部", ...labels }, state) +
    submit("筛选") +
    '<button type="button" class="v-button" data-action="clear-delivery">清空筛选</button></form>';
}

function requirement(entry, taskHref) {
  const task = entry.task;
  const source = task.payload?.context?.source;
  return properties([
    ["任务", `<a href="${e(taskHref(task.id))}">${text(entry.title)}</a> · ${text(task.id)}`],
    ["触发来源", text(task.metadata?.source)],
    ["触发者", text(task.metadata?.triggeredBy)],
    ["触发时间", text(task.metadata?.triggeredAt)],
    ...(source?.kind === "jenkins"
      ? [["来源构建", `Jenkins · ${text(source.jobName)} #${text(source.buildNumber)}`],
         ["失败提交", text(source.commitSha)]]
      : []),
    ["关联需求", "未提供需求引用"],
  ]);
}

function development({ entry, target, activity }) {
  return properties([
    ["候选摘要", text(entry.proposal?.summary)],
    ["候选 ID", text(target.proposalId)],
    ["候选内容哈希", text(target.proposalHash)],
    ["候选 Base / Tree", `${text(target.baseCommitSha)} / ${text(target.expectedTreeSha)}`],
    ["执行器结果", text(entry.result?.action, "尚无执行回执")],
    ["执行器记录的提交", text(target.headCommitSha)],
    ["执行器记录的 PR", text(target.prNumber)],
    ...(activity.issue !== null ? [["执行器记录的 Issue", "#" + text(activity.issue)]] : []),
    ...(activity.files.length ? [["执行器报告的文件", text(activity.files.join("、"))]] : []),
    ...(entry.reconciliation?.status === "required" ? [["外部操作", "待人工核对"]] : []),
  ]);
}

function selfReported(evidence) {
  const names = (items) => Array.isArray(items) ? items.map((item) => text(item)).join("、") : "";
  if (![evidence?.testsRun, evidence?.checksPass, evidence?.checksFail].some((items) => items?.length))
    return "未提供检查记录";
  return `执行 ${names(evidence.testsRun) || "未记录"} · 通过项 ${names(evidence.checksPass) || "未记录"} · 失败项 ${names(evidence.checksFail) || "未记录"}`;
}

function review(entry) {
  return properties([
    ["候选自报检查", selfReported(entry.evidence)],
    ["执行结果自报检查", selfReported(entry.result?.evidence)],
    ["任务审批流程", text(entry.approvalFlow?.status ?? entry.reviewState, "未提供审批记录")],
    ["独立 QA", "未核验 · 缺少绑定当前候选的 QA 回执"],
    ["独立 Review", "未核验 · 缺少绑定当前候选的 Review 回执"],
  ]);
}

function verification({ entry, target, ci }) {
  const receipt = entry.verification;
  const conclusion = properties([
    ["当前 CI", badge(ci)],
    ...(ci.reason ? [["判定说明", text(ci.reason)]] : []),
  ]);
  if (!receipt) return conclusion;
  const checks = receipt.checks;
  const contexts = Array.isArray(receipt.statuses) ? receipt.statuses : [];
  return conclusion +
    listTable(["回执来源", "原始状态", "核验时间", "回执说明"], [[
      `${text(receipt.provider)} / v${text(receipt.schemaVersion)}`,
      text(receipt.status), text(receipt.checkedAt), text(receipt.message),
    ]]) +
    listTable(["PR 检查", "提交检查", "文件检查", "CI 检查"], [[
      text(checks?.pullRequest), text(checks?.commit), text(checks?.files), text(checks?.ci),
    ]]) +
    listTable(["CI context", "上游状态", "更新时间", "GitHub 状态记录 ID"], contexts.map((row) => [
      text(row?.context), text(row?.state), text(row?.updatedAt),
      receipt.provider === "github" && receipt.schemaVersion === 1 && row && Object.hasOwn(row, "id") &&
        Number.isSafeInteger(row.id) && row.id > 0 ? text(row.id) : "本条未提供",
    ]), "未提供 CI context 记录") +
    listTable(["绑定字段", "当前任务", "回执目标"], targetFields.map(([key, label]) => [
      text(label), text(target[key]), text(receipt.target?.[key]),
    ]));
}

function record(row, taskHref, expanded) {
  const { entry, ci, target } = row;
  const pr = target.prNumber ? ` #${text(target.prNumber)}` : " · 尚无 PR";
  const summary = `<strong>${text(entry.title)}</strong> · ${text(target.repo)}${pr} · ${badge(ci)} · 最近核验 ${e(formatTime(entry.verification?.checkedAt))}`;
  return `<details class="v-disclosure" data-delivery-id="${e(entry.task.id)}"${expanded?.has(entry.task.id) ? " open" : ""}><summary>${summary}</summary>
    <h3>需求</h3>${requirement(entry, taskHref)}
    <h3>开发</h3>${development(row)}
    <h3>独立 QA / Review</h3>${review(entry)}
    <h3>CI</h3>${verification(row)}
    <h3>制品</h3><p>未核验 · 本任务快照未附候选与制品 digest 的回执。在上方交付流水线选择本任务可核对制品。</p>
    <h3>发布</h3><p>未核验 · 本任务快照未附制品、目标环境和部署结果的回执。环境观测与激活核验见上方交付流水线。</p>
  </details>`;
}

export { loadDelivery, mutateDelivery } from "./controller.js";
export { renderDeliveryPage, renderDeliveryConfirm } from "./views.js";
export { confirmCopy, deliveryWriteAllowed } from "./model.js";

export function renderDelivery(snapshot, { taskHref, deliveryQuery = "", deliveryStatus = "all", expanded, deliveryCanvas }) {
  const { total, rows } = deliveryList(snapshot, { deliveryQuery, deliveryStatus });
  const records = rows.length
    ? rows.map((row) => record(row, taskHref, expanded)).join("")
    : empty(total ? "没有匹配的交付记录" : "当前项目暂无交付记录");
  return renderDeliveryCanvas(snapshot, rows, deliveryCanvas) +
    panel("PR 与 CI 核验记录", filters(deliveryQuery, deliveryStatus) + records);
}
