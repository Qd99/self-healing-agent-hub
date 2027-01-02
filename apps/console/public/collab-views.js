import { escapeHtml as e } from "./model.js";
import { icon } from "./icons.js";
import {
  agentStatusLabel,
  runStatusLabel,
  messageTypeLabel,
  agentRuns,
  pairingSecondsLeft,
  formatCountdown,
  pairingCommand,
  mentionableAgents,
  planStatusLabel,
  planNodeStatusLabel,
  planNodeEditable,
} from "./collab-model.js";

const time = (value) => {
  const d = new Date(value);
  return Number.isNaN(+d)
    ? ""
    : new Intl.DateTimeFormat("zh-CN", {
        timeZone: "Asia/Shanghai",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }).format(d);
};
const dot = (status) =>
  `<span class="collab-dot is-${e(status || "offline")}" aria-hidden="true"></span>`;
const avatar = (name) =>
  `<span class="collab-avatar" aria-hidden="true">${e(Array.from(name || "?")[0].toUpperCase())}</span>`;
const empty = (title, hint = "") =>
  `<div class="collab-empty"><p>${e(title)}</p>${hint ? `<small>${e(hint)}</small>` : ""}</div>`;
const streamNote = (c) =>
  `<span class="collab-stream">${c.stream === "live" ? "实时连接" : c.stream === "polling" ? "轮询同步" : "未连接"}</span>`;
const agentName = (c, id) => c.agents.find((a) => a.id === id)?.name || id;
const actionError = (c) =>
  c.actionError
    ? `<p class="collab-error" role="alert">${e(c.actionError)}</p>`
    : "";
const viewState = s => ({ ...s.collab,
  busy: s.collab.busy || s.pendingAction || (s.snapshot?.storage?.status === "read-only" ? "read-only" : ""),
  actionError: s.collab.actionError || (s.snapshot?.storage?.status === "read-only" ? "主任务存储只读，协作写入已暂停。" : ""),
});
const status = (a) =>
  `<span class="collab-status is-${e(a.status)}">${dot(a.status)}${e(agentStatusLabel(a.status))}</span>`;
const protectedState = (s) =>
  !s.collab ||
  s.mode !== "live" ||
  s.authRequired ||
  s.authPending ||
  !s.collab.matchesSnapshot(s.snapshot);
const money = (n) =>
  typeof n === "number" && Number.isFinite(n) ? String(n) : "—";
function retryNotice(error, action = "collab-retry") {
  return `<div class="collab-error" role="alert"><span>加载失败，${e(error)}</span><button type="button" class="btn" data-action="${action}">重新读取</button></div>`;
}

// The global sidebar mounts this fragment; threads own no room column.
export function renderCollabSidebar(s, view = s.view) {
  if (protectedState(s) || !["rooms", "dm"].includes(view)) return "";
  const c = viewState(s);
  if (!c.roomsLoaded)
    return `<div class="collab-side-sub">${c.error ? retryNotice(c.error) : empty("正在加载…")}</div>`;
  const dm = view === "dm",
    selected = dm ? c.selectedDm : c.selectedRoom;
  const pending = dm
    ? []
    : c.runs.filter((r) => ["waiting_approval", "blocked"].includes(r.status));
  const rooms = c.rooms.filter((r) => (r.type === "dm") === dm);
  return `<div class="collab-side-sub" aria-label="${dm ? "私聊会话" : "群聊房间"}">
    ${pending.length ? `<h3>等你处理 <span>${pending.length}</span></h3>${pending.map((r) => `<button class="collab-room" data-action="collab-run-reveal" data-id="${e(r.id)}">${dot("blocked")}<span>${e(runStatusLabel(r.status))} · ${e(r.task)}</span></button>`).join("")}` : ""}
    <h3>${dm ? "会话" : "房间"}${!dm ? `<button type="button" data-action="collab-room-create-open" aria-label="新建房间">${icon("Plus", 16)}</button>` : ""}</h3>
    ${rooms.map((r) => `<button type="button" class="collab-room ${r.id === selected ? "is-on" : ""}" data-action="${dm ? "collab-dm-select" : "collab-room-select"}" data-id="${e(r.id)}"${r.id === selected ? ' aria-current="true"' : ""}>${dm ? avatar(r.name) : `<span class="collab-room-symbol">${r.type === "task" ? "⌁" : "#"}</span>`}<span>${e(r.name)}</span></button>`).join("") || empty("暂无房间", dm ? "从 Agent 发起私聊" : "创建房间，或配对 Agent 自动进群")}
    ${dm ? `<details class="collab-side-start"><summary>发起私聊</summary>${c.agents.map((a) => `<button class="collab-room" data-action="collab-dm-start" data-id="${e(a.id)}">${dot(a.status)}<span>${e(a.name)}</span></button>`).join("") || empty("暂无 Agent")}</details>` : `<a class="collab-side-link" href="#agents">＋ 接入方式</a>`}
  </div>`;
}

