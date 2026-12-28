import { initialRnd98State } from "./rnd98-model.js";

/** R&D #98 controller: trace-quality + advanced jobs reads, rerun enqueue. */
export function createRnd98Controller({ state, api, render, toast, runMutation, onSelectRun }) {
  state.rnd98 = initialRnd98State();
  const r = state.rnd98;
  let syncing = "";

  async function sync(manual = false) {
    if (state.mode === "demo" || !state.snapshot || state.authRequired) return;
    if (state.view === "trace" && (manual || r.qualityState === "idle") && syncing !== "quality") {
      syncing = "quality";
      r.qualityState = "loading";
      try {
        r.quality = await api.readAdvanced("trace-quality", {});
        r.qualityState = "ready";
      } catch (error) {
        r.qualityState = "error";
        r.qualityError = error.message;
      } finally { syncing = ""; render(); }
    }
    if (state.view === "tests" && (manual || r.jobsState === "idle") && syncing !== "jobs") {
      syncing = "jobs";
      r.jobsState = "loading";
      try {
        const profiles = await api.readAdvanced("profiles", {});
        if (!profiles.enabled) {
          r.jobs = { items: [] };
          r.jobsState = "ready";
          r.jobsError = "";
        } else {
          r.jobs = await api.readAdvanced("jobs", { page: 1 });
          r.jobsState = "ready";
        }
      } catch (error) {
        r.jobsState = "error";
        r.jobsError = error.message;
      } finally { syncing = ""; render(); }
    }
  }

  async function openJob(id) {
    r.jobId = id;
    r.caseId = "";
    r.jobState = "loading";
    render();
    try {
      r.job = await api.readAdvanced("job", { id });
      r.jobState = "ready";
    } catch (error) {
      r.jobState = "error";
      toast(error.message, "error");
    }
    render();
  }

  function handleClick(event, button) {
    const action = button?.dataset?.action || "";
    if (!action.startsWith("rnd98-")) return false;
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
    else if (action === "rnd98-log") r.logOpen = !r.logOpen;
    render();
    return true;
  }

  function handleSubmit(event) {
    const form = event.target;
    if (form.id === "rnd98-rerun-form") {
      event.preventDefault();
      if (!r.job?.profile || state.mode !== "live") return true;
      const profile = r.job.profile;
      void runMutation("advanced-enqueue", () => api.writeAdvanced("enqueue", {
        profile, requestId: crypto.randomUUID(),
      }), {
        onSuccess(result) {
          toast("已加入执行队列", "success");
          if (result?.id) void openJob(result.id);
          r.jobsState = "idle";
          void sync();
          return false;
        },
        onError(error) { toast(error.message, "error"); },
      });
      return true;
    }
    return false;
  }

  return { sync, handleClick, handleSubmit };
}
