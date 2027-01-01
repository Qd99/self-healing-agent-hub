import { projectScope } from "./v20/shared/project-scope.js";

const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
export const validRetentionPolicy = p => p && integer(p.version, 0, 1000) &&
  integer(p.minNewCoverage, 1, 40000) && integer(p.minMutationPercent, 1, 100) && integer(p.maxAddedMs, 0, 86400000);
const samePolicy = (a, b) => validRetentionPolicy(a) && validRetentionPolicy(b) &&
  ["version", "minNewCoverage", "minMutationPercent", "maxAddedMs"].every(key => a[key] === b[key]);
const reasonOf = fields => String(fields.get("reason") || "").trim();
const validReason = value => value.length > 0 && value.length <= 300 && !/[\r\n]/.test(value);
export const mergeCandidate = (state, r, id) => r.qualityState === "ready" && Array.isArray(r.quality?.tasks) &&
  r.quality.tasks.find(task => task?.id === id && task.scope === projectScope(state.snapshot?.project) && task.status === "open" && !task.merge);

export function createRndGovernance(options, context) {
  const { state, api, render, toast, runMutation } = options;
  const { get, isCurrent, handleError } = context;
  let detailRequest = 0;
  const report = (r, message) => { r.governanceView = state.view; r.governanceNotice = message; render(); };
  const writable = r => isCurrent(r) && !state.pendingAction && !r.governancePending &&
    state.snapshot?.storage?.status !== "read-only";

  async function sync(manual = false) {
    const r = get();
    if (!isCurrent(r) || state.view !== "tests" || r.governancePending || r.retentionState === "loading" || (!manual && r.retentionState !== "idle")) return;
    r.retentionState = "loading"; r.retentionToken = ""; r.retentionError = "";
    try {
      const result = await api.readAdvanced("test-retention", {});
      if (!isCurrent(r)) return;
      if (!validRetentionPolicy(result?.policy) || !Array.isArray(result.decisions) ||
          (result.pending !== null && (!result.pending?.id || !validRetentionPolicy(result.pending.policy))))
        throw Error("留存策略回执不完整，请刷新核对");
      r.retention = result; r.retentionState = "ready"; r.retentionToken = crypto.randomUUID();
    } catch (error) {
      handleError(r, error, () => { r.retentionState = "error"; r.retentionError = error.message; });
    }
    if (isCurrent(r)) render();
  }

  async function detail(id) {
    const r = get();
    if (!isCurrent(r) || !r.retention?.decisions.some(row => row.id === id)) return;
    const request = ++detailRequest;
    const current = () => isCurrent(r) && detailRequest === request && r.retentionDetailId === id;
    r.retentionDetailId = id; r.retentionDetail = null; r.retentionDetailState = "loading"; r.retentionDetailError = ""; render();
    try {
      const result = await api.readAdvanced("test-retention", { id });
      if (!current()) return;
      if (result?.id !== id || typeof result.retained !== "boolean" || !result.test || !Array.isArray(result.reasons))
        throw Error("留存详情回执与当前选择不符");
      r.retentionDetail = result; r.retentionDetailState = "ready";
    } catch (error) {
      handleError(r, error, () => { if (current()) { r.retentionDetailState = "error"; r.retentionDetailError = error.message; } });
    }
    if (current()) render();
  }

  function qualityUpdated(r) {
    r.qualityToken = crypto.randomUUID(); r.mergeIntent = null;
  }

  function handleClick(button) {
    const { action, id } = button?.dataset || {};
    if (!["rnd98-retention-refresh", "rnd98-retention-detail", "rnd98-retention-close", "rnd98-merge-open", "rnd98-merge-cancel"].includes(action)) return false;
    if (button.disabled) return true;
    const r = get();
    if (action === "rnd98-retention-refresh") void sync(true);
    if (action === "rnd98-retention-detail") void detail(id);
    if (action === "rnd98-retention-close") { detailRequest++; r.retentionDetailId = ""; r.retentionDetail = null; }
    if (action === "rnd98-merge-cancel") r.mergeIntent = null;
    if (action === "rnd98-merge-open") {
      const task = isCurrent(r) && mergeCandidate(state, r, id);
      r.mergeIntent = task ? { id, task: JSON.stringify(task), qualityToken: r.qualityToken, token: crypto.randomUUID() } : null;
      r.governanceView = state.view; r.governanceNotice = task ? "" : "没有当前项目的有效质量任务，请刷新后重新选择。";
    }
    render(); return true;
  }

  function handleSubmit(event) {
    const form = event.target;
    const policyForm = form.id === "rnd98-retention-policy-form";
    const decisionForm = form.id === "rnd98-retention-decision-form";
    const mergeForm = form.id === "rnd98-merge-form";
    if (!policyForm && !decisionForm && !mergeForm) return false;
    event.preventDefault();
    const r = get();
    if (!writable(r) || form.isConnected === false || state.view !== (mergeForm ? "trace" : "tests")) return true;
    const fields = new FormData(form);
    if (form.checkValidity?.() === false || !fields.get("confirm")) { report(r, "请核对内容并勾选确认。"); return true; }
    const project = state.snapshot.project;
    let kind, body, expectedPolicy;
    if (mergeForm) {
      const intent = r.mergeIntent;
      const task = mergeCandidate(state, r, fields.get("qualityTaskId"));
      const commitSha = String(fields.get("commitSha") || "").trim();
      if (!intent || form.dataset.context !== intent.token || intent.qualityToken !== r.qualityToken ||
          intent.id !== task?.id || intent.task !== JSON.stringify(task) || !/^[a-f0-9]{40}$/.test(commitSha) || /^0+$/.test(commitSha)) {
        report(r, "合并确认已过期、候选无效或 SHA 不完整，请刷新并重新确认。"); return true;
      }
      kind = "trace-quality/merged"; body = { projectId: project.id, repo: project.repo, id: task.id, commitSha };
    } else {
      if (r.retentionState !== "ready" || !r.retentionToken || form.dataset.context !== r.retentionToken) {
        report(r, "留存策略表单已过期，请重新读取并确认。"); return true;
      }
      const reason = reasonOf(fields);
      if (!validReason(reason)) { report(r, "请填写 1–300 字的单行原因。"); return true; }
      const { policy, pending } = r.retention;
      if (policyForm) {
        expectedPolicy = { version: policy.version + 1, minNewCoverage: Number(fields.get("minNewCoverage")),
          minMutationPercent: Number(fields.get("minMutationPercent")), maxAddedMs: Number(fields.get("maxAddedMs")) };
        if (pending || !/^\d+$/.test(String(fields.get("expectedVersion") ?? "")) || Number(fields.get("expectedVersion")) !== policy.version ||
            ["minNewCoverage", "minMutationPercent", "maxAddedMs"].some(key => !String(fields.get(key) || "").trim()) || !validRetentionPolicy(expectedPolicy)) {
          report(r, "策略版本、待审状态或阈值无效，请刷新核对。"); return true;
        }
        kind = "test-retention/policy";
        body = { projectId: project.id, repo: project.repo, expectedVersion: policy.version,
          minNewCoverage: expectedPolicy.minNewCoverage, minMutationPercent: expectedPolicy.minMutationPercent, maxAddedMs: expectedPolicy.maxAddedMs, reason };
      } else {
        const decision = fields.get("decision");
        if (!pending || fields.get("proposalId") !== pending.id || !["approve", "reject"].includes(decision)) {
          report(r, "待审批提议已过期，请刷新核对。"); return true;
        }
        expectedPolicy = decision === "approve" ? pending.policy : policy;
        kind = "test-retention/decision"; body = { projectId: project.id, repo: project.repo, id: pending.id, decision, reason };
      }
    }
    r.governancePending = true; r.governanceView = state.view; r.governanceNotice = "正在提交，等待后端确认…";
    void Promise.resolve(runMutation(kind, () => api.writeAdvanced(kind, body), {
      isCurrent: () => isCurrent(r),
      onSuccess(result) {
        if (!isCurrent(r)) return false;
        if (mergeForm) {
          const task = result?.task;
          if (task?.id !== body.id || task.scope !== projectScope(project) || task.merge?.commitSha !== body.commitSha ||
              !["monitoring", "closed"].includes(task.status)) { r.mergeIntent = null; report(r, "合并回执不符，结果待核，请刷新。"); return false; }
          r.quality.tasks = r.quality.tasks.map(row => row.id === task.id ? task : row);
          r.mergeIntent = null; r.mergeReceipt = result;
          r.governanceNotice = "合并回执已记录，业务修复待验；以质量台账的恢复窗口为准。";
        } else {
          if (!samePolicy(result?.policy, expectedPolicy) || (policyForm ? !result.id : result.id !== body.id || result.decision !== body.decision)) {
            r.retentionToken = "";
            report(r, "留存回执不符，结果待核，请刷新。"); return false;
          }
          if (policyForm) r.retention.pending = result;
          else { r.retention.policy = result.policy; r.retention.pending = null; }
          r.retentionToken = crypto.randomUUID();
          r.governanceNotice = policyForm ? "策略提议已记录，待审批；当前策略未变。" : body.decision === "approve" ? "后端已批准留存策略。" : "后端已驳回策略提议。";
        }
        toast(r.governanceNotice, "success"); return false;
      },
      onError(error) {
        handleError(r, error, () => {
          r.governanceNotice = `${error.code ? error.code + " · " : ""}${error.message} · 操作未获确认，请刷新核对。`;
          if (error.status === 409) { r.retentionToken = ""; r.mergeIntent = null; }
        });
      },
    })).finally(() => { if (isCurrent(r)) { r.governancePending = false; render(); } });
    render(); return true;
  }
  return { sync, qualityUpdated, handleClick, handleSubmit };
}
