const results = {
  SUCCESS: "成功",
  FAILURE: "失败",
  ABORTED: "已终止",
  UNSTABLE: "不稳定",
  NOT_BUILT: "未构建",
};

export function classifyJenkinsJob(jobName) {
  const name = String(jobName || "").toLowerCase();
  if (
    name === "smallphone-promote-prod" ||
    name === "healing-hub-release" ||
    /(^|[/_-])(prod|release|promote)([/_-]|$)/.test(name)
  )
    return { key: "prod", label: "生产高风险", tone: "prod" };
  if (
    name === "smallphone-deploy-sit" ||
    /(^|[/_-])(sit|dev|staging)([/_-]|$)/.test(name)
  )
    return { key: "deploy", label: "非生产部署", tone: "deploy" };
  return { key: "verify", label: "验证/测试", tone: "verify" };
}

export function formatShanghaiTime(timestampMs) {
  if (!Number.isSafeInteger(timestampMs)) return "未提供";
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(new Date(timestampMs));
}

export function formatBuildDuration(durationMs) {
  if (!Number.isSafeInteger(durationMs) || durationMs < 0) return "未提供";
  if (durationMs < 1000) return `${durationMs} ms`;
  const seconds = Math.round(durationMs / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes} 分 ${seconds % 60} 秒`;
}

export function buildStatusKey(row) {
  if (row?.building) return "running";
  if (row?.result === "SUCCESS") return "success";
  if (row?.result === "FAILURE") return "failed";
  return "other";
}

export function buildStatusLabel(row) {
  if (row?.building) return "运行中";
  return results[row?.result] ?? row?.result ?? "未提供结果";
}

function matchesQuery(row, query) {
  if (!query) return true;
  const hay = [
    row.jobName,
    row.number,
    row.result,
    row.branch,
    row.trigger,
    row.commitSha,
  ]
    .filter((value) => value != null && value !== "")
    .join(" ")
    .toLowerCase();
  return hay.includes(query);
}

function matchesStatus(row, status) {
  if (!status || status === "all") return true;
  return buildStatusKey(row) === status;
}

export function collectBuilds(resources = {}) {
  const selected = resources.selectedJob || "all";
  const feeds = resources.feeds || {};
  const rows = [];
  const jobs = selected === "all" ? Object.keys(feeds) : [selected];
  for (const jobName of jobs) {
    const feed = feeds[jobName];
    for (const item of feed?.value?.items ?? []) {
      rows.push({
        ...item,
        jobName: item.jobName || feed?.value?.jobName || jobName,
        sourceFingerprint: feed?.value?.sourceFingerprint,
        projectId: feed?.value?.projectId,
      });
    }
  }
  return rows.sort((a, b) => (b.timestampMs || 0) - (a.timestampMs || 0) || b.number - a.number);
}

export function jenkinsPageModel(snapshot, resources = {}, ui = {}) {
  const source = snapshot?.integrations?.jenkins;
  const jobs = resources.jobs?.value?.items ?? [];
  const selectedJob = ui.jobName || resources.selectedJob || "all";
  const query = String(ui.query || "").trim().toLowerCase();
  const status = ui.status || "all";
  const builds = collectBuilds({ ...resources, selectedJob }).filter(
    (row) => matchesStatus(row, status) && matchesQuery(row, query),
  );
  const scoped = collectBuilds({ ...resources, selectedJob });
  const latest = scoped[0] || null;
  const failed = scoped.filter((row) => row.result === "FAILURE" && !row.building);
  const groups = new Map();
  for (const row of failed) {
    const list = groups.get(row.jobName) || [];
    list.push(row);
    groups.set(row.jobName, list);
  }
  return {
    configured: source?.configured === true,
    source,
    jobs,
    selectedJob,
    builds,
    scoped,
    latest,
    running: scoped.filter((row) => row.building).length,
    failed,
    groups: [...groups.entries()].map(([jobName, items]) => ({
      jobName,
      risk: classifyJenkinsJob(jobName),
      items,
    })),
    kpis: {
      pipelines:
        selectedJob === "all"
          ? jobs.length || Object.keys(resources.feeds || {}).length
          : jobs.length || resources.feeds?.[selectedJob]
            ? 1
            : 0,
      latest: latest ? `#${latest.number}` : "无",
      running: scoped.filter((row) => row.building).length,
      failed: failed.length,
    },
    imported: (snapshot?.tasks ?? []).filter((item) => item.task?.payload?.context?.source?.kind === "jenkins"),
    state: resources.jobs?.state || resources.builds?.state || (source?.configured ? "ready" : "unconfigured"),
  };
}

export function stageWaterfall(stages = []) {
  const total = stages.reduce((sum, stage) => sum + (Number(stage.durationMs) || 0), 0);
  let offset = 0;
  return stages.map((stage) => {
    const duration = Number(stage.durationMs) || 0;
    const width = total ? Math.max(2, Math.round((duration / total) * 100)) : 0;
    const left = total ? Math.round((offset / total) * 100) : 0;
    offset += duration;
    return { ...stage, width, left, ratio: total ? duration / total : 0 };
  });
}
