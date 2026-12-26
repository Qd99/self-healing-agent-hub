import assert from "node:assert/strict";
import { test } from "node:test";
import {
  qualityPolicy,
  scoreTrace,
} from "../apps/healing-hub/src/trace-score.mjs";

const price = { inputMicrosPerMillion: 1, outputMicrosPerMillion: 2 };
const policy = (options) => qualityPolicy(JSON.stringify(options));
const step = (state, stage = "checkout") => ({ stage, state });
const trace = {
  version: 1,
  model: null,
  steps: [step("start"), step("returned")],
  usage: null,
  truncated: false,
};
const billed = {
  ...trace,
  model: "test-v1",
  steps: [step("returned", "model")],
  usage: { input: 500001, output: 250000 },
};
function score(
  qualityTrace,
  options = {},
  retryCount = 0,
  result = "succeeded",
) {
  return scoreTrace(policy(options), { qualityTrace, retryCount, result });
}

test("policy accepts raw JSON, keeps inclusive limits and defaults invalid fields independently", () => {
  const defaults = qualityPolicy(undefined);
  const limits = {
    windowMs: 1000,
    minRuns: 1,
    minScore: 100,
    failureCount: 1,
    cooldownMs: 0,
    maxRetries: 0,
    maxSteps: 1,
    maxCostMicros: 0,
    prices: { "test-v1": price },
  };
  assert.deepEqual(policy(limits), limits);
  for (const raw of ["", "{", "null", "[]", "true", "42", limits]) {
    assert.deepEqual(qualityPolicy(raw), defaults);
  }
  assert.deepEqual(
    policy({
      windowMs: 999,
      minRuns: 0,
      minScore: 101,
      failureCount: 0,
      cooldownMs: -1,
      maxRetries: "3",
      maxSteps: 129,
      maxCostMicros: Number.MAX_SAFE_INTEGER + 1,
      prices: [],
      extra: true,
    }),
    defaults,
  );
  assert.deepEqual(policy({ minRuns: 1.5, minScore: 92 }), {
    ...defaults,
    minScore: 92,
  });
  assert.deepEqual(defaults.prices, {});
});

test("bad or missing evidence discards all worker fields, even for failed results", () => {
  const unknown = {
    score: null,
    reasons: ["invalid_trace"],
    model: null,
    steps: [],
    usage: null,
    costMicros: null,
    truncated: false,
  };
  for (const bad of [
    null,
    undefined,
    [],
    "text",
    ...Object.keys(billed).map((key) => {
      const partial = { ...billed };
      delete partial[key];
      return partial;
    }),
    ...[
      { version: "1" },
      { version: 2 },
      { taskId: "forged" },
      { truncated: 1 },
      { model: "" },
      { model: "line\nbreak" },
      { model: "sk-abcdefghijklmnopqrst" },
      { model: "ghp_abcdefghijklmnopqrst" },
      { model: "a".repeat(161) },
      { steps: {} },
      { steps: Array(129).fill(step("returned")) },
      { steps: [null] },
      { steps: [step("start", "shell")] },
      { steps: [step("done")] },
      { steps: [{ ...step("error"), raw: "private" }] },
      { usage: { input: 1 } },
      { usage: { ...billed.usage, log: "private" } },
      ...[-1, 0.5, 1e9 + 1, "10", null].map((input) => ({
        usage: { input, output: 1 },
      })),
    ].map((fields) => ({ ...billed, truncated: true, ...fields })),
  ]) {
    assert.deepEqual(score(bad, {}, 10, "failed"), unknown);
  }
});

test("successful and proposed runs without model calls can recover, skipped and cancelled cannot", () => {
  for (const result of ["proposed", "succeeded"]) {
    assert.deepEqual(score(trace, {}, 0, result), {
      score: 100,
      reasons: [],
      model: null,
      steps: trace.steps,
      usage: null,
      costMicros: 0,
      truncated: false,
    });
  }
  for (const result of ["skipped", "cancelled"]) {
    assert.equal(score(trace, {}, 0, result).score, null);
  }
});

test("an empty trace or only a worker heartbeat cannot establish healthy tool behavior", () => {
  for (const steps of [
    [],
    [step("start")],
    [step("observed", "worker-resource")],
  ]) {
    assert.equal(score({ ...trace, steps }).score, null);
  }
});

test("retry and step limits are inclusive and truncation cannot signal recovery", () => {
  const options = { maxRetries: 1, maxSteps: 2 };
  assert.equal(score(trace, options, 1).score, 100);
  const retry = score(trace, options, 2);
  assert.deepEqual(retry.reasons, ["retry_limit"]);
  assert.ok(retry.score < policy(options).minScore);
  const long = score(
    { ...trace, steps: Array(128).fill(step("returned")) },
    options,
  );
  assert.deepEqual(long.reasons, ["step_limit"]);
  assert.ok(
    Number.isInteger(long.score) && long.score < policy(options).minScore,
  );
  const partial = score({ ...trace, truncated: true });
  assert.equal(partial.truncated, true);
  assert.deepEqual(partial.reasons, ["truncated"]);
  assert.equal(partial.score, null);
});

