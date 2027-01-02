import { e, formatTime } from "../../shared/view.js";
import { readonlyReason } from "../../shared/can.js";
import { approvalWriteState } from "./controller.js";
import {
  CONFLICT_MESSAGE,
  SLA_DEFAULT_PILL,
  SLA_UNCONFIGURED,
  approvalKpis,
  collectApprovals,
  filterApprovals,
} from "./model.js";

const text = (value, fallback = "未提供") =>
  e(
    (typeof value === "string" && value.length) || typeof value === "number"
      ? value
      : fallback,
  );
const shortId = (value) =>
  typeof value === "string" && value.length > 8 ? value.slice(0, 8) : value;

function slaBadge(item) {
  if (!item.sla.configured)
    return `<span class="sla-badge default"><i></i>${e(SLA_DEFAULT_PILL)}</span>`;
  return `<span class="sla-badge ${item.sla.remainMs <= 0 ? "over" : "low"}"><i></i>${e(item.sla.label)}</span>`;
}

function riskBadge(item) {
  return `<span class="risk-badge ${e(item.risk)}">${item.risk === "high" ? "高风险" : item.risk === "medium" ? "中风险" : "低风险"}</span>`;
}

function protectBadge(item) {
  return item.protectedPath
    ? `<span class="protect-badge">受保护路径</span>`
    : "";
}

export function renderCandidateEvidence(item) {
  if (!item) return `<p class="v-muted">选择一条审批单查看候选证据。</p>`;
  if (item.kind === "protected-path") {
    const change = item.change;
    return `<div class="sla-ev"><p><b>受保护路径</b> 二次审批</p><p>变更编号 ${text(change.changeId)}</p><p>原清单：${text((change.previousPaths ?? []).join("、"), "无")}</p><p>待生效清单：${text((change.protectedPaths ?? []).join("、"), "无")}</p></div>`;
  }
  const entry = item.entry;
  const evidence = entry?.evidence;
  const summary = (value) =>
    typeof value === "string" ? value : (value?.summary ?? value?.status);
  return `<div class="sla-ev">
    <p><b>${text(item.title)}</b> ${protectBadge(item)}</p>
    <p>轮次 ${text(item.round)} · 关卡 ${text(item.gate?.title, "无待处理关卡")}</p>
    <p class="hash-line">候选摘要 <code>${text(entry?.proposal?.contentHash)}</code></p>
    <p>变更前 ${text(summary(evidence?.beforeState))}</p>
    <p>变更后 ${text(summary(evidence?.afterState))}</p>
    <p>检查通过 ${text(evidence?.checksPass?.join("，"), "未报告")}</p>
    <p>检查失败 ${text(evidence?.checksFail?.join("，"), "未报告失败")}</p>
    ${
      item.protectedPaths.length
        ? `<p>命中路径：${text(item.protectedPaths.join("、"))}</p>`
        : ""
    }
    ${
      entry?.diff?.length
        ? `<ul>${entry.diff
            .map(
              (file) =>
                `<li>${text(file.path)} · +${text(file.additions)} / −${text(file.deletions)}</li>`,
            )
            .join("")}</ul>`
        : "<p>本次快照没有候选 diff。</p>"
    }
  </div>`;
}

