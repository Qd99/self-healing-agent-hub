import { jenkinsSource } from "./workspace-model.js";

function scope(state) {
  const { project, csrfToken, integrations } = state.snapshot ?? {};
  if (state.mode !== "live" || !project?.id || state.authRequired || state.authPending ||
      state.pendingAction === "session-logout") return null;
  const source = integrations?.jenkins;
  return JSON.stringify([project.id, project.repo, project.defaultBranch, csrfToken,
    source?.configured, source?.sourceId, source?.jobName, source?.sourceFingerprint]);
}

export function currentTracePipeline(state) {
  const pipeline = state.tracePipelines;
  return state.view === "trace" && pipeline && pipeline.scope === scope(state) ? pipeline : null;
}

export function linkedRuns(state, pipeline) {
  const { job, build } = pipeline;
  const configured = state.snapshot.integrations?.jenkins;
  if (typeof build?.eventId !== "string" || !/^[a-f0-9]{64}$/.test(build.eventId) ||
      !configured?.sourceId || configured.jobName !== job.jobName ||
      configured.sourceFingerprint !== job.sourceFingerprint) return [];
  return state.snapshot.tasks.filter((item) => {
    const source = jenkinsSource(item);
    return source?.kind === "jenkins" && source.eventId === build.eventId &&
      source.sourceId === configured.sourceId &&
      source.jobName === job.jobName && source.buildNumber === build.number &&
      (source.result == null || source.result === build.result);
  });
}

const available = (feed) => feed.state === "ready" || feed.state === "partial";

export function createTracePipelines({ state, api, render, requireAuthentication }) {
  let request;

  function reset() {
    request?.abort();
    request = null;
    state.tracePipelines = null;
  }

  async function load(pipeline) {
    const controller = new AbortController();
    request = controller;
    const { signal } = controller;
    const current = () => !signal.aborted && currentTracePipeline(state) === pipeline;
    const { project, integrations } = state.snapshot;
    const configured = integrations?.jenkins;
    const matches = (feed, fingerprint) =>
      feed.projectId === project.id && feed.sourceFingerprint === fingerprint;
    pipeline.status = "loading";
    render();
    try {
      if (!configured?.sourceFingerprint || configured.configured === false) {
        pipeline.status = "unconfigured";
        return;
      }
      if (!pipeline.catalog) {
        const catalog = await api.getJenkinsJobs({ signal });
        if (!current()) return;
        if (!matches(catalog, configured.sourceFingerprint) || catalog.items.some((item) =>
          (item.jobName === configured.jobName) !== (item.sourceFingerprint === configured.sourceFingerprint))) {
          pipeline.status = "source-changed";
          return;
        }
        if (!available(catalog)) {
          pipeline.status = catalog.state;
          return;
        }
        // Partial discovery can omit the independently configured import source.
        const { jobName, sourceFingerprint } = configured;
        const implicitJob = catalog.state === "partial" && jobName &&
          !catalog.items.some((job) => job.jobName === jobName) ? jobName : null;
        pipeline.catalog = {
          state: catalog.state, implicitJob,
          items: implicitJob ? [{ jobName, sourceFingerprint }, ...catalog.items] : catalog.items,
        };
      }
      const { items } = pipeline.catalog;
      const job = pipeline.jobName
        ? items.find((item) => item.jobName === pipeline.jobName)
        : items.find((item) => item.jobName === configured.jobName) ?? items[0];
      if (!job) {
        pipeline.status = pipeline.jobName ? "job-missing" : "no-data";
        return;
      }
      pipeline.job = job;
      pipeline.jobName = job.jobName;
      render();
      const options = job.jobName === pipeline.catalog.implicitJob ? { signal } :
        { signal, job: job.jobName, source: job.sourceFingerprint };
      const feed = await api.getJenkinsBuilds(options);
      if (!current()) return;
      if (!matches(feed, job.sourceFingerprint) || feed.jobName !== job.jobName) {
        pipeline.status = "source-changed";
        return;
      }
      if (!available(feed)) {
        pipeline.status = feed.state;
        return;
      }
      pipeline.builds = feed.items;
      pipeline.build = pipeline.number == null ? feed.items[0] : feed.items.find((build) =>
        build.number === pipeline.number && (pipeline.timestamp == null || build.timestampMs === pipeline.timestamp));
      pipeline.status = pipeline.build ? "ready" : pipeline.number == null ? "no-data" : "build-missing";
    } catch (error) {
      if (!current()) return;
      if (error.status === 401) {
        reset();
        requireAuthentication(error);
        render();
        return;
      }
      pipeline.status = error.status === 409 ? "source-changed" :
        error.status === 403 ? "forbidden" : "upstream-error";
    } finally {
      if (current()) {
        request = null;
        render();
      }
    }
  }

  function sync(force = false) {
    const pipeline = currentTracePipeline(state);
    if (!pipeline) {
      if (state.tracePipelines) reset();
      return;
    }
    if (pipeline.status === "pending") return load(pipeline);
    if (force) return refresh(pipeline);
  }

  // A link from the Jenkins page may set its intent before go("trace").
  function open(jobName, buildNumber, { catalog, timestamp } = {}) {
    reset();
    const binding = scope(state);
    if (!binding || !["trace", "jenkins"].includes(state.view)) return;
    state.tracePipelines = {
      scope: binding, status: "pending", catalog, jobName, timestamp,
      number: buildNumber == null ? null : Number(buildNumber),
    };
    if (state.view === "trace") return sync();
  }

  function refresh(pipeline) {
    return open(pipeline.jobName, pipeline.build?.number ?? pipeline.number, {
      timestamp: pipeline.build?.timestampMs ?? pipeline.timestamp,
    });
  }

  function change(target) {
    if (state.view !== "trace" || !target || target.disabled) return false;
    const { id, value } = target;
    const pipeline = currentTracePipeline(state);
    if (id === "trace-source") {
      if (value === "hub") {
        reset();
        render();
      } else if (value === "jenkins" && !pipeline) void open();
    } else if (pipeline && id === "trace-job") {
      if (pipeline.catalog?.items.some((job) => job.jobName === value) && pipeline.jobName !== value)
        void open(value, null, { catalog: pipeline.catalog });
    } else if (pipeline && id === "trace-build") {
      const build = pipeline.builds?.find((item) => String(item.number) === value);
      if (build) {
        pipeline.build = build;
        pipeline.status = "ready";
        render();
      }
    } else return false;
    return true;
  }

  function click(button) {
    const pipeline = currentTracePipeline(state);
    if (!pipeline || !button || button.disabled) return false;
    const { action, id } = button.dataset;
    if (action === "trace-pipeline-refresh") void refresh(pipeline);
    else if (action === "trace-pipeline-run") {
      if (!linkedRuns(state, pipeline).some(({ task }) => task.id === id)) return true;
      reset();
      Object.assign(state, {
        traceSelected: id, traceTab: "waterfall", traceSpan: "", traceSpanQuery: "",
        traceOnlyAnomaly: false, traceCollapsed: {}, traceQuery: "", traceStatus: "all",
      });
      render();
    } else {
      if (action === "trace-select" || action === "wb-open-trace") reset();
      return false;
    }
    return true;
  }

  return { sync, reset, open, change, click };
}
