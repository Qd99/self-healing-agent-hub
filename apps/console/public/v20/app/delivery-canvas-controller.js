import { deliveryFreshnessMs } from "../domains/delivery/index.js";
import { jenkinsBuildBinding } from "./workspace-resources.js";

const initial = state => ({
  state, candidateId: "", environments: [], environment: "", observation: null, jenkins: {},
});

function failure(error) {
  if (["ARGO_AUTH_REQUIRED", "AUTH_REQUIRED"].includes(error?.code) || error?.status === 403) return "forbidden";
  if (error?.code === "ARGO_CONFIG_INVALID") return "invalid-config";
  if (error?.code === "ARGO_UNCONFIGURED") return "unconfigured";
  if (error?.status === 404) return "missing";
  if (error?.status === 409) return "mismatch";
  return "error";
}

/** Both console shells use the same explicit reads. Every selection owns its requests. */
export function createDeliveryCanvasController({ read, render, onUnauthorized, elapsed = () => performance.now() }) {
  let scope, project, job, view = initial("unavailable");
  const pending = new Map();
  let sampleStart, expiry;

  function clearExpiry() {
    clearTimeout(expiry);
    sampleStart = undefined;
  }

  function timeObservation(app, started) {
    const readAt = Date.parse(app.observedAt), reconciled = Date.parse(app.reconciledAt);
    if (!Number.isFinite(readAt) || !Number.isFinite(reconciled) || reconciled > readAt) return;
    // Count the whole read conservatively without comparing the browser and server clocks.
    sampleStart = started;
    const remaining = deliveryFreshnessMs - (readAt - reconciled) - (elapsed() - started);
    if (remaining >= 0) {
      // Only repaint the existing sample when its validity window ends.
      expiry = setTimeout(render, remaining + 2);
      expiry.unref?.();
    }
  }

  function state() {
    if (sampleStart === undefined) return view;
    return { ...view, asOfMs: Date.parse(view.observation.observedAt) + (elapsed() - sampleStart) };
  }

  function cancel(slot) {
    pending.get(slot)?.abort();
    pending.delete(slot);
  }

  async function request(slot, operation, query, accept, reject) {
    cancel(slot);
    const controller = new AbortController();
    pending.set(slot, controller);
    try {
      const result = await read(operation, { query, signal: controller.signal, acceptSnapshot: () => false });
      if (!controller.signal.aborted) await accept(result);
    } catch (error) {
      if (!controller.signal.aborted) {
        reject(failure(error));
        if (error?.code === "AUTH_REQUIRED" && error.status === 401) onUnauthorized?.(error);
      }
    } finally {
      if (pending.get(slot) === controller) {
        pending.delete(slot);
        render();
      }
    }
  }

  function bind(snapshot) {
    const next = snapshot?.project;
    const binding = snapshot && jenkinsBuildBinding(snapshot);
    const key = next?.id && next.repo ? JSON.stringify([next.id, next.repo, snapshot.auth?.actor, binding]) : null;
    if (key === scope) return;
    clearExpiry();
    for (const slot of pending.keys()) cancel(slot);
    project = key && { projectId: next.id, repo: next.repo };
    job = binding;
    scope = key;
    view = initial(key ? "idle" : "unavailable");
  }

  const sameProject = result => result.projectId === project.projectId && result.repo === project.repo;

  function observe(environment) {
    clearExpiry();
    view.environment = environment;
    view.observation = null;
    view.state = "loading";
    render();
    const started = elapsed();
    return request("observation", "deliveryEnvironmentRead", { ...project, environment }, result => {
      if (!sameProject(result) || result.environment !== environment) {
        view.state = "mismatch";
        return;
      }
      view.state = "ready";
      view.observation = result;
      timeObservation(result, started);
    }, state => { view.state = state; });
  }

  function catalog(previous) {
    return request("catalog", "deliveryEnvironmentRead", project, result => {
      if (!sameProject(result) || !Array.isArray(result.environments)) {
        view.state = "mismatch";
        return;
      }
      view.environments = result.environments;
      if (!view.environments.length) {
        view.state = "unconfigured";
        return;
      }
      return observe(view.environments.includes(previous) ? previous : view.environments[0]);
    }, state => { view.state = state; });
  }

  function buildDetail(part) {
    const j = view.jenkins;
    const { build, stage } = j;
    const field = part === "logs" ? "log" : part;
    const stateField = field + "State";
    const query = { projectId: project.projectId, source: job[2], number: build.number, timestampMs: build.timestampMs, part };
    j[field] = null;
    if (part === "logs") {
      if (!stage) { j[stateField] = "not-collected"; return; }
      query.stageId = stage.id;
    }
    j[stateField] = "loading";
    return request(part, "jenkinsBuildDetailRead", query, result => {
      if (result.projectId !== query.projectId || result.sourceFingerprint !== query.source ||
          result.buildNumber !== query.number || result.timestampMs !== query.timestampMs ||
          result.part !== part || result.stageId !== (query.stageId ?? null) ||
          (part === "parameters" && result.metadata && result.metadata.jobName !== j.jobName)) {
        j[stateField] = "mismatch";
        return;
      }
      j[stateField] = result.state;
      j[field] = result;
    }, state => { j[stateField] = state; });
  }

  function selectBuild(build, preferredStage) {
    for (const part of ["parameters", "artifacts", "logs"]) cancel(part);
    const j = view.jenkins;
    j.build = build;
    j.stage = build.stages.find(stage => stage.id === preferredStage) ?? build.stages[0] ?? null;
    const reads = ["parameters", "artifacts", "logs"].map(buildDetail);
    render();
    return Promise.all(reads);
  }

  function builds(previous) {
    return request("builds", "jenkinsBuildsRead", {}, result => {
      const j = view.jenkins;
      if (result.projectId !== job[0] || result.jobName !== job[1] || result.sourceFingerprint !== job[2]) {
        j.state = "mismatch";
        return;
      }
      j.state = result.state;
      if (!["ready", "partial"].includes(result.state) || !result.items.length) return;
      j.builds = result.items;
      const kept = j.builds.find(b => b.number === previous.build?.number && b.timestampMs === previous.build?.timestampMs);
      return selectBuild(kept ?? j.builds[0], kept ? previous.stage?.id : null);
    }, state => { view.jenkins.state = state; });
  }

  function refresh() {
    if (!project) return;
    clearExpiry();
    for (const slot of pending.keys()) cancel(slot);
    const previous = view;
    view = { ...initial("loading"), candidateId: previous.candidateId,
      jenkins: { state: job ? "loading" : "unconfigured", jobName: job?.[1], sourceFingerprint: job?.[2], builds: [] } };
    render();
    return Promise.all([catalog(previous.environment), job && builds(previous.jenkins)]);
  }

  function select(kind, value) {
    if (!project) return;
    const j = view.jenkins;
    if (kind === "candidate") {
      view.candidateId = value;
      render();
    } else if (kind === "environment" && view.environments.includes(value) && value !== view.environment) {
      return observe(value);
    } else if (kind === "build") {
      const build = j.builds?.find(item => String(item.number) === value);
      if (build && build !== j.build) return selectBuild(build);
    } else if (kind === "stage") {
      const stage = j.build?.stages.find(item => item.id === value);
      if (stage && stage !== j.stage) {
        j.stage = stage;
        const loading = buildDetail("logs");
        render();
        return loading;
      }
    }
  }

  return { state, bind, refresh, select };
}

export function changeDeliverySelection(event, controller) {
  if (event.type !== "change") return false;
  for (const kind of ["candidate", "environment", "build", "stage"]) {
    if (event.target.hasAttribute?.("data-delivery-" + kind)) {
      void controller.select(kind, event.target.value);
      return true;
    }
  }
  return false;
}