function messageRow(c, m, groupChat) {
  const label = messageTypeLabel(m.type),
    sender = m.sender === "system" ? "系统" : agentName(c, m.sender);
  if (groupChat && m.type === "progress")
    return `<details class="collab-progress" data-progress="${e(m.id)}"${c.openProgress.has(m.id) ? " open" : ""}><summary id="progress-${e(m.id)}"><b>Thinking</b> · 运行进展 <time datetime="${e(m.createdAt)}">${e(time(m.createdAt))}</time></summary><p><b>${e(sender)}</b> ${e(m.text)}</p></details>`;
  const human =
    m.sender !== "system" && !c.agents.some((a) => a.id === m.sender);
  const run = m.runId && c.runs.find((r) => r.id === m.runId);
  return `<div class="collab-msg is-${e(m.type)}${human ? " is-human" : ""}">${avatar(sender)}<div class="collab-msg-body"><div class="collab-msg-head"><b>${e(sender)}</b>${label ? `<span class="collab-tag">${e(label)}</span>` : ""}<time>${e(time(m.createdAt))}</time></div><p>${e(m.text)}</p>${run ? `<small class="collab-hint">Run ${e(run.id)} · ${e(runStatusLabel(run.status))} · 成本 ${e(money(run.cost))}</small>` : ""}</div></div>`;
}
function composer(c, room) {
  const mentions = c.mentionsByRoom.get(room.id) || [];
  const chips = mentionableAgents(c, room)
    .map(
      (a) =>
        `<button type="button" class="collab-chip ${mentions.includes(a.id) ? "is-on" : ""}" data-action="collab-mention" data-id="${e(a.id)}" aria-pressed="${mentions.includes(a.id)}">@${e(a.name)}</button>`,
    )
    .join("");
  return `<form id="collab-message-form" class="collab-composer" data-room="${e(room.id)}">${chips ? `<div class="collab-chips" aria-label="派活给">${chips}</div>` : ""}
    <div class="collab-composer-box"><input id="collab-draft" name="text" autocomplete="off" maxlength="2000" value="${e(c.drafts.get(room.id) || "")}" placeholder="${room.type === "dm" ? "私聊追问或单独派活…" : "发消息，或 @ 派活…"}" aria-label="消息内容" />
    <div class="collab-composer-row"><small>${mentions.length ? `已选 ${mentions.length} 个派活对象` : "选择 @Agent 派活；普通消息不创建 Run"}</small><button class="btn btn-primary collab-send" type="submit" aria-label="发送" ${c.busy || c.error ? "disabled" : ""}>${icon("ArrowUp", 16)}</button></div></div><div class="collab-composer-status"><span>${e(room.name)}</span>${streamNote(c)}</div></form>`;
}
function roomForm(c) {
  if (!c.roomCreateOpen) return "";
  const d = c.roomDraft;
  return `<section class="collab-room-create" aria-label="创建房间"><div class="collab-section-head"><h2>新建房间</h2><button type="button" class="btn" data-action="collab-room-create-close">取消</button></div>
    <form id="collab-room-form" class="collab-form"><label>房间名<input id="collab-room-name" name="name" required maxlength="128" value="${e(d.name)}" /></label><label>类型<select id="collab-room-type" name="type"><option value="project"${d.type === "project" ? " selected" : ""}>项目群聊</option><option value="task"${d.type === "task" ? " selected" : ""}>任务房间</option></select></label>
    <div class="collab-form-pair"><label>Issue 编号（可选）<input id="collab-room-issue" name="issueNumber" type="number" min="1" step="1" value="${e(d.issueNumber)}" /></label><label>PR 编号（可选）<input id="collab-room-pr" name="prNumber" type="number" min="1" step="1" value="${e(d.prNumber)}" /></label></div><button class="btn btn-primary" type="submit" ${c.busy ? "disabled" : ""}>创建房间</button></form></section>`;
}
function runForm(c, agent) {
  const d = c.runDrafts.get(agent.id) || {};
  return `<details class="collab-dispatch" data-agent="${e(agent.id)}"${c.dispatchOpen.has(agent.id) ? " open" : ""}><summary>直接派活</summary><form id="collab-run-form" class="collab-form" data-agent="${e(agent.id)}"><label>任务描述<textarea id="collab-run-task" name="task" required maxlength="2000">${e(d.task || "")}</textarea></label><label>预估成本（可选）<input id="collab-run-estimate" type="number" name="estimatedCost" min="0" step="any" value="${e(d.estimatedCost || "")}" /></label><small class="collab-hint">按服务端预算与 Key 状态校验，创建后等待节点领取。</small><button class="btn btn-primary" type="submit" ${c.busy || agent.status === "offline" || (c.configAgent === agent.id && c.config?.keyStatus === "revoked") ? "disabled" : ""}>创建 Run</button></form></details>`;
}
function configPanel(c, agent) {
  if (c.configError) return retryNotice(c.configError, "collab-config-retry");
  if (c.configAgent !== agent.id || !c.configLoaded || c.configLoading)
    return empty("正在读取模型配置…");
  const cfg = c.config || {},
    d = c.configDraft,
    usage = c.usage;
  const input = (name, label, attrs = "") =>
    `<label>${label}<input id="collab-cfg-${name}" name="${name}" value="${e(d[name])}" ${attrs} /></label>`;
  return `<h3>模型与 Key 配置</h3>${c.usageError ? retryNotice(c.usageError, "collab-usage-retry") : ""}<form id="collab-config-form" class="collab-form" data-agent="${e(agent.id)}"><fieldset class="collab-config-fields" ${c.busy ? "disabled" : ""}>
    ${input("provider", "Provider", 'required maxlength="64"')}${input("model", "模型", 'required maxlength="128"')}
    <div class="collab-form-pair">${input("budgetPerRun", "单 Run 预算", 'type="number" min="0" step="any"')}${input("budgetDaily", "每日预算", 'type="number" min="0" step="any"')}</div><small class="collab-hint">留空表示不设上限；0 保留为零预算。每日用量按 UTC 统计。</small>
    <div class="collab-form-pair">${input("temperature", "Temperature", 'type="number" min="0" max="2" step="any"')}${input("contextLimit", "上下文上限", 'type="number" min="1" step="1"')}</div>${input("toolPermissions", "工具权限（逗号分隔）")}
    <label class="collab-checkbox"><input id="collab-cfg-freeTier" name="freeTier" type="checkbox"${d.freeTier ? " checked" : ""} />标记为免费模型</label>
    <label>API Key${cfg.keyMasked ? `（当前 ${e(cfg.keyMasked)}）` : ""}<input id="collab-cfg-key" name="apiKey" type="password" autocomplete="new-password" maxlength="512" placeholder="留空不改" /></label><p class="collab-hint">Key 状态：${e({ active: "有效", revoked: "已撤销，停止派活", none: "未配置" }[cfg.keyStatus] || "未配置")}。Key 仅用于本次提交，刷新或失败后需重新输入。</p>
    ${usage ? `<p class="collab-hint">今日已用 ${e(money(usage.dailySpend))} · 累计 ${e(money(usage.costTotal))} · ${e(String(usage.runCount))} 个 Run</p>` : ""}
    <div class="collab-row"><button class="btn btn-primary" type="submit" ${c.busy ? "disabled" : ""}>保存</button><button class="btn" type="button" data-action="collab-key-rotate" data-id="${e(agent.id)}" ${c.busy || !c.config ? "disabled" : ""}>轮换 Key</button><button class="btn collab-danger" type="button" data-action="collab-key-revoke" data-id="${e(agent.id)}" ${c.busy || cfg.keyStatus !== "active" ? "disabled" : ""}>撤销 Key</button></div></fieldset></form>`;
}
function inspector(c) {
  const agent = c.agents.find(
    (a) => a.id === (c.selectedAgent || c.configAgent),
  );
  if (!agent) return "";
  const rt = agent.runtime || {},
    runs = agentRuns(c, agent.id);
  const run =
    runs.find((r) => r.id === c.selectedRun) ||
    runs.find((r) =>
      [
        "queued",
        "dispatched",
        "running",
        "waiting_approval",
        "blocked",
      ].includes(r.status),
    ) ||
    runs[0];
  const cfg = c.configLoaded && c.configAgent === agent.id ? c.config : null;
  const meta = (label, value) =>
    `<div><dt>${label}</dt><dd>${e(value ?? "—")}</dd></div>`;
  const detail = `<div class="collab-drawer-head"><b>${avatar(agent.name)}${e(agent.name)}</b>${status(agent)}</div><dl class="collab-meta">${meta("角色", { coordinator: "协调者", executor: "执行者", reviewer: "评审" }[agent.role] || agent.role)}${meta("机器", rt.machineName)}${meta("系统", rt.os)}${meta("CLI", rt.clis?.map((x) => [x.name, x.version].filter(Boolean).join(" ")).join(" · "))}${meta("心跳", time(rt.lastHeartbeatAt) || "—")}${meta("并发上限", agent.concurrencyLimit)}${meta(
    "能力",
    Object.values(rt.capabilities || {})
      .flat()
      .join(" · ") || "—",
  )}${meta("模型", cfg ? cfg.provider + " · " + cfg.model : run?.model || "未配置")}${meta("累计成本", money(agent.costTotal))}</dl>
    ${c.configError ? retryNotice(c.configError, "collab-config-retry") : ""}${c.usageError ? retryNotice(c.usageError, "collab-usage-retry") : ""}${c.usage?.agentId === agent.id ? `<p class="collab-hint">今日（UTC）${e(money(c.usage.dailySpend))}${c.usage.budgetDaily === null ? " · 不设每日上限" : ` / ${e(money(c.usage.budgetDaily))}`} · ${e(String(c.usage.runCount))} 个 Run</p>` : ""}
    <h3>当前 / 最近 Run</h3>${run ? `<article class="collab-run"><b>${e(run.task)}</b><span class="collab-tag">${e(runStatusLabel(run.status))}</span><small>${e(run.id)} · ${e(time(run.updatedAt))} · 成本 ${e(money(run.cost))}</small>${run.progress ? `<p>${e(run.progress)}</p>` : ""}</article>` : empty("暂无 Run")}${runForm(c, agent)}
    <p class="collab-hint">当前服务未提供管理员暂停、恢复、取消 Run 的接口。</p><div class="collab-row"><button class="btn" type="button" disabled title="服务未提供管理员取消 Run 接口">取消 Run</button><button class="btn" data-action="collab-dm-start" data-id="${e(agent.id)}">私聊</button></div>`;
  const history = `<h3>Run 历史 <small>${runs.length}</small></h3>${runs.length ? runs.map((r) => `<button class="collab-run collab-history" data-action="collab-run-open" data-id="${e(r.id)}"><b>${e(r.task)}</b><small>${e(runStatusLabel(r.status))} · ${e(time(r.updatedAt))} · 成本 ${e(money(r.cost))}</small></button>`).join("") : empty("暂无 Run", "真实派活后查看状态和公开进展")}`;
  return `<aside class="collab-drawer" aria-label="Agent 开发页"><div class="collab-inspector-tabs" role="group" aria-label="开发页面板">${[
    ["detail", "详情"],
    ["history", "历史"],
    ["model", "模型 / Key"],
  ]
    .map(
      ([id, label]) =>
        `<button type="button" data-action="collab-inspector-tab" data-id="${id}" aria-pressed="${c.inspectorTab === id}">${label}</button>`,
    )
    .join(
      "",
    )}<button type="button" disabled title="服务未提供代码差异接口">变更</button><button type="button" disabled title="服务未提供文件树接口">文件</button><button type="button" data-action="collab-agent-close" aria-label="关闭开发页">${icon("X", 16)}</button></div>
    <div class="collab-inspector-body">${c.inspectorTab === "model" ? configPanel(c, agent) : c.inspectorTab === "history" ? history : detail}<p class="collab-hint collab-unavailable">文件、代码差异和分支发布暂不可用：当前服务未提供这些接口。</p></div></aside>`;
}
function planForm(c, room) {
  if (c.planCreateRoom !== room.id) return "";
  const d = c.planDrafts.get(room.id);
  if (!d) return "";
  const field = (node, i, key, label, attrs = "") =>
    `<label>${label}<input id="collab-plan-${i}-${key}" name="node-${i}-${key}" value="${e(node[key])}" ${attrs} /></label>`;
  return `<form id="collab-plan-create-form" class="collab-form" data-room="${e(room.id)}"><fieldset class="collab-plan-fields" ${c.busy ? "disabled" : ""}>
    <label>计划目标<input id="collab-plan-goal" name="goal" required maxlength="1000" value="${e(d.goal)}" /></label>
    <label>拆分方式<select id="collab-plan-mode" name="mode"><option value="default"${d.mode === "default" ? " selected" : ""}>三步模板：分析 → 实现 → 验证</option><option value="custom"${d.mode === "custom" ? " selected" : ""}>自定义依赖图</option></select></label>
    ${
      d.mode === "custom"
        ? d.nodes
            .map(
              (
                n,
                i,
              ) => `<fieldset class="collab-plan-node-editor"><legend>节点 ${i + 1}</legend>
      ${field(n, i, "key", "节点标识", 'required pattern="[a-z0-9][a-z0-9-]{0,63}" maxlength="64"')}${field(n, i, "title", "任务", 'required maxlength="500"')}
      ${field(n, i, "dependsOn", "前置节点标识（逗号分隔）")}${field(n, i, "requiredCapabilities", "所需能力（逗号分隔）")}
      <label>指派 Agent<select id="collab-plan-${i}-agentId" name="node-${i}-agentId"><option value="">自动分配</option>${c.agents.map((a) => `<option value="${e(a.id)}"${n.agentId === a.id ? " selected" : ""}>${e(a.name)} · ${e(agentStatusLabel(a.status))}</option>`).join("")}</select></label>
      ${field(n, i, "estimatedCost", "预估成本（可选）", 'type="number" min="0" step="any"')}
      <label class="collab-checkbox"><input type="checkbox" name="node-${i}-gated"${n.gated ? " checked" : ""} />需人工审批（合并 / 晋级 / 部署）</label>
      <button class="btn" type="button" data-action="collab-plan-remove-node" data-id="${i}" ${d.nodes.length < 2 ? "disabled" : ""}>移除节点</button></fieldset>`,
            )
            .join("") +
          `<button class="btn" type="button" data-action="collab-plan-add-node" ${d.nodes.length >= 50 ? "disabled" : ""}>添加节点</button>`
        : ""
    }
    <p class="collab-hint">创建后协调者会立即尝试派活。审批节点仅产生待审批消息，本页不能批准、合并或发布。</p>
    <div class="collab-row"><button class="btn btn-primary" type="submit">创建并派活</button><button class="btn" type="button" data-action="collab-plan-create-close">取消</button></div>
  </fieldset></form>`;
}
function planDetail(c, room) {
  if (c.planError) return retryNotice(c.planError, "collab-plans-retry");
  if (c.planLoading) return empty("正在读取计划详情…");
  const p = c.plan;
  if (!p || p.id !== c.selectedPlan || p.roomId !== room.id) return "";
  return `<section class="collab-plan-detail" aria-label="计划依赖图"><h3>${e(p.goal)} <small>${e(planStatusLabel(p.status))} · ${c.planProgress?.done ?? 0}/${c.planProgress?.total ?? p.nodes.length}</small></h3>
    <ol class="collab-plan-dag">${p.nodes
      .map((n) => {
        const allowed = planNodeEditable(c, n);
        const assigned = c.planAssignments.get(p.id + "/" + n.key) || n.agentId;
        return `<li><div class="collab-plan-node-head"><b>${e(n.key)} · ${e(n.title)}</b><span class="collab-tag">${e(planNodeStatusLabel(n.status))}</span></div>
        <p class="collab-hint">依赖：${e(n.dependsOn.length ? n.dependsOn.join(" → ") : "无")} · ${e(n.agentId ? agentName(c, n.agentId) : "未指派")}${n.runId ? ` · Run ${e(n.runId)}` : ""}</p>
        ${n.decisionReason ? `<p class="collab-hint">${e(n.decisionReason)}</p>` : ""}${n.result ? `<p>${e(n.result)}</p>` : ""}
        <form class="collab-plan-node-actions" data-collab-form="plan-node" data-plan="${e(p.id)}" data-node="${e(n.key)}"><label>改派给<select aria-label="${e(n.title)}改派给" name="agentId" ${!allowed || c.busy ? "disabled" : ""}><option value="">选择 Agent</option>${mentionableAgents(
          c,
          room,
        )
          .map(
            (a) =>
              `<option value="${e(a.id)}"${assigned === a.id ? " selected" : ""}>${e(a.name)}</option>`,
          )
          .join("")}</select></label>
          <button class="btn" type="submit" ${!allowed || c.busy ? "disabled" : ""}>改派</button><button class="btn" type="button" data-action="collab-plan-node-retry" data-id="${e(p.id)}" data-node="${e(n.key)}" ${!allowed || c.busy ? "disabled" : ""}>重试</button></form>
        ${!allowed ? `<small class="collab-hint">${n.gated ? "审批节点需总控在获准流程中处理，本页不执行。" : n.status === "completed" ? "已完成节点保持不变。" : "当前 Run 未确认失败或取消，不能重复派活。"}</small>` : ""}</li>`;
      })
      .join("")}</ol></section>`;
}
function plansPanel(c, room) {
  const plans = c.plans.filter((p) => p.roomId === room.id);
  return `<section class="collab-plans"><button type="button" class="collab-plans-toggle" data-action="collab-plans-toggle" aria-expanded="${c.plansOpen}">协调者计划${c.plansLoaded ? ` · ${plans.length}` : ""}</button>${
    c.plansOpen
      ? `<div class="collab-plans-body"><div class="collab-section-head"><span class="collab-hint">任务依赖、指派与公开进展</span><button type="button" class="btn" data-action="collab-plan-create-open">新建计划</button><button type="button" class="btn" data-action="collab-plans-retry" aria-label="刷新计划">${icon("RefreshCw", 16)}</button></div>
    ${planForm(c, room)}${c.plansError ? retryNotice(c.plansError, "collab-plans-retry") : !c.plansLoaded ? empty("正在读取计划…") : plans.length ? `<div class="collab-plan-list">${plans.map((p) => `<button type="button" class="btn" data-action="collab-plan-select" data-id="${e(p.id)}" aria-pressed="${c.selectedPlan === p.id}">${e(p.goal)} · ${e(planStatusLabel(p.status))}</button>`).join("")}</div>${planDetail(c, room)}` : empty("暂无计划", "创建计划后，协调者按真实依赖和能力派活")}</div>`
      : ""
  }</section>`;
}

