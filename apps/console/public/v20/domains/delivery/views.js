import { e, formatTime } from "../../shared/view.js";
import { deliveryWriteAllowed, DELIVERY_ACTIONS } from "./model.js";

function envStatus(row, argoItems) {
  const observed = (argoItems || []).find((item) => item.environment === row.id || item.id === row.id);
  const health = observed?.health || row.health || "unknown";
  const sync = observed?.sync || row.sync || "unknown";
  return { health, sync };
}

export function renderDeliveryPage(snapshot, resources = {}) {
  const deploy = resources.deploy?.environments ? resources.deploy : resources.deploy?.value || resources.deploy;
  const configured = deploy?.configured !== false && deploy?.state !== "unconfigured" && deploy?.state !== "error";
  const writable = deliveryWriteAllowed(snapshot, configured && deploy?.environments);
  const argoItems = resources.argo?.value?.environments || resources.argo?.value?.items || [];
  const error =
    resources.deploy?.state === "error"
      ? `<div class="muse-banner is-error" role="alert">${e(resources.deploy.error)} <button class="muse-btn" data-action="refresh">重试</button></div>`
      : "";
  const empty =
    !deploy?.environments
      ? `<div class="muse-empty"><strong>发布运营台未接入或读取失败</strong><p>没有真实环境矩阵时不绘制演示发布。</p></div>`
      : "";
  const cards = (deploy?.environments || [])
    .map((row) => {
      const { health, sync } = envStatus(row, argoItems);
      const disabled = !writable || !configured;
      return `<article class="p4-env ${row.id === "prod" ? "is-prod" : ""}" data-env="${e(row.id)}">
        <header><b>${e(row.id)}</b><span class="p4-risk">${row.id === "prod" ? "生产高风险" : "非生产"}</span></header>
        <p>版本 <code>${e(row.version || "尚未发布")}</code></p>
        <p>同步 ${e(sync)} · 健康 ${e(health)}</p>
        <p>${row.frozen ? `已冻结 · ${e(row.freezeReason || "")}` : "未冻结"}</p>
        <div class="p3-acts">
          <button class="muse-btn primary" data-action="delivery-ask" data-env="${e(row.id)}" data-op="release" ${disabled ? "disabled" : ""}>发布</button>
          <button class="muse-btn" data-action="delivery-ask" data-env="${e(row.id)}" data-op="${row.frozen ? "unfreeze" : "freeze"}" ${disabled ? "disabled" : ""}>${row.frozen ? "解除冻结" : "冻结"}</button>
          <button class="muse-btn" data-action="delivery-ask" data-env="${e(row.id)}" data-op="rollback" ${disabled ? "disabled" : ""}>回滚</button>
        </div>
      </article>`;
    })
    .join("");
  const releases = deploy?.releases || [];
  const history = !releases.length
    ? `<div class="muse-empty"><strong>暂无发布记录</strong><p>未执行过发布、冻结或回滚。</p></div>`
    : `<div class="p3-table-wrap"><table class="p3-table"><thead><tr><th>时间</th><th>环境</th><th>动作</th><th>版本</th><th>影响</th></tr></thead><tbody>${releases
        .map(
          (row) =>
            `<tr><td>${e(formatTime(row.at))}</td><td>${e(row.environment)}</td><td>${e(DELIVERY_ACTIONS[row.action] || row.action)}</td><td>${e(row.version || "")}</td><td>${e(row.impact || row.note || "")}</td></tr>`,
        )
        .join("")}</tbody></table></div>`;
  return `<section class="p3-page p4-page" data-page="delivery">
    <header class="p2-head"><div><h1>交付</h1><p class="p3-lede">发布运营台覆盖 dev / sit / prod。每次写操作都需二次确认。</p></div></header>
    ${error}${empty}
    ${!configured && deploy?.environments ? `<div class="muse-banner is-warn">发布后端未配置，写操作已禁用。</div>` : ""}
    <div class="p4-envs">${cards}</div>
    <section class="p3-panel"><h2>发布记录</h2>${history}</section>
    <section class="p3-panel"><h2>Argo CD 观测</h2>
      ${
        resources.argo?.state === "ready"
          ? `<p class="p3-note">已读取环境同步与健康状态。</p>`
          : `<div class="muse-empty"><strong>Argo CD 只读观测未接入</strong><p>${e(resources.argo?.error || "保留 argoEnvironment 健康/同步枚举，未接入时不伪造状态。")}</p></div>`
      }
    </section>
  </section>`;
}

export function renderDeliveryConfirm(modal, busy) {
  if (!modal) return "";
  const risk = modal.environment === "prod";
  return `<div class="muse-overlay" data-action="delivery-cancel"><div class="muse-modal p4-confirm ${risk ? "is-prod" : "is-safe"}" role="dialog" aria-labelledby="delivery-confirm-title">
    <h2 id="delivery-confirm-title">${risk ? "生产环境高风险确认" : "确认发布操作"}</h2>
    <p>目标环境 <b>${e(modal.environment)}</b></p>
    <p>操作动作 <b>${e(DELIVERY_ACTIONS[modal.action] || modal.action)}</b></p>
    <p>版本 / 影响范围 <b>${e(modal.version || "未指定版本")} · ${e(modal.impact)}</b></p>
    <p class="p3-note">取消不会发送请求。确认后才会携带 CSRF 与 requestId 提交。</p>
    <div class="p3-acts">
      <button class="muse-btn" data-action="delivery-cancel">取消</button>
      <button class="muse-btn primary" data-action="delivery-confirm" ${busy ? "disabled" : ""}>确认执行</button>
    </div>
  </div></div>`;
}
