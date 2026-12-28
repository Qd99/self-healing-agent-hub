import { evaluationSummary } from "../../shared/evaluation-summary.js";
import { records } from "../../shared/ledger-table.js";
import { notConnected, properties, text } from "../../shared/workspace.js";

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

export function evaluationDetail(row) {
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

// Presentation of an already-selected ledger (including historical views).
export function renderKnowledge(r) {
  return (
    records(r.knowledge, "知识记录", "没有已登记知识") +
    records(r.evaluation, "评估记录", "没有评估记录", evaluationDetail, 3) +
    notConnected(
      "尚不提供知识正文编辑、审核与注入记录、逐条样本明细对比和推广门禁。",
    )
  );
}
