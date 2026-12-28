import { e, empty } from "../../shared/view.js";
import { properties, sourceContent, text } from "../../shared/workspace.js";

const show = value => text(value, "未记录");
const notes = {
  ready: "资料已就绪", "needs-input": "待补资料", adopted: "已采纳", rejected: "未采纳",
  unknown: "未知", full: "全文", section: "片段", metadata: "仅元数据", "required-unread": "必读未读",
  unread: "未读", unavailable: "不可用", "not-configured": "未配置", "not-run": "未执行",
};
const state = v => show(Object.hasOwn(notes, v) ? notes[v] : v);
const steps = ["冻结需求", "经验索引", "产品要求", "接口与数据", "架构决策", "既有用例", "历史问题", "采纳计划"];
const tabs = [["info", "待补资料"], ["evidence", "八步依据"], ["cases", "执行回执"]];
const anchor = (href, label) => '<a href="' + e(href) + '">' + e(label) + '</a>';
const facts = pairs => properties(pairs.map(([k,v]) => [k, show(v)]));
const optionalFacts = (obj, labels) => {
  const rows = labels.filter(([k]) => obj[k] !== undefined && obj[k] !== null);
  return rows.length ? facts(rows.map(([k,label]) => [label,obj[k]])) : "";
};
const badge = value => '<span class="gov-badge" data-state="' + e(value) + '">' + state(value) + '</span>';
const box = (title, body) => '<section><h3>' + e(title) + '</h3>' + body + '</section>';
const disclosure = (title, body) => '<details class="gov-fold"><summary>' + e(title) + '</summary>' + body + '</details>';

export function ensureGovernanceStyle(doc) {
  if (!doc.head || doc.getElementById("governance-styles")) return;
  const sheet = doc.createElement("link");
  sheet.id = "governance-styles";
  sheet.rel = "stylesheet";
  sheet.href = new URL("./testing-governance.css", import.meta.url).href;
  doc.head.append(sheet);
}

function sourceView(source, render, exact = false) {
  if (["INVALID_RESPONSE","GOVERNANCE_SCOPE_UNVERIFIED"].includes(source?.code))
    return empty("无法核实当前项目的资料", "请刷新快照后重试。");
  if (source?.state === "missing")
    return exact && source.code === "GOVERNANCE_NOT_FOUND"
      ? empty("没有该批次修订的记录") : empty("此入口暂不可用", "请刷新快照后重试。");
  return sourceContent(source, render);
}

function exactDetail(source, selection) {
  const v = source?.state === "ready" ? source.value : null;
  return selection?.batchId && v?.batchId === selection.batchId && v.revision === selection.revision ? v : null;
}
function choiceLabel(row, exact) {
  const id = show(exact?.requirementRef ?? row.requirementRef ?? "所选批次");
  // Once the revision is read, the adjacent summary owns the version/date.
  return exact ? id : id + ' · 版本 ' + show(row.revision);
}
function batchList(v, selection, href, filter, exact) {
  if (!Array.isArray(v.items)) return empty("无法读取批次列表");
  const search = filter.trim().toLowerCase();
  const rows = v.items.filter(r => !search || [r.requirementRef,r.batchId,r.revision,notes[r.readiness]]
    .filter(x => x != null).some(x => String(x).toLowerCase().includes(search)));
  const chosen = r => r.batchId === selection.batchId && r.revision === selection.revision;
  const hasChoice = !!selection.batchId;
  const placeholder = '<option value="' + e(href(selection.page)) + '"' + (!hasChoice ? ' selected' : '') + '>' +
    (hasChoice ? '清除选择' : '请选择批次') + '</option>';
  const pinned = hasChoice && !rows.some(chosen)
    ? '<option value="' + e(href(selection.page,selection.batchId,selection.revision)) +
      '" selected disabled>' + choiceLabel(selection,exact) + '</option>' : '';
  const options = rows.map(r => '<option value="' + e(href(v.page,r.batchId,r.revision)) + '"' +
    (chosen(r) ? ' selected' : '') + '>' + choiceLabel(r,chosen(r) ? exact : null) +
    (chosen(r) ? '' : ' · ' + state(r.readiness)) + '</option>').join("");
  const pages = '<div class="gov-page"><span>第 ' + show(v.page) + ' 页 · 共 ' + show(v.total) +
    ' 个批次 · 本页匹配 ' + show(rows.length) + ' / ' + show(v.items.length) + '</span>' +
    (v.page > 1 ? anchor(href(v.page-1), "上一页") : "") +
    (v.page*v.pageSize < v.total ? anchor(href(v.page+1), "下一页") : "") + '</div>';
  return '<label for="gov-choose">测试批次</label><select id="gov-choose" aria-label="选择测试批次">' +
    placeholder + pinned + options + '</select>' + pages +
    (!v.items.length ? '<small>暂无已保存的测试批次。</small>' :
      !rows.length ? '<small>本页没有匹配的批次。</small>' : '');
}
export function renderGovernanceChoices(source, selection, href, filter, detailSource) {
  if (!selection) return empty("批次链接无效");
  const exact = exactDetail(detailSource,selection);
  const standalone = selection.batchId && source?.state !== "ready";
  const pinned = standalone && exact
    ? '<label for="gov-choose">测试批次</label><select id="gov-choose" disabled><option selected>' +
      choiceLabel(exact,exact) + '</option></select>' : '';
  return pinned +
    sourceView(source, v => batchList(v,selection,href,filter,exact)) +
    (standalone ? anchor(href(selection.page),"清除选择") : "");
}

