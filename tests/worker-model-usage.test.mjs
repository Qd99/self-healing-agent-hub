import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createQualityTrace } from "../apps/healing-worker/src/quality-trace.mjs";
import { createWorkspaceEngine } from "../apps/healing-worker/src/workspace.mjs";
import { claim, config } from "./fixtures/worker/fixture.mjs";

const usage = { input: 3, output: 5 };
function gateway(content) {
  return Response.json({
    model: "untrusted",
    usage: { prompt_tokens: 3, completion_tokens: 5 },
    choices: [{ message: { content } }],
  });
}

function fixture(t, respond, contextBudget) {
  const task = claim();
  task.context.qualityTraceVersion = 1;
  task.context.safety = { requiredChecks: ["test"], protectedPaths: ["a.js"] };
  const cfg = config();
  cfg.dataDir = tmpdir();
  cfg.repository.localPath = process.cwd();
  cfg.model = { model: "configured", contextBudget };
  cfg.checks = { commands: { test: ["test"] } };
  const trace = createQualityTrace(task, cfg);
  const engine = createWorkspaceEngine(cfg, {
    async runCommand(_, args, { cwd }) {
      if (args.includes("init")) await mkdir(join(cwd, ".git"));
      return { exitCode: 0, stdout: "" };
    },
    runCheck: async () => ({ exitCode: 1 }),
  });
  const fetch = t.mock.method(globalThis, "fetch", respond);
  const phases = [];
  return {
    fetch,
    phases,
    diagnose: (signal) =>
      engine.diagnose(task, {
        signal,
        onObserve: trace.observe,
        onContextBudget: ({ phase }) => phases.push(phase),
      }),
    modelTrace() {
      const { model, usage, steps } = trace.snapshot();
      return {
        model,
        usage,
        steps: steps
          .filter(({ stage }) => stage === "model" || stage === "model-usage")
          .map(({ stage, state }) => stage + "/" + state),
      };
    },
  };
}

for (const [name, content, message] of [
  ["invalid JSON", "oops", "Invalid model JSON"],
  ["missing content", undefined, "Invalid model JSON"],
  [
    "no candidate",
    '{"summary":"Fix","changes":[]}',
    "Model supplied no changes",
  ],
]) {
  test(`gateway usage survives ${name} and the model call fails once`, async (t) => {
    const f = fixture(t, async () => gateway(content));
    await assert.rejects(f.diagnose(), { message });
    assert.equal(f.fetch.mock.callCount(), 1);
    assert.deepEqual(f.modelTrace(), {
      model: "configured",
      usage,
      steps: ["model/start", "model-usage/observed", "model/error"],
    });
  });
}

test("gateway HTTP failure has a model error but no invented usage", async (t) => {
  const f = fixture(t, async () => new Response(null, { status: 503 }));
  await assert.rejects(f.diagnose(), { message: "Model request failed (503)" });
  assert.deepEqual(f.modelTrace(), {
    model: "configured",
    usage: null,
    steps: ["model/start", "model/error"],
  });
});

test("a valid model reply stays successful when apply rejects a protected path", async (t) => {
  const content = JSON.stringify({
    summary: "Fix",
    changes: [{ path: "a.js", content: "good" }],
  });
  const f = fixture(t, async () => gateway(content));
  await assert.rejects(f.diagnose(), { message: "Protected file path" });
  assert.deepEqual(f.modelTrace(), {
    model: "configured",
    usage,
    steps: ["model/start", "model-usage/observed", "model/returned"],
  });
});

test("cancelling an in-flight request is not a model failure", async (t) => {
  const controller = new AbortController();
  const f = fixture(t, async (_, { signal }) => {
    controller.abort();
    signal.throwIfAborted();
  });
  await assert.rejects(f.diagnose(controller.signal), {
    message: "Model request aborted or timed out",
  });
  assert.deepEqual(f.modelTrace(), {
    model: "configured",
    usage: null,
    steps: ["model/start"],
  });
});

test("a blocked budget never starts a model call", async (t) => {
  const f = fixture(t, async () => assert.fail("unexpected request"), {
    maxInputTokens: 1024,
    maxMessages: 64,
  });
  await assert.rejects(f.diagnose(), { message: "Context budget exceeded" });
  assert.deepEqual(f.phases, ["started", "blocked"]);
  assert.equal(f.fetch.mock.callCount(), 0);
  assert.deepEqual(f.modelTrace(), { model: null, usage: null, steps: [] });
});
