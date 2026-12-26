import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHubClient } from "../apps/healing-worker/src/hub-client.mjs";
import { createWorkerRuntime } from "../apps/healing-worker/src/runtime.mjs";
import { hashCandidateV2 } from "../packages/framework/src/candidate.mjs";
import {
  base,
  claim,
  config,
  memory,
  result,
} from "./fixtures/worker/fixture.mjs";
import { workerCommands } from "../packages/framework/src/repair-policy.mjs";
import { readiness } from "../apps/healing-worker/src/config.mjs";
import { createWorkspaceEngine } from "../apps/healing-worker/src/workspace.mjs";
import { applyChanges } from "../apps/healing-worker/src/workspace-patch.mjs";
import { createGitHubPublisher } from "../apps/healing-worker/src/github-publisher.mjs";
import { runCommand } from "../apps/healing-worker/src/process-runner.mjs";

const denied = "REPAIR_SCOPE_DENIED";

function runtimeFixture() {
  const cfg = config();
  const task = claim();
  const journal = memory();
  const calls = [];
  const receipts = [];
  const requests = [];
  const client = {
    claim: async (body) => {
      requests.push(body);
      return structuredClone(task);
    },
    proposal: async (_, body) => ({
      proposal: {
        id: "proposal-1",
        version: 2,
        candidate: body.candidate,
        contentHash: hashCandidateV2({
          task: task.task.task,
          action: "create-pr",
          ...body,
        }),
      },
    }),
    complete: async (id, body) => receipts.push({ id, ...body }),
  };
  const engine = {
    diagnose: async () => {
      calls.push("diagnose");
      return result();
    },
    prepareExecution: async (_, artifact) => {
      calls.push("prepare");
      return {
        candidate: artifact.candidate,
        files: artifact.files,
        cleanup: async () => {},
      };
    },
  };
  const publisher = {
    readBase: async () => {
      calls.push("base");
      return base;
    },
    publish: async () => {
      calls.push("publish");
      return { files: ["a.js"], pr: 1 };
    },
  };
  const worker = createWorkerRuntime(cfg, {
    client,
    journal,
    engine,
    publisher,
  });
  return {
    cfg,
    task,
    worker,
    journal,
    client,
    calls,
    receipts,
    requests,
    engine,
  };
}

function assertDenied(f) {
  assert.equal(f.receipts.length, 1);
  const receipt = f.receipts[0];
  assert.equal(receipt.id, f.task.task.task.id);
  assert.equal(receipt.leaseId, f.task.lease.id);
  assert.equal(receipt.result.success, false);
  assert.equal(receipt.result.error.code, denied);
  assert.equal(receipt.result.error.retriable, false);
  assert.deepEqual(receipt.result.logs, []);
  assert.doesNotMatch(JSON.stringify(receipt), /private-argv|secret/);
}

test("only Hub 422 REPAIR_SCOPE_DENIED terminates a pending proposal with a safe failure receipt", async () => {
  const f = runtimeFixture();
  const submissions = [];
  f.client.proposal = createHubClient(
    { hub: { url: "http://localhost", token: "secret" } },
    {
      fetchImpl: async (_, { body }) => {
        submissions.push(body);
        return Response.json(
          { error: { code: denied, message: "private-argv secret" } },
          { status: submissions.length === 1 ? 503 : 422 },
        );
      },
    },
  ).proposal;
  assert.deepEqual(await f.worker.runOnce(), { pending: true });
  assert.equal(f.receipts.length, 0);
  assert.deepEqual(await f.worker.runOnce(), { replayed: true });
  assert.deepEqual(submissions, [submissions[0], submissions[0]]);
  assertDenied(f);
  assert.equal(f.journal.get(f.task.task.task.id).state, "done");
});

function managed() {
  const f = runtimeFixture();
  f.cfg.checks = {
    image: "node@sha256:" + "a".repeat(64),
    commands: { test: ["node", "private-argv"] },
    prepare: { image: "prep@sha256:" + "b".repeat(64), argv: ["npm", "ci"] },
  };
  const policy = {
    revision: 1,
    repo: f.cfg.repository.fullName,
    branch: f.cfg.repository.branch,
    writePaths: ["a.js", "src/"],
    allowPublish: true,
    ...workerCommands(f.cfg),
  };
  const safety = { requiredChecks: ["test"], repairPolicy: policy };
  f.task.context.safety = safety;
  return { ...f, policy, safety };
}

