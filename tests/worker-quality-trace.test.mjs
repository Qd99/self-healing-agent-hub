import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openJournal } from "../apps/healing-worker/src/journal.mjs";
import { createWorkerRuntime } from "../apps/healing-worker/src/runtime.mjs";
import { observationStages } from "../apps/healing-hub/src/workbench-observation.mjs";
import { hashCandidateV2 } from "../packages/framework/src/candidate.mjs";
import {
  base,
  claim,
  config,
  memory,
  result,
} from "./fixtures/worker/fixture.mjs";

const model = "provider/model-1.2:fast";
const usage = { input: 7, output: 3 };
const step = (stage, state) => ({ stage, state });
const prefix = [
  step("worker", "start"),
  step("worker-resource", "observed"),
  step("base-check", "start"),
  step("base-check", "returned"),
];

function setup() {
  const task = claim();
  task.context.qualityTraceVersion = 1;
  const cfg = {
    ...config(),
    heartbeatIntervalMs: 30000,
    model: { model, token: "private-key" },
  };
  const sent = [];
  const client = {
    claim: async () => task,
    heartbeat: async () => ({ lease: task.lease }),
  };
  const engine = {
    async diagnose(_, { onObserve }) {
      onObserve("model", "start");
      onObserve("model-usage", "observed", {
        usage: { ...usage, cached: 5, detail: "private" },
        model: "spoofed",
      });
      onObserve("model", "returned");
      return {
        ...result(),
        model: "spoofed",
        qualityTrace: { model: "spoofed" },
      };
    },
  };
  const s = {
    cfg,
    task,
    client,
    engine,
    sent,
    journal: memory(),
    publisher: { readBase: async () => base },
    run: () => createWorkerRuntime(cfg, s).runOnce(),
  };
  for (const method of ["proposal", "complete", "cancelled"]) {
    client[method] = async (id, body) => {
      const saved = s.journal.get(id);
      const persisted =
        method === "proposal" ? saved.proposalBody : saved.outbox.body;
      sent.push({
        method,
        body,
        bytes: JSON.stringify(body),
        saved: JSON.stringify(persisted),
      });
      if (s.loseAck) {
        s.loseAck = false;
        throw Error("lost ACK");
      }
      if (method === "proposal")
        return {
          proposal: {
            id: "proposal",
            version: 2,
            candidate: body.candidate,
            contentHash: hashCandidateV2({
              task: task.task.task,
              action: "create-pr",
              ...body,
            }),
          },
        };
    };
  }
  return s;
}

async function retry(t, s, method, prepare) {
  const dir = await mkdtemp(join(tmpdir(), "quality-trace-"));
  t.after(async () => {
    await s.journal.close();
    await rm(dir, { recursive: true, force: true });
  });
  s.journal = await openJournal(dir);
  await prepare?.();
  s.loseAck = true;
  await s.run();
  await s.journal.close();
  s.cfg.model.model = "changed-after-restart";
  s.journal = await openJournal(dir);
  assert.deepEqual(await s.run(), { replayed: true });
  assert.deepEqual(
    s.sent.map((item) => item.method),
    [method, method],
  );
  const [first, replay] = s.sent;
  assert.equal(first.saved, first.bytes);
  assert.equal(replay.bytes, first.bytes);
  assert.equal(replay.saved, first.bytes);
  assert.ok(first.body.qualityTrace);
  assert.equal(first.body.result?.qualityTrace, undefined);
  return first.body.qualityTrace;
}

test("v1 proposal survives lost ACK, saturated telemetry and late callbacks", async (t) => {
  const s = setup();
  s.client.observe = () => new Promise(() => {});
  const diagnose = s.engine.diagnose;
  let late;
  s.engine.diagnose = (task, options) => {
    late = options.onObserve;
    return diagnose(task, options);
  };
  const trace = await retry(t, s, "proposal");
  late("apply", "error");
  assert.deepEqual(trace, {
    version: 1,
    model,
    usage,
    truncated: false,
    steps: [
      ...prefix,
      step("model", "start"),
      step("model-usage", "observed"),
      step("model", "returned"),
      step("proposal", "start"),
    ],
  });
});

