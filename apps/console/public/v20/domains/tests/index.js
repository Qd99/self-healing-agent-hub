// This only controls discovery. The native page and the server independently
// enforce their existing read gates; showing the link never performs a read.
export const governanceAvailable = (snapshot) =>
  snapshot?.capabilities?.testingGovernanceRead === true;

const nonblank = (s) => typeof s === "string" && s.trim().length > 0;
export function renderGovernanceEntry(state, currentWorkbench) {
  const s = state.snapshot;
  if (!currentWorkbench || state.view !== "tests" || state.mode !== "live" || s?.mode !== "live" ||
      state.loading || state.refreshing || state.error || state.authRequired || state.authPending ||
      s.auth?.required !== true || !nonblank(s.auth?.actor) ||
      !nonblank(s.project?.id) || !nonblank(s.project?.repo) || !governanceAvailable(s)) return "";
  return '<a href="./v20/#tests?record=unattended">无人值守测试（只读）</a>';
}
export { testsTab, evalEmpty } from "./model.js";
export { loadTests, triggerEval } from "./controller.js";
export { renderTestsPage } from "./views.js";
