import { lexer } from "./vendor/marked-18.4.0.js";
import { boundActivity } from "./requirement-lifecycle-model.js";
import { runStatusLabel } from "./collab-model.js";
import { matchingText, requirementPaneKey, workbenchScope } from "./workbench-model.js";
import { matchesIssueSource, validIssueNumber } from "./task-issue.js";
import { requirementPriority } from "./workspace97-model.js";
import { button, e, empty, label, uiSearch, uiStatus } from "./workbench-view-kit.js";

export const poolViews = { list: "列表", board: "看板", waterfall: "瀑布" };
export const poolGroups = {
  review: "待评审", running: "处理中", return: "已退回补充", reject: "已拒绝",
  open: "开放 · 进度待核", closed: "Issue 已关闭", unknown: "状态待核",
};

function classify(row, runs, w) {
  const current = w.detail?.item;
  if (current?.number === row.number && current.contractHash !== row.contractHash) return "unknown";
  if (row.state === "closed") return "closed";
  if (row.state !== "open") return "unknown";
  if (!w.data.requirementStatusError && row.contractHash) {
    switch (row.requirementStatus) {
      case "reject": case "return": return row.requirementStatus;
      case "submit": case "resubmit": return "review";
    }
  }
  return runs.some(r => r.status === "running") ? "running" : "open";
}

// Use the reader's GFM grammar. Code examples and quoted checklists are not work items.
function checklist(w, row) {
  const detail = w.detail, item = detail?.item;
  if (row.number !== Number(w.selected)) return { text: "正文未读取" };
  if (w.githubReadError || detail?.source !== "github" ||
      detail.sync?.sourceInstanceId !== w.data.sync.sourceInstanceId ||
      item?.kind !== "issue" || item.number !== row.number ||
      item.bodyRedacted !== false || item.bodyTruncated !== false ||
      !row.contractHash || row.contractHash !== item.contractHash || typeof item.body !== "string")
    return { text: "正文待核" };
  let done = 0, total = 0;
  function tree(tokens) {
    const nodes = tokens.filter(t => t.type === "list").flatMap(t => t.items).map(t => {
      const children = tree(t.tokens);
      if (!t.task && !children) return "";
      if (t.task) {
        total++;
        if (t.checked) done++;
      }
      const mark = t.task ? (t.checked ? "☑ " : "☐ ") : "";
      return `<li>${mark}${e(t.text.split("\n", 1)[0])}${children}</li>`;
    }).join("");
    return nodes ? `<ul>${nodes}</ul>` : "";
  }
  const body = tree(lexer(item.body, { gfm: true, breaks: false }));
  if (!total) return { text: "正文无清单" };
  return {
    text: `<progress value="${done}" max="${total}" aria-label="已勾选子任务"></progress>${done} / ${total} 子任务`,
    body,
  };
}

function threads(activity) {
  if (!activity) return "关联证据待核";
  const content = activity.threads.map(t => {
    const pr = Number.isSafeInteger(t.prNumber) && t.prNumber > 0 ? "PR #" + t.prNumber : "无绑定 PR";
    const runs = t.runs.map(r =>
      `<li>Run · ${e(runStatusLabel(r.status))} · ${e(r.agentName || "Agent 待核")}</li>`).join("");
    return `<li>${e(t.name)} · ${pr}<ul>${runs || "<li>暂无 Run</li>"}
      ${t.omittedRuns ? `<li>另有 ${e(t.omittedRuns)} 条 Run</li>` : ""}</ul></li>`;
  }).join("");
  return `<ul>${content || "<li>暂无绑定线程</li>"}
    ${activity.omittedThreads ? `<li>另有 ${e(activity.omittedThreads)} 个线程</li>` : ""}</ul>`;
}

const date = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hour12: false,
});

