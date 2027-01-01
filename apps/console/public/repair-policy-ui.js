import { escapeHtml as e } from "./model.js";
import { uiButton } from "./ui.js";

const policyKeys = ["revision", "repo", "branch", "checks", "prepareDigest", "writePaths", "allowPublish"];
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const digest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const exact = (value, keys) => value && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
let generation = 0;

function checkPolicy(value) {
  if (!exact(value, policyKeys) || !Number.isSafeInteger(value.revision) || value.revision < 1 ||
      typeof value.repo !== "string" || typeof value.branch !== "string" ||
      !Array.isArray(value.checks) || value.checks.length < 1 || value.checks.length > 100 ||
      value.checks.some(check => !exact(check, ["id", "digest"]) || typeof check.id !== "string" ||
        !check.id.trim() || check.id.trim() !== check.id || check.id.length > 300 || /[\r\n\t]/.test(check.id) || !digest(check.digest)) ||
      new Set(value.checks.map(check => check.id)).size !== value.checks.length ||
      !(value.prepareDigest === null || digest(value.prepareDigest)) ||
      !Array.isArray(value.writePaths) || value.writePaths.length > 200 ||
      value.writePaths.some(path => typeof path !== "string") ||
      typeof value.allowPublish !== "boolean") throw new Error("修复策略格式错误，请核对检查摘要与可写路径。");
  return value;
}

function checkRead(data, project) {
  if (!exact(data, ["active", "pending"])) throw new Error("修复策略读取回执不完整。");
  for (const policy of [data.active, data.pending?.policy]) {
    if (policy == null) continue;
    checkPolicy(policy);
    if (policy.repo.toLowerCase() !== project.repo.toLowerCase()) throw new Error("修复策略仓库不匹配。");
  }
  if (data.pending !== null && (!exact(data.pending, ["id", "policy"]) ||
      !uuid.test(data.pending.id) || !data.pending.policy ||
      data.pending.policy.revision !== (data.active?.revision ?? 0) + 1))
    throw new Error("待审批修复策略回执不完整。");
  return data;
}

const sameTarget = (policy, project) => policy.repo === project.repo && policy.branch === project.defaultBranch;
const samePolicy = (left, right) => policyKeys.every(key => JSON.stringify(left[key]) === JSON.stringify(right[key]));
const online = state => !state.error && !state.stale && globalThis.navigator?.onLine !== false;
const allowed = state => state.mode === "live" && state.snapshot?.mode === "live" &&
  !state.authRequired && !state.authPending && online(state) &&
  state.snapshot?.storage?.status === "ready" && state.snapshot?.capabilities?.approve === true;
const writable = (state, p) => allowed(state) && !state.pendingAction && !p.busy && p.status === "ready";