export function renderApprovalsPage(snapshot, ui, session) {
  if (session.status === "signed-out" || session.status === "blocked")
    return "";
  if (session.error && !snapshot)
    return `<div class="muse-banner is-error" role="alert">${e(session.error.message)} <button class="muse-btn" data-action="refresh">重试</button></div>`;
  if (!snapshot)
    return `<div class="muse-empty" role="status">正在读取审批快照…</div>`;

  const items = collectApprovals(snapshot);
  const visible = filterApprovals(items, ui);
  const kpis = approvalKpis(items);
  const slaReady = kpis.slaConfigured;
  const writeBlocked = snapshot.storage?.status !== "ready";
  const reason = readonlyReason(snapshot);

  const banners = [
    writeBlocked
      ? `<div class="muse-banner is-warn" role="status">${e(reason)}</div>`
      : "",
    session.error
      ? `<div class="muse-banner is-error" role="alert">${e(session.error.message)} <button class="muse-btn" data-action="refresh">重试</button></div>`
      : "",
    ui.conflict
      ? `<div class="muse-banner is-error" role="alert">${e(CONFLICT_MESSAGE)}。最新状态：${text(ui.conflict.status)} · 处理人 ${text(ui.conflict.actor)} <button class="muse-btn" data-action="approval-refresh">一键刷新</button></div>`
      : "",
  ].join("");

  const filters = ["全部", "待处理", "已完成", "已拒绝"]
    .map(
      (name) =>
        `<button class="fchip ${ui.status === name ? "sel" : ""}" data-action="approval-filter" data-status="${e(name)}">${e(name)}</button>`,
    )
    .join("");
  const slaFilters = ["临近超时", "已超时"]
    .map(
      (name) =>
        `<button class="fchip" data-action="approval-sla" data-sla="${e(name)}" ${slaReady ? "" : "disabled"} title="${slaReady ? "" : e(SLA_UNCONFIGURED)}">${e(name)}</button>`,
    )
    .join("");

  let body = "";
  if (!items.length) {
    body = `<div class="muse-empty"><strong>当前没有审批单</strong><p>当前管理快照没有待处理或历史审批记录。</p></div>`;
  } else if (!visible.length) {
    body = `<div class="muse-empty"><strong>没有匹配的审批单</strong><p>请调整筛选条件。</p><button class="muse-btn" data-action="approval-reset">重置筛选</button></div>`;
  } else {
    const rows = visible
      .map((item) => {
        const write = approvalWriteState(snapshot, item);
        const selected = ui.selectedId === item.id;
        return `<tr class="${selected ? "sel" : ""}" data-approval-id="${e(item.id)}">
          <td><button class="muse-topbtn" data-action="approval-select" data-id="${e(item.id)}" title="${text(item.title)}">${text(item.title)}</button><div class="v-muted" title="${text(item.id)}">${text(shortId(item.id))}</div>${protectBadge(item)}</td>
          <td>${text(item.actor)}</td>
          <td>${riskBadge(item)}</td>
          <td>${slaBadge(item)}</td>
          <td>${text({ pending: "待处理", approved: "已完成", rejected: "已拒绝" }[item.status] || item.status)}</td>
          <td class="rowacts">${
            item.status === "pending"
              ? `<button class="muse-btn primary" data-action="approval-ask" data-decision="approve" data-id="${e(item.id)}" ${write.allowed ? "" : "disabled"}>批准</button>
                 <button class="muse-btn danger" data-action="approval-ask" data-decision="reject" data-id="${e(item.id)}" ${write.allowed && item.kind !== "protected-path" ? "" : "disabled"}>拒绝</button>`
              : ""
          }</td>
        </tr>`;
      })
      .join("");
    const cards = visible
      .map((item) => {
        const write = approvalWriteState(snapshot, item);
        return `<article class="vcard" data-approval-id="${e(item.id)}">
          <h4>${text(item.title)} ${protectBadge(item)}</h4>
          <p title="${text(item.id)}">${text(shortId(item.id))} · ${text(item.actor)}</p>
          <p>${riskBadge(item)} ${slaBadge(item)}</p>
          ${
            item.status === "pending"
              ? `<div class="acts"><button class="muse-btn primary" data-action="approval-ask" data-decision="approve" data-id="${e(item.id)}" ${write.allowed ? "" : "disabled"}>批准</button>
                 <button class="muse-btn danger" data-action="approval-ask" data-decision="reject" data-id="${e(item.id)}" ${write.allowed && item.kind !== "protected-path" ? "" : "disabled"}>拒绝</button></div>`
              : ""
          }
        </article>`;
      })
      .join("");
    body = `<table class="appr-table"><thead><tr><th>审批事项</th><th>申请人</th><th>风险</th><th>SLA</th><th>状态</th><th></th></tr></thead><tbody>${rows}</tbody></table><div class="appr-cards">${cards}</div>`;
  }

  return `${banners}
    <div class="sla-kpis">
      <div class="sla-kpi"><span>待审批</span><b>${kpis.pending}</b><small>两级审批 · 真实快照</small></div>
      <div class="sla-kpi ok"><span>已完成</span><b>${kpis.approved}</b><small>全程留痕</small></div>
      <div class="sla-kpi"><span>已拒绝</span><b>${kpis.rejected}</b><small>需填写理由</small></div>
      <div class="sla-kpi"><span>SLA</span><b>${slaReady ? "已配置" : "默认"}</b><small>${e(slaReady ? "以后端截止时间为准" : SLA_UNCONFIGURED)}</small></div>
    </div>
    <div class="sla-row2"><span class="lab">筛选</span>${filters}${slaFilters}<span class="hint2">${e(SLA_UNCONFIGURED)}</span></div>
    ${body}`;
}