function projectRow(row, w, project) {
  const activity = row.activityError ? null : boundActivity(row, project);
  const runs = activity?.threads.flatMap(t => t.runs) || [];
  const agents = [...new Set(runs.map(r => r.agentName).filter(Boolean))];
  const priority = requirementPriority({
    labels: (row.labels || []).filter(l => /^(?:priority:\s*)?(?:p[0-3]|urgent|critical|high|medium|low)$/i.test(l)),
  });
  // GitHub sends UTC instants. Date.parse also accepts bare numbers and rolls invalid days forward.
  const stamp = typeof row.updatedAt === "string" ? row.updatedAt.replace(/(\d\d:\d\d:\d\d)Z$/, "$1.000Z") : "";
  const at = Date.parse(stamp);
  return {
    row, priority, activity, agents, group: classify(row, runs, w),
    at: Number.isFinite(at) && new Date(at).toISOString() === stamp ? at : NaN,
  };
}

function choices(kind, title, options, active) {
  return `<div class="req-${kind}" role="group" aria-label="${title}">${Object.entries(options).map(([id, name]) =>
    button(name, "wb-req-" + kind, `id="req-${kind}-${id}" data-value="${id}" aria-pressed="${active === id}"`)
  ).join("")}</div>`;
}

function readNotice(s, w) {
  if (s.mode !== "live") return "";
  if (s.authPending || s.authRequired || w.scope !== workbenchScope(s))
    return "当前项目与会话待确认，暂不能转任务。";
  const reason = s.loading || s.refreshing || w.loading ? "正在刷新需求"
    : w.githubReadError || (w.error && !w.data) ? "需求读取失败"
    : s.error || s.stale ? "项目快照已过期"
    : w.pendingIssueRead ? "需求读取中断"
    : w.error ? "需求工作区有未处理的错误" : "";
  return reason ? reason + (w.data ? "，旧记录仅供参考" : "") + "。数据待确认，暂不能转任务。" : "";
}

function poolSource(data, repo) {
  return data?.source === "github" && Boolean(data.sync) && matchesIssueSource(data, repo);
}

export function conversionIssue(s, number) {
  const w = s.workbench;
  if (s.mode !== "live" || s.view !== "requirements" || w?.view !== s.view || w.tab !== "github-issues" ||
      !validIssueNumber(number) || readNotice(s, w) || w.staleIssueTitles?.has(number)) return null;
  const item = w.data?.items?.find(row => row.number === number);
  if (!item) return null;
  const repo = s.snapshot.project.repo;
  // Older readers returned untyped rows with optional sync metadata.
  if (w.data.source === undefined && item.kind === undefined)
    return matchesIssueSource(w.data, repo) ? item : null;
  return poolSource(w.data, repo) && item.kind === "issue" ? item : null;
}

