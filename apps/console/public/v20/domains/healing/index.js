import { e, empty, formatTime } from "../../shared/view.js";
import { listTable, notConnected, panel, text } from "../../shared/workspace.js";
import { recordedUtcMs, repairAssociations, repairStates } from "../../shared/repair-associations.js";

const when = (value) => e(formatTime(value));
const taskLink = (entry, taskHref) => `<a href="${e(taskHref(entry.task.id))}">${text(entry.title)}</a>`;

function linked(s, taskHref) {
  const evidence = repairAssociations(s);
  const body = !evidence.available ? empty("无法核对当前项目的任务与关联记录") :
    listTable(["任务","当前任务状态","关联记录数","最近关联时间"], evidence.rows.map((row) => [
      `<a href="${e(taskHref(row.taskId))}" title="${e(row.taskId)}">${e(typeof row.taskId === "string" && row.taskId.length > 8 ? row.taskId.slice(0, 8) : row.taskId)}</a>`,text(repairStates[row.state]),text(row.count),when(row.at),
    ]), "本次快照没有可核对的修复任务关联");
  return panel("已关联的告警修复任务", body + (evidence.total > 20 ?
    `<p class="v-note">显示前 20 项，当前快照共 ${evidence.total} 项。</p>` : ""),
    "来源：当前项目的监控关联记录。关联不代表已恢复。");
}

const recordedFailures = new Map([
  ["BASELINE_NOT_REPRODUCED", "基线检查未复现原失败"],
  ["MODEL_NO_CANDIDATE", "未产生候选改动"],
  ["BASE_MOVED", "原基线分支已变化"],
]);

function healingStatus(entry) {
  const state = entry.status?.status;
  if (state !== "failed") return text(state);
  const result = entry.result;
  const hasFields = (value, keys) => value !== null && typeof value === "object" &&
    !Array.isArray(value) && keys.every((key) => Object.hasOwn(value, key));
  const code = hasFields(entry, ["task", "result"]) && hasFields(entry.task, ["id"]) &&
    typeof entry.task.id === "string" && entry.task.id.trim().length > 0 &&
    hasFields(result, ["taskId", "success", "action", "error"]) && result.taskId === entry.task.id &&
    result.success === false && result.action === "failed" && hasFields(result.error, ["code"])
    ? result.error.code : null;
  const reason = recordedFailures.has(code) ? `${recordedFailures.get(code)}（${code}）` : "未提供可识别的原因";
  return `${text(state)}<small>记录原因：${e(reason)}</small>`;
}

function sourceObservationMs(value) {
  if (typeof value !== "string" || (value.length !== 20 && value.length !== 24))
    return NaN;
  return recordedUtcMs(value);
}

function sourceDeliveries({ task, triggerEvent: event }) {
  const payload = task.payload;
  const context = payload?.context;
  const source = context?.source;
  if (task.type !== "ci-failure" || source?.kind !== "jenkins" || context.retryOf !== undefined)
    return "";

  // Only the original import owns a delivery receipt. Retry tasks share the source.
  const present = (value) => typeof value === "string" && value.trim() !== "";
  const digest = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
  if (
    context.retryCount !== 0 || source.result !== "FAILURE" ||
    ![source.sourceId, source.generation, source.jobName, source.buildUrl, source.repo, source.branch].every(present) ||
    !Number.isSafeInteger(source.buildNumber) || source.buildNumber < 1 ||
    source.repo !== payload.repo || source.branch !== payload.branch ||
    source.buildUrl !== context.ciJobUrl || source.commitSha !== context.commitSha ||
    typeof source.commitSha !== "string" || !/^[0-9a-f]{40}$/.test(source.commitSha) ||
    !digest(source.eventId) || !digest(event?.fingerprint) ||
    !Number.isSafeInteger(event.count) || event.count < 1 ||
    event.firstSeenAt !== source.observedAt ||
    !(sourceObservationMs(event.lastSeenAt) >= sourceObservationMs(event.firstSeenAt))
  ) return "<small>来源投递记录未提供</small>";

  return `<details><summary>本来源已记录${event.count}次投递（含首次）</summary><small>首次观测：${when(event.firstSeenAt)} · 最近观测：${when(event.lastSeenAt)}</small></details>`;
}

export function renderHealing(s, { taskHref, autoloop, views = {} } = {}) {
  const rows = s.tasks;
  return (
    linked(s, taskHref) + panel(
      "任务执行记录",
      listTable(
        ["任务", "类型", "当前状态", "外部结果"],
        rows
          .slice(0, 100)
          .map((x) => [
            taskLink(x, taskHref) + sourceDeliveries(x),
            text(x.task.type),
            healingStatus(x),
            text(x.reconciliation?.status, "无核对记录"),
          ]),
        "没有任务记录",
      ),
    ) +
    panel(
      "Autoloop 待处理事项",
      views.renderAutoloopCards?.(autoloop),
      "人工决策项；不等于 Hub 审批，也不代表已恢复。",
    ) +
    notConnected(
      "故障指纹、故障合并、恢复历史及独立复诊没有对应的现役读取接口。任务完成不等于已恢复。",
    )
  );
}
export { loadHealing, ackAlert, resolveAlert, escalateAlert, silenceAlert, repairFinding } from "./controller.js";
export { renderHealingPage } from "./views.js";
export { healingPageModel } from "./model.js";
