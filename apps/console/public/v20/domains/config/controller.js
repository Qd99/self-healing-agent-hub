import { mergeModelConfig, isCompleteConfig } from "./model.js";

export async function readFullConfig(api, agentId) {
  const payload = await api.superagent("superagentModelConfig", agentId);
  return payload.config ?? null;
}

export async function saveMergedConfig(api, agentId, existing, patch, loadedAt) {
  const body = mergeModelConfig(existing, patch, { loadedAt });
  return api.superagent("superagentPutModelConfig", agentId, body);
}

export function assertCompleteRead(config) {
  return isCompleteConfig(config);
}
