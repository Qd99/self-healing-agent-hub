import { escapeHtml as e } from "./model.js";
import { canOperate, commandFor } from "./v20/app/commands.js";
import { renderPathChange } from "./v20/domains/operations/index.js";

let generation = 0;
const token = owner => owner.protectedPathsToken ||= String(++generation);
function commandState(s, ownAction) {
  return { snapshot: s.snapshot, writePending: Boolean(s.pendingAction && s.pendingAction !== ownAction),
    status: s.mode === "live" && s.snapshot?.mode === "live" && !s.authRequired && !s.authPending &&
      !s.error && !s.stale && globalThis.navigator?.onLine !== false ? "ready" : "blocked" };
}

export function renderProtectedPaths(s, o) {
  const change = s.snapshot?.protectedPathChange;
  if (!change) return "";
  const project = s.snapshot.project;
  const disabled = canOperate(commandState(s), "protectedPathsApprove") ? "" : "disabled";
  return `<section class="o99-card o99-policy o99-protected-paths" aria-label="受保护路径审批">
    ${renderPathChange(change, () => false)}
    <p class="ui-section-note">项目 ${e(project.id)} · ${e(project.repo)} · 默认分支 ${e(project.defaultBranch)}。精确变更指纹：<code>${e(change.changeId)}</code></p>
    ${o.protectedPathsError ? `<p role="alert">${e(o.protectedPathsError)}</p>` : ""}
    <form id="ops99-protected-paths-form" class="o99-form o99-policy-form" data-project="${e(project.id)}" data-repo="${e(project.repo)}" data-branch="${e(project.defaultBranch)}" data-change-id="${e(change.changeId)}" data-session="${e(token(o))}">
      <fieldset ${disabled}><legend>批准受保护路径清单</legend>
      <label>本次核对理由（必填；此接口后端不保存理由）<textarea name="reason" class="ui-textarea" required maxlength="300"></textarea></label>
      <label class="o99-check"><input type="checkbox" name="confirm" required>已逐项核对新增和移除规则，确认批准此精确版本；内置保护始终生效</label>
      <button type="submit" class="ui-button btn primary" ${disabled}>批准保护清单变更</button></fieldset>
    </form></section>`;
}

export function createProtectedPathsUI({ state, api, render, runMutation }, context) {
  const owner = () => { const o = context.get(); token(o); return o; };
  owner();
  function handleSubmit(event) {
    const form = event.target;
    if (form.id !== "ops99-protected-paths-form") return false;
    event.preventDefault();
    const o = owner(), project = state.snapshot?.project, change = state.snapshot?.protectedPathChange;
    if (!context.isCurrent(o) || !["engines", "healing"].includes(state.view) || form.isConnected === false ||
        form.dataset.session !== token(o) || form.dataset.project !== project?.id || form.dataset.repo !== project.repo ||
        form.dataset.branch !== project.defaultBranch || form.dataset.changeId !== change?.changeId ||
        !canOperate(commandState(state), "protectedPathsApprove")) return true;
    const values = new FormData(form);
    const reason = values.get("reason")?.toString().trim();
    if (values.get("confirm") !== "on" || !reason || reason.length > 300) return true;
    try {
      const command = commandFor(commandState(state), { action: "protectedPathsApprove", values: { changeId: form.dataset.changeId } });
      if (globalThis.window?.confirm(command.confirmation) !== true) return true;
      o.protectedPathsError = "";
      void runMutation("protected-paths-approve", () => {
        if (!context.isCurrent(o)) throw new Error("项目或会话已变化，请重新核对保护清单。");
        const current = commandFor(commandState(state, "protected-paths-approve"), { action: command.action, values: { changeId: command.options.body.changeId } });
        return api.callExisting(current.action, current.options);
      }, { isCurrent: () => context.isCurrent(o),
        onError: error => context.handleError(o, error, () => { o.protectedPathsError = error.message; render(); }),
      });
    } catch (error) { o.protectedPathsError = error.message; render(); }
    return true;
  }
  return { handleSubmit };
}
