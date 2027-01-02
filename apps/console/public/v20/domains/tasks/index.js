export { taskRows, taskDetail, overviewModel, taskListModel } from "./model.js";
export { renderOverview, renderTasks, renderTaskDetail } from "./views.js";
export {
  renderCreateTask,
  renderTaskOperations,
  taskOffers,
} from "./actions.js";
export { projectTaskList, renderProjectTasks } from "./project-list.js";
import { taskListModel, taskRows } from "./model.js";
import { e, formatTime } from "../../shared/view.js";
import { can } from "../../shared/can.js";
import { taskOffers } from "./actions.js";

export const LEASE_LABELS = Object.freeze({
  diagnose: "诊断中",
  execute: "执行中",
  reconcile: "租约过期·待核对",
  blocked: "被上游核对阻断",
});

export function leaseState(item) {
  if (item?.execution?.blockedByReconciliation) return "blocked";
  if (item?.reconciliation?.status === "required") return "reconcile";
  if (item?.status?.status === "running" && item.execution?.phase === "execute")
    return "execute";
  if (item?.status?.status === "running" && item.execution?.phase === "diagnose")
    return "diagnose";
  return null;
}

export function museTaskRows(snapshot) {
  const tasks = (snapshot?.tasks ?? []).filter((item) => item?.task?.id);
  const scoped = snapshot ? { ...snapshot, tasks } : snapshot;
  const byId = new Map(tasks.map((item) => [item.task.id, item]));
  return taskRows(scoped).map((row) => {
    const item = byId.get(row.id);
    const lease = leaseState(item);
    return {
      ...row,
      lease,
      leaseLabel: lease ? LEASE_LABELS[lease] : "",
      workerId: item?.execution?.workerId ?? null,
      leaseExpiresAt: item?.execution?.leaseExpiresAt ?? null,
      blocked: Boolean(item?.execution?.blockedByReconciliation),
      reconcileRequired: item?.reconciliation?.status === "required",
      createdAt: item?.task?.metadata?.createdAt ?? null,
      startedAt: item?.status?.startedAt ?? null,
      completedAt: item?.status?.completedAt ?? null,
      diff: item?.diff ?? [],
      files: (item?.diff ?? []).map((file) => file.path).filter(Boolean),
      history: item?.approvalFlow?.history ?? item?.trace ?? [],
      verification: item?.verification ?? null,
      raw: item,
    };
  });
}

export function museTaskList(snapshot, ui = {}) {
  const base = taskListModel(snapshot, {
    query: ui.query ?? "",
    scope: ui.scope ?? "all",
    page: ui.page ?? 1,
    pageSize: ui.pageSize ?? 20,
  });
  const day = typeof ui.day === "string" ? ui.day : "";
  const rows = museTaskRows(snapshot).filter((row) => {
    if (!day) return true;
    const created = row.createdAt;
    if (typeof created !== "string" || !Number.isFinite(Date.parse(created))) return false;
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date(created)) === day;
  });
  const filteredBase = day
    ? taskListModel(
        {
          ...snapshot,
          tasks: (snapshot?.tasks ?? []).filter((item) =>
            rows.some((row) => row.id === item?.task?.id),
          ),
        },
        {
          query: ui.query ?? "",
          scope: ui.scope ?? "all",
          page: ui.page ?? 1,
          pageSize: ui.pageSize ?? 20,
        },
      )
    : base;
  const ids = new Set(filteredBase.items.map((row) => row.id));
  return {
    ...filteredBase,
    items: rows.filter((row) => ids.has(row.id)),
    all: rows,
    view: ["list", "board", "gantt"].includes(ui.view) ? ui.view : "list",
  };
}

export function exportSummary(rows) {
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    state: row.statusLabel,
    lease: row.leaseLabel,
    engine: row.engineName,
  }));
}

export function tasksPageState(snapshot, ui) {
  return {
    model: museTaskList(snapshot, ui),
    selectedRow: ui.taskId
      ? museTaskRows(snapshot).find((row) => row.id === ui.taskId) || null
      : null,
    canCreate: can(snapshot, "trigger"),
  };
}

export function retryBlocked(item) {
  return (
    item?.reconciliation?.status === "required" ||
    Boolean(item?.execution?.blockedByReconciliation)
  );
}

