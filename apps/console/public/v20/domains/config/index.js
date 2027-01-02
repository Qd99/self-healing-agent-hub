import { e } from "../../shared/view.js";

/** Full-object merge for model config writes. Incomplete reads never overwrite. */
export const INCOMPLETE_READ =
  "未完整读取当前模型配置，拒绝覆盖保存。请刷新后重试。";
export const STALE_FORM = "配置表单已过期，请刷新后重试。";

export function isCompleteConfig(config) {
  return Boolean(
    config &&
      typeof config === "object" &&
      typeof config.provider === "string" &&
      config.provider &&
      typeof config.model === "string" &&
      config.model &&
      config.params &&
      typeof config.params === "object" &&
      !Array.isArray(config.params),
  );
}

export function mergeModelConfig(existing, patch = {}, { loadedAt } = {}) {
  if (!isCompleteConfig(existing)) {
    const error = new Error(INCOMPLETE_READ);
    error.code = "INCOMPLETE_READ";
    throw error;
  }
  if (!loadedAt || !existing.updatedAt || loadedAt !== existing.updatedAt) {
    const error = new Error(STALE_FORM);
    error.code = "STALE_FORM";
    throw error;
  }
  const patched = patch.params && typeof patch.params === "object" ? patch.params : {};
  const params = {
    temperature:
      patched.temperature !== undefined
        ? patched.temperature
        : (existing.params.temperature ?? null),
    contextLimit:
      patched.contextLimit !== undefined
        ? patched.contextLimit
        : (existing.params.contextLimit ?? null),
    toolPermissions: [
      ...(patched.toolPermissions ?? existing.params.toolPermissions ?? []),
    ],
  };
  return {
    provider: patch.provider ?? existing.provider,
    model: patch.model ?? existing.model,
    params,
    budgetPerRun:
      patch.budgetPerRun !== undefined ? patch.budgetPerRun : existing.budgetPerRun ?? null,
    budgetDaily:
      patch.budgetDaily !== undefined ? patch.budgetDaily : existing.budgetDaily ?? null,
    freeTier: existing.freeTier === true,
  };
}

export function usageLabel(usage) {
  const cost = Number(usage?.costTotal);
  const runs = Number(usage?.runCount);
  if (!Number.isFinite(cost) || cost === 0 || !runs)
    return "$0.00 / 未产生调用";
  return `$${cost.toFixed(2)} / ${runs} 次调用`;
}

export function writeAllowed(snapshot) {
  if (!snapshot || snapshot.storage?.status !== "ready") return false;
  if (snapshot.capabilities?.writable === false) return false;
  return true;
}


export async function readFullConfig(api, agentId) {
  const payload = await api.superagent("superagentModelConfig", agentId);
  return payload.config ?? null;
}

export async function saveMergedConfig(api, agentId, existing, patch, loadedAt) {
  const body = mergeModelConfig(existing, patch, { loadedAt });
  return api.superagent("superagentPutModelConfig", agentId, body);
}

export function assertCompleteRead(config) {
  return isCompleteConfig(config);
}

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
    <p>监控配置请到 <a href="#metrics">指标 · 监控配置</a>，路由规则请到 <a href="#engine">引擎 · 路由规则</a>。</p>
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
