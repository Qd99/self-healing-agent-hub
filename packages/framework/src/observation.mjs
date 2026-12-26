export const observationStages = new Set([
  "worker",
  "worker-resource",
  "base-check",
  "checkout",
  "baseline-checks",
  "model",
  "model-usage",
  "apply",
  "candidate-checks",
  "proposal",
  "prepare",
  "publish",
  "cleanup",
  "receipt",
]);
export const observationStates = new Set([
  "start",
  "returned",
  "error",
  "observed",
]);
export const maxTraceSteps = 128;
export const validModel = (model) =>
  typeof model === "string" &&
  model.length <= 120 &&
  /^[A-Za-z0-9][A-Za-z0-9_.:-]*(?:\/[A-Za-z0-9][A-Za-z0-9_.:-]*)*$/.test(
    model,
  ) &&
  !/(?:\bsk-|gh[pousr]_|github_pat_|(?:authorization|bearer|token|secret|password|api[_-]?key):)/i.test(
    model,
  );
