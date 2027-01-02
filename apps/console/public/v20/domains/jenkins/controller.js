import { sourceError } from "../../shared/observe.js";

async function settle(loader) {
  try {
    return { state: "ready", value: await loader() };
  } catch (error) {
    const observed = sourceError(error);
    return { state: observed.unconfigured ? "unconfigured" : "error", error: error.message, status: error.status };
  }
}

export async function loadJenkins(api, snapshot) {
  if (!snapshot?.integrations?.jenkins?.configured)
    return { builds: { state: "unconfigured" }, detail: { state: "idle" } };
  const builds = await settle(() => api.readExisting("jenkinsBuildsRead", { query: {} }));
  return { builds, detail: { state: "idle" } };
}

export async function loadJenkinsDetail(api, query) {
  return settle(() => api.readExisting("jenkinsBuildDetailRead", { query }));
}

export function importJenkins(api, body) {
  return api.mutateExisting("jenkinsImport", { body });
}
