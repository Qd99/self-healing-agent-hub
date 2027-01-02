import { e } from "../../shared/view.js";
import { usageLabel, writeAllowed } from "./model.js";

export function renderConfigDrawer(snapshot, state, { connections = "" } = {}) {
  const writable = writeAllowed(snapshot);
  const agents = state?.agents ?? [];
  const selected = agents.find((agent) => agent.id === state?.agentId) || agents[0] || null;
  const config = state?.config;
  const usage = state?.usage;
  const reason = writable ? "" : "当前快照只读，保存与轮换已禁用。";
  const agentOptions = agents
    .map(
      (agent) =>
        `<option value="${e(agent.id)}" ${selected?.id === agent.id ? "selected" : ""}>${e(agent.name)}</option>`,
    )
    .join("");
  const form = selected
    ? `<form id="v20-config-form">
        <label>Agent<select name="agentId" data-action="config-agent">${agentOptions}</select></label>
        <p>Provider ${e(config?.provider || "未配置")} · 模型 ${e(config?.model || "未配置")}</p>
        <p>用量 ${e(usageLabel(usage))}</p>
        <p>Key ${e(config?.keyMasked || "未设置")} · ${e(config?.keyStatus || "none")}</p>
        <label>单次预算<input name="budgetPerRun" type="number" min="0" step="0.01" value="${e(config?.budgetPerRun ?? "")}" ${writable && config ? "" : "disabled"}></label>
        <label>日预算<input name="budgetDaily" type="number" min="0" step="0.01" value="${e(config?.budgetDaily ?? "")}" ${writable && config ? "" : "disabled"}></label>
        <label>新 Key<input name="apiKey" type="password" autocomplete="off" ${writable ? "" : "disabled"}></label>
        ${state?.error ? `<p class="muse-banner is-error">${e(state.error)}</p>` : ""}
        ${state?.rotatedOnce ? `<p class="muse-banner">新密钥仅展示一次：<code>${e(state.rotatedOnce)}</code></p>` : ""}
        <div class="acts">
          <button class="muse-btn primary" type="submit" ${writable && config ? "" : "disabled"} title="${e(reason)}">保存预算</button>
          <button class="muse-btn" type="button" data-action="key-rotate-ask" ${writable && config ? "" : "disabled"}>轮换 Key</button>
        </div>
      </form>`
    : `<p>尚未配对 Agent，无法读取模型配置。</p>`;
  return `<aside class="muse-drawer" role="dialog" aria-label="全局配置">
    <h2>全局配置</h2>
    <p>模型 / Key 配置中心。保存预算时会整对象合并，保留 params 与 freeTier。</p>
    ${form}
    <p>监控配置请到 <a href="#metrics">指标</a>，路由规则请到 <a href="#engine">引擎</a>。</p>
    ${connections}
    <div class="acts"><button class="muse-btn" data-action="config-close">关闭</button>${snapshot ? `<button class="muse-btn" data-action="logout">退出登录</button>` : ""}</div>
  </aside>`;
}

export function renderRotateDialog() {
  return `<div class="muse-overlay" data-action="key-rotate-cancel"><div class="muse-modal" role="dialog" aria-label="轮换密钥">
    <h2>确认轮换 Key？</h2>
    <p>旧密钥立即失效。新密钥明文只展示一次，不会写入日志或本地缓存。</p>
    <div class="acts"><button class="muse-btn" data-action="key-rotate-cancel">取消</button>
    <button class="muse-btn primary" data-action="key-rotate-confirm">确认轮换</button></div>
  </div></div>`;
}
