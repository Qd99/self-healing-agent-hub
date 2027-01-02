import { escapeHtml as e } from "./model.js";
import { icon } from "./icons.js";
import { uiButton, uiEmpty, uiStatus } from "./ui.js";
import { renderWorkbenchPage } from "./workbench-views.js";
import { canWrite } from "./workbench-view-kit.js";
import { currentWorkspace } from "./workspace97-model.js";
import {
  KNOWLEDGE_CATEGORIES, KNOWLEDGE_STAGES, KNOWLEDGE_STATUS, RADAR_DECISIONS,
  decisionMeta, evalGate, evolutionTimeline, initialKr100State, issueUrl,
  knowledgeRows, latestByKey, lifecycleCounts, radarCounts, radarRows,
  versionDiff, versionsOf,
} from "./kr100-model.js";

const kr = (s) => currentWorkspace(s, "kr100") || initialKr100State();
const time = (value) => {
  const d = new Date(value);
  return Number.isNaN(+d) ? "—" : new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(d);
};
const empty = (title, description = "") =>
  `<div class="k100-empty">${uiEmpty({ icon: "Inbox", title, description })}</div>`;
const more = (label, body, open) =>
  `<details class="ui-card ui-fold k100-fold" ${open ? "open" : ""}><summary data-action="kr100-workbench-toggle">${e(label)}</summary><div class="ui-fold-content">${body}</div></details>`;
const chips = (items, current, action) => `<div class="k100-chips" role="group">
  ${items.map(([value, label]) => `<button type="button" class="k100-chip ${String(value) === String(current) ? "is-on" : ""}"
    data-action="${action}" data-value="${e(value)}" aria-pressed="${String(value) === String(current)}">${e(label)}</button>`).join("")}</div>`;
const mobileBar = (items) => `<nav class="k100-mobilebar" aria-label="主操作">
  ${items.map(([label, action, attrs = ""]) =>
    `<button type="button" data-action="${action}" ${attrs}>${e(label)}</button>`).join("")}</nav>`;
const drawer = (title, body, closeAction) => `<aside class="k100-drawer ui-card" aria-label="${e(title)}">
  <header class="ui-section-header"><button type="button" class="k100-back" data-action="${closeAction}">‹ 返回</button>
  <h2>${e(title)}</h2></header>${body}</aside>`;
const props = (rows) => `<dl class="ui-config-grid k100-props">${rows.map(([k, v]) =>
  `<div><dt>${e(k)}</dt><dd>${v}</dd></div>`).join("")}</dl>`;
const card = (title, iconName, body, extra = "") => `<section class="ui-card k100-card">
  <header class="ui-section-header"><h2>${icon(iconName, 16)}${e(title)}</h2>${extra}</header>${body}</section>`;
const kpis = (items) => `<section class="k100-kpis" aria-label="当前记录摘要">${items.map(([label, value, detail]) =>
  `<div class="k100-kpi"><span>${e(label)}</span><strong>${e(value)}</strong><small>${e(detail || "")}</small></div>`).join("")}</section>`;
const statusBadge = (status) => {
  const [label, tone] = KNOWLEDGE_STATUS[status] || [status || "未知", "neutral"];
  return uiStatus({ label, tone });
};
const truncated = (loaded, total) => total > loaded
  ? `<p class="ui-section-note">已载入最近 ${loaded} 个版本（共 ${total}），更早版本在旧视图分页查看。</p>` : "";

function loadNote(s, state, error, what) {
  if (s.mode === "demo") return empty(`演示模式不读取${what}`, "切到真实服务后显示真实记录。");
  if (state === "loading") return empty(`正在读取${what}…`);
  if (state === "error") return `<div role="alert">${empty(`${what}读取失败`, error)}${uiButton({ label: "重新读取", action: "kr100-refresh" })}</div>`;
  return "";
}

