import { formatTime } from "../../shared/view.js";
import { field, listTable, panel, submit, text } from "../../shared/workspace.js";
import { actionPresentation, activitySources, activityScopeSummary } from "../../shared/activity-ledger.js";

const levels = { info: "信息", success: "成功", warning: "警告", error: "错误" };
const reference = (value) => typeof value === "string" && /^[A-Za-z0-9._:-]{1,160}$/.test(value);
const pageSize = 20;
function timestamp(at) {
  if (typeof at !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(at)) return null;
  const ms = Date.parse(at);
  return Number.isFinite(ms) && new Date(ms).toISOString() === at.replace(/(:\d\d)Z$/, "$1.000Z") ? ms : null;
}

export function activityPageModel(snapshot, { auditScope = "current", auditQuery = "", auditPage = 1 } = {}) {
  const sources = activitySources(snapshot);
  const scope = auditScope === "history" ? "history" : "current";
  const source = sources[scope], query = auditQuery.trim().toLowerCase();
  const rows = source.map((record) => {
    const ms = timestamp(record.at);
    const at = ms === null ? "未提供" : formatTime(record.at);
    const action = actionPresentation(record.action);
    const type = action?.[0] ?? "其他操作";
    const level = typeof record.level === "string" && Object.hasOwn(levels, record.level) ? levels[record.level] : "未提供";
    const object = reference(record.taskId) ? "任务" : reference(record.ruleId) ? "规则" : "未提供";
    return { ms, cells: [at, type, level, object] };
  }).filter(({ cells }) => !query || cells.some((cell) => cell.toLowerCase().includes(query)))
    .sort((a, b) => (b.ms ?? -Infinity) - (a.ms ?? -Infinity));
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  const page = Math.min(Number.isSafeInteger(auditPage) && auditPage > 0 ? auditPage : 1, pages);
  return { sources, scope, page, pages, total: rows.length, items: rows.slice((page - 1) * pageSize, page * pageSize) };
}

export function renderAudit(snapshot, options = {}) {
  const model = options.model ?? activityPageModel(snapshot, options);
  const { scope, sources, page, pages, items } = model;
  const ready = sources.available && (scope === "history" || sources.bound);
  const empty = !ready ? "尚未取得可核对的操作记录" : sources[scope].length
    ? "本范围没有匹配的操作记录" : scope === "current" ? "当前项目没有已绑定的操作记录" : "本次快照没有归属未核验的历史记录";
  const toggle = (key, label) => `<button class="v-button" type="button" data-action="audit-scope" data-scope-key="${key}" aria-pressed="${scope === key}">${label}</button>`;
  const turn = (n, label, disabled) => `<button type="button" class="v-button" data-action="audit-page" data-page="${n}"${disabled ? " disabled" : ""}>${label}</button>`;
  const body = `<div data-activity-ledger>${activityScopeSummary(sources)}<div class="v-actions" role="group" aria-label="记录来源">${toggle("current", "当前项目")}${toggle("history", "归属未核验的历史")}</div>
    <form class="v-inline" data-local="audit">${field("query", "搜索当前快照中的所选范围", options.auditQuery ?? "")}${submit("筛选")}</form>
    ${listTable(["时间", "类型", "级别", "关联类别"],items.map(({ cells }) => cells.map(value => text(value))),empty)}
    <nav class="v-pagination" aria-label="本地记录分页"><span>第 ${page} / ${pages} 页${ready ? " · 匹配 " + model.total + " 条" : ""}</span>
    <div class="v-actions">${turn(page - 1, "上一页", page === 1)}${turn(page + 1, "下一页", page === pages)}</div></nav></div>`;
  return panel("Hub 操作记录", body) +
    panel("Autoloop 执行记录", options.views?.renderAutoloopRuns?.(options.autoloop) ?? "", "来自独立的 Autoloop 工作台，不与 Hub 操作记录合计。");
}
export { activityMuseModel, exportActivity } from "./model.js";
export { renderActivityPage } from "./views.js";
export { activityFeed } from "./controller.js";
