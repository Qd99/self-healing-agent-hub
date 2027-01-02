import { sourceError } from "../../shared/observe.js";

async function settle(loader) {
  try {
    return { state: "ready", value: await loader() };
  } catch (error) {
    const observed = sourceError(error);
    return {
      state: observed.unconfigured ? "unconfigured" : "error",
      error: error.message || "读取失败",
      status: error.status,
    };
  }
}

export async function loadRequirements(api) {
  const [inbox, plans, issues, zentao] = await Promise.all([
    settle(() => api.hub("readWorkbench", "requirement-inbox", { page: 1 })),
    settle(() => api.superagent("superagentPlans")),
    settle(() => api.readExisting("githubIssues", { query: { page: 1, state: "open" } })),
    settle(() => api.hub("readWorkbench", "zentao", { page: 1 })),
  ]);
  return { inbox, plans, issues, zentao, draft: { state: "idle" } };
}

export async function loadIssueDraft(api, number) {
  return settle(() => api.readExisting("issueDraftRead", { query: { number } }));
}

export async function saveIssueDraft(api, body) {
  return api.mutateExisting("issueDraftSave", { body });
}