function tabs(kind, items, value) {
  return `<nav class="k100-tabs" role="tablist" aria-label="${kind === "knowledge" ? "知识库" : "技术雷达"}视图">${items.map(([id, label]) =>
    `<button type="button" role="tab" id="k100-tab-${id}" data-action="kr100-tab" data-value="${id}" aria-controls="k100-panel-${id}" aria-selected="${id === value}">${label}</button>`).join("")}</nav>`;
}
const panel = (id, active, body) => `<section class="k100-panel" id="k100-panel-${id}" role="tabpanel" aria-labelledby="k100-tab-${id}" ${active ? "" : "hidden"}>${body}</section>`;
const table = (headers, body, layout = "list") => `<div class="k100-ledger k100-layout-${layout}"><table class="k100-table"><thead><tr>${headers.map(label => `<th scope="col">${e(label)}</th>`).join("")}</tr></thead><tbody>${body}</tbody></table></div>`;

function tools(s, k, kind) {
  const knowledge = kind === "knowledge";
  const creating = knowledge ? k.showNewKnowledge : k.showNewRadar;
  return `<div class="k100-toolbar"><div class="k100-layout" role="group" aria-label="记录布局">${[["list", "列表"], ["cards", "卡片"]].map(([value, label]) =>
    `<button type="button" data-action="kr100-layout" data-value="${value}" aria-pressed="${k.layout === value}">${e(label)}</button>`).join("")}</div>
    <span class="k100-toolbar-note">${knowledge ? "候选 → 评审 → 已审核 → 复用 / 退役" : "调研 → 决策 → 关联需求 → 跟踪实现"}</span>
    ${uiButton({ label: creating ? "收起表单" : knowledge ? "新建候选" : "登记候选", action: knowledge ? "kr100-new-knowledge" : "kr100-new-radar", disabled: !canWrite(s) })}
    ${uiButton({ label: "刷新", action: "kr100-refresh", disabled: k[kind + "State"] === "loading" })}</div>`;
}

function knowledgeList(k, rows) {
  return rows.length ? table(["条目", "证据", "阶段", "更新", ""], rows.map(r => `<tr>
    <td><button type="button" class="k100-open" data-action="kr100-knowledge" data-id="${e(r.key)}">${e(r.payload.title)}<small>${e(r.key)} · v${r.version}</small></button></td>
    <td data-label="证据">${r.payload.sourceRefs.length} 条证据 · ${e(KNOWLEDGE_CATEGORIES.find(([v]) => v === r.payload.category)?.[1] || r.payload.category)}</td>
    <td data-label="阶段">${statusBadge(r.payload.status)}</td><td data-label="更新">${e(time(r.at))}</td>
    <td><button type="button" class="k100-text-action" data-action="kr100-knowledge" data-id="${e(r.key)}">版本 diff</button></td></tr>`).join(""), k.layout)
    : empty("暂无知识条目", "新建知识候选，核对证据后再审核。");
}

function pipeline(k) {
  const counts = lifecycleCounts(k.knowledge);
  const stages = [
    ["candidate", "候选", counts.candidate],
    ["candidate", "审核", counts.candidate],
    ["approved", "生效", counts.approved],
    ["referenced", "被引用", "—"],
    ["stale", "退役", counts.stale],
  ];
  return `<div class="k100-pipeline" role="group" aria-label="知识生命周期">
    ${stages.map(([value, label, count], i) => `${i ? '<span class="k100-arrow">→</span>' : ""}
      <button type="button" class="k100-stage ${k.stage === value && label !== "审核" ? "is-on" : ""}"
        data-action="kr100-stage" data-value="${value}">
        <strong>${e(count)}</strong>${e(label)}<small>${label === "被引用" ? "引用计数未采集" : label === "审核" ? "晋升门禁待批" : ""}</small>
      </button>`).join("")}</div>`;
}

function evalGateHtml(k) {
  if (k.evaluationState === "error") return `<div role="alert" class="k100-evaluation-error">评估读取失败：${e(k.evaluationError)} · 评估证据未更新${uiButton({ label: "重新读取评估", action: "kr100-refresh" })}</div>`;
  const gate = evalGate(k.evaluations);
  if (!gate)
    return `<p class="ui-section-note">晋升门禁 eval：暂无评估记录，可在下方「评估实验」导入。</p>`;
  return `<h3>晋升门禁 · eval 前后对比</h3>
    ${props([
      ["最近评估", e(`${gate.title} · ${time(gate.at)} · ${gate.actor}`)],
      ["基线通过", e(`${gate.baselinePass} / ${gate.total}`)],
      ["候选通过", e(`${gate.candidatePass} / ${gate.total}`)],
      ["退化 / 改善", e(`${gate.regressions} / ${gate.improvements}（可比较 ${gate.paired}，异常 ${gate.unknown}）`)],
      ["结论", e(gate.verdict)],
    ])}
    <p class="ui-section-note">最近评估未绑定此知识条目，仅供参考，不自动放行。</p>`;
}

