/** Owns the Jenkins read lifecycle; the CI mutation controller and task drawer stay independent. */
import {
  buildStates, canImportJenkinsBuild, chooseBuild, isConfiguredJob, jobOptions,
  jenkinsParts, jenkinsTabs, sameBuild, visibleBuilds,
} from "./jenkins-workspace-model.js";

const filters = () => ({ query: "", status: "all" });
const initial = (job) => ({
  job, jobs: null, jobQuery: "", jobsOpen: false, jobUnavailable: false,
  tab: "overview", part: "logs", ciBuildFilters: filters(), selection: null,
  builds: null, detail: null, meta: null, runtime: {}, importsOpen: false, selectionNotice: "",
  latestStages: null, latestStagesOpen: false,
});
const isBuildTab = (tab) => tab === "overview" || tab === "history";
const sameSelection = (a, b) => a?.buildNumber === b?.buildNumber && a?.timestampMs === b?.timestampMs && a?.stageId === b?.stageId;

async function copyLog(button, text) {
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = "已复制";
  } catch {
    button.textContent = "复制失败，请手动选择";
  }
}

export function createJenkinsWorkspaceController({ state, api, render, requireAuthentication, focus = () => {} }) {
  const requests = new Map();
  const waiting = new Map();
  const delayed = new Map();
  const maxReads = 3;
  function dispatch() {
    while (waiting.size && requests.size - waiting.size - delayed.size < maxReads) {
      // Give the selected evidence the next slot. Background metadata can wait.
      const key = waiting.has("detail") ? "detail" :
        [...waiting.keys()].find((name) => name !== "meta") ?? "meta";
      const start = waiting.get(key);
      waiting.delete(key);
      void start();
    }
  }
  let scope;
  let followTimer;
  function stopFollowing(work) {
    clearTimeout(followTimer);
    if (work?.following) {
      work.following = false;
      stop("detail");
    }
  }
  let interaction;
  // Replacing the picker between pointerdown and click discards the click.
  // Only defer renders within the same authenticated project and source.
  function holdPicker(event) {
    const element = event.target.closest?.(".jk-job-picker");
    if (!element || !scope) return;
    const kind = event.type === "compositionstart" ? "ime" :
      event.target.id === "jenkins-build-job" ? "select" : "pointer";
    interaction = { element, kind, deferred: false };
  }
  function finishPicker(event) {
    const held = interaction;
    if (!held) return;
    if (event.type !== "blur") {
      if (held.kind === "ime" && event.type !== "compositionend") return;
      if (held.kind === "select" && !["change","focusout","pointercancel","keydown"].includes(event.type)) return;
      if (held.kind === "pointer" && !["pointerup","pointercancel","click"].includes(event.type)) return;
    }
    if (event.type === "keydown" && event.key !== "Escape") return;
    const release = () => {
      if (interaction !== held) return;
      interaction = null;
      if (held.deferred) render();
    };
    if (["pointerup","focusout"].includes(event.type)) setTimeout(release, 0);
    else release();
  }
  function deferRender() {
    if (!interaction) return false;
    if (!interaction.element.isConnected || scope !== binding()?.key) {
      interaction = null;
      return false;
    }
    interaction.deferred = true;
    return true;
  }
  const current = () => state.jenkinsWorkspace;
  const demoView = () => state.view === "jenkins" && state.mode === "demo";
  function binding(catalog = false) {
    if (state.view !== "jenkins" || state.mode !== "live" || state.authRequired || state.authPending ||
        state.pendingAction === "session-logout" || !state.snapshot?.project) return null;
    const { project, csrfToken, integrations } = state.snapshot;
    const source = integrations?.jenkins;
    const job = catalog ? null : current()?.job;
    const sourceFingerprint = job?.sourceFingerprint ?? source?.sourceFingerprint ?? null;
    return {
      projectId: project.id, sourceFingerprint,
      jobName: job?.jobName ?? source?.jobName,
      query: job && !isConfiguredJob(job, source) ? { job: job.jobName, source: sourceFingerprint } : {},
      key: JSON.stringify([project.id, project.repo, project.defaultBranch, csrfToken, source?.sourceFingerprint, source?.sourceId,
        source?.jobName, source?.configured, source?.runtimeCapacity]),
    };
  }
  function stop(key) {
    const token = requests.get(key);
    requests.delete(key);
    waiting.delete(key);
    clearTimeout(delayed.get(key)?.timer);
    delayed.delete(key);
    token?.abort();
    if (token && waiting.size) queueMicrotask(dispatch);
  }
  function reset() {
    stopFollowing(current());
    interaction = null;
    for (const key of requests.keys()) stop(key);
    scope = undefined;
    state.jenkinsWorkspace = null;
    state.jenkinsDemoTab = null;
  }
  function read(key, invoke, receive, unavailable) {
    stop(key);
    const lease = new AbortController();
    requests.set(key, lease);
    const expected = binding(key === "jobs" || key === "latest-stages");
    const valid = () => requests.get(key) === lease && binding()?.key === expected.key;
    let retries = 0;
    function resume(fromTimer = false) {
      if (!valid()) return;
      const pending = delayed.get(key);
      if (!pending) return;
      if (fromTimer) pending.due = true;
      if (!pending.due || waitingForCatalog(current())) return;
      clearTimeout(pending.timer);
      delayed.delete(key);
      waiting.set(key, start);
      dispatch();
    }
    async function start() {
      if (!valid()) return;
      try {
        const value = await invoke({ signal: lease.signal }, expected.query);
        if (!valid()) return;
        const namedBuilds = key === "builds" && (value.jobName != null || value.items?.length);
        const namedStages = key === "latest-stages" && value.jobName != null;
        if (value.projectId !== expected.projectId || value.sourceFingerprint !== expected.sourceFingerprint ||
            ((namedBuilds || namedStages) && value.jobName !== expected.jobName) ||
            (value.metadata && value.metadata.jobName !== expected.jobName))
          unavailable("source-changed");
        else receive(value);
      } catch (error) {
        if (!valid()) return;
        if (error.status === 401) {
          reset();
          requireAuthentication(error);
          render();
          return;
        }
        // Aborting a fetch does not release the Hub's reader until its upstream call settles.
        if (error.status === 429 && error.code === "JENKINS_WORKSPACE_BUSY" &&
            (key === "builds" || key.startsWith("runtime:")) && retries < 3) {
          // Only the first busy response can be resumed early by a normal sync.
          delayed.set(key, { resume, due: retries === 0, timer: setTimeout(() => resume(true), 1000 * 2 ** retries) });
          retries++;
          return;
        }
        unavailable(error.status === 403 ? "forbidden" : error.status === 409 ? "stale-selection" : "upstream-error");
      } finally {
        if (valid()) {
          if (!delayed.has(key)) requests.delete(key);
          dispatch();
          render();
        }
      }
    }
    waiting.set(key, start);
    dispatch();
  }
  function switchJob(work, job) {
    stopFollowing(work);
    for (const key of requests.keys()) if (key !== "jobs") stop(key);
    const { tab, jobs, jobQuery, jobsOpen } = work;
    Object.assign(work, initial(job), { tab, jobs, jobQuery, jobsOpen });
  }
  function loadJobs(work) {
    const source = state.snapshot.integrations?.jenkins;
    // A directory refresh must not wait on metadata from the old selection.
    stop("meta");
    work.jobs = { state: "loading", items: [] };
    function accept(value) {
      work.jobs = value;
      if (!work.job || isConfiguredJob(work.job, source)) return;
      if (!value.items.some((item) => item.jobName === work.job.jobName &&
          item.sourceFingerprint === work.job.sourceFingerprint)) {
        switchJob(work, work.job);
        work.jobUnavailable = true;
      } else {
        work.jobUnavailable = false;
        loadSelected(work, true);
      }
    }
    const fail = (status) => accept({ state: status, items: [] });
    read("jobs", (options) => api.getJenkinsJobs(options), (value) => {
      if (value.items.some((item) => (item.jobName === source?.jobName) !==
          (item.sourceFingerprint === source?.sourceFingerprint))) fail("source-changed");
      else accept(value);
    }, fail);
  }
  const builds = (work) => visibleBuilds(work.builds?.items, work.ciBuildFilters);
  function selection(work, prefer = work.selection) {
    const next = chooseBuild(builds(work), prefer);
    if (sameSelection(next, work.selection)) return;
    stopFollowing(work);
    if (work.selection && !builds(work).some((build) => sameBuild(build, work.selection)))
      work.selectionNotice = "原选中构建不在当前列表。";
    else work.selectionNotice = "";
    stop("detail");
    if (work.selection?.buildNumber !== next?.buildNumber || work.selection?.timestampMs !== next?.timestampMs) {
      stop("meta");
      work.meta = null;
    }
    work.selection = next;
    work.detail = null;
  }
  function loadMeta(work) {
    const selected = work.selection, b = binding();
    if (!b?.sourceFingerprint || !selected) return;
    const key = `${b.projectId}:${b.sourceFingerprint}:${selected.buildNumber}:${selected.timestampMs}`;
    if (work.meta?.key === key || requests.has("meta")) return;
    const params = { ...b.query, projectId: b.projectId, source: b.sourceFingerprint,
      number: selected.buildNumber, timestampMs: selected.timestampMs, part: "parameters" };
    read("meta", (options) => api.getJenkinsBuildDetail(params, options), (value) => {
      if (value.buildNumber === params.number && value.timestampMs === params.timestampMs && value.part === "parameters")
        work.meta = { key, metadata: value.metadata };
    }, () => { work.meta = null; });
  }
  function loadDetail(work, force = false, page = 1, chaseLatest = true) {
    const { selection: selected, part } = work;
    const b = binding();
    if (!b?.sourceFingerprint || !selected || work.tab !== "overview" || (!force && work.detail)) return;
    if (part === "logs" && !selected.stageId) {
      work.detail = { state: "not-collected" };
      return;
    }
    const stageId = part === "logs" ? selected.stageId : null;
    const params = { ...b.query, projectId: b.projectId, source: b.sourceFingerprint,
      number: selected.buildNumber, timestampMs: selected.timestampMs, part,
      ...(stageId === null ? {} : { stageId }), ...(page > 1 ? { page } : {}) };
    // Keep the last confirmed group visible while its replacement is in flight.
    if (!work.following) work.detail = { state: "loading" };
    read("detail", (options) => api.getJenkinsBuildDetail(params, options), (value) => {
      const pagedLog = part === "logs" && ["ready", "partial", "not-collected"].includes(value.state);
      if (value.buildNumber !== params.number || value.timestampMs !== params.timestampMs ||
          value.stageId !== stageId || value.part !== part || (pagedLog && (value.page ?? 1) !== page)) {
        work.detail = { state: "stale-selection" };
        work.following = false;
        return;
      }
      work.detail = value;
      if (!work.following) return;
      if (pagedLog && chaseLatest && value.pages > page) {
        loadDetail(work, true, value.pages, false);
      } else if (pagedLog && (value.stageFinished === false || value.pages > page)) {
        followTimer = setTimeout(() => {
          if (binding()?.key !== scope || current() !== work || !work.following) return;
          if (globalThis.document?.hidden) {
            work.following = false;
            render();
          } else loadDetail(work, true, work.detail.pages ?? 1);
        }, 5000);
      } else {
        // Closing a completed read must still let read() render the final state.
        work.following = false;
      }
    }, (status) => {
      work.following = false;
      work.detail = { state: status };
    });
  }
  function loadBuilds(work, force) {
    delayed.get("builds")?.resume();
    if ((!force && work.builds) || requests.has("builds")) return;
    const previous = work.builds;
    work.builds = { ...previous, state: "loading", items: previous?.items ?? [] };
    read("builds", (options, query) => api.getJenkinsBuilds({ ...options, ...query }), (value) => {
      work.builds = value;
      selection(work);
      loadMeta(work);
      // On manual refresh, read the current detail again after the window is checked.
      loadDetail(work, force);
    }, (status) => {
      work.builds = status === "upstream-error" && previous?.items?.length
        ? { ...previous, state: "stale" } : { state: status, items: [] };
      selection(work);
    });
  }
  function loadRuntime(work, force) {
    const view = isBuildTab(work.tab) ? "summary" : work.tab;
    const key = "runtime:" + view;
    for (const other of ["summary", "queue", "nodes"]) {
      if (other !== view && requests.has("runtime:" + other)) {
        stop("runtime:" + other);
        delete work.runtime[other];
      }
    }
    delayed.get(key)?.resume();
    if ((!force && work.runtime[view]) || requests.has(key)) return;
    work.runtime[view] = { state: "loading" };
    read(key, (options, query) => api.getJenkinsRuntime(view, { ...options, ...query }), (value) => {
      work.runtime[view] = value.view === view ? value : { state: "upstream-error" };
      for (const resource of ["nodes", "queue"]) {
        if (value[resource]?.state !== "forbidden") continue;
        for (const other of ["summary", "queue", "nodes"]) {
          if (other === view) continue;
          stop("runtime:" + other);
          const cached = work.runtime[other];
          if (cached?.[resource]) cached[resource] = value[resource];
          else if (cached?.state === "loading") delete work.runtime[other];
        }
      }
    }, (status) => { work.runtime[view] = { state: status }; });
  }
  function loadSelected(work, force) {
    if (force && work.tab === "overview") {
      stopFollowing(work);
      stop("detail");
      work.detail = null;
    }
    if (isBuildTab(work.tab)) loadBuilds(work, force);
    if (!force) loadDetail(work);
    loadMeta(work);
    loadRuntime(work, force);
  }
  function loadLatestStages(work, force = false) {
    if (!work.latestStagesOpen || requests.has("latest-stages") || (!force && work.latestStages)) return;
    work.latestStages = { state: "loading" };
    read("latest-stages", options => api.readJenkinsStages(options),
      value => { work.latestStages = value; }, status => { work.latestStages = { state: status }; });
  }
  function waitingForCatalog(work) {
    return work.jobs.state === "loading" && work.job &&
      !isConfiguredJob(work.job, state.snapshot.integrations?.jenkins);
  }
  function sync(force = false) {
    const key = binding()?.key;
    if (!key) {
      if (current() || (state.jenkinsDemoTab && !demoView())) reset();
      return;
    }
    const fresh = scope !== key;
    if (fresh) {
      reset();
      scope = key;
      const source = state.snapshot.integrations?.jenkins;
      state.jenkinsWorkspace = initial(source?.jobName && source.sourceFingerprint
        ? { jobName: source.jobName, sourceFingerprint: source.sourceFingerprint } : null);
    }
    const work = current();
    if (fresh || force) loadJobs(work);
    if (!work.jobUnavailable && !waitingForCatalog(work)) loadSelected(work, force);
    loadLatestStages(work, force);
    if (force || fresh) render();
  }
  function applyFilter(work) {
    selection(work);
    loadMeta(work);
    loadDetail(work);
    render();
  }
  function selectJob(work, matches) {
    const job = jobOptions(work, state.snapshot.integrations?.jenkins).find(matches);
    if (!job) return;
    work.jobsOpen = false;
    work.jobQuery = "";
    if (job.jobName !== work.job?.jobName || job.sourceFingerprint !== work.job.sourceFingerprint) {
      switchJob(work, { jobName: job.jobName, sourceFingerprint: job.sourceFingerprint });
      sync();
    }
    render();
  }
  function handleClick(event, button) {
    const work = current();
    if (demoView() && button?.dataset.action === "jenkins-workspace-tab" && !button.disabled) {
      const { tab } = button.dataset;
      if (!Object.hasOwn(jenkinsTabs, tab) || tab === (state.jenkinsDemoTab ?? "overview")) return true;
      state.jenkinsDemoTab = tab;
      render();
      return true;
    }
    if (state.view === "jenkins" && button?.dataset.action === "ci-import-open" && !canImportJenkinsBuild(state)) {
      event.preventDefault?.();
      return true;
    }
    if (!binding() || !work || button?.disabled) {
      if (button?.dataset.action === "jenkins-browse-jobs" || button?.dataset.action === "jenkins-pick-job") {
        event.preventDefault?.();
        return true;
      }
      return false;
    }
    const { action, tab, number, timestamp, stage } = button.dataset;
    if (action === "jenkins-latest-stages-toggle") {
      work.latestStagesOpen = !work.latestStagesOpen;
      if (work.latestStagesOpen) loadLatestStages(work);
      else { stop("latest-stages"); work.latestStages = null; }
      render();
    } else if (action === "jenkins-latest-stages-refresh") {
      loadLatestStages(work, true);
      render();
    } else if (action === "jenkins-browse-jobs") {
      const first = jobOptions(work, state.snapshot.integrations?.jenkins)[0];
      if (work.jobQuery.trim() && first) {
        focus(`jenkins-choice-${first.sourceFingerprint}`);
      } else {
        work.jobsOpen = !work.jobsOpen;
        render();
        focus("jenkins-job-search");
      }
    } else if (action === "jenkins-pick-job") {
      selectJob(work, (job) => job.jobName === button.dataset.job && job.sourceFingerprint === button.dataset.source);
      focus("jenkins-job-search");
    } else if (action === "jenkins-retry-jobs") {
      if (!requests.has("jobs")) sync(true);
    } else if (action === "jenkins-workspace-tab") {
      if (!Object.hasOwn(jenkinsTabs, tab) || tab === work.tab) return true;
      stopFollowing(work);
      stop("detail");
      work.detail = null;
      work.tab = tab;
      sync();
      render();
    } else if (action === "jenkins-detail-tab") {
      if (!Object.hasOwn(jenkinsParts, tab) || tab === work.part || work.tab !== "overview") return true;
      stopFollowing(work);
      stop("detail");
      work.part = tab;
      work.detail = null;
      loadDetail(work);
      render();
    } else if (action === "jenkins-log-follow") {
      if (work.following) stopFollowing(work);
      else if (work.tab === "overview" && work.part === "logs" && work.selection?.stageId &&
          work.detail?.stageFinished === false) {
        work.following = true;
        loadDetail(work, true, work.detail.pages ?? 1);
      }
      render();
    } else if (action === "jenkins-log-page") {
      const target = Number(button.dataset.page);
      const { page, pages } = work.detail ?? {};
      if (work.tab !== "overview" || work.part !== "logs" || !Number.isSafeInteger(target) ||
          !Number.isSafeInteger(pages) || target < 1 || target > pages || Math.abs(target - page) !== 1) return true;
      stopFollowing(work);
      loadDetail(work, true, target);
      render();
    } else if (["jenkins-select-build", "jenkins-select-stage", "jenkins-history-cell", "jenkins-stage-log"].includes(action)) {
      const item = builds(work).find((build) => String(build.number) === number && String(build.timestampMs) === timestamp);
      if (!item || (stage && !item.stages.some(({ id }) => id === stage))) return true;
      const previous = work.selection;
      selection(work, { buildNumber: item.number, timestampMs: item.timestampMs, stageId: stage ?? (sameBuild(item, previous) ? previous.stageId : null) });
      if (action === "jenkins-history-cell" || action === "jenkins-stage-log") {
        stopFollowing(work);
        work.detail = null;
        work.tab = "overview";
        work.part = "logs";
        sync();
      }
      loadMeta(work);
      loadDetail(work);
      render();
      if (action === "jenkins-stage-log") focus("jenkins-detail-logs");
      if (action === "jenkins-history-cell" && stage) focus(`jenkins-stage-${item.number}-${stage}`);
    } else if (action === "jenkins-copy-log") {
      const text = work.detail?.data?.text;
      if (work.part === "logs" && ["ready", "partial"].includes(work.detail?.state) && typeof text === "string" && text)
        void copyLog(button, text);
    } else if (action === "jenkins-build-reset") {
      work.ciBuildFilters = filters();
      applyFilter(work);
      focus("jenkins-build-search");
    } else if (action === "jenkins-imports-toggle") {
      work.importsOpen = !work.importsOpen;
      render();
    } else return false;
    event.preventDefault?.();
    return true;
  }
  function handleInput(event) {
    const work = current();
    if (!binding() || !work) return false;
    if (event.target?.id === "jenkins-job-search") {
      work.jobQuery = event.target.value;
      work.jobsOpen = false;
      if (!event.isComposing) render();
      return true;
    }
    if (event.target?.id !== "jenkins-build-search") return false;
    work.ciBuildFilters.query = String(event.target.value ?? "").slice(0, 40);
    if (!event.isComposing) applyFilter(work);
    return true;
  }
  function handleChange(event) {
    const work = current();
    if (!binding() || !work || !event.target) return false;
    const { id, value } = event.target;
    if (id === "jenkins-build-job") {
      selectJob(work, (job) => job.jobName === value);
      return true;
    }
    if (id !== "jenkins-build-status") return false;
    work.ciBuildFilters.status = Object.hasOwn(buildStates, value) ? value : "all";
    applyFilter(work);
    return true;
  }
  return { reset, sync, handleClick, handleInput, handleChange, holdPicker, finishPicker, deferRender };
}