test("readiness exposes only check IDs and digests, claim offers v1 without enabling publish", async () => {
  const f = managed();
  const ready = readiness(f.cfg);
  assert.deepEqual(ready.repairCommands, workerCommands(f.cfg));
  assert.doesNotMatch(JSON.stringify(ready), /private-argv|secret|sha256:|npm/);
  f.policy.allowPublish = false;
  assert.deepEqual(await f.worker.runOnce(), { diagnosed: true });
  assert.equal(f.requests[0].repairPolicyVersion, 1);
  assert.deepEqual(f.requests[0].phases, ["diagnose"]);
});

for (const [name, alter] of Object.entries({
  repo: ({ policy }) => (policy.repo = "other/repo"),
  branch: ({ policy }) => (policy.branch = "dev"),
  config: ({ cfg }) => (cfg.repository.branch = "dev"),
  malformed: ({ policy }) => (policy.revision = 0),
  pending: ({ safety }) => (safety.repairPolicy = null),
  check: ({ safety }) => (safety.requiredChecks = ["unlisted"]),
  argv: ({ cfg }) => (cfg.checks.commands.test = ["node private-argv"]),
  image: ({ cfg }) => (cfg.checks.image = "other" + cfg.checks.image),
  prepareArgv: ({ cfg }) => cfg.checks.prepare.argv.push("private-argv"),
  prepareImage: ({ cfg }) => delete cfg.checks.prepare.image,
  missingPrepare: ({ cfg }) => delete cfg.checks.prepare,
  extraPrepare: ({ policy }) => (policy.prepareDigest = null),
})) {
  test(
    "managed claim refuses " + name + " before base read or diagnosis",
    async () => {
      const f = managed();
      alter(f);
      await f.worker.runOnce();
      assertDenied(f);
      assert.deepEqual(f.calls, []);
    },
  );
}

async function approved(f) {
  assert.deepEqual(await f.worker.runOnce(), { diagnosed: true });
  f.cfg.publish.enabled = true;
  f.task.lease.phase = "execute";
  f.task.lease.id = "lease-2";
  f.task.task.proposal = f.journal.get(f.task.task.task.id).proposal;
  f.calls.length = 0;
}

for (const [name, alter] of Object.entries({
  revision: ({ policy }) => policy.revision++,
  downgrade: ({ safety }) => delete safety.repairPolicy,
  path: ({ task }) => (task.task.task.payload.files = ["outside.js"]),
  files: async ({ journal, task }) => {
    const id = task.task.task.id;
    const saved = journal.get(id);
    saved.artifact.files[0].path = "outside.js";
    await journal.put(id, saved);
  },
})) {
  test("approved replay rejects " + name + " before preparation", async () => {
    const f = managed();
    await approved(f);
    await alter(f);
    await f.worker.runOnce();
    assertDenied(f);
    assert.equal(f.calls.includes("prepare"), false);
    assert.equal(f.calls.includes("publish"), false);
  });
}

test("two approvals and local publishing cannot override a diagnosis-only policy", async () => {
  const f = managed();
  f.policy.allowPublish = false;
  await approved(f);
  await f.worker.runOnce();
  assertDenied(f);
  assert.deepEqual(f.calls, []);
});

test("scope is enforced again on the prepared files before publication", async () => {
  const f = managed();
  await approved(f);
  const prepare = f.engine.prepareExecution;
  f.engine.prepareExecution = async (...args) => ({
    ...(await prepare(...args)),
    files: [{ path: "outside.js", mode: "100644", content: null }],
  });
  await f.worker.runOnce();
  assertDenied(f);
  assert.ok(f.calls.includes("prepare"));
  assert.equal(f.calls.includes("publish"), false);
});

test("publisher rejects an out-of-scope file before GitHub traffic", async () => {
  const f = managed();
  await approved(f);
  let calls = 0;
  const publisher = createGitHubPublisher(f.cfg, {
    fetchImpl: async () => {
      calls++;
    },
  });
  await assert.rejects(
    publisher.publish({
      claim: f.task,
      prepared: {
        candidate: f.task.task.proposal.candidate,
        files: [{ path: "other.txt", mode: "100644", content: null }],
      },
      assertActive() {},
    }),
    { code: denied },
  );
  assert.equal(calls, 0);
});

async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(), "worker-scope-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("a denied second edit prevents every write in the batch, including deletion", async (t) => {
  const root = await directory(t);
  const { safety } = managed();
  await writeFile(join(root, "a.js"), "original");
  for (const path of ["src2/x", "src/../x", "a.js/x"]) {
    await assert.rejects(
      applyChanges(
        root,
        [
          { path: "a.js", content: null },
          { path, content: "no" },
        ],
        safety,
      ),
      { code: denied },
    );
    assert.equal(await readFile(join(root, "a.js"), "utf8"), "original");
  }
});