function knowledgeDrawer(s, k, record) {
  const versions = versionsOf(k.knowledge, record.key);
  const previous = versions[1];
  const diff = versionDiff(record, previous);
  const p = record.payload;
  const writable = canWrite(s);
  const review = p.status === "candidate" || p.status === "approved"
    ? `<form id="kr100-review-form" class="k100-form" data-key="${e(record.key)}" data-version="${record.version}">
        <label>审核意见<textarea class="ui-textarea" name="reviewNote" maxlength="2000" required
          placeholder="批准/拒绝/退役的理由（必填，留痕）">${e(p.reviewNote || "")}</textarea></label>
        <label class="k100-check"><input type="checkbox" name="confirm" required>
          确认审核当前 v${record.version} 的内容并保留历史</label>
        <div class="k100-actions">
          ${p.status === "candidate" ? `
            <button type="submit" name="status" value="approved" class="ui-button btn primary" ${writable && !k.busy ? "" : "disabled"}>批准生效</button>
            <button type="submit" name="status" value="rejected" class="ui-button btn" ${writable && !k.busy ? "" : "disabled"}>拒绝</button>`
          : `<button type="submit" name="status" value="stale" class="ui-button btn" ${writable && !k.busy ? "" : "disabled"}>退役（标过期）</button>`}
        </div>
        ${writable ? "" : `<p class="ui-section-note">当前只读（演示/未连接/存储只读），不能审核。</p>`}
      </form>`
    : `<p class="ui-section-note">${p.status === "stale" ? "已退役" : "已拒绝"}；可在下方追加候选版本重新审核。</p>`;
  return drawer(p.title, `
    ${statusBadge(p.status)}
    ${props([
      ["键 / 版本", e(`${record.key} · v${record.version}（共 ${versions.length} 版）`)],
      ["类别", e(KNOWLEDGE_CATEGORIES.find(([v]) => v === p.category)?.[1] || p.category)],
      ["适用基线", `<code>${e(p.baselineSha)}</code>`],
      ["证据引用", e(p.sourceRefs.join(" · "))],
      ["被引用次数", "未采集（待后端引用计数接口）"],
      ["更新", e(`${time(record.at)} · ${record.actor}`)],
    ])}
    <h3>知识正文</h3><p class="k100-prose">${e(p.statement)}</p>
    ${p.reviewNote ? `<h3>审核意见</h3><p class="k100-prose">${e(p.reviewNote)}</p>` : ""}
    <h3>版本 diff${previous ? `（v${previous.version} → v${record.version}）` : ""}</h3>
    ${!previous ? empty("首个版本，无可对比的上一版")
      : diff.length ? diff.map((row) => `<div class="k100-diff"><span>${e(row.label)}</span>
          <span class="k100-before">${e(row.before)}</span><span>${e(row.after)}</span></div>`).join("")
      : empty("与上一版字段无差异")}
    ${p.status === "candidate" ? evalGateHtml(k) : ""}
    ${review}`, "kr100-knowledge-close");
}