export function renderApprovalModal(item, draft, busy) {
  if (!item) return "";
  const reject = draft.decision === "reject";
  return `<div class="muse-overlay" data-action="approval-cancel-modal"><div class="muse-modal" role="dialog" aria-modal="true" aria-labelledby="approval-modal-title">
    <h2 id="approval-modal-title">${reject ? "确认拒绝" : "确认批准"} ${protectBadge(item)}</h2>
    <p>${text(item.title)}</p>
    ${item.protectedPath ? `<p>受保护路径：${text(item.protectedPaths.join("、"), "见证据")}</p>` : ""}
    ${renderCandidateEvidence(item)}
    ${
      reject
        ? `<label>拒绝理由<textarea data-approval-comment maxlength="500">${e(draft.comment || "")}</textarea></label>`
        : `<label>审批说明（可选）<textarea data-approval-comment maxlength="500">${e(draft.comment || "")}</textarea></label>`
    }
    <p class="v-muted">请再次确认，避免误触。</p>
    <div class="acts">
      <button class="muse-btn" data-action="approval-cancel-modal">取消</button>
      <button class="muse-btn ${reject ? "danger" : "primary"}" data-action="approval-confirm" ${busy ? "disabled" : ""}>${busy ? "提交中…" : "确认提交"}</button>
    </div>
  </div></div>`;
}

export function inspectorTabs(tab) {
  return ["详情", "历史", "变更", "文件"]
    .map(
      (name, index) =>
        `<button class="${tab === index ? "sel" : ""}" data-action="inspector-tab" data-tab="${index}">${name}</button>`,
    )
    .join("");
}

export function inspectorEmptyCopy(page) {
  if (page === "approvals") return "选择审批单后在此查看详情、历史、变更与文件。";
  if (page === "overview") return "选择概览中的待处理事项后，在此查看详情、历史、变更与文件。";
  if (page === "chat" || page === "dm") return "选择消息或关联任务后，在此查看详情、历史、变更与文件。";
  if (page === "agents") return "选择节点后，在此查看详情、历史、变更与文件。";
  if (page === "requirements") return "选择需求、计划节点或 Issue 草稿后，在此查看详情、历史、变更与文件。";
  if (page === "trace") return "选择 Span 或历史任务 Trace 后，在此查看详情、历史、变更与文件。";
  if (page === "metrics") return "选择指标序列或监控配置项后，在此查看详情、历史、变更与文件。";
  if (page === "healing") return "选择告警或 Finding 后，在此查看详情、历史、变更与文件。";
  if (page === "engine") return "选择路由规则、信任阶梯或熔断策略后，在此查看详情、历史、变更与文件。";
  if (page === "jenkins") return "选择构建或阶段后，在此查看详情、历史、变更与文件。";
  if (page === "activity") return "选择活动或审计记录后，在此查看详情、历史、变更与文件。";
  if (page === "tasks") return "选择任务后，在此查看详情、历史、变更与文件。";
  if (page === "tests") return "选择测试运行、失败用例或评测批次后，在此查看详情、历史、变更与文件。";
  if (page === "delivery") return "选择发布环境、发布记录或回滚目标后，在此查看详情、历史、变更与文件。";
  if (page === "knowledge") return "选择知识文档或账本记录后，在此查看详情、历史、变更与文件。";
  if (page === "radar") return "选择雷达项或服务依赖节点后，在此查看详情、历史、变更与文件。";
  return "选择当前页记录后，在此查看详情、历史、变更与文件。";
}

export function renderInspector(item, tab, snapshot, emptyCopy = inspectorEmptyCopy("approvals")) {
  const tabs = `<div class="tabs">${inspectorTabs(tab)}</div>`;
  if (!item) return `${tabs}<p class="v-muted">${e(emptyCopy)}</p>`;
  if (tab === 1) {
    const history = item.entry?.approvalFlow?.history ?? [];
    return `${tabs}${
      history.length
        ? `<ul>${history
            .map(
              (row) =>
                `<li>${e(formatTime(row.at))} · ${text(row.actor)} · ${text(row.decision)} · ${text(row.comment, "")}</li>`,
            )
            .join("")}</ul>`
        : "<p>暂无审批历史。</p>"
    }`;
  }
  if (tab === 2)
    return `${tabs}<p>任务修订 ${text(item.revision)} · 快照修订 ${text(snapshot?.revision)}</p>`;
  if (tab === 3) {
    const files = item.entry?.diff ?? [];
    return `${tabs}${
      files.length
        ? `<ul>${files.map((file) => `<li>${text(file.path)}</li>`).join("")}</ul>`
        : "<p>没有候选文件。</p>"
    }`;
  }
  return `${tabs}${renderCandidateEvidence(item)}`;
}