const views = [
  ["list", "☰ 列表"],
  ["board", "▦ 看板"],
  ["gantt", "≋ 瀑布"],
];
const scopes = [
  ["all", "全部"],
  ["running", "运行中"],
  ["attention", "需关注"],
  ["queued", "排队中"],
  ["ended", "已结束"],
];

function leaseBadge(row) {
  return row.leaseLabel
    ? `<span class="p2-lease is-${e(row.lease)}">${e(row.leaseLabel)}</span>`
    : "";
}

function emptyState(model, error) {
  if (error)
    return `<div class="muse-banner is-error" role="alert">${e(error)} <button class="muse-btn" data-action="refresh">重试</button></div>`;
  if (!model.counts.total)
    return `<div class="muse-empty"><strong>没有任务</strong><p>当前管理快照没有任务记录。</p></div>`;
  return `<div class="muse-empty"><strong>没有匹配任务</strong><p>请调整筛选或搜索条件。</p><button class="muse-btn" data-action="task-reset">重置筛选</button></div>`;
}

function listView(model, selected) {
  const rows = model.items
    .map(
      (row) => `<tr class="${selected.has(row.id) ? "sel" : ""}">
        <td><input type="checkbox" data-action="task-select" data-id="${e(row.id)}" ${selected.has(row.id) ? "checked" : ""} aria-label="${e(`选择 ${row.title}`)}"></td>
        <td><button class="p2-link" data-action="task-open" data-id="${e(row.id)}">${e(row.title)}</button><div class="v-muted">${e(row.id)}</div></td>
        <td>${e(row.statusLabel)} ${leaseBadge(row)}</td>
        <td>${e(row.phase)}</td>
        <td>${e(row.engineName)}</td>
        <td>${e(formatTime(row.lastKnownAt))}</td>
      </tr>`,
    )
    .join("");
  return `<div class="p2-table-wrap"><table class="p2-table"><thead><tr><th>选</th><th>任务</th><th>状态</th><th>阶段</th><th>执行器</th><th>更新</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

function boardView(model) {
  const columns = [
    ["queued", "排队中"],
    ["running", "运行中"],
    ["attention", "需关注"],
    ["ended", "已结束"],
  ];
  return `<div class="board">${columns
    .map(([key, title]) => {
      const items = model.items.filter((row) =>
        key === "queued"
          ? row.queued
          : key === "running"
            ? row.state === "running"
            : key === "attention"
              ? row.attention
              : row.ended,
      );
      return `<section class="bcol"><h4>${e(title)} <span class="gcnt">${items.length}</span></h4>${
        items.length
          ? items
              .map(
                (row) =>
                  `<button class="bcard" data-action="task-open" data-id="${e(row.id)}"><div class="bt"><span class="tid">${e(row.id)}</span>${e(row.title)}</div><div class="bm">${e(row.statusLabel)} ${leaseBadge(row)}</div></button>`,
              )
              .join("")
          : `<div class="bempty">此列为空</div>`
      }</section>`;
    })
    .join("")}</div>`;
}

function ganttView(model) {
  const rows = model.items;
  if (!rows.length) return "";
  return `<div class="gantt"><div class="ginner"><div class="gaxis"><span>任务</span><div class="ticks"><span>起点</span><span>今天</span></div></div>${rows
    .map((row) => {
      const start = Date.parse(row.startedAt || row.createdAt || "") || Date.now();
      const end = Date.parse(row.completedAt || "") || Date.now();
      const span = Math.max(8, Math.min(100, ((end - start) / 86400000) * 14 + 12));
      const tone = row.ended ? "done" : row.attention ? "blocked" : row.queued ? "wait" : "";
      return `<button class="grow" data-action="task-open" data-id="${e(row.id)}"><span class="gname"><span class="tid">${e(row.id)}</span>${e(row.title)}</span><span class="gtrack"><i class="gbar ${tone}" style="left:4%;width:${span}%"></i></span></button>`;
    })
    .join("")}</div><p class="gnote">瀑布条按任务真实创建/启动/结束时间绘制；缺少时间字段时只显示最短占位，不编造排期。</p></div>`;
}

export function renderMuseTasks(model, snapshot, ui, { error } = {}) {
  const selected = ui.selected ?? new Map();
  const writable = snapshot?.storage?.status === "ready" && snapshot?.capabilities?.writable !== false;
  const canCreate = can(snapshot, "trigger");
  const canCancel = can(snapshot, "cancel");
  const canRetry = can(snapshot, "retry");
  const toolbar = `<div class="p2-toolbar">
      <div class="p2-views">${views
        .map(
          ([id, label]) =>
            `<button class="fchip ${model.view === id ? "sel" : ""}" data-action="task-view" data-view="${id}">${label}</button>`,
        )
        .join("")}</div>
      <div class="p2-scopes">${scopes
        .map(
          ([id, label]) =>
            `<button class="fchip ${model.scope === id ? "sel" : ""}" data-action="task-scope" data-scope="${id}">${label}</button>`,
        )
        .join("")}</div>
      <label class="v-search" for="v20-task-query"><span class="sr-only">搜索当前快照中的任务</span><input type="search" id="v20-task-query" placeholder="搜索任务、ID、执行器…" value="${e(model.query)}" autocomplete="off"></label>
      <button class="muse-btn primary" data-action="task-create-open" ${canCreate ? "" : "disabled"} title="${canCreate ? "" : "当前快照不可创建任务"}">新建任务</button>
      <button class="muse-btn" data-action="task-export">导出摘要</button>
    </div>`;
  const bulk = `<div class="p2-bulk">已选 ${selected.size} 项（可跨页）
      <button class="muse-btn" data-action="task-select-page">选本页</button>
      <button class="muse-btn" data-action="task-clear-selection">清除选择</button>
      <button class="muse-btn" data-action="task-bulk-open" data-type="cancel" ${canCancel && selected.size ? "" : "disabled"}>批量取消</button>
      <button class="muse-btn" data-action="task-bulk-open" data-type="retry" ${canRetry && selected.size ? "" : "disabled"}>批量重试</button>
    </div>`;
  let body = "";
  if (error || !model.items.length) body = emptyState(model, error);
  else if (model.view === "board") body = boardView(model);
  else if (model.view === "gantt") body = ganttView(model);
  else
    body = `${listView(model, selected)}<div class="p2-task-cards">${model.items
      .map(
        (row) =>
          `<article class="p2-task-card"><label><input type="checkbox" data-action="task-select" data-id="${e(row.id)}" ${selected.has(row.id) ? "checked" : ""}> <button class="p2-link" data-action="task-open" data-id="${e(row.id)}">${e(row.title)}</button></label><p>${e(row.statusLabel)} ${leaseBadge(row)}</p><p class="v-muted">${e(row.id)}</p></article>`,
      )
      .join("")}</div>`;
  const pager = `<footer class="p2-pager"><span>第 ${model.page} / ${model.pageCount} 页 · 共 ${model.total} 项</span>
      <button class="muse-btn" data-action="task-page" data-page="${model.page - 1}" ${model.page <= 1 ? "disabled" : ""}>上一页</button>
      <button class="muse-btn" data-action="task-page" data-page="${model.page + 1}" ${model.page >= model.pageCount ? "disabled" : ""}>下一页</button></footer>`;
  return `<section class="p2-tasks"><header class="p2-head"><div><h1>全部任务</h1><p>列表 / 看板 / 瀑布共用同一筛选与右侧检查器。</p></div></header>
    ${toolbar}${bulk}${body}${pager}
    ${writable ? "" : `<p class="p2-note">只读降级：写操作已禁用。</p>`}
  </section>`;
}

export function renderTaskInspector(row, tab, snapshot) {
  const tabs = ["详情", "历史", "变更", "文件"]
    .map(
      (name, index) =>
        `<button class="${tab === index ? "sel" : ""}" data-action="inspector-tab" data-tab="${index}">${name}</button>`,
    )
    .join("");
  if (!row)
    return `<div class="tabs">${tabs}</div><p class="v-muted">选择一条任务查看详情、历史、变更与文件。</p>`;
  const item = row.raw;
  const offers = taskOffers(item, (action) => {
    const map = {
      taskCancel: "cancel",
      taskRetry: "retry",
      taskVerify: "verifyResult",
      taskReconcile: "reconcile",
      approvalDecide: "approve",
    };
    return can(snapshot, map[action] || action);
  });
  const retryBlocked = row.reconcileRequired || row.blocked;
  let body = "";
  if (tab === 1) {
    const history = row.history.length
      ? `<ol>${row.history
          .map(
            (entry) =>
              `<li>${e(entry.title || entry.decision || entry.status || "记录")} · ${e(entry.actor || "")} ${e(formatTime(entry.at || entry.observedAt))}</li>`,
          )
          .join("")}</ol>`
      : `<p>暂无历史记录。</p>`;
    body = history;
  } else if (tab === 2) {
    body = row.diff.length
      ? row.diff
          .map(
            (file) =>
              `<details><summary>${e(file.path)} · +${e(file.additions)} / −${e(file.deletions)}</summary><pre>${e(
                (file.lines ?? [])
                  .map((line) => `${{ add: "+", remove: "-" }[line.type] ?? " "}${line.content}`)
                  .join("\n"),
              )}</pre></details>`,
          )
          .join("")
      : `<p>本次快照没有候选变更。</p>`;
  } else if (tab === 3) {
    body = row.files.length
      ? `<ul>${row.files.map((path) => `<li>${e(path)}</li>`).join("")}</ul>`
      : `<p>没有关联文件。</p>`;
  } else {
    body = `<p><b>${e(row.title)}</b></p>
      <p>${e(row.id)}</p>
      <p>${e(row.statusLabel)} ${leaseBadge(row)}</p>
      <p>执行器 ${e(row.workerId || "未分配")} · 租约 ${e(formatTime(row.leaseExpiresAt))}</p>
      <p>${e(row.message || "")}</p>
      ${
        retryBlocked
          ? `<div class="muse-banner is-warn">该任务处于${e(row.blocked ? LEASE_LABELS.blocked : LEASE_LABELS.reconcile)}，须先完成核对，不能直接重试。</div>`
          : ""
      }
      <div class="p2-acts">
        <button class="muse-btn" data-action="task-cancel" data-id="${e(row.id)}" ${offers.cancel ? "" : "disabled"}>取消任务</button>
        <button class="muse-btn" data-action="task-retry" data-id="${e(row.id)}" ${offers.retry && !retryBlocked ? "" : "disabled"}>创建重试任务</button>
        <button class="muse-btn" data-action="task-verify" data-id="${e(row.id)}" ${offers.verify ? "" : "disabled"}>独立 CI 核验</button>
        <button class="muse-btn" data-action="task-reconcile" data-id="${e(row.id)}" ${offers.reconcile ? "" : "disabled"}>保存核对结论</button>
      </div>`;
  }
  return `<div class="tabs">${tabs}</div>${body}`;
}

export function renderCreateTaskDialog(snapshot, draft, disabled) {
  return `<div class="muse-overlay" data-action="task-create-close"><div class="muse-modal" role="dialog" aria-label="新建任务">
    <h2>新建任务</h2>
    <form id="v20-task-create">
      <label>标题<input name="title" maxlength="200" required value="${e(draft.title || "")}"></label>
      <label>类型<select name="type"><option value="format-error">代码格式</option><option value="lint-error">Lint 错误</option><option value="unit-test-failure">单元测试</option></select></label>
      <label>优先级<select name="priority"><option value="medium">中</option><option value="high">高</option><option value="low">低</option></select></label>
      <label>分支<input name="branch" required value="${e(draft.branch || snapshot?.project?.defaultBranch || "main")}"></label>
      <label>说明<textarea name="description" maxlength="10000">${e(draft.description || "")}</textarea></label>
      <div class="acts"><button class="muse-btn" type="button" data-action="task-create-close">取消</button><button class="muse-btn primary" type="submit" ${disabled ? "disabled" : ""}>创建任务</button></div>
    </form>
  </div></div>`;
}

export function renderBulkDialog(type, count, disabled) {
  return `<div class="muse-overlay" data-action="task-bulk-close"><div class="muse-modal" role="dialog" aria-label="跨页批量操作">
    <h2>跨页批量${type === "retry" ? "重试" : "取消"}</h2>
    <p>将对已选 ${e(count)} 项任务提交批量操作。服务端逐项核验，可能只处理部分。</p>
    <div class="acts"><button class="muse-btn" data-action="task-bulk-close">取消</button><button class="muse-btn primary" data-action="task-bulk-confirm" ${disabled ? "disabled" : ""}>确认提交</button></div>
  </div></div>`;
}