test("failed diagnosis keeps gateway usage even without observe", async (t) => {
  const s = setup();
  s.engine.diagnose = async (_, { onObserve }) => {
    onObserve("model", "start");
    onObserve("model-usage", "observed", { usage });
    throw Error("private failure");
  };
  const trace = await retry(t, s, "complete");
  assert.deepEqual(trace, {
    version: 1,
    model,
    usage,
    truncated: false,
    steps: [
      ...prefix,
      step("model", "start"),
      step("model-usage", "observed"),
      step("worker", "error"),
    ],
  });
  assert.equal(s.sent[0].body.result.success, false);
});

test("cancelled after abort still records error and retries identically", async (t) => {
  const s = setup();
  s.cfg.heartbeatIntervalMs = 10;
  s.client.heartbeat = async () => ({ cancelRequested: true });
  s.engine.diagnose = async (_, { signal, onObserve }) => {
    onObserve("model", "start");
    await new Promise((resolve) =>
      signal.addEventListener("abort", resolve, { once: true }),
    );
    signal.throwIfAborted();
  };
  const trace = await retry(t, s, "cancelled");
  assert.equal(trace.usage, null);
  assert.deepEqual(trace.steps.slice(-2), [
    step("model", "start"),
    step("worker", "error"),
  ]);
});

test("execute has its own steps and no inherited diagnosis usage", async (t) => {
  const s = setup();
  const trace = await retry(t, s, "complete", async () => {
    await s.run();
    s.cfg.publish.enabled = true;
    s.task.task.proposal = s.journal.get(s.task.task.task.id).proposal;
    s.task.lease = { ...s.task.lease, phase: "execute", id: "lease-2" };
    s.engine.prepareExecution = async (_, artifact) => ({
      candidate: artifact.candidate,
      files: artifact.files,
      cleanup: async () => {},
    });
    s.publisher.publish = async () => ({ files: ["a.js"] });
    s.sent.length = 0;
  });
  assert.equal(s.sent[0].body.result.success, true);
  assert.equal(trace.model, null);
  assert.equal(trace.usage, null);
  assert.deepEqual(trace.steps, [
    ...prefix,
    step("prepare", "start"),
    step("prepare", "returned"),
    step("publish", "start"),
    step("publish", "returned"),
    step("cleanup", "start"),
    step("cleanup", "returned"),
    step("receipt", "start"),
  ]);
});

test("only numeric v1 negotiated at claim time enables traces", async () => {
  for (const version of [undefined, null, "1", true, 0, 2]) {
    const s = setup();
    s.task.context.qualityTraceVersion = version;
    if (version === undefined) delete s.task.context.qualityTraceVersion;
    await s.run();
    assert.equal(s.sent[0].method, "proposal");
    assert.ok(!Object.hasOwn(s.sent[0].body, "qualityTrace"));
    s.publisher.readBase = async () => "moved";
    await s.run();
    assert.ok(!Object.hasOwn(s.sent[1].body, "qualityTrace"));
  }
});

test("unknown steps are discarded, extra fields never leave the collector, cap at 128", async () => {
  for (const count of [128, 129]) {
    const s = setup();
    s.engine.diagnose = async (_, { onObserve }) => {
      for (const stage of observationStages)
        onObserve(stage, "observed", { logs: ["private"] });
      for (let i = prefix.length + observationStages.size + 1; i < count; i++)
        onObserve("apply", "returned");
      return result();
    };
    await s.run();
    const trace = s.sent[0].body.qualityTrace;
    assert.equal(trace.steps.length, 128);
    assert.equal(trace.truncated, count > 128);
    assert.deepEqual(
      trace.steps.slice(prefix.length, prefix.length + observationStages.size),
      [...observationStages].map((stage) => step(stage, "observed")),
    );
    assert.doesNotMatch(JSON.stringify(trace), /private/);
  }
  const s = setup();
  s.engine.diagnose = async (_, { onObserve }) => {
    onObserve("private", "start");
    onObserve("checkout", "private");
    return result();
  };
  await s.run();
  assert.deepEqual(s.sent[0].body.qualityTrace.steps, [
    ...prefix,
    step("proposal", "start"),
  ]);
  assert.equal(s.sent[0].body.qualityTrace.truncated, true);
});

