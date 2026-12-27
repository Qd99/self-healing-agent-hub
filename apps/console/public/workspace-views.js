/** Shared console workspace components, using the existing API v1 snapshots. */
import { icon } from "./icons.js";
import { escapeHtml as e } from "./model.js";
import { uiButton, uiEmpty, uiStatus, uiSearch } from "./ui.js";
import { note, props } from "./workbench-view-kit.js";
import {
  ACTIVITY_PAGE_SIZES,
  jenkinsSource,
  workspaceExecution,
  workspacePageNumbers,
} from "./workspace-model.js";

const workspaceTime = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});
const time = (value) => {
  const date = new Date(value || "");
  return Number.isFinite(+date) ? workspaceTime.format(date) : "未提供";
};
const progress = (value, compact = false) =>
  value === null
    ? '<span class="task-progress-unknown">未回传进度</span>'
    : `<span class="task-progress-meter${compact ? " is-compact" : ""}"><progress max="100" value="${e(value)}" aria-label="服务端记录的任务进度"></progress><span>${e(value)}%</span></span>`;
export function renderWorkspaceExecutionInline(entry, state) {
  const v = workspaceExecution(entry, state);
  return `<span class="v20-execution-inline" title="${e(v.message)}">${v.stale ? "快照 · " : ""}${e(v.label)}</span>`;
}
export function renderWorkspaceTaskProgress(entry, state) {
  return `<div class="v20-task-progress">${progress(workspaceExecution(entry, state).progress, true)}</div>`;
}
export function renderWorkspaceExecutionDetail(entry, state) {
  const v = workspaceExecution(entry, state);
  const demo = state.mode === "demo";
  const source = demo
    ? "开发样例"
    : v.stale
      ? "最近快照 · 非实时"
      : v.observedAt
        ? "服务端快照"
        : "快照时间未提供";
  const leaseLabel = {
    missing: "未提供",
    unverified: "缺少快照时间，未核对",
    expired: "截至快照已到期",
    valid: "截至快照未到期",
  }[v.leaseState];
  return `<section class="task-execution-detail" aria-label="当前执行记录">
    <header class="spread"><h3>执行状态</h3>${uiStatus({ label: source, tone: v.stale ? "warning" : "neutral" })}</header>
    <div class="row">${icon(v.active && v.observedAt ? "Activity" : v.attention ? "CircleAlert" : "Workflow", 17)}<strong>${e(v.label)}</strong></div>
    ${note(v.message)}
    <div class="spread task-execution-progress"><span>服务端进度</span>${progress(v.progress)}</div>
    ${props([
      ["服务端阶段", v.phase],
      ["租约 Worker", v.workerId],
      ["租约状态", leaseLabel],
      ["租约到期（北京时间）", time(v.leaseExpiresAt)],
      ["快照时间（北京时间）", time(v.observedAt)],
    ])}
    ${note(demo ? "开发样例，不执行真实任务。" : "租约以快照时刻为准。沿用现有 15 秒后台快照轮询；编辑、确认和断线时不强制刷新。Worker 心跳只续租，部分阶段与模型用量由 Worker 独立回传。")}
    ${v.lastStep ? `<div class="task-execution-history"><span>最后列出的回传步骤 · ${v.traceCount} 项</span><strong>${e(v.lastStep.title)}</strong><span>${e(v.lastStep.status)} · 历史记录，不代表当前操作</span></div>` : note("尚无回传步骤。")}
    ${uiButton({ label: "全链路观测", icon: "Activity", action: "wb-open-trace", attrs: `id="task-execution-open-trace" data-id="${e(entry.task?.id ?? "")}"`, variant: "ghost" })}
    ${
      entry.observation?.events?.length
        ? `<div class="task-execution-history"><span>近期观测 · 内存缓冲 · 非门禁证据</span>${entry.observation.events
            .slice(-5)
            .map(
              (x) =>
                `<p>${e(x.stage)} · ${e(x.state)} · ${time(x.observedAt)}</p>`,
            )
            .join("")}</div>`
        : ""
    }
  </section>`;
}