function newKnowledgeForm(s, k) {
  const baseline = latestByKey(k.knowledge)[0]?.payload.baselineSha || "";
  return `<form id="kr100-knowledge-form" class="k100-form">
    <label>记录键<input class="ui-input" name="key" required maxlength="120" placeholder="如 pitfall-jwt-expiry"></label>
    <label>标题<input class="ui-input" name="title" required maxlength="200"></label>
    <label>类别<select class="ui-select-input" name="category">
      ${KNOWLEDGE_CATEGORIES.map(([v, label]) => `<option value="${v}">${label}</option>`).join("")}</select></label>
    <label>知识正文<textarea class="ui-textarea" name="statement" required maxlength="6000"></textarea></label>
    <label>证据引用（每行一条）<textarea class="ui-textarea" name="sourceRefs" required
      placeholder="https://… 或 issue/PR 引用"></textarea></label>
    <label>适用基线 SHA（40 位）<input class="ui-input" name="baselineSha" required
      pattern="[a-f0-9]{40}" value="${e(baseline)}" placeholder="40 位小写十六进制"></label>
    <div class="k100-actions"><button type="submit" class="ui-button btn primary"
      ${canWrite(s) && !k.busy ? "" : "disabled"}>提交候选（待审核）</button></div>
    <p class="ui-section-note">结构化表单替代手写 JSON；提交后需审核。</p>
  </form>`;
}

export function renderKnowledge100(s) {
  const k = kr(s);
  const counts = lifecycleCounts(k.knowledge);
  const rows = knowledgeRows(k.knowledge, k.stage);
  const selected = latestByKey(k.knowledge).find((r) => r.key === k.knowledgeKey);
  const note = loadNote(s, k.knowledgeState, k.knowledgeError, "知识库");
  const body = note || (k.stage === "referenced"
    ? empty("被引用计数未采集", "证据引用数不代表实际使用次数。")
    : knowledgeList(k, rows));
  const timeline = evolutionTimeline(k.knowledge);
  return `<div class="k100-page">
    ${tabs("knowledge", [["entries", "条目"], ["reviews", "晋升评审"], ["lifecycle", "生命周期"]], k.knowledgeTab)}
    ${kpis([
      ["知识条目", String(counts.total), "最新版本计"],
      ["候选待审核", String(counts.candidate), "晋升门禁"],
      ["已审核", String(counts.approved), "按实际项目与基线使用"],
      ["复用命中", "—", "引用计数未采集"],
    ])}
    ${tools(s, k, "knowledge")}
    ${k.showNewKnowledge ? newKnowledgeForm(s, k) : ""}
    ${panel("entries", k.knowledgeTab === "entries", body)}
    ${panel("reviews", k.knowledgeTab === "reviews", `${evalGateHtml(k)}${note || knowledgeList(k, knowledgeRows(k.knowledge, "candidate"))}`)}
    ${panel("lifecycle", k.knowledgeTab === "lifecycle", card("生命周期流水线", "BookOpen", `${pipeline(k)}${chips(KNOWLEDGE_STAGES, k.stage, "kr100-stage")}`) +
      card("进化时间线", "History", note || (timeline.length
        ? `<div class="k100-timeline">${timeline.map(row => `<div class="k100-rowline"><span>${e(row.title)} <small>v${row.version} · ${e(row.actor)}</small></span>${statusBadge(row.status)}<small>${e(time(row.at))}</small></div>`).join("")}</div>`
        : empty("暂无进化记录"))))}
    ${truncated(k.knowledge.length, k.knowledgeTotal)}
    ${selected ? knowledgeDrawer(s, k, selected) : ""}
    ${more("完整知识与评估 · 追加版本 / 评估实验 / 独立评估", renderWorkbenchPage(s), k.workbenchOpen)}
    ${mobileBar([["新建候选", "kr100-new-knowledge"], ["刷新", "refresh"],
      ["技术雷达", "navigate", 'data-view="radar"']])}
  </div>`;
}