async function workspace(t) {
  const f = managed();
  const root = await directory(t);
  const git = (...args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q", "--template=");
  await writeFile(join(root, "a.js"), "before\n");
  git("add", "a.js");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.test",
    "commit",
    "-qm",
    "base",
  );
  f.task.task.task.payload.context.commitSha = git("rev-parse", "HEAD");
  f.cfg.repository.localPath = root;
  f.cfg.dataDir = join(root, "data");
  f.cfg.model = { contextPaths: [] };
  const runCheck = async ({ cwd }) => {
    f.calls.push("check");
    return {
      exitCode:
        (await readFile(join(cwd, "a.js"), "utf8")) === "after\n" ? 0 : 1,
    };
  };
  runCheck.prepare = async () => {
    f.calls.push("prepare");
    return { exitCode: 0 };
  };
  f.engine = createWorkspaceEngine(f.cfg, {
    runCheck,
    runCommand: async (command, args, options) => {
      if (args.includes("--index")) f.calls.push("apply");
      return runCommand(command, args, options);
    },
    generate: async () => ({
      summary: "fix",
      changes: [{ path: "a.js", content: "after\n" }],
    }),
  });
  return f;
}

for (const [stage, change, expected] of [
  ["checkout", ({ cfg }) => cfg.checks.prepare.argv.push("private-argv"), []],
  [
    "baseline-checks",
    ({ cfg }) => cfg.checks.commands.test.push("extra"),
    ["prepare"],
  ],
  [
    "candidate-checks",
    ({ cfg }) => (cfg.checks.image = "other" + cfg.checks.image),
    ["prepare", "check"],
  ],
]) {
  test(
    "command drift at " + stage + " is blocked at the actual invocation",
    async (t) => {
      const f = await workspace(t);
      await assert.rejects(
        f.engine.diagnose(f.task, {
          onObserve(name, state) {
            if (
              name === stage &&
              state === (name === "checkout" ? "returned" : "start")
            )
              change(f);
          },
        }),
        { code: denied },
      );
      assert.deepEqual(f.calls, expected);
    },
  );
}

test("real Git replay verifies declared and actual patch paths before applying, with a positive control", async (t) => {
  const f = await workspace(t);
  const { artifact } = await f.engine.diagnose(f.task);
  f.task.task.proposal = { candidate: artifact.candidate };
  f.task.lease.phase = "execute";
  f.cfg.publish.enabled = true;
  const prepared = await f.engine.prepareExecution(f.task, artifact);
  await prepared.cleanup();
  assert.deepEqual(f.calls, [
    "prepare",
    "check",
    "check",
    "prepare",
    "apply",
    "check",
  ]);
  f.calls.length = 0;
  f.policy.writePaths = ["src/"];
  await assert.rejects(f.engine.prepareExecution(f.task, artifact), {
    code: denied,
  });
  assert.deepEqual(f.calls, []);
  artifact.files[0].path = artifact.diff[0].path = "src/decoy";
  await assert.rejects(f.engine.prepareExecution(f.task, artifact), {
    code: denied,
  });
  assert.equal(f.calls.includes("apply"), false);
});

test("a coded scope error keeps its safe reason across resource cleanup and replay", async () => {
  const f = managed();
  f.engine.diagnose = async (_, { onResources }) => {
    await onResources({ version: 1 });
    throw Object.assign(Error("private-argv secret"), { code: denied });
  };
  f.engine.recoverResources = async (_, { onResources }) => onResources(null);
  assert.deepEqual(await f.worker.runOnce(), { cleanupPending: true });
  assert.equal(f.receipts.length, 0);
  assert.deepEqual(await f.worker.runOnce(), { replayed: true });
  assertDenied(f);
});

test("publisher checks actual paths after asynchronous base reads, before any write intent", async () => {
  const f = managed();
  await approved(f);
  const prepared = {
    candidate: f.task.task.proposal.candidate,
    files: result().artifact.files,
  };
  const writes = [];
  const publisher = createGitHubPublisher(f.cfg, {
    fetchImpl: async (url, { method }) => {
      if (method === "POST") writes.push("POST");
      if (url.includes("/git/commits/")) {
        prepared.files[0].path = "outside.js";
        return Response.json({ tree: { sha: base } });
      }
      if (url.endsWith("/heads/main"))
        return Response.json({ object: { sha: base } });
      return new Response(null, { status: 404 });
    },
  });
  await assert.rejects(
    publisher.publish({
      claim: f.task,
      prepared,
      assertActive() {},
      onProgress: async () => writes.push("intent"),
    }),
    { code: denied },
  );
  assert.deepEqual(writes, []);
});

