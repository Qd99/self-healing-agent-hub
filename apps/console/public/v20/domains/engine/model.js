export const SIM_FALLBACK = "未命中任何规则（fallback 默认策略）";
export const CONFIG_CONFLICT = "配置已被其他会话更新，请刷新后重试。不会静默覆盖。";

export function enginePageModel(snapshot, resources = {}) {
  const rules = snapshot?.rules ?? [];
  return {
    rules,
    enabled: rules.filter((rule) => rule.enabled === true).length,
    revision: snapshot?.configRevisions?.rules ?? 0,
    trust: resources.trust?.value ?? null,
    budget: resources.budget?.value ?? null,
    breakers: resources.breakers?.value ?? null,
    repair: resources.repair?.value ?? null,
    simulation: resources.simulation ?? null,
  };
}