function sourceEvidence(i) {
  const location = i.startLine == null || i.endLine == null ? "" : " · L" + show(i.startLine) + "–" + show(i.endLine);
  return '<li><strong>' + show(i.sourceKey ?? i.key) + '</strong> · ' + state(i.decision) + '：' + show(i.reason) +
    '<p>' + show(i.path) + location + ' · ' + state(i.readState) + '</p><small>读取 ' + show(i.readBytes) +
    ' B · 纳入上下文 ' + show(i.injectedBytes) + ' B · 版本 ' + show(i.version) + '</small>' +
    optionalFacts(i,[["key","知识键"],["kind","资料类型"],["sourceRole","来源角色"],["date","来源日期"],
      ["template","经验模板"],["executionState","执行记录"],["originSizeBytes","来源字节"],["byteLength","对象字节"],
      ["fragmentBytes","片段字节"],["reservedThrough","累计预留"],["originBlobRef","来源对象"],
      ["blobSha","对象 SHA"],["observedDigest","实读摘要"],["fragmentDigest","片段摘要"],
      ["contentDigest","内容摘要"],["contextDigest","上下文摘要"]]) + '</li>';
}
function stepsView(v) {
  return '<ol class="gov-steps">' + v.steps.map(s => {
    const entries = s.items.map(sourceEvidence).join("");
    const external = (s.externalSources ?? []).map(x => '<li>' + show(x.key) + '：' + state(x.status) + '</li>').join("");
    const adoptions = (s.adoptions ?? []).map(x => '<li>步骤 ' + show(x.step) + ' · ' + show(x.key) +
      ' · 版本 ' + show(x.version) + '：' + state(x.decision) + ' · ' + show(x.reason) + '</li>').join("");
    const baseline = s.step === 1 ? facts([["需求修订",v.requirementRevision],["规则版本",v.ruleVersion],
      ["基线 SHA",v.baselineSha],["源码树",v.treeSha],["冻结需求摘要",v.contractHash]]) : "";
    return '<li data-step="' + e(s.step) + '"><details><summary>第 ' + e(s.step) + ' 步 · ' + e(steps[s.step-1]) +
      '</summary>' + baseline + (entries ? '<ul>' + entries + '</ul>' : "") +
      (external ? box("外部历史来源", '<ul>' + external + '</ul>') : "") +
      (adoptions ? box("采纳清单", '<ul>' + adoptions + '</ul>') : "") +
      (!entries && !external && !adoptions && !baseline ? '<p>没有已记录条目。</p>' : "") + '</details></li>';
  }).join("") + '</ol>';
}
const relations = { copy:"复制配置", roundtrip:"导出与导入", publish:"发布前后", debug:"调试界面",
  template:"应用模板", audit:"审计记录", query:"查询配置" };