export function renderWorkspacePager(list, prefix, { classic = false } = {}) {
  if (!["task", "activity", "jenkins"].includes(prefix)) return "";
  const task = prefix === "task";
  const { page, pageCount, pageSize, start, end, total } = list;
  const sizeId = `${prefix}-page-size`;
  const action = `${prefix}-page`;
  const sizes = prefix === "activity" ? ACTIVITY_PAGE_SIZES : [10, 20, 50];
  const unit = task ? "项" : "条";
  const label = task
    ? "任务"
    : prefix === "jenkins"
      ? "Jenkins 导入记录"
      : "操作记录";
  const options = sizes
    .map(
      (size) =>
        `<option value="${size}" ${size === pageSize ? "selected" : ""}>${size}${classic ? ` ${unit}` : ""}</option>`,
    )
    .join("");
  const select = `<select class="ui-select-input" id="${sizeId}" name="${sizeId}">${options}</select>`;
  const edge = (prev) =>
    `<button type="button" id="${prefix}-page-${prev ? "prev" : "next"}" class="ui-icon-button tl-icon-button" data-action="${action}" data-page="${prev ? Math.max(1, page - 1) : Math.min(pageCount, page + 1)}" aria-label="${prev ? "上一页" : "下一页"}" ${(prev ? page <= 1 : page >= pageCount) ? "disabled" : ""}>${prev && classic ? icon("ArrowLeft", 13) : icon(prev ? "ChevronLeft" : "ChevronRight", 15)}</button>`;
  const pageButtons = workspacePageNumbers(page, pageCount)
    .map((number) =>
      number === "gap"
        ? `<span${classic ? ' class="tl-page-gap"' : ""} aria-hidden="true">…</span>`
        : `<button type="button" id="${prefix}-page-${number}" class="ui-icon-button tl-page-button ${number === page ? "is-current" : ""}" data-action="${action}" data-page="${number}" aria-label="第 ${number} 页" ${number === page ? 'aria-current="page"' : ""}>${number}</button>`,
    )
    .join("");
  const nav = `<nav${classic ? ' class="tl-page-buttons"' : ""} aria-label="${label}分页">${edge(true)}${pageButtons}${edge(false)}</nav>`;
  if (classic) {
    return `<footer class="tl-pagination"><div class="tl-pagination-summary" role="status" aria-live="polite"><span><strong>${start}–${end}</strong> / ${total} ${unit}</span></div><div class="tl-pagination-controls"><label class="tl-page-size" for="${sizeId}"><span>每页</span>${select}</label>${nav}</div></footer>`;
  }
  return `<footer class="v20-pager ${task ? "tl-pagination" : "adm-pagination"}"><div role="status" aria-live="polite">显示 ${start}–${end} 条，共 ${total} 条</div><div class="v20-pager-controls"><label class="v20-page-size" for="${sizeId}">每页 ${select}</label>${nav}</div></footer>`;
}

function failedBuildKey(entry) {
  if (
    entry.status?.status !== "failed" ||
    entry.reconciliation?.status === "required" ||
    entry.execution?.cancelRequested ||
    entry.reviewState === "pending"
  )
    return null;
  const source = jenkinsSource(entry);
  if (
    source?.kind !== "jenkins" ||
    typeof source.sourceId !== "string" ||
    !source.sourceId.trim() ||
    typeof source.jobName !== "string" ||
    !source.jobName.trim() ||
    !Number.isSafeInteger(source.buildNumber) ||
    source.buildNumber < 1
  )
    return null;
  return JSON.stringify([
    source.sourceId,
    source.generation,
    source.jobName,
    source.buildNumber,
    source.eventId,
    source.buildUrl,
    source.repo,
    source.branch,
    source.commitSha,
  ]);
}

function attentionGroups(entries) {
  const groups = [];
  const builds = new Map();
  for (const entry of entries) {
    const key = failedBuildKey(entry);
    const members = builds.get(key);
    if (members) members.push(entry);
    else {
      const group = [entry];
      groups.push(group);
      if (key) builds.set(key, group);
    }
  }
  return groups;
}