function loadingNotice(s, selectedId) {
  if (s.mode === "demo") return empty("演示模式不连接协作服务");
  if (protectedState(s)) return empty("正在加载…");
  const c = viewState(s);
  if (c.error) {
    const room = selectedId && c.rooms.find((r) => r.id === selectedId);
    return retryNotice(c.error) + (room ? composer(c, room) : "");
  }
  if (!c.roomsLoaded) return empty("正在加载…");
}
function threadPage(s, dm) {
  const c = viewState(s),
    selected = dm ? c.selectedDm : c.selectedRoom;
  const notice = loadingNotice(s, selected);
  if (notice) return notice;
  const rooms = c.rooms.filter((r) => (r.type === "dm") === dm),
    room = rooms.find((r) => r.id === selected) || rooms[0];
  const error = room && c.errorsByRoom.get(room.id),
    messages = room && c.messagesByRoom[room.id];
  const people = dm
    ? c.agents.filter((a) => room?.memberAgentIds?.includes(a.id))
    : c.agents;
  const history = messages?.length
    ? messages.map((m) => messageRow(c, m, !dm)).join("")
    : error
      ? ""
      : empty(messages ? "暂无消息" : "正在读取消息…");
  return `<div class="collab-page collab-chat">${actionError(c)}${roomForm(c)}<div class="collab-mobile-tabs" role="group" aria-label="协作分区"><button type="button" data-action="open-nav">房间</button><button type="button" data-action="collab-agent-close" aria-current="${!c.selectedAgent ? "true" : "false"}">${dm ? "私聊" : "群聊"}</button><button type="button" data-action="collab-agent-open" data-id="${e(c.selectedAgent || (dm ? people[0]?.id || "" : ""))}" aria-current="${c.selectedAgent ? "true" : "false"}" ${c.selectedAgent || (dm && people.length) ? "" : "disabled"}>开发页</button></div><div class="collab-layout ${c.selectedAgent ? "has-drawer" : ""}"><section class="collab-thread" aria-label="消息">
    <header class="collab-thread-head"><h2>${e(room?.name || (dm ? "私聊" : "群聊"))}</h2><div class="collab-bar-agents">${people.map((a) => `<button type="button" class="collab-member" data-action="collab-agent-open" data-id="${e(a.id)}" title="${e(a.name)} · ${e(agentStatusLabel(a.status))}" aria-label="${e(a.name)}开发页">${avatar(a.name)}${dot(a.status)}</button>`).join("")}</div>${!dm ? `<button type="button" class="btn" data-action="collab-room-create-open" aria-label="新建房间">${icon("Plus", 16)}</button>` : ""}</header>
    ${!dm && room ? plansPanel(c, room) : ""}${error ? retryNotice(error) : ""}${room ? `<div class="collab-messages" data-room="${e(room.id)}" role="region" aria-label="${e(room.name)}消息" tabindex="0">${history}</div>${composer(c, room)}` : empty("暂无房间", dm ? "从侧栏或 Agent 列表发起私聊" : "从侧栏创建房间，或配对 Agent 自动进群")}
    ${dm && !room ? `<div class="collab-row">${c.agents.map((a) => `<button class="btn" data-action="collab-dm-start" data-id="${e(a.id)}">${e(a.name)}</button>`).join("")}</div>` : ""}</section>${inspector(c)}</div></div>`;
}
export const renderRoomsPage = (s) => threadPage(s, false);
export const renderDmPage = (s) => threadPage(s, true);

