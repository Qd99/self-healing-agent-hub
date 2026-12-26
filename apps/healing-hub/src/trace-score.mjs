import {
  observationStages,
  observationStates,
  validModel,
  maxTraceSteps,
} from "../../../packages/framework/src/observation.mjs";
const record = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const exact = (value, fields) =>
  record(value) &&
  Object.keys(value).length === fields.length &&
  fields.every((key) => Object.hasOwn(value, key));
const inRange = (value, min, max) =>
  Number.isSafeInteger(value) && value >= min && value <= max;
function readConfig(raw) {
  if (typeof raw !== "string") return {};
  try {
    const value = JSON.parse(raw);
    return record(value) ? value : {};
  } catch {
    return {};
  }
}

export function qualityPolicy(raw) {
  const config = readConfig(raw);
  const setting = (key, fallback, min, max) =>
    inRange(config[key], min, max) ? config[key] : fallback;
  const prices = {};
  if (record(config.prices)) {
    for (const [model, rate] of Object.entries(config.prices)) {
      if (
        validModel(model) &&
        exact(rate, ["inputMicrosPerMillion", "outputMicrosPerMillion"]) &&
        inRange(rate.inputMicrosPerMillion, 0, 1e9) &&
        inRange(rate.outputMicrosPerMillion, 0, 1e9)
      ) {
        prices[model] = rate;
      }
    }
  }
  const day = 86_400_000;
  return {
    windowMs: setting("windowMs", 900_000, 1000, 30 * day),
    minRuns: setting("minRuns", 5, 1, 100_000),
    minScore: setting("minScore", 80, 1, 100),
    failureCount: setting("failureCount", 3, 1, 100_000),
    cooldownMs: setting("cooldownMs", 3_600_000, 0, 30 * day),
    maxRetries: setting("maxRetries", 2, 0, 100_000),
    maxSteps: setting("maxSteps", 64, 1, maxTraceSteps),
    maxCostMicros: setting("maxCostMicros", 1_000_000, 0, 2e12),
    prices,
  };
}

function validTrace(trace) {
  if (!exact(trace, ["version", "model", "steps", "usage", "truncated"]))
    return false;
  const { version, model, steps, usage, truncated } = trace;
  if (
    version !== 1 ||
    (model !== null && !validModel(model)) ||
    typeof truncated !== "boolean" ||
    !Array.isArray(steps) ||
    steps.length > maxTraceSteps
  )
    return false;
  for (const step of steps) {
    if (
      !exact(step, ["stage", "state"]) ||
      !observationStages.has(step.stage) ||
      !observationStates.has(step.state)
    )
      return false;
  }
  return (
    usage === null ||
    (exact(usage, ["input", "output"]) &&
      inRange(usage.input, 0, 1e9) &&
      inRange(usage.output, 0, 1e9))
  );
}

function traceCost(prices, { model, steps, usage, truncated }) {
  if (model === null) {
    const called = steps.some(
      ({ stage }) => stage === "model" || stage === "model-usage",
    );
    return called || usage || truncated ? null : 0;
  }
  if (!usage || !Object.hasOwn(prices, model)) return null;
  const rate = prices[model];
  const total =
    BigInt(usage.input) * BigInt(rate.inputMicrosPerMillion) +
    BigInt(usage.output) * BigInt(rate.outputMicrosPerMillion);
  return Number((total + 999999n) / 1000000n);
}

export function scoreTrace(policy, { qualityTrace, retryCount, result }) {
  if (!validTrace(qualityTrace)) {
    return {
      score: null,
      reasons: ["invalid_trace"],
      model: null,
      steps: [],
      usage: null,
      costMicros: null,
      truncated: false,
    };
  }
  const { model, steps, usage, truncated } = qualityTrace;
  const costMicros = traceCost(policy.prices, qualityTrace);
  const reasons = [];
  let score = 100;
  function deduct(reason, points) {
    reasons.push(reason);
    score = Math.max(0, score - points);
  }
  if (result === "failed") deduct("failed", 100);
  if (retryCount > policy.maxRetries) deduct("retry_limit", 30);
  if (steps.length > policy.maxSteps) deduct("step_limit", 30);
  if (costMicros !== null && costMicros > policy.maxCostMicros)
    deduct("cost_limit", 30);

  let calls = 0;
  let errors = 0;
  for (const { stage, state } of steps) {
    if (["worker", "worker-resource", "model-usage"].includes(stage)) continue;
    if (state === "error" || state === "returned") calls++;
    if (state === "error") errors++;
  }
  if (errors) deduct("tool_error_rate", Math.ceil((60 * errors) / calls));

  // Partial evidence can establish degradation, but never establish recovery.
  if (!calls && score >= policy.minScore) {
    reasons.push("missing_steps");
    score = null;
  }
  if (truncated) reasons.push("truncated");
  if (costMicros === null && !truncated) reasons.push("unknown_cost");
  if (result === "cancelled" || result === "skipped") {
    reasons.push(result);
    score = null;
  } else if ((truncated || costMicros === null) && score >= policy.minScore) {
    score = null;
  }
  return {
    score,
    reasons,
    model,
    steps: steps.map(({ stage, state }) => ({ stage, state })),
    usage: usage && { input: usage.input, output: usage.output },
    costMicros,
    truncated,
  };
}
