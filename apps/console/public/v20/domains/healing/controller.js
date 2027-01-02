import { sourceError } from "../../shared/observe.js";

async function settle(loader) {
  try {
    return { state: "ready", value: await loader() };
  } catch (error) {
    const observed = sourceError(error);
    return { state: observed.unconfigured ? "unconfigured" : "error", error: error.message, status: error.status };
  }
}

export async function loadHealing(api, snapshot) {
  const namespace = snapshot?.monitoring?.namespaces?.[0];
  const [alerts, findings] = await Promise.all([
    settle(() => api.hub("phase3Get", "/alerts/instances")),
    namespace
      ? settle(() => api.hub("readMonitoringFindings", { namespace, page: 1 }))
      : Promise.resolve({ state: "unconfigured", error: "监控命名空间未配置。" }),
  ]);
  return { alerts, findings };
}

export function ackAlert(api, id) {
  return api.hub("phase3Send", `/alerts/instances/${encodeURIComponent(id)}/ack`, "POST", {});
}
export function resolveAlert(api, id) {
  return api.hub("phase3Send", `/alerts/instances/${encodeURIComponent(id)}/resolve`, "POST", {});
}
export function escalateAlert(api, id) {
  return api.hub("phase3Send", `/alerts/instances/${encodeURIComponent(id)}/escalate`, "POST", {});
}
export function silenceAlert(api, body) {
  return api.hub("phase3Send", "/alerts/silences", "POST", body);
}
export function repairFinding(api, id, body) {
  return api.hub("repairMonitoringFinding", id, body);
}