function buildGroup(members, expandedBuildTasks) {
  const latest = members[0];
  const source = jenkinsSource(latest);
  const open = expandedBuildTasks?.size && members.some(({ task }) => expandedBuildTasks.has(task.id));
  return `<details class="home-build-group"${open ? " open" : ""}>
    <summary>
      <strong>Jenkins ${e(source.jobName)} #${source.buildNumber}</strong>
      <span class="home-failure-count">${members.length} 项失败</span>
      <small>最近创建 ${time(latest.task.metadata.createdAt)}</small>
      <span class="home-detail-link">任务明细 ${icon("ChevronDown", 13)}</span>
    </summary>
    <div class="home-build-members">${members
      .map(
        ({ task, title }) =>
          `<button type="button" data-action="open-task" data-id="${e(task.id)}" title="${e(title)}">
        <code>${e(task.id)}</code><span>${time(task.metadata.createdAt)}</span>${icon("ChevronRight", 12)}
      </button>`,
      )
      .join("")}</div>
  </details>`;
}

function attentionRow(entry, state) {
  const v = workspaceExecution(entry, state);
  const review =
    entry.reviewState === "pending" &&
    entry.reconciliation?.status !== "required" &&
    !entry.execution?.cancelRequested &&
    !v.terminal;
  return `<button type="button" class="v20-attention-row" data-action="${review ? "select-approval" : "open-task"}" data-id="${e(entry.task.id)}"><span class="v20-attention-mark ${entry.status?.status === "failed" ? "is-failed" : ""}"></span><span><strong>${e(v.label)}</strong><small>${e(entry.title)} · ${e(entry.task.id)}</small></span>${icon("ChevronRight", 14)}</button>`;
}

