import { sourceError } from "../../shared/observe.js";

async function settle(loader) {
  try {
    return { state: "ready", value: await loader() };
  } catch (error) {
    const observed = sourceError(error);
    return { state: observed.unconfigured ? "unconfigured" : "error", error: error.message, status: error.status };
  }
}

export async function loadEngine(api) {
  const [trust, budget, breakers, repair] = await Promise.all([
    settle(() => api.hub("phase3Get", "/trust-ladder")),
    settle(() => api.hub("phase3Get", "/budget/policy")),
    settle(() => api.hub("phase3Get", "/engine/breakers")),
    settle(() => api.hub("phase3Get", "/repair-policy")),
  ]);
  return { trust, budget, breakers, repair, simulation: null };
}

export function toggleRule(api, id, body) {
  return api.mutateExisting("ruleUpdate", { id, body });
}

export function simulateRule(api, body) {
  return api.hub("phase3Send", "/engine/simulate", "POST", body);
}

export function saveTrust(api, body) {
  return api.hub("phase3Send", "/trust-ladder", "PUT", body);
}

export function saveBudget(api, body) {
  return api.hub("phase3Send", "/budget/policy", "PUT", body);
}