export function createRepairPolicyUI(options, context) {
  const { state, api, render, toast, runMutation } = options;
  const { get, isCurrent, handleError, watch } = context;

  async function sync(manual = false) {
    const o = get(), p = o.repairPolicy;
    if (!isCurrent(o) || !["healing", "engines"].includes(state.view) || p.busy ||
        p.status === "loading" || (!manual && p.status !== "idle")) return;
    p.status = "loading";
    p.error = "";
    const project = { ...state.snapshot.project };
    render();
    try {
      const data = await watch(o, api.readRepairPolicy());
      if (!isCurrent(o)) return;
      p.data = checkRead(data, project);
      p.token = String(++generation);
      p.status = "ready";
    } catch (error) {
      handleError(o, error, () => { p.data = null; p.status = "error"; p.error = error.message || "修复策略读取失败。"; });
    }
    if (isCurrent(o)) render();
  }

  async function mutate(o, kind, body, expected) {
    const p = o.repairPolicy;
    const key = "repair-policy-" + kind;
    p.busy = true; p.error = ""; p.note = "";
    const request = async () => {
      if (!isCurrent(o) || !allowed(state)) throw new Error("当前上下文不可写，请刷新后重试。");
      const result = await (kind === "propose" ? api.proposeRepairPolicy(body) : api.decideRepairPolicy(body));
      if (!isCurrent(o)) return result;
      if (kind === "propose") {
        if (!exact(result, ["id", "policy"]) || !uuid.test(result.id) || !samePolicy(checkPolicy(result.policy), expected))
          throw new Error("修复策略提议回执未确认，请刷新核对，勿重复提交。");
      } else if (!exact(result, ["id", "decision", "policy"]) || result.id !== body.id || result.decision !== body.decision ||
          (expected === null ? result.policy !== null : !samePolicy(checkPolicy(result.policy), expected))) {
        throw new Error("修复策略审批回执未确认，请刷新核对，勿重复提交。");
      }
      return result;
    };
    const handlers = {
      isCurrent: () => isCurrent(o),
      async onSuccess(result) {
        if (!isCurrent(o)) return false;
        p.note = kind === "propose"
          ? `提议 ${result.id} 已保存，等待审批；active 未改变。`
          : `${result.id} 已${result.decision === "approve" ? "批准" : "拒绝"}；active ${result.policy ? `v${result.policy.revision}` : "无策略记录"}。`;
        toast(p.note, "success");
        p.busy = false;
        await sync(true);
        return false;
      },
      onError(error) {
        handleError(o, error, () => {
          p.status = "error"; p.data = null; p.error = error.message || "操作失败，请刷新核对。";
        });
      },
    };
    try {
      await runMutation(key, request, handlers);
    } catch (error) { handlers.onError(error); }
    finally { p.busy = false; if (isCurrent(o)) render(); }
  }

  function handleSubmit(event) {
    const form = event.target;
    if (!["ops99-repair-propose-form", "ops99-repair-decision-form"].includes(form.id)) return false;
    event.preventDefault();
    const o = get(), p = o.repairPolicy;
    if (!isCurrent(o) || !["engines", "healing"].includes(state.view) || form.isConnected === false ||
        form.dataset.token !== p.token || !writable(state, p)) return true;
    const fields = new FormData(form);
    const reason = fields.get("reason")?.toString().trim();
    const checked = name => fields.get(name) === "on";
    if (!reason || reason.length > 300 || !checked("confirm")) return true;
    const project = state.snapshot.project;
    const scope = { projectId: project.id, repo: project.repo };
    try {
      if (form.id === "ops99-repair-propose-form") {
        const revision = p.data.active?.revision ?? 0;
        if (p.data.pending || form.dataset.revision !== String(revision)) return true;
        const allowPublish = checked("allowPublish");
        if (allowPublish && !checked("confirmPublish")) return true;
        const body = { ...scope, branch: project.defaultBranch, expectedRevision: revision,
          checks: JSON.parse(fields.get("checks")?.toString() || "[]"),
          prepareDigest: fields.get("prepareDigest")?.toString().trim() || null,
          writePaths: (fields.get("writePaths")?.toString() || "").split(/\r?\n/).map(path => path.trim()).filter(Boolean),
          allowPublish, reason };
        const expected = checkPolicy({ revision: revision + 1, repo: body.repo, branch: body.branch,
          checks: body.checks, prepareDigest: body.prepareDigest, writePaths: body.writePaths, allowPublish });
        void mutate(o, "propose", body, expected);
      } else {
        const pending = p.data.pending, decision = fields.get("decision");
        if (!pending || form.dataset.id !== pending.id || !["approve", "reject"].includes(decision) ||
            (decision === "approve" && (!sameTarget(pending.policy, project) ||
              (pending.policy.allowPublish && !checked("confirmPublish"))))) return true;
        void mutate(o, "decision", { ...scope, id: pending.id, decision, reason },
          decision === "approve" ? pending.policy : p.data.active);
      }
    } catch (error) { p.error = error instanceof SyntaxError ? "检查摘要必须是 JSON 数组。" : error.message; render(); }
    return true;
  }

  return { sync, handleSubmit };
}

function policyDetails(policy, project) {
  if (!policy) return '<p class="ui-section-note">无策略记录</p>';
  return `<dl class="ui-config-grid o99-props">
    <div><dt>版本 / 目标</dt><dd>v${e(policy.revision)} · ${e(policy.repo)} · ${e(policy.branch)}</dd></div>
    <div><dt>检查摘要</dt><dd>${policy.checks.map(check => `<div>${e(check.id)} <code>${e(check.digest)}</code></div>`).join("")}</dd></div>
    <div><dt>准备步骤摘要</dt><dd><code>${e(policy.prepareDigest || "无")}</code></dd></div>
    <div><dt>可写路径</dt><dd>${policy.writePaths.length ? policy.writePaths.map(path => `<div><code>${e(path)}</code></div>`).join("") : "不允许写入任何路径"}</dd></div>
    <div><dt>允许发布 allowPublish</dt><dd>${policy.allowPublish ? "是（危险权限）" : "否"}</dd></div></dl>
    ${sameTarget(policy, project) ? "" : '<p class="ui-section-note">目标与当前仓库或默认分支不匹配，当前目标不可使用此策略；待审批项只能拒绝。</p>'}`;
}

