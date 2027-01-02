/** Full-object merge for model config writes. Incomplete reads never overwrite. */
export const INCOMPLETE_READ =
  "未完整读取当前模型配置，拒绝覆盖保存。请刷新后重试。";
export const STALE_FORM = "配置表单已过期，请刷新后重试。";

export function isCompleteConfig(config) {
  return Boolean(
    config &&
      typeof config === "object" &&
      typeof config.provider === "string" &&
      config.provider &&
      typeof config.model === "string" &&
      config.model &&
      config.params &&
      typeof config.params === "object" &&
      !Array.isArray(config.params),
  );
}

export function mergeModelConfig(existing, patch = {}, { loadedAt } = {}) {
  if (!isCompleteConfig(existing)) {
    const error = new Error(INCOMPLETE_READ);
    error.code = "INCOMPLETE_READ";
    throw error;
  }
  if (loadedAt && existing.updatedAt && loadedAt !== existing.updatedAt) {
    const error = new Error(STALE_FORM);
    error.code = "STALE_FORM";
    throw error;
  }
  const params = {
    temperature: existing.params.temperature ?? null,
    contextLimit: existing.params.contextLimit ?? null,
    toolPermissions: [...(existing.params.toolPermissions ?? [])],
  };
  return {
    provider: patch.provider ?? existing.provider,
    model: patch.model ?? existing.model,
    params,
    budgetPerRun:
      patch.budgetPerRun !== undefined ? patch.budgetPerRun : existing.budgetPerRun ?? null,
    budgetDaily:
      patch.budgetDaily !== undefined ? patch.budgetDaily : existing.budgetDaily ?? null,
    freeTier: existing.freeTier === true,
  };
}

export function usageLabel(usage) {
  const cost = Number(usage?.costTotal);
  const runs = Number(usage?.runCount);
  if (!Number.isFinite(cost) || cost === 0 || !runs)
    return "$0.00 / 未产生调用";
  return `$${cost.toFixed(2)} / ${runs} 次调用`;
}

export function writeAllowed(snapshot) {
  if (!snapshot || snapshot.storage?.status !== "ready") return false;
  if (snapshot.capabilities?.writable === false) return false;
  return true;
}
