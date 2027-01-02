import { initialRnd98State } from "./rnd98-model.js";
import { createWorkspaceContext } from "./workspace97-controller.js";
import { initialWorkbench, workbenchScope } from "./workbench-model.js";
import { createRndGovernance } from "./rnd-governance.js";

/** R&D #98 controller: trace-quality + advanced jobs reads, rerun enqueue. */
export function createRnd98Controller(options) {
  const { state, api, render, toast, runMutation, onSelectRun } = options;
  const context = createWorkspaceContext(options, "rnd98", () => {
    const r = initialRnd98State();
    if (state.consoleRoute?.view === "tests") r.resultFilter = state.consoleRoute.testResult;
    return r;
  });
  const { reset, get, isCurrent, handleError } = context;
  const governance = createRndGovernance(options, context);
  let jobRequest = 0;
  let listRequest = 0;

  async function sync(manual = false) {
    const r = get();
    if (!isCurrent(r)) return;
    const retention = governance.sync(manual);
    if (state.view === "trace" && !r.governancePending && r.qualityState !== "loading" && (manual || r.qualityState === "idle")) {
      r.qualityState = "loading";
      r.qualityError = "";
      try {
        const quality = await api.readAdvanced("trace-quality", {});
        if (!isCurrent(r)) return;
        r.quality = quality;
        r.qualityState = "ready";
        governance.qualityUpdated(r);
      } catch (error) {
        handleError(r, error, () => {
          r.qualityState = "error";
          r.qualityError = error.message;
        });
      }
      if (isCurrent(r)) render();
    } else if (state.view === "tests" && r.jobsState !== "loading" && (manual || r.jobsState === "idle")) {
      const request = ++listRequest;
      const current = () => isCurrent(r) && request === listRequest;
      r.jobsState = "loading";
      r.jobsError = "";
      try {
        const profiles = await api.readAdvanced("profiles", {});
        if (!current()) return;
        r.profiles = profiles;
        const jobs = profiles.enabled ? await api.readAdvanced("jobs", { page: r.jobsPage }) : { items: [] };
        if (!current()) return;
        r.jobs = jobs;
        r.jobsState = "ready";
        if (!profiles.enabled) { r.job = null; r.jobId = ""; r.jobState = "idle"; }
        else if (manual && r.jobId) await openJob(r.jobId);
      } catch (error) {
        handleError(r, error, () => {
          if (!current()) return;
          r.jobsState = "error";
          r.jobsError = error.message;
        });
      }
      if (current()) render();
    }
    await retention;
  }

  async function openJob(id) {
    const r = get();
    if (!id || !isCurrent(r)) return;
    const request = ++jobRequest;
    const selected = () => isCurrent(r) && request === jobRequest && r.jobId === id;
    r.jobId = id;
    r.job = null;
    r.jobError = "";
    r.caseId = "";
    r.casesPage = 1;
    r.jobState = "loading";
    render();
    try {
      const job = await api.readAdvanced("job", { id });
      if (!selected()) return;
      if (job?.id !== id) throw Error("返回的执行记录与当前选择不符");
      r.job = job;
      r.jobState = "ready";
    } catch (error) {
      handleError(r, error, () => {
        if (!selected()) return;
        r.jobState = "error";
        r.jobError = error.message || "读取失败";
        toast(r.jobError, "error");
      });
    }
    if (selected()) render();
  }

  function handleClick(event, button) {
    if (governance.handleClick(button)) return true;
    const action = button?.dataset?.action || "";
    if (action === "wb-tab" && button.dataset.rnd98Open === "true" && !button.disabled) {
      get().testsView = "records";
      render();
      return false;
    }
    if (!action.startsWith("rnd98-")) return false;
    if (button.disabled) return true;
    const r = get();
    const id = button.dataset.id || "";
    if (action === "rnd98-run") {
      state.traceSelected = id;
      r.traceView = "waterfall";
      r.traceSpanId = "";
      render();
      onSelectRun?.();
      return true;
    }
    else if (action === "rnd98-trace-view") {
      const value = button.dataset.value;
      if (!["list", "waterfall", "dependency"].includes(value)) return true;
      r.traceView = value;
      if (value === "dependency" && state.view === "trace") {
        state.workbench = { ...initialWorkbench("trace"), scope: workbenchScope(state) };
        Object.assign(state.workbench, { tab: "advanced-trace", advancedWorkflow: state.traceSelected || "",
          advancedAfter: 0, advancedUntil: null, data: null, loadedAt: 0 });
        onSelectRun?.();
      }
    }
    else if (action === "rnd98-tests-view") {
      if (!["runs", "cases", "coverage", "smart", "records", "retention"].includes(button.dataset.value)) return true;
      r.testsView = button.dataset.value; r.casesPage = 1;
    }
    else if (action === "rnd98-jobs-page") {
      const page = Number(button.dataset.value);
      if (!isCurrent(r) || !Number.isSafeInteger(page) || page < 1 || page > (r.jobs?.pageCount || 1)) return true;
      r.jobsPage = page; r.jobsState = "idle";
      listRequest++; void sync();
    }
    else if (action === "rnd98-cases-page") {
      const page = Number(button.dataset.value);
      if (Number.isSafeInteger(page) && page > 0) r.casesPage = page;
    }
    else if (action === "rnd98-run-filter") r.runFilter = button.dataset.value || "all";
    else if (action === "rnd98-trace-kind") r.traceKind = button.dataset.value || "all";
    else if (action === "rnd98-span") r.traceSpanId = r.traceSpanId === id ? "" : id;
    else if (action === "rnd98-span-close") r.traceSpanId = "";
    else if (action === "rnd98-job") { r.testsView = "runs"; void openJob(id); return true; }
    else if (action === "rnd98-case") r.caseId = id;
    else if (action === "rnd98-case-close") r.caseId = "";
    else if (action === "rnd98-result") { r.resultFilter = button.dataset.value || "all"; r.casesPage = 1; }
    else if (action === "rnd98-delivery-confirm") {
      r.deliveryConfirm = id;
      r.deliveryOp = button.dataset.op || "promote";
      r.deliveryNote = "";
    } else if (action === "rnd98-delivery-cancel") r.deliveryConfirm = "";
    render();
    if (["rnd98-tests-view", "rnd98-trace-view"].includes(action) && typeof document !== "undefined")
      document.querySelector(".prnd-page > .prnd-tabs .is-active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    return true;
  }

  function handleSubmit(event) {
    if (governance.handleSubmit(event)) return true;
    const form = event.target;
    if (["rnd98-rerun-form", "rnd98-enqueue-form"].includes(form.id)) {
      event.preventDefault();
      const r = get();
      if (!isCurrent(r) || state.view !== "tests" || state.pendingAction || r.enqueuePending ||
          state.snapshot?.storage?.status === "read-only" || form.isConnected === false) return true;
      const job = r.job;
      const rerun = form.id === "rnd98-rerun-form";
      if (rerun && (r.jobState !== "ready" || !job?.profile || job.id !== r.jobId ||
          !["test", "red-green"].includes(job.kind))) return true;
      if (form.checkValidity?.() === false) return true;
      const fields = rerun ? null : new FormData(form);
      if (!rerun && !fields.has("confirm")) return true;
      const profile = rerun ? job : r.profiles?.enabled && r.profiles.profiles?.find(p => p.id === fields.get("profile"));
      if (!profile || !["test", "red-green"].includes(profile.kind)) return true;
      const profileId = rerun ? job.profile : profile.id;
      const taskId = profile.kind === "red-green" ? (rerun ? job.binding?.taskId : fields.get("taskId")) : undefined;
      if (profile.kind === "red-green" && !state.snapshot.tasks.some(t => t.task.id === taskId &&
          t.proposal?.version === 2 && t.proposal.candidate && t.approvalFlow)) {
        toast("请先选择当前项目的有效候选，再执行修复前后对照测试。", "error");
        return true;
      }
      const signature = JSON.stringify([profileId, taskId]);
      if (r.enqueueIntent?.signature !== signature) r.enqueueIntent = { signature, requestId: crypto.randomUUID() };
      const body = { profile: profileId, requestId: r.enqueueIntent.requestId, ...(taskId ? { taskId } : {}) };
      r.enqueuePending = true;
      void Promise.resolve(runMutation("advanced-enqueue", () => api.writeAdvanced("enqueue", body), {
        isCurrent: () => isCurrent(r),
        onSuccess(result) {
          if (!isCurrent(r)) return false;
          if (!result?.id || result.profile !== profileId) { toast("执行队列回执与所选配置不符，请刷新核对。", "error"); return false; }
          r.enqueueIntent = null;
          r.enqueueReceipt = result;
          toast("已加入执行队列", "success");
          if (r.job === job) void openJob(result.id);
          listRequest++;
          r.jobsState = "idle";
          void sync();
          return false;
        },
        onError(error) { handleError(r, error, () => toast(error.message, "error")); },
      })).finally(() => { if (isCurrent(r)) { r.enqueuePending = false; render(); } });
      return true;
    }
    return false;
  }

  return { reset, sync, handleClick, handleSubmit };
}