function radarDrawer(s, k, record) {
  const versions = versionsOf(k.radar, record.key);
  const diff = versionDiff(record, versions[1]);
  const p = record.payload;
  const [, label, tone] = decisionMeta(p.decision);
  const url = issueUrl(s.snapshot?.project?.repo, p.issueNumber);
  const writable = canWrite(s);
  return drawer(p.title, `
    ${uiStatus({ label, tone })}
    ${props([
      ["来源", `<a href="${e(p.sourceUrl)}" target="_blank" rel="noreferrer">${e(p.sourceUrl)}</a>`],
      ["来源版本", e(p.sourceVersion)],
      ["自身基线", `<code>${e(p.baselineSha)}</code>`],
      ["版本", e(`v${record.version}（共 ${versions.length} 版）· ${time(record.at)} · ${record.actor}`)],
      ["评分拆解", "价值 / 证据 / 成本未采集"],
      ["关联 Issue", p.issueNumber
        ? (url ? `<a href="${e(url)}" target="_blank" rel="noreferrer">#${p.issueNumber}</a>` : `#${p.issueNumber}`)
        : "尚未关联"],
    ])}
    <h3>调研摘要</h3><p class="k100-prose">${e(p.summary)}</p>
    <h3>差异评估与决策理由</h3><p class="k100-prose">${e(p.reason)}</p>
    <h3>版本 diff${versions[1] ? `（v${versions[1].version} → v${record.version}）` : ""}</h3>
    ${!versions[1] ? empty("首个版本，无可对比的上一版")
      : diff.length ? diff.map((row) => `<div class="k100-diff"><span>${e(row.label)}</span>
          <span class="k100-before">${e(row.before)}</span><span>${e(row.after)}</span></div>`).join("")
      : empty("与上一版字段无差异")}
    <form id="kr100-decision-form" class="k100-form" data-key="${e(record.key)}" data-version="${record.version}">
      <label>决策<select class="ui-select-input" name="decision">
        ${RADAR_DECISIONS.map(([v, text]) =>
          `<option value="${v}" ${v === (k.radarDraftDecision || p.decision) ? "selected" : ""}>${text}</option>`).join("")}
      </select></label>
      <label>决策理由<textarea class="ui-textarea" name="reason" required maxlength="3000">${e(p.reason)}</textarea></label>
      <label>关联 Issue 号（采纳后已建则填，可空）
        <input class="ui-input" name="issueNumber" type="number" min="1" step="1"
          value="${e(p.issueNumber ?? "")}"></label>
      <label class="k100-check"><input type="checkbox" name="confirm" required>
        确认更新当前 v${record.version} 的决策并保留历史</label>
      <div class="k100-actions"><button type="submit" class="ui-button btn primary"
        ${writable && !k.busy ? "" : "disabled"}>保存决策</button></div>
      ${writable ? "" : `<p class="ui-section-note">当前只读（演示/未连接/存储只读），不能改决策。</p>`}
      <p class="ui-section-note">雷达记录无自动建单接口；下方「自动调研」可登记待评审需求。此处关联已有 Issue，采纳不触发派活。</p>
    </form>`, "kr100-radar-close");
}

function newRadarForm(s, k) {
  const baseline = latestByKey(k.radar)[0]?.payload.baselineSha || "";
  return `<form id="kr100-radar-form" class="k100-form">
    <label>标题<input class="ui-input" name="title" required maxlength="300"></label>
    <label>来源 URL（https）<input class="ui-input" name="sourceUrl" required type="url"
      placeholder="https://github.com/owner/repo"></label>
    <label>来源版本<input class="ui-input" name="sourceVersion" required maxlength="200"
      placeholder="tag / SHA / 版本号"></label>
    <label>自身基线 SHA（40 位）<input class="ui-input" name="baselineSha" required
      pattern="[a-f0-9]{40}" value="${e(baseline)}"></label>
    <label>调研摘要<textarea class="ui-textarea" name="summary" required maxlength="5000"></textarea></label>
    <label>初步评估<textarea class="ui-textarea" name="reason" required maxlength="3000"></textarea></label>
    <div class="k100-actions"><button type="submit" class="ui-button btn primary"
      ${canWrite(s) && !k.busy ? "" : "disabled"}>登记候选</button></div>
    <p class="ui-section-note">同来源与版本不可重复登记。</p>
  </form>`;
}

export function renderRadar100(s) {
  const k = kr(s);
  const counts = radarCounts(k.radar);
  const rows = radarRows(k.radar, k.decision);
  const selected = latestByKey(k.radar).find((r) => r.key === k.radarKey);
  const note = loadNote(s, k.radarState, k.radarError, "技术雷达");
  const filters = [["all", "全部"], ...RADAR_DECISIONS.map(([v, label]) => [v, label]),
    ["aging", `老化（${counts.aging}）`]];
  const ageLabel = (age) => !age || age.ageDays === null ? "—"
    : `${age.ageDays} 天${age.level === "stale" ? " · 严重老化" : age.level === "aging" ? " · 老化" : ""}`;
  const body = note || (rows.length ? table(["候选", "评分（价值/证据/成本）", "更新 / 老化", "Issue", "决策", ""],
      rows.map(({ record: r, age }) => {
        const [, label, tone] = decisionMeta(r.payload.decision);
        const url = issueUrl(s.snapshot?.project?.repo, r.payload.issueNumber);
        return `<tr class="${selected?.key === r.key ? "is-on" : ""}">
          <td><button type="button" class="k100-open" data-action="kr100-radar" data-id="${e(r.key)}">
            ${e(r.payload.title)}<small>${e(r.payload.sourceVersion)} · v${r.version} · ${e(time(r.at))}</small></button></td>
          <td data-label="评分" class="k100-uncollected">未采集</td>
          <td data-label="更新 / 老化">${e(ageLabel(age))}<small> ${age ? `${age.idleDays} 天未更新` : ""}</small></td>
          <td data-label="Issue">${r.payload.issueNumber
            ? (url ? `<a href="${e(url)}" target="_blank" rel="noreferrer">#${r.payload.issueNumber}</a>` : `#${r.payload.issueNumber}`)
            : "未建"}</td><td data-label="决策">${uiStatus({ label, tone })}</td>
          <td class="k100-row-actions">${[["adopt", "采纳"], ["insufficient", "暂缓"]].map(([value, text]) =>
            `<button type="button" class="k100-text-action" data-action="kr100-radar-decision" data-id="${e(r.key)}" data-value="${value}" ${canWrite(s) && !k.busy ? "" : "disabled"}>${text}</button>`).join("")}</td></tr>`;
      }).join(""), k.layout)
    : empty(k.radar.length ? "该决策下暂无候选" : "暂无雷达候选", "登记候选，或从下方自动调研获取候选。"));
  const flow = [["candidate", "待决策"], ["adopt", "已采纳"], ["optimize", "优化后采纳"], ["in-progress", "进行中"], ["implemented", "已实现"], ["insufficient", "暂缓"], ["reject", "拒绝"]];
  const pipelineBody = flow.map(([value, text]) => {
    const items = latestByKey(k.radar).filter(r => r.payload.decision === value);
    return `<section class="k100-flow-group"><h3>${text}<small>${items.length}</small></h3>${items.length ? items.map(r =>
      `<button type="button" class="k100-row" data-action="kr100-radar" data-id="${e(r.key)}"><span class="k100-row-name">${e(r.payload.title)}<small>${e(r.payload.reason)}</small></span>${e(time(r.at))}</button>`).join("") : '<p class="ui-section-note">暂无候选</p>'}</section>`;
  }).join("");
  return `<div class="k100-page">
    ${tabs("radar", [["candidates", "候选评分"], ["pipeline", "采纳流水线"]], k.radarTab)}
    ${kpis([
      ["雷达候选", String(counts.total), "最新版本计"],
      ["待决策", String(counts.candidate), `暂缓 ${counts.deferred}`],
      ["已采纳线", String(counts.adopted), "采纳/优化/进行中/已实现"],
      ["已建 Issue", String(counts.withIssue), `老化 ${counts.aging} 个`],
    ])}
    ${tools(s, k, "radar")}
    ${k.showNewRadar ? newRadarForm(s, k) : ""}
    ${panel("candidates", k.radarTab === "candidates", body)}
    ${panel("pipeline", k.radarTab === "pipeline", `${chips(filters, k.decision, "kr100-decision-filter")}${note || pipelineBody}`)}
    ${truncated(k.radar.length, k.radarTotal)}
    ${selected ? radarDrawer(s, k, selected) : ""}
    ${more("完整技术雷达 · 技术候选 / 自动调研登记", renderWorkbenchPage(s), k.workbenchOpen)}
    ${mobileBar([["登记候选", "kr100-new-radar"], ["刷新", "refresh"],
      ["知识库", "navigate", 'data-view="knowledge"']])}
  </div>`;
}
