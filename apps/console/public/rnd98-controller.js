import { initialRnd98State } from "./rnd98-model.js";
import { createWorkspaceContext } from "./workspace97-controller.js";

/** R&D #98 controller: trace-quality + advanced jobs reads, rerun enqueue. */
export function createRnd98Controller(options) {
  const { state, api, render, toast, runMutation, onSelectRun } = options;
  const { reset, get, isCurrent, handleError } = createWorkspaceContext(options, "rnd98", () => {
    const r = initialRnd98State();
    if (state.consoleRoute?.view === "tests") r.resultFilter = state.consoleRoute.testResult;
    return r;
  });
  let jobRequest = 0;
  let listRequest = 0;

  async function sync(manual = false) {
    const r = get();
    if (!isCurrent(r)) return;
    if (state.view === "trace" && r.qualityState !== "loading" && (manual || r.qualityState === "idle")) {
      r.qualityState = "loading";
      r.qualityError = "";
      try {
        const quality = await api.readAdvanced("trace-quality", {});
        if (!isCurrent(r)) return;
        r.quality = quality;
        r.qualityState = "ready";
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
        const jobs = profiles.enabled ? await api.readAdvanced("jobs", { page: 1 }) : { items: [] };
        if (!current()) return;
        r.jobs = jobs;
        r.jobsState = "ready";
      } catch (error) {
        handleError(r, error, () => {
          if (!current()) return;
          r.jobsState = "error";
          r.jobsError = error.message;
        });
      }
      if (current()) render();
    }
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
    const action = button?.dataset?.action || "";
    if (!action.startsWith("rnd98-")) return false;
    const r = get();
    const id = button.dataset.id || "";
    if (action === "rnd98-run") {
      state.traceSelected = id;
      r.traceSpanId = "";
      render();
      onSelectRun?.();
      return true;
    }
    else if (action === "rnd98-trace-kind") r.traceKind = button.dataset.value || "all";
    else if (action === "rnd98-span") r.traceSpanId = r.traceSpanId === id ? "" : id;
    else if (action === "rnd98-span-close") r.traceSpanId = "";
    else if (action === "rnd98-job") { void openJob(id); return true; }
    else if (action === "rnd98-case") r.caseId = id;
    else if (action === "rnd98-case-close") r.caseId = "";
    else if (action === "rnd98-result") r.resultFilter = button.dataset.value || "all";
    else if (action === "rnd98-delivery-confirm") {
      r.deliveryConfirm = id;
      r.deliveryOp = button.dataset.op || "promote";
      r.deliveryNote = "";
    } else if (action === "rnd98-delivery-cancel") r.deliveryConfirm = "";
    render();
    return true;
  }

  function handleSubmit(event) {
    const form = event.target;
    if (form.id === "rnd98-rerun-form") {
      event.preventDefault();
      const r = get();
      const job = r.job;
      if (!isCurrent(r) || r.jobState !== "ready" || !job?.profile || job.id !== r.jobId) return true;
      void runMutation("advanced-enqueue", () => api.writeAdvanced("enqueue", {
        profile: job.profile, requestId: crypto.randomUUID(),
      }), {
        isCurrent: () => isCurrent(r),
        onSuccess(result) {
          if (!isCurrent(r)) return false;
          toast("已加入执行队列", "success");
          if (result?.id && r.job === job) void openJob(result.id);
          listRequest++;
          r.jobsState = "idle";
          void sync();
          return false;
        },
        onError(error) { if (isCurrent(r)) toast(error.message, "error"); },
      });
      return true;
    }
    return false;
  }

  return { reset, sync, handleClick, handleSubmit };
}