function twoChecks() {
  const f = managed();
  Object.assign(f.cfg.checks.commands, {
    lint: ["node", "lint"],
    build: ["node", "build"],
  });
  Object.assign(f.policy, workerCommands(f.cfg));
  f.safety.requiredChecks = ["test", "lint"];
  f.engine.diagnose = async () => {
    const output = result();
    output.evidence = output.artifact.evidence = {
      testsRun: ["test", "lint"],
      checksPass: ["test", "lint"],
      checksFail: [],
    };
    return output;
  };
  const prepare = f.engine.prepareExecution;
  f.engine.prepareExecution = async (claim, artifact) => {
    const ids = claim.context.safety.requiredChecks;
    return {
      ...(await prepare(claim, artifact)),
      evidence: { testsRun: [...ids], checksPass: [...ids], checksFail: [] },
    };
  };
  return f;
}

for (const [change, ids] of Object.entries({
  removed: ["test"],
  replaced: ["test", "build"],
  added: ["test", "lint", "build"],
  reordered: ["lint", "test"],
})) {
  test(
    "approved required checks may not be " +
      change +
      " even within the same policy",
    async () => {
      const f = twoChecks();
      await approved(f);
      f.safety.requiredChecks = ids;
      assert.deepEqual(await f.worker.runOnce(), { stopped: true });
      assertDenied(f);
      assert.deepEqual(f.calls, []);
      assert.deepEqual(f.receipts[0].result.evidence, {});
    },
  );
}

for (const [change, alter] of Object.entries({
  missing: (prepared) => delete prepared.evidence,
  skipped: (prepared) => prepared.evidence.testsRun.pop(),
  substituted: (prepared) => (prepared.evidence.checksPass[1] = "build"),
  failed: (prepared) => prepared.evidence.checksFail.push("lint"),
  mutated: (_, claim) => claim.context.safety.requiredChecks.pop(),
})) {
  test(
    "a " + change + " replay check cannot borrow the approved receipt",
    async () => {
      const f = twoChecks();
      await approved(f);
      const prepare = f.engine.prepareExecution;
      f.engine.prepareExecution = async (claim, artifact) => {
        const prepared = await prepare(claim, artifact);
        alter(prepared, claim);
        prepared.cleanup = async () => f.calls.push("cleanup");
        return prepared;
      };
      assert.deepEqual(await f.worker.runOnce(), { stopped: true });
      assertDenied(f);
      assert.ok(f.calls.includes("cleanup"));
      assert.ok(!f.calls.includes("publish"));
      assert.deepEqual(f.receipts[0].result.evidence, {});
    },
  );
}

test("diagnosis cannot submit a partial list of required checks for approval", async () => {
  const f = twoChecks();
  f.engine.diagnose = async () => result();
  assert.deepEqual(await f.worker.runOnce(), { stopped: true });
  assertDenied(f);
  assert.equal(f.journal.get(f.task.task.task.id).proposal, undefined);
});

test("an unchanged managed replay runs both required checks and publishes", async () => {
  const f = twoChecks();
  await approved(f);
  assert.deepEqual(await f.worker.runOnce(), { executed: true });
  assert.deepEqual(f.calls, ["base", "prepare", "base", "publish"]);
  assert.deepEqual(f.receipts[0].result.evidence.testsRun, ["test", "lint"]);
});

test("legacy replay without a repair policy keeps the existing receipt contract", async () => {
  const f = runtimeFixture();
  await approved(f);
  assert.deepEqual(await f.worker.runOnce(), { executed: true });
  assert.deepEqual(f.receipts[0].result.evidence.testsRun, ["test"]);
});

test("publication preserves the verified replay evidence across asynchronous cleanup", async () => {
  const f = twoChecks();
  await approved(f);
  const prepare = f.engine.prepareExecution;
  f.engine.prepareExecution = async (...args) => {
    const prepared = await prepare(...args);
    prepared.cleanup = async () => {
      prepared.evidence.testsRun.length = 0;
      prepared.evidence.checksPass.length = 0;
    };
    return prepared;
  };
  assert.deepEqual(await f.worker.runOnce(), { executed: true });
  const { evidence } = f.receipts[0].result;
  assert.deepEqual(evidence.testsRun, ["test", "lint"]);
  assert.deepEqual(evidence.checksPass, ["test", "lint"]);
});