export function renderWorkspaceAttention(newestFirst, state) {
  const urgency = (entry) =>
    entry.reconciliation?.status === "required"
      ? 0
      : entry.execution?.cancelRequested
        ? 1
        : entry.reviewState === "pending"
          ? 2
          : 3;
  const entries = newestFirst
    .filter((entry) => workspaceExecution(entry, state).attention)
    .sort((a, b) => urgency(a) - urgency(b));
  const groups = attentionGroups(entries);
  const visible = groups.slice(0, 4);
  const remaining =
    entries.length - visible.reduce((n, group) => n + group.length, 0);
  return `<section class="report-card ui-card v20-attention" aria-label="需要处理"><header class="v20-section-head"><h2>需要处理 <span class="v20-small-count">${entries.length} 项任务</span></h2>${uiButton({ label: "全部任务", icon: "ArrowUpRight", action: "navigate", attrs: 'data-view="tasks"', variant: "ghost" })}</header>
    ${groups.length < entries.length ? `<p class="home-attention-scope">全部历史 · 重复失败按构建归并，共 ${groups.length} 组</p>` : ""}
    ${
      entries.length
        ? visible
            .map((group) =>
              group.length > 1
                ? buildGroup(group, state.expandedBuildTasks)
                : attentionRow(group[0], state),
            )
            .join("")
        : '<p class="v20-observation-note">当前项目暂无待处理任务。</p>'
    }
    ${remaining ? `<p class="v20-observation-note">另有 ${remaining} 项任务，可在任务列表查看。</p>` : ""}
  </section>`;
}
export function renderWorkspaceEngines(state, engineName) {
  const s = state.snapshot,
    groups = new Map();
  const stale = Boolean(state.error || s.storage?.status === "read-only");
  for (const entry of s.tasks) {
    if (!groups.has(entry.engineId)) groups.set(entry.engineId, []);
    groups.get(entry.engineId).push(entry);
  }
  const statusLabels = {
    unavailable: "暂无在线执行器",
    idle: "可领取任务",
    running: "运行中",
    error: "连接异常",
  };
  return `<section class="v20-engine-workspace" aria-label="执行引擎"><div class="v20-engine-intro"><div><h2>引擎与任务</h2><p>${state.mode === "demo" ? "开发样例" : stale ? "最近快照 · 不保证在线" : "管理服务快照"} · ${time(s.generatedAt)}（北京时间）</p></div>${uiButton({ label: "刷新", icon: "RefreshCw", action: "refresh", loading: state.loading || state.refreshing })}</div>
    ${
      s.engines.length
        ? s.engines
            .map((engine) => {
              const active = (groups.get(engine.id) || []).filter(
                (entry) =>
                  ["running", "pending"].includes(entry.status?.status) &&
                  entry.reviewState !== "pending",
              );
              const running = active.filter(
                (entry) => entry.status.status === "running",
              );
              const label = Object.hasOwn(statusLabels, engine.status)
                ? statusLabels[engine.status]
                : "状态未知";
              return `<article class="v20-engine-row"><header><div><h3>${e(engineName(engine.id))}</h3><p>${e(engine.type || "未提供类型")} · ${e(engine.model || "未配置模型")}</p></div>${uiStatus({ label: stale ? "快照 · " + label : label, tone: stale ? "warning" : engine.status === "running" ? "info" : engine.status === "idle" ? "success" : engine.status === "error" ? "error" : "neutral" })}</header>
        <div class="v20-engine-layout"><section><h4>任务分配 <span>${running.length} 运行 · ${active.length - running.length} 排队</span></h4>${
          active.length
            ? active
                .slice(0, 5)
                .map((entry) => {
                  const v = workspaceExecution(entry, state);
                  return `<button type="button" class="v20-engine-task" data-action="open-task" data-id="${e(entry.task.id)}"><span><strong>${e(entry.title)}</strong><small>${e(v.label)} · ${e(v.workerId || "未提供租约 Worker")}</small></span>${icon("ChevronRight", 14)}</button>`;
                })
                .join("")
            : '<p class="v20-observation-note">没有已分配的运行或排队任务。</p>'
        }
        ${active.length > 5 ? `<p class="v20-observation-note">另有 ${active.length - 5} 条任务。</p>` : ""}${uiButton({ label: "查看全部任务", action: "navigate", attrs: 'data-view="tasks"', variant: "ghost" })}</section>
        <section class="v20-engine-properties"><h4>连接与配置</h4><dl><div><dt>引擎 ID</dt><dd class="mono">${e(engine.id)}</dd></div><div><dt>最近通信判定</dt><dd>${e(engine.message || "未提供")}</dd></div><div><dt>关联规则</dt><dd>${uiButton({ label: `${s.rules.filter((rule) => rule.processor?.engine === engine.id).length} 条规则`, action: "navigate", attrs: 'data-view="rules"', variant: "ghost" })}</dd></div></dl></section></div></article>`;
            })
            .join("")
        : uiEmpty({
            title: "尚无引擎配置",
            description: "连接管理服务后读取真实配置。",
          })
    }
    <p class="v20-observation-note">当前接口提供引擎级在线判定及任务租约，不提供完整 Worker 清单、CPU、内存、并发上限或独立心跳时间；不将配置存在当作在线。</p></section>`;
}
export function renderWorkspaceConnectionContext(state) {
  const s = state.snapshot;
  const label =
    state.mode === "demo"
      ? "开发预览"
      : state.loading
        ? "读取中"
        : state.error
          ? "最近读取异常"
          : s && !state.authRequired
            ? "管理配置已读取"
            : "未连接";
  return `<div class="v20-connection-context"><div><strong>工作空间</strong><span>${e(s?.project?.repo || "尚未读取项目")}</span></div><div>${uiStatus({ label, tone: state.error ? "warning" : "neutral" })}<small>${s?.apiVersion === 1 ? "API v1 · " : ""}${time(s?.generatedAt)}（北京时间）</small></div></div>`;
}

/** Use the same search primitive and existing input IDs in both table workspaces. */
export function renderWorkspaceSearch({ kind, value, className = "" }) {
  if (!["task", "activity"].includes(kind)) return "";
  const task = kind === "task";
  return uiSearch({
    id: task ? "task-search" : "activity-search",
    value: value || "",
    label: task ? "搜索任务、ID、文件或分支" : "搜索操作记录",
    placeholder: task ? "搜索任务…" : "搜索操作、对象或操作者…",
    className,
  });
}
