import { sourceError } from "../../shared/observe.js";

async function settle(loader) {
  try {
    return { state: "ready", value: await loader() };
  } catch (error) {
    if (error?.name === "AbortError") return { state: "aborted", error: "已取消过期请求。" };
    if (error?.status === 403)
      return { state: "forbidden", error: error.message, status: 403, code: error.code };
    const observed = sourceError(error);
    return {
      state: observed.unconfigured ? "unconfigured" : "error",
      error: error.message,
      status: error.status,
      code: error.code,
    };
  }
}

function queryForJob(job, source) {
  if (!job || job === "all") return {};
  return source ? { job, source } : { job };
}

export async function loadJenkins(api, snapshot, ui = {}, control = {}) {
  if (!snapshot?.integrations?.jenkins?.configured)
    return {
      jobs: { state: "unconfigured" },
      builds: { state: "unconfigured" },
      feeds: {},
      runtime: { state: "idle" },
      detail: { state: "idle" },
      selectedJob: "all",
    };
  const signal = control.signal;
  const jobs = await settle(() => api.readExisting("jenkinsJobsRead", { query: {}, signal }));
  if (jobs.state === "aborted") return { aborted: true };
  const items = jobs.value?.items ?? [];
  const selectedJob = ui.jobName && ui.jobName !== "all" ? ui.jobName : "all";
  const feeds = {};
  const targets =
    selectedJob === "all"
      ? items.length
        ? items
        : [{ jobName: snapshot.integrations.jenkins.jobName, sourceFingerprint: snapshot.integrations.jenkins.sourceFingerprint }]
      : [
          items.find((item) => item.jobName === selectedJob) || {
            jobName: selectedJob,
            sourceFingerprint: items.find((item) => item.jobName === selectedJob)?.sourceFingerprint,
          },
        ];
  const catalogReady = ["ready", "partial"].includes(jobs.state) && items.length > 0;
  if (!catalogReady && selectedJob === "all") {
    const fallback = await settle(() =>
      api.readExisting("jenkinsBuildsRead", { query: {}, signal }),
    );
    if (fallback.state === "aborted") return { aborted: true };
    const jobName = fallback.value?.jobName || snapshot.integrations.jenkins.jobName || "default";
    feeds[jobName] = fallback;
    const runtime = await settle(() =>
      api.readExisting("jenkinsRuntimeRead", { query: { view: "summary" }, signal }),
    );
    return {
      jobs,
      builds: fallback,
      feeds,
      runtime,
      detail: { state: "idle" },
      selectedJob: "all",
    };
  }
  const queue = targets.filter((item) => item?.jobName);
  const workers = Array.from({ length: Math.min(2, queue.length) }, async () => {
    while (queue.length) {
      const item = queue.shift();
      const feed = await settle(() =>
        api.readExisting("jenkinsBuildsRead", {
          query: queryForJob(item.jobName, item.sourceFingerprint),
          signal,
        }),
      );
      if (feed.status === 429) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        feeds[item.jobName] = await settle(() =>
          api.readExisting("jenkinsBuildsRead", {
            query: queryForJob(item.jobName, item.sourceFingerprint),
            signal,
          }),
        );
      } else feeds[item.jobName] = feed;
    }
  });
  await Promise.all(workers);
  if (signal?.aborted) return { aborted: true };
  const primary =
    selectedJob === "all"
      ? Object.values(feeds)[0] || { state: jobs.state === "ready" ? "ready" : jobs.state, value: { items: [] } }
      : feeds[selectedJob] || { state: "error", error: "未读取到所选作业。" };
  const runtimeJob = selectedJob === "all" ? targets[0] : targets[0];
  const runtime = runtimeJob?.jobName
    ? await settle(() =>
        api.readExisting("jenkinsRuntimeRead", {
          query: { view: "summary", ...queryForJob(runtimeJob.jobName, runtimeJob.sourceFingerprint) },
          signal,
        }),
      )
    : { state: "idle" };
  if (runtime.state === "aborted") return { aborted: true };
  return {
    jobs,
    builds: primary,
    feeds,
    runtime,
    detail: { state: "idle" },
    selectedJob,
  };
}

export async function loadJenkinsDetail(api, query, control = {}) {
  return settle(() => api.readExisting("jenkinsBuildDetailRead", { query, signal: control.signal }));
}

export async function loadJenkinsConsole(api, query) {
  return settle(() => {
    if (typeof api.hub === "function") return api.hub("jenkinsConsole", query);
    throw Object.assign(new Error("Jenkins 控制台日志接口未接入"), { status: 501 });
  });
}

export function importJenkins(api, body) {
  return api.mutateExisting("jenkinsImport", { body });
}

export function triggerJenkins(api, body) {
  if (typeof api.hub === "function") return api.hub("jenkinsTrigger", body);
  throw Object.assign(new Error("Jenkins 触发接口未接入"), { status: 501 });
}