export function renderPool(s, w, createButton, convertItem, convertForm) {
  const project = s.snapshot.project, view = w.reqView || "list", filter = w.reqFilter || "all";
  const valid = s.mode === "live" && poolSource(w.data, project?.repo);
  const notice = readNotice(s, w);
  const rows = valid ? w.data.items.filter(r => r.kind === "issue" &&
    matchingText([`#${r.number}`, r.title, r.author, r.headRef, r.baseRef, ...(r.labels || [])], w.query)
  ).map(r => projectRow(r, w, project)) : [];
  const sort = w.reqSort === "priority-desc" ? "priority-desc" : "updated-desc";
  rows.sort((a, b) => (sort === "priority-desc" ? b.priority.rank - a.priority.rank : 0) ||
    (Number.isFinite(b.at) ? b.at : -Infinity) - (Number.isFinite(a.at) ? a.at : -Infinity) || a.row.number - b.row.number);
  const groups = Object.entries(poolGroups).filter(([key]) => rows.some(r => r.group === key) || filter === key);
  const shown = filter === "all" ? rows : rows.filter(r => r.group === filter);
  const toolbar = `<div class="req-tools">
    ${uiSearch({ id: "wb-req-search", value: w.query, label: "搜索本页需求", placeholder: "搜索本页需求…" })}
    ${choices("filter", "按进度筛选", { all: "全部", ...Object.fromEntries(groups) }, filter)}
    <select id="wb-req-sort" aria-label="需求排序">${[["updated-desc", "按更新"], ["priority-desc", "按优先级"]].map(([value, text]) =>
      `<option value="${value}"${sort === value ? " selected" : ""}>${text}</option>`).join("")}</select>
    ${choices("view", "需求视图", poolViews, view)}
    ${createButton}</div>${notice ? `<div role="status">${notice}</div>` : ""}`;
  if (!shown.length) {
    if (notice) return toolbar;
    const message = s.mode === "demo" ? "演示模式不读取 GitHub 需求"
      : !valid ? "需求来源待核，数据待确认" : w.data.items.length ? "本页没有匹配需求" : "本页暂无需求";
    return toolbar + empty(message);
  }
  const dates = shown.map(r => r.at).filter(Number.isFinite);
  const start = Math.min(...dates), end = Math.max(...dates);
  const waterfall = view === "waterfall";
  function renderRow({ row, at, group, agents, activity, priority }) {
    const tasks = checklist(w, row), id = e(row.number);
    const titleChanged = w.staleIssueTitles?.has(row.number);
    const blocked = Boolean(notice || titleChanged);
    const updated = Number.isFinite(at);
    const point = updated && waterfall
      ? `<i class="req-point" style="left:${start === end ? 50 : (at - start) / (end - start) * 100}%"></i>` : "";
    return `<article class="req-item">
      <button type="button" data-action="wb-select" id="req-open-${id}" data-id="${id}" aria-pressed="${Number(w.selected) === row.number}">
        <span class="mono">#${id}</span> ${e(row.title)}${titleChanged ? "（旧标题待确认，请刷新列表）" : ""}</button>
      ${waterfall ? `<span class="req-track" aria-hidden="true">${point}</span>` : `
        <span data-label="拆解进度">${tasks.text}</span>
        <span data-label="执行 Agent">${e(agents.join("、") || "待核")}</span>
        <span data-label="来源">GitHub · ${e(label(row.state))}</span>`}
      <span data-label="状态">${uiStatus({ label: poolGroups[group], tone: group === "review" ? "warning" : group === "running" ? "running" : "neutral" })}</span>
      <span data-label="更新">${updated ? date.format(at) : "时间未提供"}</span>
      ${button("转任务", "ws97-requirement-convert", `data-id="${id}"`, "ghost", blocked || !s.snapshot.capabilities?.trigger || s.pendingAction)}
      <details><summary>拆解树与关联证据</summary>
        <div>优先级 ${priority.label} · ${e(row.labels?.join(" · ") || "无标签")}</div>
        ${waterfall || !tasks.body ? tasks.text : ""}${tasks.body || ""}
        <div>绑定线程</div>${threads(activity)}</details>
      ${!blocked && row === convertItem ? convertForm : ""}
    </article>`;
  }
  const columns = ["需求", "拆解进度", "执行 Agent", "来源", "状态", "更新", "操作"];
  const head = view === "list" ? `<div class="req-columns">${columns.map(c => `<span>${c}</span>`).join("")}</div>` : "";
  const body = waterfall
    ? `<p>未提供排期，圆点表示 Issue 更新时间（北京时间）。</p>
       ${dates.length ? `<div class="req-axis">${date.format(start)} — ${date.format(end)}</div>` : ""}
       ${shown.map(renderRow).join("")}`
    : groups.map(([key, name]) => {
      const members = shown.filter(r => r.group === key);
      return members.length ? `<details class="req-group" data-req-group="${key}"${w.reqClosed?.has(key) ? "" : " open"}>
        <summary>${name} <span>${members.length}</span></summary>${head}${members.map(renderRow).join("")}</details>` : "";
    }).join("");
  return toolbar + `<div class="req-meta">GitHub · ${w.githubState === "all" ? "全部" : e(label(w.githubState))} · 本页 ${shown.length} 条 · 北京时间 · 拆解进度仅计所选正文清单</div>
    <div class="req-${view}" id="req-projection" data-requirement-scroll="${e(requirementPaneKey(w, view, w.page, filter, w.query))}">${body}</div>`;
}
