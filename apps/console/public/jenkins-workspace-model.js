/** Pure projections for Jenkins builds. Task status is a separate data source. */
export const jenkinsTabs = Object.freeze({ overview: "总览", history: "构建历史", queue: "队列", nodes: "节点与执行器" });
export const jenkinsParts = Object.freeze({ logs: "日志", report: "测试报告", artifacts: "产物", parameters: "参数" });
export const buildStates = Object.freeze({
  running: ["运行中", "info", "Activity"],
  SUCCESS: ["成功", "success", "CircleCheck"],
  FAILURE: ["失败", "error", "X"],
  UNSTABLE: ["不稳定", "warning", "CircleAlert"],
  ABORTED: ["已取消", "warning", "Clock3"],
  NOT_BUILT: ["未构建", "neutral", "Minus"],
  unknown: ["未知", "neutral", "Circle"],
});
const stageStates = Object.freeze({
  SUCCESS: buildStates.SUCCESS,
  FAILED: buildStates.FAILURE,
  FAILURE: buildStates.FAILURE,
  IN_PROGRESS: buildStates.running,
  UNSTABLE: buildStates.UNSTABLE,
  ABORTED: buildStates.ABORTED,
  NOT_EXECUTED: ["未执行", "neutral", "Minus"],
  PAUSED_PENDING_INPUT: ["等待确认", "warning", "Clock3"],
});
const known = (table, key) => Object.hasOwn(table, key);
function status(key, [label, tone, icon]) {
  return { key, label, tone, icon };
}
export function buildStatus(build) {
  const observed = build?.building === true ? "running" : build?.result;
  const key = known(buildStates, observed) ? observed : "unknown";
  return status(key, buildStates[key]);
}
export function stageStatus(stage) {
  const key = stage?.status ?? "unknown";
  return status(key, known(stageStates, key) ? stageStates[key] : buildStates.unknown);
}
export const measuredDuration = (value) => Number.isSafeInteger(value) && value >= 0;
export const sameBuild = (build, selection) => Boolean(build && selection &&
  build.number === selection.buildNumber && build.timestampMs === selection.timestampMs);
export function visibleBuilds(items, filters = {}) {
  const query = String(filters.query ?? "").trim().replace(/^#/, "");
  return (items ?? []).filter((item) =>
    (!query || String(item.number).includes(query)) &&
    (!filters.status || filters.status === "all" || filters.status === buildStatus(item).key),
  );
}
export function chooseBuild(items, selection) {
  const previous = items.find((item) => sameBuild(item, selection));
  const build = previous ?? items[0];
  if (!build) return null;
  const stages = build.stages ?? [];
  const selected = (previous && stages.find((stage) => stage.id === selection.stageId)) ??
    stages.find((stage) => stage.status === "IN_PROGRESS") ??
    stages.find((stage) => stageStatus(stage).tone === "error") ?? stages[0];
  return { buildNumber: build.number, timestampMs: build.timestampMs, stageId: selected?.id ?? null };
}
function ambiguousNames(items) {
  const ambiguous = new Set();
  for (const { stages = [] } of items) {
    const names = new Set();
    for (const { name } of stages) {
      if (names.has(name)) ambiguous.add(name);
      names.add(name);
    }
  }
  return ambiguous;
}
export function jenkinsMatrix(items) {
  const ambiguous = ambiguousNames(items), headings = new Map();
  const rowMaps = items.map((build) => new Map((build.stages ?? []).map((stage, index) => {
    const unique = !ambiguous.has(stage.name);
    const key = JSON.stringify(unique ? [stage.name] : [stage.name, build.number, stage.id]);
    if (!headings.has(key)) {
      const label = unique ? stage.name : `${stage.name} · #${build.number} / ${index + 1}`;
      headings.set(key, { key, label });
    }
    return [key, stage];
  })));
  const columns = [...headings.values()];
  return { columns, rows: items.map((build, i) => ({ build, cells: columns.map(({ key }) => rowMaps[i].get(key) ?? null) })) };
}
export function jenkinsAverages(items) {
  const ambiguous = ambiguousNames(items), samples = new Map();
  for (const build of items) {
    if (build.building || build.result !== "SUCCESS" || (build.stagesState && build.stagesState !== "ready")) continue;
    for (const { name, status, durationMs } of build.stages ?? []) {
      if (status !== "SUCCESS" || ambiguous.has(name) || !measuredDuration(durationMs)) continue;
      const entry = samples.get(name) ?? { sum: 0, count: 0 };
      entry.sum += durationMs;
      entry.count += 1;
      samples.set(name, entry);
    }
  }
  return [...samples].map(([name, { sum, count }]) => ({ name, durationMs: Math.round(sum / count), samples: count }));
}

export function isConfiguredJob(job, source) {
  return Boolean(source?.jobName && source.sourceFingerprint &&
    job?.jobName === source.jobName && job.sourceFingerprint === source.sourceFingerprint);
}

export function canImportJenkinsBuild(state) {
  const source = state.snapshot?.integrations?.jenkins;
  const work = state.jenkinsWorkspace;
  return Boolean(state.mode === "live" && source?.configured && state.snapshot.capabilities?.importCi &&
    !state.authRequired && !state.authPending && !state.pendingAction &&
    isConfiguredJob(work?.job, source) && work.builds?.state !== "source-changed");
}

export function jobOptions(work, source) {
  const items = work.jobs?.items ?? [];
  const jobs = source?.jobName && source.sourceFingerprint
    ? [source, ...items.filter((job) => job.jobName !== source.jobName)] : items;
  const needle = work.jobQuery?.trim().toLowerCase();
  return needle ? jobs.filter(({ jobName }) => jobName.toLowerCase().includes(needle)) : jobs;
}
