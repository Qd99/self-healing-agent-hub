export const TESTS_TABS = Object.freeze([
  ["runs", "运行列表"],
  ["cases", "失败用例"],
  ["coverage", "覆盖率 / Flaky"],
  ["eval", "AI 评测集"],
  ["governance", "无人值守"],
]);

export function testsTab(value) {
  return TESTS_TABS.some(([id]) => id === value) ? value : "runs";
}

export function evalEmpty(resources) {
  const runs = resources?.evals?.runs;
  return !Array.isArray(runs) || runs.length === 0;
}
