

export const WIZARD_STEPS = Object.freeze([
  "生成配对码",
  "展示配对码",
  "复制命令",
  "等待接入",
  "接入完成",
]);

export function remainingMs(expiresAt, now = Date.now()) {
  const end = Date.parse(expiresAt);
  if (!Number.isFinite(end)) return 0;
  return Math.max(0, end - now);
}

export function formatCountdown(ms) {
  const total = Math.floor(ms / 1000);
  const mm = String(Math.floor(total / 60)).padStart(2, "0");
  const ss = String(total % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}

export function wizardStep({ pairing, agents }) {
  if (pairing?.used) return 5;
  if (pairing?.copied) return 4;
  if (pairing?.code) return 2;
  if ((agents ?? []).length) return 5;
  return 1;
}

export async function loadAgentsState(api) {
  const payload = await api.superagent("superagentAgents");
  return {
    agents: payload.agents ?? [],
    runtimes: payload.runtimes ?? [],
    error: null,
  };
}

import { e, formatTime } from "../../shared/view.js";

export function renderAgentsPage(state, pairing, snapshot, { demo = false, now = Date.now(), writable = true } = {}) {
  if (state?.error)
    return `<div class="muse-banner is-error" role="alert">${e(state.error)} <button class="muse-btn" data-action="refresh">重试</button></div>`;
  const agents = state?.agents ?? [];
  const left = pairing?.expiresAt ? remainingMs(pairing.expiresAt, now) : 0;
  const expired = Boolean(pairing?.code) && left <= 0;
  const steps = WIZARD_STEPS.map(
    (label, index) =>
      `<li class="${(pairing?.step || 1) === index + 1 ? "sel" : ""}">${index + 1}. ${e(label)}</li>`,
  ).join("");
  let wizardBody = `<p>配对码由服务端签发，按真实 expiresAt 倒计时。</p>
    <button class="muse-btn primary" data-action="pair-generate" ${writable ? "" : "disabled"}>生成配对码</button>`;
  if (pairing?.code) {
    wizardBody = `<div class="p2-pair">
      <code class="codebig">${e(pairing.code)}</code>
      <p>单次有效、仅展示一次，请立即复制</p>
      <p>剩余 <span class="countdown">${e(expired ? "00:00" : formatCountdown(left))}</span> · 到期 ${e(formatTime(pairing.expiresAt))}</p>
      <div class="cmdrow"><code id="pairCmd">heal-agent pair --code ${e(pairing.code)}</code>
      <button class="muse-btn" data-action="pair-copy">复制命令</button></div>
      ${expired ? `<p>配对码已过期，请重新生成。</p><button class="muse-btn primary" data-action="pair-generate" ${writable ? "" : "disabled"}>重新生成配对码</button>` : `<p>等待目标机器接入…</p>`}
    </div>`;
  }
  const demoButtons = demo
    ? `<p class="p2-note">演示模式可显示模拟按钮，live 模式不会出现。</p>`
    : "";
  const cards = agents.length
    ? `<div class="agentgrid">${agents
        .map((agent) => {
          const runtime = agent.runtime;
          const online = agent.status === "online" || agent.status === "running";
          return `<article class="p2-agent">
            <h3>${e(agent.name)}</h3>
            <p>${e(agent.role || "executor")} · ${online ? "在线" : e(agent.status || "未知")}</p>
            <p>模型 ${e(agent.modelConfigRef ? "已配置" : "未配置")}</p>
            <p>CPU / 内存：无节点遥测</p>
            <p>心跳 ${e(formatTime(runtime?.lastHeartbeatAt))}</p>
            ${
              runtime?.id
                ? `<button class="muse-btn danger" data-action="runtime-revoke-ask" data-id="${e(runtime.id)}" ${writable ? "" : "disabled"}>吊销凭据</button>`
                : ""
            }
          </article>`;
        })
        .join("")}</div>`
    : `<div class="muse-empty"><strong>尚未配对任何节点</strong><p>生成配对码后，在目标机器运行 daemon 即可接入。</p>
        <button class="muse-btn primary" data-action="pair-generate" ${writable ? "" : "disabled"}>生成配对码</button></div>`;
  return `<section class="p2-agents">
    <header class="p2-head"><div><h1>Agents</h1><p>节点状态来自真实配对与心跳，不伪造主机百分比。</p></div></header>
    <section class="pairbox"><h2>接入新 Agent（5 步配对向导）</h2><ol class="wizsteps">${steps}</ol>${wizardBody}${demoButtons}</section>
    <h2>已接入 Agent</h2>${cards}
  </section>`;
}

export function renderRevokeDialog(runtimeId) {
  return `<div class="muse-overlay" data-action="runtime-revoke-cancel"><div class="muse-modal" role="dialog" aria-label="吊销节点凭据">
    <h2>确认吊销凭据？</h2>
    <p>节点将立即断开。此操作不可在本页撤销。</p>
    <p class="v-muted">${e(runtimeId)}</p>
    <div class="acts"><button class="muse-btn" data-action="runtime-revoke-cancel">取消</button>
    <button class="muse-btn danger" data-action="runtime-revoke-confirm">确认吊销</button></div>
  </div></div>`;
}
