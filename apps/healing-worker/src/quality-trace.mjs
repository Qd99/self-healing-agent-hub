import {
  observationStages as stages,
  observationStates as states,
  validModel,
  maxTraceSteps,
} from "../../../packages/framework/src/observation.mjs";
const tokenCount = (n) => Number.isSafeInteger(n) && n >= 0 && n <= 1e9;

function configuredModel(config) {
  const name = config.model?.model;
  if (
    !validModel(name) ||
    [config.model, config.github, config.hub].some(
      (section) => section?.token && name.includes(section.token),
    )
  )
    return null;
  return name;
}

function append(trace, stage, state) {
  if (trace.steps.length >= maxTraceSteps) {
    trace.truncated = true;
    return;
  }
  trace.steps.push({ stage, state });
}

function emptyTrace() {
  return { version: 1, model: null, steps: [], usage: null, truncated: false };
}

export function createQualityTrace(claim, config) {
  if (claim.context?.qualityTraceVersion !== 1) return;
  const model = configuredModel(config);
  const trace = emptyTrace();
  let calls = 0,
    samples = 0,
    input = 0,
    output = 0,
    incomplete = false;
  return {
    observe(stage, state, extra) {
      if (!stages.has(stage) || !states.has(state)) {
        trace.truncated = true;
        return;
      }
      append(trace, stage, state);
      if (stage === "model" || stage === "model-usage") trace.model = model;
      if (stage === "model" && state === "start") calls++;
      if (stage !== "model-usage" || state !== "observed") return;
      const usage = extra?.usage;
      samples++;
      // A later duplicate cannot compensate for a previous call's missing usage.
      if (
        (calls && calls !== samples) ||
        !tokenCount(usage?.input) ||
        !tokenCount(usage?.output)
      ) {
        incomplete = true;
        return;
      }
      input += usage.input;
      output += usage.output;
    },
    snapshot() {
      const complete =
        !incomplete &&
        samples > 0 &&
        (!calls || samples === calls) &&
        tokenCount(input) &&
        tokenCount(output);
      return {
        ...trace,
        steps: trace.steps.slice(),
        usage: complete ? { input, output } : null,
      };
    },
  };
}

export function interruptedTrace(claim, saved, stage) {
  if (claim.context?.qualityTraceVersion !== 1) return;
  const trace = saved ? structuredClone(saved) : emptyTrace();
  if (!saved || stage === "worker") trace.truncated = true;
  const last = trace.steps.at(-1);
  if (last?.stage !== stage || last.state !== "error")
    append(trace, stage, "error");
  return trace;
}
