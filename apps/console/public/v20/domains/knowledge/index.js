import { e, empty, formatTime } from "../../shared/view.js";
import { listTable, panel, properties, sourceContent, text } from "../../shared/workspace.js";
import { evaluationDetail } from "./views.js";
export { renderKnowledge } from "./views.js";
export { loadKnowledge, saveKnowledgeDoc } from "./controller.js";
export { renderKnowledgeMusePage } from "./muse-views.js";
export { filterDocs } from "./model.js";

const categories = { fact: "事实", decision: "决策", pattern: "模式", pitfall: "常见问题", suggestion: "建议" };
const statuses = { candidate: "候选", approved: "已审核", stale: "已失效", rejected: "已拒绝" };
const number = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const pagePattern = /^(?:[1-9]\d{0,3}|10000)$/;

export function knowledgePages(record) {
  const values = typeof record === "string" ? record.split(":") : [];
  if (values.length > 0 && values.length <= 2 && values.every(v => pagePattern.test(v)))
    return { knowledge: Number(values[0]), evaluation: Number(values[1] ?? values[0]) };
  return { knowledge: 1, evaluation: 1 };
}

// A returned page may be legitimately clamped by the store. Its request and
// all current keys still belong to exactly one selected project and kind.
function boundPage(source, kind, requested, scope) {
  if (source?.state !== "ready" || !scope || source.requestedRecordPage !== requested) return null;
  const v = source.value;
  if (!v || v.history !== false || v.pageSize !== 20 || !number(v.total, 0, 1000) ||
      v.pageCount !== Math.max(1, Math.ceil(v.total / 20)) || v.page !== Math.min(requested, v.pageCount) ||
      !Array.isArray(v.items) || v.items.length !== Math.min(20, v.total - (v.page - 1) * 20)) return null;
  const keys = new Set();
  for (const row of v.items) {
    if (!row || row.project !== scope || row.kind !== kind || typeof row.key !== "string" ||
        row.key !== row.key.trim() || !row.key || row.key.length > 120 || keys.has(row.key) ||
        !number(row.version, 1, 1000) || !row.payload || typeof row.payload !== "object" ||
        Array.isArray(row.payload)) return null;
    keys.add(row.key);
  }
  return v;
}

const label = (map, value) => typeof value === "string" && Object.hasOwn(map, value) ? map[value] : "未提供";
function metadata(row) {
  const p = row.payload;
  const refs = Array.isArray(p.sourceRefs) && number(p.sourceRefs.length, 1, 20) &&
    p.sourceRefs.every(ref => typeof ref === "string" && ref.trim() && ref.length <= 300) ? p.sourceRefs.length : null;
  const sha = typeof p.baselineSha === "string" && /^[a-f0-9]{40}$/.test(p.baselineSha) ? p.baselineSha.slice(0, 8) : "未提供";
  return `<details data-knowledge-metadata><summary>记录依据</summary>${properties([
    ["类别", label(categories, p.category)], ["审核状态", label(statuses, p.status)],
    ["来源引用数", refs ?? "未核验"], ["适用基线", sha],
  ])}</details>`;
}

function pager(kind, data, pages) {
  const link = (n, title) => {
    const both = { ...pages, [kind]: n };
    return `<a class="v-button" href="#knowledge?record=${both.knowledge}:${both.evaluation}">${title}</a>`;
  };
  return `<nav class="v-pagination" aria-label="${kind === "knowledge" ? "知识" : "评估"}分页"><span>第 ${data.page} / ${data.pageCount} 页 · 本次读取共 ${data.total} 条</span><div class="v-actions">${data.page > 1 ? link(data.page - 1, "上一页") : ""}${data.page < data.pageCount ? link(data.page + 1, "下一页") : ""}</div></nav>`;
}

export function renderKnowledgePage(resources, project, requested, fresh) {
  const scope = fresh && typeof project?.id === "string" && project.id.trim() && typeof project.repo === "string" && project.repo.trim()
    ? JSON.stringify([project.id, project.repo]) : null;
  const kinds = ["knowledge", "evaluation"];
  const data = {}, pages = { ...requested };
  for (const kind of kinds) {
    data[kind] = boundPage(resources[kind], kind, requested[kind], scope);
    if (data[kind]) pages[kind] = data[kind].page;
  }
  return kinds.map(kind => {
    const knowledge = kind === "knowledge", value = data[kind];
    const body = !scope ? empty("当前项目快照未核验") : sourceContent(resources[kind], () => {
      if (!value) return empty("本次记录未核验", "项目、记录类型或分页回执不一致，请重新读取。");
      return listTable(["版本", "记录时间", knowledge ? "知识依据" : "导入对照"],
        value.items.map(row => [text(row.version), e(formatTime(row.at)), knowledge ? metadata(row) : evaluationDetail(row)]),
        "本次未返回记录") + pager(kind, value, pages);
    });
    return panel(knowledge ? "知识记录" : "评估记录", `<div data-knowledge-ledger="${kind}">${body}</div>`,
      knowledge ? "项目本地账本；审核意见不代表执行或注入。" : "仅为导入的评估样本，不代表独立评估或推广授权。");
  }).join("");
}
