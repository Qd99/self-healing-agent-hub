import { sourceError } from "../../shared/observe.js";

async function settle(loader) {
  try {
    return { state: "ready", value: await loader() };
  } catch (error) {
    const observed = sourceError(error);
    return { state: observed.unconfigured ? "unconfigured" : "error", error: error.message, status: error.status };
  }
}

export async function loadMetrics(api) {
  const [metrics, ai, panels] = await Promise.all([
    settle(() => api.readExisting("metricsRead", { query: { metric: "cpu", range: "1h" } })),
    settle(() => api.hub("phase3Get", "/metrics/ai?window=24h")),
    settle(() => api.readExisting("grafanaPanelCatalogRead")),
  ]);
  return { metrics, ai, panels };
}

export function saveMonitoring(api, body) {
  return api.mutateExisting("monitoringUpdate", { body });
}

export function checkMonitoring(api) {
  return api.mutateExisting("monitoringCheck", { body: {} });
}