export function renderRepairPolicy(s, o) {
  const p = o.repairPolicy, project = s.snapshot?.project;
  if (s.mode !== "live") return '<section class="o99-card"><h2>修复策略</h2><p>演示模式不读取或修改修复策略。</p></section>';
  const refresh = uiButton({ label: "刷新修复策略", action: "ops99-repair-refresh", disabled: p.busy || p.status === "loading" });
  const note = `${p.error ? `<p role="alert">${e(p.error)}</p>` : ""}${p.note ? `<p role="status">${e(p.note)}</p>` : ""}`;
  if (p.status !== "ready" || !p.data) return `<section class="o99-card o99-policy"><h2>修复策略</h2>${refresh}${note}<p>${p.status === "error" ? "读取或写入结果待核对，请刷新后再操作。" : "正在读取修复策略…"}</p></section>`;
  const disabled = writable(s, p) ? "" : "disabled";
  const { active, pending } = p.data;
  const common = `<label>理由（必填，最多 300 字）<textarea class="ui-textarea" name="reason" required maxlength="300"></textarea></label>
    <label class="o99-check"><input type="checkbox" name="confirm" required>已核对当前项目、仓库、默认分支和策略内容，确认提交</label>`;
  const form = pending ? `<form id="ops99-repair-decision-form" class="o99-form o99-policy-form" data-token="${e(p.token)}" data-id="${e(pending.id)}">
    <fieldset ${disabled}><legend>审批 pending ${e(pending.id)}</legend>
    <label>处理决定<select name="decision" class="ui-select-input" required><option value="">请选择</option>
      <option value="approve" ${sameTarget(pending.policy, project) ? "" : "disabled"}>批准</option><option value="reject">拒绝</option></select></label>
    ${pending.policy.allowPublish ? '<label class="o99-check"><input type="checkbox" name="confirmPublish">批准时，我明确授权此策略允许 Worker 发布 PR（危险权限）；拒绝无需勾选</label>' : ""}
    ${common}<button type="submit" class="ui-button btn primary" ${disabled}>提交审批决定</button></fieldset></form>`
    : `<form id="ops99-repair-propose-form" class="o99-form o99-policy-form" data-token="${e(p.token)}" data-revision="${e(active?.revision ?? 0)}">
    <fieldset ${disabled}><legend>提出新策略 · expectedRevision ${e(active?.revision ?? 0)}</legend>
    <label>检查 ID 与 SHA-256 摘要（JSON 数组，不填写命令或凭据）<textarea class="ui-textarea" name="checks" required rows="5">${e(JSON.stringify(active?.checks || [], null, 2))}</textarea></label>
    <label>准备步骤 SHA-256 摘要（无则留空）<input class="ui-input" name="prepareDigest" value="${e(active?.prepareDigest || "")}" pattern="[a-f0-9]{64}" maxlength="64"></label>
    <label>可写路径（每行一条；目录以 / 结尾；留空表示不允许写入）<textarea class="ui-textarea" name="writePaths" rows="4">${e((active?.writePaths || []).join("\n"))}</textarea></label>
    <label class="o99-check"><input type="checkbox" name="allowPublish">允许 Worker 发布 PR（allowPublish，默认关闭）</label>
    <label class="o99-check"><input type="checkbox" name="confirmPublish">本次明确授权提议允许发布 PR 的危险权限，仍需后续批准</label>
    ${common}<button type="submit" class="ui-button btn primary" ${disabled}>提出策略，等待审批</button></fieldset></form>`;
  return `<section class="o99-card o99-policy" aria-label="修复策略"><header class="ui-section-header"><h2>修复策略</h2>${refresh}</header>
    <p class="ui-section-note">当前项目 ${e(project.id)} · ${e(project.repo)} · 默认分支 ${e(project.defaultBranch)}</p>
    ${note}<h3>active · 当前生效记录</h3>${policyDetails(active, project)}
    <h3>pending · 待审批</h3>${pending ? `<p><code>${e(pending.id)}</code></p>${policyDetails(pending.policy, project)}` : '<p class="ui-section-note">无待审批提议</p>'}
    <p class="ui-section-note">${active ? "仅审批成功才能切换 active。" : "暂无 active；不能据此判断旧版修复模式是否启用。"}提出或首次批准策略会改变修复执行边界；Jenkins 租约冲突由服务端拒绝。允许发布 PR 不代表已授权合并 main 或发布生产。</p>
    ${disabled ? '<p class="ui-section-note">当前只读、离线、未获审批权限或另有操作进行中；暂不可提交。</p>' : ""}${form}</section>`;
}
