// Pure helpers for the other group (HUB-UI-07-D / #100): knowledge
// lifecycle + promotion gate, radar candidates + decisions. Existing
// workbench/records only (kind=knowledge|radar|evaluation, append-only
// versions). Reference counts and radar value/evidence/cost scores have
// no backend fields yet, so they stay "未采集" here, never invented.
import { evaluationSummary } from "./v20/shared/evaluation-summary.js";

export const KR100_VIEWS = Object.freeze(["knowledge", "radar"]);
export const isKr100View = (view) => KR100_VIEWS.includes(view);

export function initialKr100State() {
  return {
    // knowledge history (all versions, newest first) + evaluation records
    knowledge: [], knowledgeTotal: 0, evaluations: [],
    knowledgeState: "idle", knowledgeError: "",
    stage: "all", knowledgeKey: "", showNewKnowledge: false,
    // radar history (all versions, newest first)
    radar: [], radarTotal: 0, radarState: "idle", radarError: "",
    decision: "all", radarKey: "", showNewRadar: false,
    busy: "",
  };
}

/** Lifecycle stages; `referenced` has no backend count yet (see header). */
export const KNOWLEDGE_STAGES = Object.freeze([
  ["all", "全部"],
  ["candidate", "候选 · 待审核"],
  ["approved", "已生效"],
  ["referenced", "被引用"],
  ["stale", "已退役"],
  ["rejected", "已拒绝"],
]);

export const KNOWLEDGE_STATUS = Object.freeze({
  candidate: ["候选 · 待审核", "warning"],
  approved: ["已生效", "success"],
  stale: ["已退役", "neutral"],
  rejected: ["已拒绝", "error"],
});

export const KNOWLEDGE_CATEGORIES = Object.freeze([
  ["fact", "事实"], ["decision", "决策"], ["pattern", "模式"],
  ["pitfall", "坑"], ["suggestion", "建议"],
]);

/** Server decision enum for radar records (workbench-records.mjs). */
export const RADAR_DECISIONS = Object.freeze([
  ["candidate", "候选", "warning"],
  ["adopt", "采纳", "success"],
  ["optimize", "优化后采纳", "info"],
  ["in-progress", "进行中", "info"],
  ["implemented", "已实现", "success"],
  ["insufficient", "暂缓 · 证据不足", "neutral"],
  ["reject", "拒绝", "error"],
]);

export const decisionMeta = (decision) =>
  RADAR_DECISIONS.find(([value]) => value === decision) || [decision, decision || "未知", "neutral"];

/** Latest version per key, preserving newest-first input order. */
export function latestByKey(records) {
  const seen = new Map();
  for (const record of records || [])
    if (!seen.has(record.key)) seen.set(record.key, record);
  return [...seen.values()];
}

export function versionsOf(records, key) {
  return (records || []).filter((r) => r.key === key)
    .sort((a, b) => b.version - a.version);
}

/**
 * Knowledge rows for a lifecycle filter. `referenced` returns [] on
 * purpose: no reference-count field exists, callers show the 待后端 note
 * instead of guessing from sourceRefs (those are evidence, not usage).
 */
export function knowledgeRows(records, stage) {
  const latest = latestByKey(records);
  if (stage === "all") return latest;
  if (stage === "referenced") return [];
  return latest.filter((r) => r.payload.status === stage);
}

export function lifecycleCounts(records) {
  const latest = latestByKey(records);
  const count = (status) => latest.filter((r) => r.payload.status === status).length;
  return {
    total: latest.length,
    candidate: count("candidate"),
    approved: count("approved"),
    stale: count("stale"),
    rejected: count("rejected"),
    referenced: null, // 未采集，待后端引用计数
  };
}

const DIFF_FIELDS = [
  ["status", "状态"], ["title", "标题"], ["statement", "正文"],
  ["category", "类别"], ["baselineSha", "适用基线"],
  ["sourceRefs", "证据引用"], ["reviewNote", "审核意见"],
  ["decision", "决策"], ["summary", "调研摘要"], ["reason", "决策理由"],
  ["sourceVersion", "来源版本"], ["issueNumber", "关联 Issue"],
];

