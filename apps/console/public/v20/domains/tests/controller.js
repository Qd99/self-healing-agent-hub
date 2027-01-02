async function settle(promise) {
  try {
    return { state: "ready", value: await promise };
  } catch (error) {
    return {
      state: error?.status === 422 || error?.code === "WORKBENCH_UNCONFIGURED" ? "unconfigured" : "error",
      error: error?.message || "读取失败",
    };
  }
}

export async function loadTests(api, snapshot, route = {}) {
  const hub = (...args) => api.hub(...args);
  const readExisting = (...args) => api.readExisting(...args);
  const evals = await settle(hub("phase3Get", "/evals"));
  const reports = snapshot?.capabilities?.recordsRead === false
    ? { state: "unconfigured", error: "当前身份不能读取测试记录。" }
    : await settle(readExisting("recordsRead", { query: { kind: "test-run", page: 1 } }));
  let governance = { state: "unconfigured" };
  if (route.record === "unattended" && snapshot?.capabilities?.testingGovernanceRead === true) {
    const query = { page: route.governancePage || 1, pageSize: 20 };
    if (route.batchId) {
      query.batchId = route.batchId;
      query.revision = route.revision;
    }
    governance = await settle(readExisting("testingGovernanceRead", { query }));
  }
  const retention = { state: "unconfigured", error: "保留策略沿用既有 /advanced/test-retention；未配置时保持空态。" };
  return { evals: evals.state === "ready" ? evals.value : evals, reports, governance, retention };
}

export async function triggerEval(api, body) {
  return api.hub("phase3Send", "/evals/runs", "POST", body);
}