const stepHints = [
  ["冻结需求", "核对修订与基线"], ["经验索引", "核对知识版本"],
  ["产品需求", "核对冻结需求 / 产品文档"], ["接口数据", "核对接口与数据契约"],
  ["架构决策", "核对已有架构决策"], ["测试依据", "核对用例与回归记录"],
  ["历史排障", "核对排障与历史记录"], ["采纳计划", "核对采纳记录"],
];
function infoView(v) {
  const gaps = v.gaps.map((g,index) => {
    const relation = Object.hasOwn(relations,g.relationKey) ? relations[g.relationKey] : null;
    const [title, hint] = stepHints[g.step-1] ?? (relation ? [relation, "核对配置经验"] : ["资料缺口", "核对原始记录"]);
    const refs = v.steps.find(s => s.step === g.step)?.items.filter(i => g.key && (i.sourceKey === g.key || i.key === g.key) && i.path) ?? [];
    const origin = optionalFacts(g,[["step","来源步骤"],["key","来源键"],["relationKey","关系键"],["reason","原始原因"]]) +
      (typeof g.required === "boolean" ? facts([["是否必需",g.required ? "是" : "否"]]) : "") +
      (refs.length ? facts(refs.map(i => ["已记录来源", i.path])) : "");
    const ordinal = String(index + 1).padStart(2, "0");
    return '<li><div class="gov-gapText"><strong><span class="gov-ordinal" aria-hidden="true">' + ordinal +
      '</span> ' + e(title) + '</strong><span>' + e(hint) + '</span></div><details class="gov-gapRef"><summary>查看<span class="sr-only">原始原因：' + e(title) +
      '</span></summary>' + origin + '</details></li>';
  }).join("");
  return gaps ? '<ol class="gov-gaps" role="list" aria-label="待补资料">' + gaps + '</ol>' : '<p>没有记录的缺口。</p>';
}
function fingerprint(v) {
  return disclosure("原始批次与摘要", facts([["批次", v.batchId],["需求修订",v.requirementRevision],["规则版本",v.ruleVersion],
    ["基线 SHA",v.baselineSha],["源码树",v.treeSha],["冻结需求摘要",v.contractHash],
    ["来源摘要",v.sourceDigest],["台账摘要",v.ledgerDigest],["知识摘要",v.knowledgeDigest],["计划摘要",v.planDigest]]));
}
function caseView(v) {
  const rows = v.cases.map(c => '<li><strong>' + show(c.caseId) + '</strong> · 版本 ' + show(c.caseVersion) +
    optionalFacts(c,[["relationKey","配置关系"],["semanticDigest","用例语义摘要"]]) +
    (c.knowledgeRef ? optionalFacts(c.knowledgeRef,[["key","依据知识"],["version","知识版本"],["contentDigest","知识内容摘要"]]) :
       '<p>未记录用例依据知识。</p>') + '</li>').join("");
  return box("用例与执行证据", (rows ? '<ul class="gov-items">' + rows + '</ul>' : '<p>没有已生成的用例。</p>') +
    '<p class="gov-note">设计用例不等于执行。执行与清理分别核验，回执状态见批次摘要。</p>');
}
function hasEvidence(step, v) {
  const nonblank = x => typeof x === "string" && !!x.trim();
  const frozen = step.step === 1 && v.requirementRevision != null && nonblank(v.ruleVersion) &&
    /^[a-f0-9]{64}$/.test(v.contractHash) && [v.treeSha,v.baselineSha].every(x => /^[a-f0-9]{40}$/.test(x));
  return frozen || step.items.some(i => nonblank(i.key ?? i.sourceKey) && nonblank(i.decision) && nonblank(i.reason)) ||
    (step.step === 7 && step.externalSources?.some(x => nonblank(x.key) && nonblank(x.status))) ||
    (step.step === 8 && step.adoptions?.some(x => nonblank(x.key) && nonblank(x.decision) && nonblank(x.reason)));
}
function strip(v) {
  const metric = (label,value) => '<div><dt>' + e(label) + '</dt><dd>' + value + '</dd></div>';
  const receipt = r => !v ? "—" : r == null ? "未取得" : "有记录";
  return '<dl class="gov-strip" aria-label="批次摘要">' +
    metric("资料状态",v ? badge(v.readiness) : "—") +
    metric("缺口",v ? show(v.gaps.length) : "—") + metric("用例",v ? show(v.cases.length) : "—") +
    metric("执行回执",receipt(v?.executionReceipt)) + metric("清理回执",receipt(v?.cleanupReceipt)) +
    metric("版本 / 日期",v ? 'v' + show(v.revision) + ' · ' + show(v.asOf) : "—") + '</dl>';
}
function batchDetail(v, selection, active) {
  if (v.batchId !== selection.batchId || v.revision !== selection.revision)
    return empty("无法读取指定版本", "响应与所选批次或修订不一致。");
  const counters = { info: v.gaps.length, evidence: v.steps.filter(s => hasEvidence(s,v)).length + "/8",
    cases: v.executionReceipt == null ? 0 : 1 };
  const buttons = tabs.map(([key,label]) => '<button type="button" role="tab" id="gov-tab-' + key +
    '" data-governance-tab="' + key + '" aria-controls="gov-panel-' + key + '" aria-selected="' +
    (key === active) + '" tabindex="' + (key === active ? "0" : "-1") + '"' +
    (key === "evidence" ? ' title="有结构化记录的步骤数，不是完成率"' : '') +
    '>' + label + ' <span>' + e(counters[key]) + '</span></button>').join("");
  const panels = tabs.map(([key]) => '<section role="tabpanel" class="gov-tabpanel" id="gov-panel-' + key +
    '" aria-labelledby="gov-tab-' + key + '" ' + (key === active ? 'tabindex="0">' +
      (key === "info" ? infoView(v) : key === "evidence" ? box("检索与采纳记录",stepsView(v)) : caseView(v)) : "hidden>") + '</section>').join("");
  return strip(v) +
    '<div role="tablist" class="gov-tabs" aria-label="批次资料">' + buttons + '</div>' + panels +
    '<footer class="gov-foot">' + fingerprint(v) + '</footer>';
}
export function renderTestingGovernance(ws, selection, href, tab = "info", filter = "") {
  const exact = exactDetail(ws.governanceDetail,selection);
  const accessibleName = exact ? (exact.requirementRef ?? "批次详情") + " · 版本 " + exact.revision : "批次详情";
  let detail = empty("请选择测试批次");
  if (selection?.batchId) {
    detail = sourceView(ws.governanceDetail, v => batchDetail(v,selection,tab), true);
    if (ws.governanceDetail?.state !== "ready") detail = strip(null) + detail;
  }
  return '<section class="gov-board" aria-label="批次工作区"><div class="gov-controls">' +
    '<div id="gov-choices">' + renderGovernanceChoices(ws.governanceList,selection,href,filter,ws.governanceDetail) +
    '</div><label class="gov-filter" for="gov-filter">本页筛选<input id="gov-filter" type="search" maxlength="200" aria-label="筛选本页批次" placeholder="需求、批次或版本" value="' +
    e(filter) + '"></label></div><article class="gov-detail" id="gov-detail-title" tabindex="-1" aria-label="' + e(accessibleName) + '">' + detail + '</article></section>';
}

export function governanceTabFromKey(current, key) {
  const ids = tabs.map(([id]) => id);
  const n = ids.indexOf(current);
  if (n < 0) return null;
  if (key === "Home") return ids[0];
  if (key === "End") return ids[ids.length-1];
  if (key === "ArrowLeft" || key === "ArrowRight")
    return ids[(n + (key === "ArrowLeft" ? -1 : 1) + ids.length) % ids.length];
  return null;
}
export const isGovernanceTab = value => tabs.some(([id]) => id === value);