/** Field-level diff between two record versions (real payload compare). */
export function versionDiff(current, previous) {
  if (!current || !previous) return [];
  const rows = [];
  for (const [field, label] of DIFF_FIELDS) {
    const before = previous.payload?.[field];
    const after = current.payload?.[field];
    if (JSON.stringify(before ?? null) === JSON.stringify(after ?? null)) continue;
    const show = (v) => Array.isArray(v) ? v.join(" · ") : v === null || v === undefined || v === "" ? "（空）" : String(v);
    rows.push({ field, label, before: show(before), after: show(after) });
  }
  return rows;
}

/** Evolution timeline: every knowledge version, newest first. */
export function evolutionTimeline(records, limit = 20) {
  return [...(records || [])]
    .sort((a, b) => String(b.at).localeCompare(String(a.at)) || b.version - a.version)
    .slice(0, limit)
    .map((r) => ({
      key: r.key, version: r.version, title: r.payload.title || r.key,
      status: r.payload.status, actor: r.actor, at: r.at,
    }));
}

/**
 * Promotion-gate eval evidence: latest evaluation record's baseline vs
 * candidate samples. Evaluation records are not linked to a knowledge
 * key yet, so `linked` is false and callers must say so.
 */
export function evalGate(evaluations) {
  const latest = latestByKey(evaluations)[0];
  if (!latest) return null;
  const summary = evaluationSummary(latest.payload.samples || []);
  return {
    title: latest.payload.title, at: latest.at, actor: latest.actor,
    linked: false, ...summary,
    verdict: summary.regressions > summary.improvements ? "退化多于改善"
      : summary.improvements > summary.regressions ? "改善多于退化" : "无净变化",
  };
}

const DAY = 86_400_000;

/** Radar aging from first-seen / last-update real timestamps. */
export function radarAge(records, key, now = Date.now()) {
  const versions = versionsOf(records, key);
  if (!versions.length) return null;
  const first = Date.parse(versions[versions.length - 1].at);
  const last = Date.parse(versions[0].at);
  const ageDays = Number.isFinite(first) ? Math.max(0, Math.floor((now - first) / DAY)) : null;
  const idleDays = Number.isFinite(last) ? Math.max(0, Math.floor((now - last) / DAY)) : null;
  const decision = versions[0].payload.decision;
  const open = ["candidate", "insufficient", "optimize"].includes(decision);
  return {
    ageDays, idleDays, versions: versions.length,
    level: !open ? "closed" : idleDays >= 90 ? "stale" : idleDays >= 30 ? "aging" : "fresh",
  };
}

export function radarRows(records, decision, now = Date.now()) {
  const latest = latestByKey(records);
  const rows = decision === "all" ? latest
    : decision === "aging" ? latest.filter((r) => ["aging", "stale"].includes(radarAge(records, r.key, now)?.level))
    : latest.filter((r) => r.payload.decision === decision);
  return rows.map((record) => ({ record, age: radarAge(records, record.key, now) }));
}

export function radarCounts(records, now = Date.now()) {
  const latest = latestByKey(records);
  const count = (d) => latest.filter((r) => r.payload.decision === d).length;
  return {
    total: latest.length,
    candidate: count("candidate"),
    adopted: count("adopt") + count("optimize") + count("in-progress") + count("implemented"),
    deferred: count("insufficient"),
    withIssue: latest.filter((r) => r.payload.issueNumber).length,
    aging: latest.filter((r) => ["aging", "stale"].includes(radarAge(records, r.key, now)?.level)).length,
  };
}

/** Issue link only when the snapshot repo really is owner/name. */
export function issueUrl(repo, issueNumber) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo || "") || !Number.isSafeInteger(issueNumber))
    return "";
  return `https://github.com/${repo}/issues/${issueNumber}`;
}
