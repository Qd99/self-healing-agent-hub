import { e, empty, formatTime, status } from "../../shared/view.js";
import { choices, properties, text } from "../../shared/workspace.js";
import { deliveryList, targetFields } from "./delivery-model.js";

const labels = {
  passed: "CI 通过",
  failed: "CI 失败",
  pending: "等待 CI",
  unknown: "未核验",
  stale: "回执已过期",
  mismatch: "核验不匹配",
  error: "核验读取异常",
};
const tones = { passed: "success", failed: "error", pending: "info", mismatch: "warning", error: "error" };
const badge = (ci) => status(labels[ci.state], tones[ci.state]);

function filters(query, state) {
  return '<form class="da-filters" data-local="delivery">' +
    '<label class="da-search"><span class="sr-only">搜索任务、仓库、PR 或 SHA</span>' +
    '<svg aria-hidden="true" width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="8" cy="8" r="5"/><path d="m12 12 5 5"/></svg>' +
    '<input id="delivery-search" name="deliveryQuery" type="search" maxlength="200" placeholder="搜索任务、仓库、PR 或 SHA" aria-describedby="delivery-query-help" value="' + e(query) + '"></label>' +
    '<span id="delivery-query-help" class="sr-only">数字搜 PR；text:921 搜文本</span>' +
    choices("deliveryStatus", "CI 状态", { all: "全部", ...labels }, state) +
    '<button type="submit" class="v-button">筛选</button>' +
    '<button type="button" class="da-clear" data-action="clear-delivery">清空筛选</button></form>';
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

// Evidence often contains 40- or 64-character identifiers. Labeled records
// keep complete, selectable values readable at the width of the inspector.
function evidenceRecords(labels, rows, missing = "暂无记录") {
  if (!rows.length) return empty(missing);
  return rows.map((values) =>
    '<div class="da-ledger">' + properties(labels.map((label, i) => [label, values[i]])) + '</div>'
  ).join("");
}

function verification({ entry, target, ci }) {
  const receipt = entry.verification;
  const origin = entry.deliveryBinding?.policyOrigin;
  const originText = origin?.status === "confirmed"
    ? "已确认 · 修订 " + text(origin.frozenRevision) + " · " + text(origin.recordRef)
    : origin?.reasonCode === "policy-origin-unresolved" ? "未核验 · 冻结记录无法对应" : "未核验 · 缺少冻结记录";
  const conclusion = properties([
    ["当前 CI", badge(ci)],
    ["策略冻结来源", originText],
    ...(ci.reason ? [["判定说明", text(ci.reason)]] : []),
  ]);
  if (!receipt) return conclusion;
  const checks = receipt.checks;
  const contexts = Array.isArray(receipt.statuses) ? receipt.statuses : [];
  return conclusion +
    evidenceRecords(["回执来源", "原始状态", "核验时间", "回执说明"], [[
      `${text(receipt.provider)} / v${text(receipt.schemaVersion)}`,
      text(receipt.status), text(receipt.checkedAt), text(receipt.message),
    ]]) +
    evidenceRecords(["PR 检查", "提交检查", "文件检查", "CI 检查"], [[
      text(checks?.pullRequest), text(checks?.commit), text(checks?.files), text(checks?.ci),
    ]]) +
    evidenceRecords(["CI context", "上游状态", "更新时间"], contexts.map((row) => [
      text(row?.context), text(row?.state), text(row?.updatedAt),
    ]), "未提供 CI context 记录") +
    evidenceRecords(["绑定字段", "当前任务", "回执目标"], targetFields.map(([key, label]) => [
      text(label), text(target[key]), text(receipt.target?.[key]),
    ]));
}

const evidenceReasons = {
  "candidate-unbound": "缺少完整候选或冻结策略绑定",
  "archive-missing": "缺少归档证据",
  "archive-incomplete": "归档成员缺失、额外或超限",
  "checksum-inventory": "校验和清单不完整或重复",
  "checksum-mismatch": "归档字节与校验和不符",
  "candidate-mismatch": "产品提交或 tree 与候选不符",
  "packager-mismatch": "打包工具版本不符",
  "behavior-invalid": "合成行为报告无效",
  "build-mismatch": "构建来源或实例无法唯一绑定",
  "build-time-invalid": "构建时间超出候选范围",
  "target-unconfirmed": "目标未确认",
  "target-unpinned": "目标版本未固定",
  "target-manifest-invalid": "所选 Deployment 清单无效",
  "target-product-mismatch": "所选清单的产品提交不符",
  "target-digest-mismatch": "所选清单的运行包摘要不符",
  "artifact-ambiguous": "目标无法唯一关联制品",
  "evidence-limit": "证据超出核验限额",
  "evidence-invalid": "证据集合格式或数量无效",
  "evidence-unavailable": "合成来源读取失败",
};
const buildLabel = (ref) => text(ref.jobName) + " #" + text(ref.buildNumber) + " · " + text(ref.sourceFingerprint);
const revisionLabel = (r) => r.gitRevision ? text(r.gitRevision) : text(r.chartVersion) + " · " + text(r.chartSha256);

function artifactStage(ev) {
  if (ev?.mode !== "fixture") return "<p>未核验 · 缺少绑定当前候选与制品 digest 的回执。</p>";
  const reasons = ev.reasons.filter((code) => !code.startsWith("target-") && code !== "artifact-ambiguous");
  const summary = ev.artifacts.length ? status("制品已核验 · 合成", "info") +
    evidenceRecords(["构建来源", "产品 SHA / Tree", "打包工具 SHA", "运行包 SHA-256", "核验时间"],
      ev.artifacts.map((a) => [buildLabel(a.ref), text(a.productSha) + " / " + text(a.treeSha),
        text(a.packagerSha), text(a.runtimeSha256), text(a.checkedAt)])) : "未核验 · 合成制品";
  return summary + (reasons.length ? "<p>" + reasons.map((r) => text(evidenceReasons[r])).join("；") + "</p>" : "");
}

function releaseStage(ev) {
  if (ev?.mode !== "fixture") return "<p>未核验 · 缺少关联制品、目标环境和部署结果的回执。</p>";
  const reasons = ev.reasons.filter((r) => (r.startsWith("target-") && r !== "target-unconfirmed") || r === "artifact-ambiguous");
  const summary = ev.environments.length
    ? evidenceRecords(["环境 / 应用", "已选目标 · 合成", "运行观察 · 合成"], ev.environments.map((row) => {
      const { target, runtime } = row;
      return [text(row.environment) + " / " + text(row.application),
        [buildLabel(target.ref), revisionLabel(target.revision), text(target.selectedAt)].join("<br>"),
        runtime.state === "verified" ? ["运行已核验", revisionLabel(runtime.revision),
          text(runtime.runtimeSha256), text(runtime.observedAt)].join("<br>") : "运行未核验"];
    }))
    : "<p>未核验 · " + (ev.artifacts.length ? "已提供清单，目标未确认" : "目标未确认") + " · 运行未核验（合成）</p>";
  return summary + (reasons.length ? "<p>" + reasons.map((r) => text(evidenceReasons[r])).join("；") + "</p>" : "");
}

// These are separate projections of the server's normalized, candidate-bound facts.
// In particular an observed environment never proves a sibling target ran.
function proofSummary(evidence) {
  const fixture = evidence?.mode === "fixture";
  const artifacts = fixture ? evidence.artifacts.length : 0;
  const environments = fixture ? evidence.environments : [];
  const selected = environments.filter(({ target }) => target?.state === "selected");
  const observed = selected.filter(({ runtime }) => runtime?.state === "verified").length;
  return {
    artifact: artifacts ? "已核验" : "未核验",
    target: selected.length ? "已选定" : "未确认",
    runtime: !observed ? "未核验" : observed === selected.length ? "已核验" : `${observed}/${selected.length} 已核验`,
    artifacts, targets: selected.length, observed, fixture,
  };
}

function chip(label, value, tone = "") {
  return `<span class="da-cell"><span class="da-cell-label">${e(label)}</span><span class="da-chip ${tone}">${e(value)}</span></span>`;
}
function inspector(row, taskHref, proof) {
  const { entry, ci, target } = row;
  const step = (title, value) => `<li><span>${e(title)}</span><b>${e(value)}</b></li>`;
  return `<aside class="da-inspector" id="delivery-evidence-${e(entry.task.id)}" aria-label="交付详情">
    <header><div><small>交付详情</small><h2>${text(entry.title)}</h2></div>
    <button type="button" class="da-close" data-action="close-delivery-record" aria-label="关闭交付详情">×</button></header>
    <div class="da-inspector-body"><p class="da-origin">${text(target.repo)} · 最近核验 ${e(formatTime(entry.verification?.checkedAt))}</p>
    <ol class="da-steps">
      ${step("需求", "未提供需求引用")}
      ${step("开发", target.headCommitSha ? "已记录提交" : "尚无提交记录")}
      ${step("独立 QA / Review", "未核验")}
      ${step("CI", labels[ci.state])}
      ${step("制品", proof.artifacts ? `已核验 · ${proof.artifacts} 个合成制品` : "未核验")}
      ${step("目标 / 运行", proof.targets ? `已选 ${proof.targets} 个合成目标 · 运行${proof.runtime}` : "目标未确认 · 运行未核验")}
    </ol>
    <details class="da-proof"><summary>原始证据与版本信息</summary>
      <h3>需求</h3>${requirement(entry, taskHref)}
      <h3>开发</h3>${development(row)}
      <h3>独立 QA / Review</h3>${review(entry)}
      <h3>CI</h3>${verification(row)}
      <h3>制品</h3>${artifactStage(entry.deliveryEvidence)}
      <h3>发布</h3>${releaseStage(entry.deliveryEvidence)}
    </details></div></aside>`;
}
function record(row, taskHref, expanded) {
  const { entry, ci, target } = row, id = entry.task.id;
  const proof = proofSummary(entry.deliveryEvidence);
  const sha = typeof target.headCommitSha === "string" ? target.headCommitSha.slice(0, 8) : "";
  const pr = target.prNumber ? "#" + text(target.prNumber) : "尚无 PR";
  const note = proof.fixture ? " · 合成证据" : "";
  return `<li><details class="da-record" name="delivery-inspector" data-delivery-id="${e(id)}"${expanded?.has(id) ? " open" : ""}>
    <summary class="da-row" role="button" id="delivery-row-${e(id)}" aria-expanded="${expanded?.has(id) ? "true" : "false"}" aria-controls="delivery-evidence-${e(id)}">
      <span class="da-title"><strong>${text(entry.title)}</strong><small>${text(target.repo)}${note}</small></span>
      <span class="da-ref">${pr}<code>${text(sha, "无提交")}</code></span>
      ${chip("CI", labels[ci.state], tones[ci.state] || "")}
      ${chip("制品", proof.artifact, proof.artifacts ? "info" : "")}
      ${chip("目标", proof.target, proof.targets ? "info" : "")}
      ${chip("运行", proof.runtime, proof.observed ? "info" : "")}
      <span class="da-arrow" aria-hidden="true">›</span>
    </summary>${inspector(row, taskHref, proof)}</details></li>`;
}
export function renderDelivery(snapshot, { taskHref, deliveryQuery = "", deliveryStatus = "all", expanded }) {
  const { total, rows } = deliveryList(snapshot, { deliveryQuery, deliveryStatus });
  const records = rows.length
    ? `<div class="da-cols" aria-hidden="true"><span>任务 / 仓库</span><span>PR / 候选</span><span>CI</span><span>制品</span><span>目标</span><span>运行</span><span></span></div>
       <ul class="da-list" role="list">${rows.map((row) => record(row, taskHref, expanded)).join("")}</ul>`
    : empty(total ? "没有匹配的交付记录" : "当前项目暂无交付记录");
  const css = new URL("./delivery.css", import.meta.url).href;
  return `<link rel="stylesheet" href="${e(css)}"><section class="da" aria-labelledby="delivery-heading">
    <header class="da-heading"><h2 id="delivery-heading" tabindex="-1">交付清单</h2><span class="da-count">当前快照 · 显示 ${rows.length} / ${total} 条</span></header>
    ${filters(deliveryQuery, deliveryStatus)}<div class="da-work"><div class="da-sheet">${records}</div></div>
    <p class="da-footnote">PR 与 CI 核验记录不等于发布。制品、目标与运行分别核验；合成证据不代表已上线。</p></section>`;
}
