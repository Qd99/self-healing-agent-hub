/** Honest three-state observability. Never invent prototype numbers. */
export function observeState({ configured, error, count = 0 } = {}) {
  if (error) return { kind: "error", label: "请求失败（报错+重试）" };
  if (!configured) return { kind: "unconfigured", label: "未接入数据源（含配置入口）" };
  if (!count) return { kind: "empty", label: "已接入但当前窗口 0 数据（零基线）" };
  return { kind: "ready", label: "已接入" };
}

export function sourceError(error) {
  const status = error?.status;
  if (
    status === 422 ||
    status === 403 ||
    error?.code === "WORKBENCH_UNCONFIGURED" ||
    error?.code === "ADVANCED_DISABLED"
  )
    return { configured: false, error: null, unconfigured: true };
  return { configured: true, error: error?.message || "读取失败", unconfigured: false };
}