test("tool error rate uses terminal calls only and accumulates penalties down to zero", () => {
  const error = step("error");
  const single = score({ ...trace, steps: [error] });
  const half = score({ ...trace, steps: [error, step("returned")] });
  assert.ok(
    Number.isInteger(single.score) &&
      single.score < half.score &&
      half.score < 100,
  );
  assert.deepEqual(half.reasons, ["tool_error_rate"]);
  const steps = [step("start"), step("observed", "worker-resource"), error];
  assert.equal(score({ ...trace, steps }).score, single.score);
  assert.equal(
    score({ ...trace, steps }, { maxSteps: 1, maxRetries: 0 }, 1).score,
    0,
  );
});

test("cost rounds up once on the combined amount and compares strictly above the budget", () => {
  const prices = { "test-v1": price };
  const run = score(billed, { prices, maxCostMicros: 2 });
  assert.equal(run.costMicros, 2);
  assert.equal(run.score, 100);
  assert.deepEqual(run.usage, billed.usage);
  assert.equal(run.model, billed.model);
  assert.notEqual(run.usage, billed.usage);
  assert.notEqual(run.steps[0], billed.steps[0]);
  const over = score(billed, { prices, maxCostMicros: 1 });
  assert.deepEqual(over.reasons, ["cost_limit"]);
  assert.ok(
    Number.isInteger(over.score) && over.score < qualityPolicy().minScore,
  );
  const large = { ...billed, usage: { input: 1e9, output: 1 } };
  assert.equal(
    score(large, {
      prices: {
        "test-v1": { inputMicrosPerMillion: 1e9, outputMicrosPerMillion: 1 },
      },
    }).costMicros,
    1e12 + 1,
  );
  assert.equal(
    score({ ...billed, usage: { input: 1, output: 1 } }, { prices }).costMicros,
    1,
  );
});

test("invalid rates never become free or invalidate unrelated model prices", () => {
  for (const invalid of [
    null,
    [],
    {},
    { inputMicrosPerMillion: 1 },
    { ...price, extra: true },
    ...[-1, 0.1, "1", null, 1e9 + 1].map((outputMicrosPerMillion) => ({
      ...price,
      outputMicrosPerMillion,
    })),
  ]) {
    const prices = { "test-v1": invalid, other: price, ["__proto__"]: price };
    assert.deepEqual(policy({ prices }).prices, { other: price });
    assert.equal(score(billed, { prices }).costMicros, null);
    assert.equal(score(billed, { prices }).score, null);
  }
  const free = { inputMicrosPerMillion: 0, outputMicrosPerMillion: 0 };
  assert.equal(score(billed, { prices: { "test-v1": free } }).costMicros, 0);
  assert.equal(score({ ...billed, model: "constructor" }).costMicros, null);
});

test("missing cost evidence cannot recover or hide an observed failure", () => {
  for (const incomplete of [
    billed,
    { ...billed, usage: null },
    { ...billed, model: null },
    { ...billed, model: null, usage: null },
    { ...trace, model: "test-v1" },
  ]) {
    const run = score(incomplete);
    assert.equal(run.costMicros, null);
    assert.equal(run.score, null);
    assert.ok(run.reasons.includes("unknown_cost"));
  }
  for (const valid of [
    trace,
    billed,
    { ...billed, truncated: true, usage: null },
  ]) {
    const failed = score(valid, { minScore: 1 }, 0, "failed");
    assert.equal(failed.score, 0);
    assert.ok(failed.reasons.includes("failed"));
  }
});

test("bounded provider/model identifiers round-trip and credential-like segments are rejected", () => {
  for (const model of [
    "provider/model-1.2:fast",
    "task-model",
    "m".repeat(120),
  ]) {
    const prices = { [model]: price };
    assert.equal(score({ ...billed, model }, { prices }).model, model);
    assert.equal(score({ ...billed, model }, { prices }).costMicros, 2);
    const missing = score({ ...billed, model, usage: null }, { prices });
    assert.equal(missing.score, null);
    assert.equal(missing.costMicros, null);
  }
  for (const model of [
    "m".repeat(121),
    "provider/sk-privatecredential",
    "token:private",
    "authorization:private",
    "bearer:private",
    "provider/ghp_privatecredential",
    "https://private/path",
  ]) {
    assert.deepEqual(policy({ prices: { [model]: price } }).prices, {});
    assert.deepEqual(score({ ...billed, model }), score(undefined));
  }
});

test("incomplete evidence preserves only proven low scores across thresholds", () => {
  const degraded = { ...billed, steps: [step("error")] };
  const run = score(degraded);
  assert.ok(
    Number.isInteger(run.score) && run.score < qualityPolicy().minScore,
  );
  assert.deepEqual(run.reasons, ["tool_error_rate", "unknown_cost"]);
  assert.equal(score(degraded, { minScore: run.score }).score, null);
  assert.equal(score(degraded, { minScore: run.score + 1 }).score, run.score);
});
