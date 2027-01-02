import { e, empty, formatTime } from "../../shared/view.js";
import { notConnected, panel, properties, sourceContent } from "../../shared/workspace.js";
import { records } from "../../shared/ledger-table.js";
export { loadRadar, registerRadar } from "./controller.js";
export { renderRadarPageMuse } from "./views.js";
export { topologyEmpty } from "./model.js";

const decisions = { candidate: "候选", adopt: "建议采纳", optimize: "建议优化", implemented: "已实现",
  "in-progress": "进行中", reject: "不采纳", insufficient: "证据不足" };
const sha = value => typeof value === "string" && /^[a-f0-9]{40}$/i.test(value);
const nonempty = value => typeof value === "string" && value.trim().length > 0;
function currentPageData(source, requested) {
  const data = source?.value;
  if (source?.state !== "ready" || source.requestedRecordPage !== requested ||
      !Number.isSafeInteger(requested) || requested < 1 || requested > 10000 || !data ||
      data.history !== false || data.pageSize !== 20 || !Number.isSafeInteger(data.total) || data.total < 0 ||
      data.pageCount !== Math.max(1, Math.ceil(data.total / 20)) || data.pageCount > 10000 ||
      data.page !== Math.min(requested, data.pageCount) || !Array.isArray(data.items) ||
      data.items.length !== Math.min(20, data.total - (data.page - 1) * 20)) return null;
  const keys = new Set();
  for (const row of data.items) {
    if (row?.kind !== "radar" || !nonempty(row.key) || keys.has(row.key)) return null;
    keys.add(row.key);
  }
  return data;
}
function pager(data) {
  if (!data || data.pageCount < 2) return "";
  const link = (n, label) => `<a class="v-button" href="#radar?record=${n}">${label}</a>`;
  return `<nav class="v-actions" aria-label="技术雷达分页">${data.page > 1 ? link(data.page - 1, "上一页") : ""}${data.page < data.pageCount ? link(data.page + 1, "下一页") : ""}</nav>`;
}

// Low-level presentation for existing authorized metadata views. The native
// entry uses renderRadarPage, which independently binds scope before display.
export function renderRadar(r, currentPage) {
  return records(r.radar, "技术雷达记录", "没有雷达记录") + pager(currentPageData(r.radar, currentPage)) +
    notConnected("可读现有账本；缺少雷达图和决策归档的完整数据，登记写入保持在旧版流程内。");
}

function version(value) {
  if (sha(value)) return value.slice(0, 8).toLowerCase();
  if (typeof value === "string" && /^v?(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})$/.test(value)) return value;
  return nonempty(value) ? "已留存，未公开" : "未提供";
}
function sourceType(value) {
  if (!nonempty(value)) return "未提供";
  if (value.length > 1500) return "来源未核验";
  try {
    const u = new URL(value);
    return u.protocol === "https:" && u.hostname && !u.username && !u.password && !u.search && !u.hash
      ? "已登记网络来源" : "来源未核验";
  } catch { return "来源未核验"; }
}
function recordedAt(at) {
  const ms = typeof at === "string" && at.length <= 24 ? Date.parse(at) : NaN;
  return Number.isFinite(ms) && new Date(ms).toISOString() === at.replace(/(:\d\d)Z$/, "$1.000Z");
}
function detail(row, position) {
  const p = row.payload;
  return `<details data-radar-decision><summary>记录 ${position} · 决策：${e(decisions[p.decision])}</summary>${properties([
    ["记录版本", row.version], ["记录时间（北京时间）", formatTime(row.at)],
    ["来源类型", sourceType(p.sourceUrl)], ["来源版本", version(p.sourceVersion)],
    ["来源发布日期", "未提供"], ["适用基线", sha(p.baselineSha) ? p.baselineSha.slice(0,8).toLowerCase() : "未提供"],
    ["关联 Issue", Number.isSafeInteger(p.issueNumber) && p.issueNumber > 0 && p.issueNumber <= 1e9 ? "#" + p.issueNumber : "未提供"],
    ["决策理由", nonempty(p.reason) ? "已留存，未公开原文" : "未提供"],
  ])}</details>`;
}
export function renderRadarPage(r, requested, project, fresh) {
  const scope = fresh && nonempty(project?.id) && nonempty(project?.repo) ? JSON.stringify([project.id, project.repo]) : null;
  const content = !scope ? empty("当前项目未核验") : sourceContent(r.radar, () => {
    const data = currentPageData(r.radar, requested);
    if (!data || data.total > 1000 || data.items.some(row => row.project !== scope ||
        !/^[a-f0-9]{64}$/.test(row.key) || !Number.isSafeInteger(row.version) || row.version < 1 || row.version > 1000 ||
        !recordedAt(row.at) ||
        typeof row.payload?.decision !== "string" || !Object.hasOwn(decisions, row.payload.decision)))
      return empty("本次雷达记录未核验", "项目、决策或页号与本次读取不一致。");
    const rows = data.items.length ? data.items.map((row, i) => detail(row, (data.page - 1) * 20 + i + 1)).join("")
      : empty("本次未返回记录");
    return rows + `<p class="v-note">第 ${data.page} 页 / ${data.pageCount} · 共 ${data.total} 项。</p>` + pager(data);
  });
  return panel("技术雷达记录", content, "来源：项目本地账本。决策仅为已登记意见，不证明已上线或已执行。");
}
