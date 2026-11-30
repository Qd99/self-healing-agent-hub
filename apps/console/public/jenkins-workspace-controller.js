/** Owns the Jenkins read lifecycle; the CI mutation controller and task drawer stay independent. */
import {
  buildStates,
  chooseBuild,
  jenkinsParts,
  jenkinsTabs,
  sameBuild,
  visibleBuilds,
} from "./jenkins-workspace-model.js";

const filters = () => ({ query: "", status: "all" });
const initial = () => ({
  tab: "overview",
  part: "logs",
  ciBuildFilters: filters(),
  selection: null,
  builds: null,
  detail: null,
  meta: null,
  runtime: {},
  importsOpen: false,
  selectionNotice: "",
});
const isBuildTab = (tab) => tab === "overview" || tab === "history";
const sameSelection = (a, b) =>
  a?.buildNumber === b?.buildNumber &&
  a?.timestampMs === b?.timestampMs &&
  a?.stageId === b?.stageId;

export function createJenkinsWorkspaceController({
  state,
  api,
  render,
  requireAuthentication,
  focus = () => {},
}) {
  const requests = new Map();
  let scope;
  const current = () => state.jenkinsWorkspace;
  function binding() {
    if (
      state.view !== "jenkins" ||
      state.mode !== "live" ||
      state.authRequired ||
      state.authPending ||
      state.pendingAction === "session-logout" ||
      !state.snapshot?.project
    )
      return null;
    const { project, csrfToken, integrations } = state.snapshot;
    const sourceFingerprint = integrations?.jenkins?.sourceFingerprint ?? null;
    return {
      projectId: project.id,
      sourceFingerprint,
      key: JSON.stringify([
        project.id,
        project.repo,
        project.defaultBranch,
        csrfToken,
        sourceFingerprint,
        integrations?.jenkins?.configured,
        integrations?.jenkins?.runtimeCapacity,
      ]),
    };
  }
  function stop(key) {
    const token = requests.get(key);
    requests.delete(key);
    token?.abort();
  }
  function reset() {
    for (const key of requests.keys()) stop(key);
    scope = undefined;
    state.jenkinsWorkspace = null;
  }
  function read(key, invoke, receive, unavailable) {
    stop(key);
    const lease = new AbortController();
    requests.set(key, lease);
    const expected = binding();
    const valid = () =>
      requests.get(key) === lease && binding()?.key === expected.key;
    void (async () => {
      try {
        const value = await invoke({ signal: lease.signal });
        if (!valid()) return;
        if (
          value.projectId !== expected.projectId ||
          value.sourceFingerprint !== expected.sourceFingerprint
        )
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
        unavailable(
          error.status === 409 ? "stale-selection" : "upstream-error",
        );
      } finally {
        if (valid()) {
          requests.delete(key);
          render();
        }
      }
    })();
  }
  const builds = (work) =>
    visibleBuilds(work.builds?.items, work.ciBuildFilters);
  function selection(work, prefer = work.selection) {
    const next = chooseBuild(builds(work), prefer);
    if (sameSelection(next, work.selection)) return;
    if (
      work.selection &&
      !builds(work).some((build) => sameBuild(build, work.selection))
    )
      work.selectionNotice = "原选中构建不在当前列表。";
    else work.selectionNotice = "";
    stop("detail");
    work.selection = next;
    work.detail = null;
    work.meta = null;
  }
  function loadMeta(work) {
    const selected = work.selection,
      b = binding();
    if (!b?.sourceFingerprint || !selected) return;
    const key = `${b.projectId}:${b.sourceFingerprint}:${selected.buildNumber}:${selected.timestampMs}`;
    if (work.meta?.key === key || requests.has("meta")) return;
    const params = {
      projectId: b.projectId,
      source: b.sourceFingerprint,
      number: selected.buildNumber,
      timestampMs: selected.timestampMs,
      part: "parameters",
    };
    read(
      "meta",
      (options) => api.getJenkinsBuildDetail(params, options),
      (value) => {
        if (
          value.buildNumber === params.number &&
          value.timestampMs === params.timestampMs &&
          value.part === "parameters"
        )
          work.meta = { key, metadata: value.metadata };
      },
      () => {
        work.meta = null;
      },
    );
  }
  function loadDetail(work, force = false) {
    const { selection: selected, part } = work;
    const b = binding();
    if (
      !b?.sourceFingerprint ||
      !selected ||
      work.tab !== "overview" ||
      (!force && work.detail)
    )
      return;
    if (part === "logs" && !selected.stageId) {
      work.detail = { state: "not-collected" };
      return;
    }
    const stageId = part === "logs" ? selected.stageId : null;
    const params = {
      projectId: b.projectId,
      source: b.sourceFingerprint,
      number: selected.buildNumber,
      timestampMs: selected.timestampMs,
      part,
      ...(stageId === null ? {} : { stageId }),
    };
    work.detail = { state: "loading" };
    read(
      "detail",
      (options) => api.getJenkinsBuildDetail(params, options),
      (value) => {
        if (
          value.buildNumber === params.number &&
          value.timestampMs === params.timestampMs &&
          value.stageId === stageId &&
          value.part === part
        )
          work.detail = value;
        else work.detail = { state: "stale-selection" };
      },
      (status) => {
        work.detail = { state: status };
      },
    );
  }
  function loadBuilds(work, force) {
    if ((!force && work.builds) || requests.has("builds")) return;
    const previous = work.builds;
    work.builds = {
      ...previous,
      state: "loading",
      items: previous?.items ?? [],
    };
    read(
      "builds",
      (options) => api.getJenkinsBuilds(options),
      (value) => {
        work.builds = value;
        selection(work);
        loadMeta(work);
        // On manual refresh, read the current detail again after the window is checked.
        loadDetail(work, force);
      },
      (status) => {
        work.builds =
          status === "upstream-error" && previous?.items?.length
            ? { ...previous, state: "stale" }
            : { state: status, items: [] };
        selection(work);
      },
    );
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
    if ((!force && work.runtime[view]) || requests.has(key)) return;
    work.runtime[view] = { state: "loading" };
    read(
      key,
      (options) => api.getJenkinsRuntime(view, options),
      (value) => {
        work.runtime[view] =
          value.view === view ? value : { state: "upstream-error" };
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
      },
      (status) => {
        work.runtime[view] = { state: status };
      },
    );
  }
  function sync(force = false) {
    const key = binding()?.key;
    if (!key) {
      if (current()) reset();
      return;
    }
    const fresh = scope !== key;
    if (fresh) {
      reset();
      scope = key;
      state.jenkinsWorkspace = initial();
    }
    const work = current();
    if (force && work.tab === "overview") {
      stop("detail");
      work.detail = null;
    }
    if (isBuildTab(work.tab)) loadBuilds(work, force);
    if (!force) loadDetail(work);
    loadMeta(work);
    loadRuntime(work, force);
    if (force || fresh) render();
  }
  function applyFilter(work) {
    selection(work);
    loadDetail(work);
    render();
  }
  function handleClick(event, button) {
    const work = current();
    if (!binding() || !work || button?.disabled) return false;
    const { action, tab, number, timestamp, stage } = button.dataset;
    if (action === "jenkins-workspace-tab") {
      if (!Object.hasOwn(jenkinsTabs, tab) || tab === work.tab) return true;
      stop("detail");
      work.detail = null;
      work.tab = tab;
      sync();
      render();
    } else if (action === "jenkins-detail-tab") {
      if (
        !Object.hasOwn(jenkinsParts, tab) ||
        tab === work.part ||
        work.tab !== "overview"
      )
        return true;
      stop("detail");
      work.part = tab;
      work.detail = null;
      loadDetail(work);
      render();
    } else if (
      [
        "jenkins-select-build",
        "jenkins-select-stage",
        "jenkins-history-cell",
      ].includes(action)
    ) {
      const item = builds(work).find(
        (build) =>
          String(build.number) === number &&
          String(build.timestampMs) === timestamp,
      );
      if (!item || (stage && !item.stages.some(({ id }) => id === stage)))
        return true;
      const previous = work.selection;
      selection(work, {
        buildNumber: item.number,
        timestampMs: item.timestampMs,
        stageId: stage ?? (sameBuild(item, previous) ? previous.stageId : null),
      });
      if (action === "jenkins-history-cell") {
        work.tab = "overview";
        sync();
      }
      loadMeta(work);
      loadDetail(work);
      render();
      if (action === "jenkins-history-cell" && stage)
        focus(`jenkins-stage-${item.number}-${stage}`);
    } else if (action === "jenkins-copy-log") {
      const text = work.detail?.data?.text;
      if (typeof text === "string" && text)
        void navigator.clipboard?.writeText(text).catch(() => {});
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
    if (!binding() || !work || event.target?.id !== "jenkins-build-search")
      return false;
    work.ciBuildFilters.query = String(event.target.value ?? "").slice(0, 40);
    if (!event.isComposing) applyFilter(work);
    return true;
  }
  function handleChange(event) {
    const work = current();
    if (!binding() || !work || event.target?.id !== "jenkins-build-status")
      return false;
    const value = event.target.value;
    work.ciBuildFilters.status = Object.hasOwn(buildStates, value)
      ? value
      : "all";
    applyFilter(work);
    return true;
  }
  return { reset, sync, handleClick, handleInput, handleChange };
}
