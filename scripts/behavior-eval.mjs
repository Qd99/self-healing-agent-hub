import { randomInt, randomUUID } from "node:crypto";
import { constants, realpathSync } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { digest } from "../apps/healing-hub/src/advanced-model.mjs";
import {
  evalConfig,
  evaluationSession,
  parseEvalJson,
  publicModel,
} from "./advanced-research-eval.mjs";
import { scoreBehavior } from "./behavior-score.mjs";

function requireValid(ok) {
  if (!ok) throw new Error("Invalid evaluation configuration");
}
// Lowercase expands dotted I and maps capital sharp S to ß. Uppercase
// then unifies ß with SS and final sigma with ordinary sigma.
const canonical = (s) =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .toUpperCase()
    .normalize("NFKC")
    .trim()
    .replace(/\s+/gu, " ");

export async function runGate(profile, hidden, options) {
  return evaluateGate(prepareGate(profile, hidden, options));
}

function prepareGate(
  profile,
  hidden,
  {
    signal = new AbortController().signal,
    env = process.env,
    fetchImpl = fetch,
  } = {},
) {
  requireValid(
    Array.isArray(profile.cases) &&
      profile.cases.length &&
      Array.isArray(hidden) &&
      hidden.length >= 10 &&
      !Object.values(profile).includes(null),
  );
  const count = profile.cases.length;
  const config = evalConfig({
    ...profile,
    cases: [...profile.cases, ...hidden],
  });
  requireValid(config.trials === 1);
  requireValid(
    config.baseline.endpoint !== config.candidate.endpoint ||
      config.baseline.model !== config.candidate.model,
  );
  const seen = new Set();
  for (const item of config.cases) {
    const key = canonical(item.input);
    requireValid(key && item.expected.trim() && !seen.has(key));
    seen.add(key);
  }
  for (const model of [config.baseline, config.candidate]) {
    requireValid(
      model.tokenEnv !== "HUB_EVAL_HOLDOUT" && env[model.tokenEnv]?.trim(),
    );
  }
  return { config, count, signal, env, fetchImpl };
}

async function evaluateGate({ config, count, signal, env, fetchImpl }) {
  const datasetDigest = digest({ visibleCount: count, cases: config.cases });
  const session = evaluationSession(config, signal, {
    env,
    fetchImpl,
    strict: true,
  });
  const cases = config.cases.map((item, index) => ({
    item,
    split: index < count ? "visible" : "holdout",
  }));
  // Do not expose split membership through request order.
  for (let i = cases.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [cases[i], cases[j]] = [cases[j], cases[i]];
  }
  const samples = [];
  let stop = cases.length * 3 > config.maxCalls;
  const slots = [];
  for (const { item, split } of cases) {
    const row = {
      split,
      baseline: "unknown",
      repeat: "unknown",
      candidate: "unknown",
    };
    // Randomize within balanced blocks to avoid always measuring the candidate first or second.
    if (!slots.length) slots.push(0, 1, 2);
    const [slot] = slots.splice(randomInt(slots.length), 1);
    const order = ["baseline", "repeat"];
    order.splice(slot, 0, "candidate");
    for (const key of order) {
      if (stop || signal.aborted) break;
      const model = key === "candidate" ? config.candidate : config.baseline;
      const { status } = await session.run(model, item);
      row[key] = status;
      stop = status === "unknown" || !session.withinBudget();
    }
    samples.push(row);
  }
  const result = scoreBehavior(samples);
  if (result.holdout.unknown) {
    const { total, unknown } = result.holdout;
    result.holdout = { total, unknown };
  }
  if (!session.withinBudget() || cases.length * 3 > config.maxCalls)
    result.reasons.push("budget");
  if (signal.aborted) result.reasons.push("cancelled");
  return {
    version: 1,
    runId: randomUUID(),
    datasetDigest,
    finishedAt: new Date().toISOString(),
    baselineConfig: digest(publicModel(config.baseline)),
    candidateConfig: digest(publicModel(config.candidate)),
    limits: {
      maxCalls: config.maxCalls,
      maxOutputTokens: config.maxOutputTokens,
      maxObservedTokens: config.maxObservedTokens,
      maxObservedMicros: config.maxObservedMicros,
    },
    usage: session.usage(),
    ...result,
    accepted: !result.reasons.length,
  };
}

async function readDataset(path, privateFile = false) {
  let original;
  if (privateFile) {
    original = await lstat(path, { bigint: true });
    requireValid(original.isFile());
    const root = await realpath(fileURLToPath(new URL("../", import.meta.url)));
    path = await realpath(path);
    const fromRoot = relative(root, path);
    requireValid(fromRoot.startsWith(".." + sep) && !isAbsolute(fromRoot));
  }
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const st = await file.stat({ bigint: true });
    requireValid(st.isFile() && st.size <= 1048576n);
    if (privateFile)
      requireValid(
        st.dev === original.dev &&
          st.ino === original.ino &&
          st.nlink === 1n &&
          (st.mode & 0o077n) === 0n,
      );
    return parseEvalJson(await file.readFile());
  } finally {
    await file.close();
  }
}

// Offline regression: the candidate fixes a lexicographic number comparison.
async function selfTest() {
  const model = {
    endpoint: "https://fixture.invalid/",
    model: "lexical",
    tokenEnv: "FIXTURE",
    inputMicrosPerMillion: 0,
    outputMicrosPerMillion: 0,
  };
  const cases = [{ id: "public", input: "3 5", expected: "3" }];
  const hidden = Array.from({ length: 12 }, (_, i) => {
    const a = randomInt(20, 99);
    return {
      id: randomUUID(),
      input: a + " " + (100 + i),
      expected: String(a),
    };
  });
  return runGate(
    { cases, baseline: model, candidate: { ...model, model: "numeric" } },
    hidden,
    {
      env: { FIXTURE: "offline" },
      async fetchImpl(_, options) {
        const { messages, model } = JSON.parse(options.body);
        const values = messages[1].content.split(" ");
        const content =
          model === "numeric"
            ? String(Math.min(...values.map(Number)))
            : values.sort()[0];
        return Response.json({
          model,
          choices: [{ finish_reason: "stop", message: { content } }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        });
      },
    },
  );
}

async function main() {
  const {
    values: { config, report, "self-test": offline },
  } = parseArgs({
    options: {
      config: { type: "string" },
      report: { type: "string" },
      "self-test": { type: "boolean" },
    },
  });
  requireValid(
    report && (offline ? !config : config && process.env.HUB_EVAL_HOLDOUT),
  );
  const profile = offline ? null : await readDataset(config);
  const hidden = offline
    ? null
    : await readDataset(process.env.HUB_EVAL_HOLDOUT, true);
  const prepared = offline ? null : prepareGate(profile, hidden);
  const file = await open(report, "wx", 0o600);
  try {
    const decision = offline ? await selfTest() : await evaluateGate(prepared);
    const summary = JSON.stringify({
      mode: offline ? "fixture" : "live",
      ...decision,
    });
    await file.writeFile(summary + "\n");
    await file.sync();
    console.log(summary);
    if (!decision.accepted) process.exitCode = 2;
  } finally {
    await file.close();
  }
}
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  main().catch((error) => {
    console.error(
      error.code === "EEXIST"
        ? "Report already exists. Choose a new destination."
        : "Behavior evaluation failed. Check input, credentials and report destination.",
    );
    process.exitCode = 1;
  });
}
