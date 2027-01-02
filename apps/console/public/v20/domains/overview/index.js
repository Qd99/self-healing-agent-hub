import { e, formatTime } from "../../shared/view.js";
import { projectScope } from "../../shared/project-scope.js";
export { overviewPageModel } from "./model.js";
export { overviewState } from "./controller.js";
export { renderOverviewPage } from "./views.js";

// Count identifiable tasks bound to this project, not same-repository history.
// Duplicate IDs within this scope do not yield an unambiguous task.
function boundCount(snapshot) {
  const scope = projectScope(snapshot?.project);
  if (!scope || !Array.isArray(snapshot?.tasks)) return null;
  const ids = new Set(), duplicates = new Set();
  for (const row of snapshot.tasks) {
    const id = row?.task?.id;
    if (row?.deliveryBinding?.projectScope !== scope || typeof id !== "string" || !id.trim()) continue;
    if (ids.has(id)) duplicates.add(id);
    ids.add(id);
  }
  return ids.size - duplicates.size;
}

function utc(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  const iso = new Date(ms).toISOString();
  return iso === value.replace(/(:\d\d)Z$/, "$1.000Z") ? iso : null;
}

const showTime = (value) => value
  ? `<time datetime="${e(value)}">${e(formatTime(value))} 北京时间</time>`
  : "未提供";
const states = {
  loading: "正在读取", unconfigured: "未配置", forbidden: "无权读取",
  missing: "入口未接入", error: "读取失败",
};

export function renderOverviewSources(snapshot, autoloop, { fresh, legacy = false }) {
  const count = fresh ? boundCount(snapshot) : null;
  const hubAt = fresh ? utc(snapshot?.generatedAt) : null;
  const ready = !legacy && fresh && autoloop?.state === "ready" && autoloop.value?.source === "autoloop";
  const observed = ready ? utc(autoloop.value.observedAt) : null;
  // The existing connector uses the epoch as its missing upstream clock.
  const autoAt = observed === "1970-01-01T00:00:00.000Z" ? null : observed;
  const autoState = legacy ? "此入口未读取" : !fresh ? "会话未确认" : ready ? "已读取连接器快照"
    : Object.hasOwn(states, autoloop?.state) ? states[autoloop.state] : "未取得可核读数";
  const scopeNote = legacy ? "原工作台统计按同仓历史及所选时间范围。" : "原工作台总量来自管理快照，趋势按任务创建时间分桶。";
  const gap = hubAt && autoAt ? ` 两个观测时刻相差 ${Math.abs(Date.parse(hubAt) - Date.parse(autoAt)) / 1000} 秒。` : "";
  return `<section data-overview-sources aria-label="来源与观测口径" class="${legacy ? "ui-card" : "v-plane"}"><dl class="v-properties">
    <div data-overview-source="hub"><dt>Hub 管理快照</dt><dd>已绑定任务：${count === null ? "未核实" : count + " 项"} · 生成时间：${showTime(hubAt)}</dd></div>
    <div data-overview-source="autoloop"><dt>Autoloop 连接器</dt><dd>${autoState} · 观测时间：${showTime(autoAt)}</dd></div>
    </dl><p class="v-note">${scopeNote} 连接器数据另列，不合计两源。${gap}</p></section>`;
}