test("missing, partial, invalid or mixed usage never becomes a fabricated total", async () => {
  const zero = { input: 0, output: 0 };
  for (const [samples, expected] of [
    [[], null],
    [[{ input: 5 }], null],
    [[{ output: 4 }], null],
    [[{ input: 0, output: "3" }], null],
    [[{ input: -1, output: 2 }], null],
    [[{ input: 1e9 + 1, output: 1 }], null],
    [[{ input: 1e9, output: 1 }, usage], null],
    [[usage, { input: 2 }], null],
    [[undefined, usage], null],
    [[usage, undefined], null],
    [[usage, usage], { input: 14, output: 6 }],
    [[zero], zero],
  ]) {
    const s = setup();
    s.engine.diagnose = async (_, { onObserve }) => {
      for (const sample of samples) {
        onObserve("model", "start");
        if (sample) onObserve("model-usage", "observed", { usage: sample });
        onObserve("model", "returned");
      }
      return result();
    };
    await s.run();
    assert.deepEqual(s.sent[0].body.qualityTrace.usage, expected);
  }
});

test("unsafe or absent configured model never falls back to generation or credentials", async () => {
  for (const value of [
    undefined,
    {},
    "a".repeat(121),
    "private key",
    "private-key",
    "https://private/path",
    "token:private",
    "ghp_privatecredential",
    "sk-privatecredential",
  ]) {
    const s = setup();
    s.cfg.model.model = value;
    await s.run();
    assert.equal(s.sent[0].body.qualityTrace.model, null);
  }
});

test("recovered abandoned run is incomplete, cleanup recovery retains failure steps", async () => {
  const s = setup();
  const id = s.task.task.task.id;
  await s.journal.put(id, {
    state: "claimed",
    claim: s.task,
    resourceVersion: 1,
    resources: null,
  });
  await s.run();
  const abandoned = s.sent[0].body.qualityTrace;
  assert.equal(abandoned.truncated, true);
  assert.equal(abandoned.usage, null);
  assert.deepEqual(abandoned.steps.at(-1), step("worker", "error"));
  s.task.lease.id = "fresh";
  s.engine.diagnose = async (_, { onObserve, onResources }) => {
    await onResources({ version: 1 });
    onObserve("model", "start");
    onObserve("model-usage", "observed", { usage });
    throw Error("failed");
  };
  s.engine.recoverResources = async (_, { onResources }) => onResources(null);
  assert.deepEqual(await s.run(), { cleanupPending: true });
  await s.run();
  const recovered = s.sent[1].body.qualityTrace;
  assert.deepEqual(recovered.usage, usage);
  assert.deepEqual(recovered.steps.at(-1), step("worker", "error"));
});

test("definitive rejection after lost proposal ACK retains diagnosis and marks proposal error", async () => {
  const s = setup();
  s.loseAck = true;
  await s.run();
  s.client.proposal = async () => {
    throw Object.assign(Error(), { status: 400, code: "INVALID_REQUEST" });
  };
  await s.run();
  const [proposal, failed] = s.sent;
  assert.equal(failed.method, "complete");
  assert.deepEqual(failed.body.qualityTrace.usage, usage);
  assert.deepEqual(failed.body.qualityTrace.steps, [
    ...proposal.body.qualityTrace.steps,
    step("proposal", "error"),
  ]);
});

test("duplicate usage for one call cannot hide missing usage for another", async () => {
  const s = setup();
  s.engine.diagnose = async (_, { onObserve }) => {
    onObserve("model", "start");
    onObserve("model", "returned");
    onObserve("model", "start");
    onObserve("model-usage", "observed", { usage });
    onObserve("model-usage", "observed", { usage });
    onObserve("model", "returned");
    return result();
  };
  await s.run();
  assert.equal(s.sent[0].body.qualityTrace.usage, null);
});