function pairingBox(c) {
  const left = c.pairing ? pairingSecondsLeft(c.pairing.expiresAt) : 0;
  const newAgents = c.pairing
    ? c.agents.filter(
        (a) =>
          !c.pairingAgents.includes(a.id) &&
          Date.parse(a.createdAt) >= Date.parse(c.pairing.createdAt || 0),
      )
    : [];
  const stage = c.pairingCopied && left ? 2 : left ? 1 : 0;
  const cmd = left
    ? pairingCommand(
        c.pairing.pairingCode,
        typeof location !== "undefined" ? location.origin : "",
      )
    : "";
  return `<section class="collab-pairing"><h2>接入新 Agent（配对向导）</h2><ol class="collab-pairing-steps" aria-label="配对进度">${["生成配对码", "复制配对命令", "等待节点接入", "读取 CLI", "进群播报"].map((label, i) => `<li${i <= stage ? ' class="is-current"' : ""}><span>${i + 1}</span>${label}</li>`).join("")}</ol>
    ${left ? `<p class="collab-hint">配对码单次有效，剩余 <b data-collab-countdown>${formatCountdown(left)}</b>。目标机器装好 daemon 后执行：</p><code class="collab-code">${e(cmd)}</code><div class="collab-row"><button class="btn btn-primary" data-action="collab-pairing-copy">复制命令</button><button class="btn" data-action="collab-pairing-create" ${c.busy ? "disabled" : ""}>重新生成</button></div>` : `<p class="collab-hint">${c.pairing ? "配对码已过期。" : ""}在目标机器安装 daemon，再生成一次性配对码接入。</p><button class="btn btn-primary" data-action="collab-pairing-create" ${c.busy ? "disabled" : ""}>生成配对码</button>`}${newAgents.length ? `<p class="collab-hint">检测到新接入：${newAgents.map((a) => e(a.name)).join("、")}。CLI 与心跳见下方实际 Runtime 数据。</p>` : ""}</section>`;
}
export function renderAgentsPage(s) {
  const notice = loadingNotice(s);
  if (notice) return notice;
  const c = viewState(s),
    q = c.agentQuery.trim().toLocaleLowerCase();
  const agents = c.agents.filter(
    (a) =>
      (c.agentFilter === "all" || a.status === c.agentFilter) &&
      [
        a.name,
        a.id,
        a.runtime?.machineName,
        ...agentRuns(c, a.id)
          .slice(0, 1)
          .flatMap((r) => [r.model, r.provider]),
      ]
        .filter(Boolean)
        .join(" ")
        .toLocaleLowerCase()
        .includes(q),
  );
  const cards = agents
    .map((a) => {
      const rt = a.runtime || {},
        runs = agentRuns(c, a.id);
      const run =
        runs.find((r) =>
          [
            "queued",
            "dispatched",
            "running",
            "waiting_approval",
            "blocked",
          ].includes(r.status),
        ) || runs[0];
      return `<section class="collab-agent"><div class="collab-agent-head"><b>${avatar(a.name)}${e(a.name)}</b>${status(a)}</div><div class="collab-agent-task"><small>${run ? "当前 / 最近任务" : "当前任务"}</small><p>${e(run?.task || "暂无 Run")}</p></div><p class="collab-hint">${e(rt.machineName || "—")}${rt.os ? " · " + e(rt.os) : ""} · 心跳 ${e(time(rt.lastHeartbeatAt) || "—")} · 累计成本 ${e(money(a.costTotal))}${run?.model ? ` · ${e(run.provider || "")} / ${e(run.model)}` : ""}</p>
      <div class="collab-row"><button class="btn" data-action="collab-agent-open" data-id="${e(a.id)}">开发页</button><button class="btn" data-action="collab-config-open" data-id="${e(a.id)}">模型 / Key</button><button class="btn" data-action="collab-dm-start" data-id="${e(a.id)}">私聊</button>${rt.id && rt.pairingStatus !== "revoked" ? `<button class="btn collab-danger" data-action="collab-revoke" data-id="${e(rt.id)}" ${c.busy ? "disabled" : ""}>撤销配对</button>` : ""}</div></section>`;
    })
    .join("");
  return `<div class="collab-page collab-agents">${actionError(c)}<div class="collab-layout ${c.selectedAgent ? "has-drawer" : ""}"><div class="collab-main">${pairingBox(c)}<div class="collab-section-head"><h2>已接入 Agent</h2><span class="collab-hint">${c.agents.filter((a) => a.status !== "offline").length}/${c.agents.length} 在线 · ${streamNote(c)}</span></div>
    <div class="collab-filter"><input id="collab-agent-search" type="search" placeholder="搜索 Agent / 机器 / 模型…" aria-label="搜索 Agent" value="${e(c.agentQuery)}" />${[
      ["all", "全部"],
      ["running", "运行中"],
      ["online", "在线空闲"],
      ["blocked", "阻塞"],
      ["offline", "离线"],
    ]
      .map(
        ([id, label]) =>
          `<button type="button" class="btn" data-action="collab-agent-filter" data-id="${id}" aria-pressed="${c.agentFilter === id}">${label}</button>`,
      )
      .join(
        "",
      )}</div><div class="collab-agent-list">${cards || empty(c.agents.length ? "没有匹配的 Agent" : "暂无 Agent", c.agents.length ? "调整搜索或状态筛选" : "生成配对码，在目标机器执行命令接入")}</div></div>${inspector(c)}</div></div>`;
}
