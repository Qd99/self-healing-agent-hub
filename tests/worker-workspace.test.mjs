import assert from "node:assert/strict";
import test from "node:test";
import { createWorkerRuntime } from "../apps/healing-worker/src/runtime.mjs";
import { createModelClient } from "../apps/healing-worker/src/model-client.mjs";
import { claim, config, memory } from "./fixtures/worker/fixture.mjs";
import { runCommand } from "../apps/healing-worker/src/process-runner.mjs";
import { createDockerTransport } from "./fixtures/worker/docker-transport.mjs";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  rm,
  symlink,
  chmod,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  applyChanges,
  collectContext,
} from "../apps/healing-worker/src/workspace-patch.mjs";
const modulePath = "../apps/healing-worker/src/workspace.mjs";
async function fixture(t, overrides = {}) {
  const root = await mkdtemp(join(tmpdir(), "worker-engine-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  await mkdir(repo);
  const git = (...args) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.test");
  await writeFile(join(repo, "value.txt"), "broken\n");
  git("add", ".");
  git("commit", "-qm", "failure");
  const base = git("rev-parse", "HEAD");
  await writeFile(join(repo, "value.txt"), "later\n");
  git("commit", "-qam", "later");
  const config = {
    dataDir: join(root, "data"),
    repository: { localPath: repo, fullName: "owner/repo", branch: "main" },
    model: { contextPaths: ["value.txt"] },
    checks: {
      image: "node@sha256:" + "a".repeat(64),
      commands: { "npm test": ["npm", "test"] },
      timeoutMs: 2000,
    },
  };
  const claim = {
    task: {
      task: {
        id: "00000000-0000-4000-8000-000000000001",
        type: "ci-failure",
        payload: {
          repo: "owner/repo",
          branch: "main",
          context: {
            commitSha: base,
            source: { kind: "jenkins", commitSha: base },
          },
        },
      },
    },
    context: {
      rule: { processor: { action: "create-pr" } },
      safety: {
        requiredChecks: ["npm test"],
        protectedPaths: ["deploy/"],
        maxFilesPerFix: 2,
      },
    },
  };
  const generate = async ({ context }) => {
    assert.equal(context[0].content, "broken\n");
    return {
      summary: "Repair value",
      changes: [{ path: "value.txt", content: "fixed\n" }],
    };
  };
  const runCheck = async ({ cwd }) => ({
    exitCode:
      (await readFile(join(cwd, "value.txt"), "utf8")) === "fixed\n" ? 0 : 1,
    stdout: "bounded fixture evidence",
    stderr: "",
  });
  const { createWorkspaceEngine } = await import(modulePath);
  return {
    root,
    repo,
    git,
    config,
    claim,
    engine: createWorkspaceEngine(config, { generate, runCheck, ...overrides }),
  };
}
function moveBase(f) {
  f.claim.task.task.payload.context.commitSha = f.git("rev-parse", "HEAD");
  f.claim.task.task.payload.context.source.commitSha =
    f.claim.task.task.payload.context.commitSha;
}
test("oversized check output is audited in full and keeps the failure marker and tail at the model", async (t) => {
  let output;
  const reports = [];
  t.mock.method(globalThis, "fetch", async (_, { body }) => {
    output = JSON.parse(JSON.parse(body).messages[1].content).failures[0]
      .stderr;
    const content = JSON.stringify({
      summary: "Fix value",
      changes: [{ path: "value.txt", content: "fixed\n" }],
    });
    return Response.json({ choices: [{ message: { content } }] });
  });
  const f = await fixture(t, {
    runCheck: async ({ cwd }) => ({
      exitCode:
        (await readFile(join(cwd, "value.txt"), "utf8")) === "fixed\n" ? 0 : 1,
      stderr:
        "HEAD" +
        "中".repeat(20000) +
        "\nERROR: missing value\n" +
        "a".repeat(8000) +
        "TAIL",
    }),
    generate: createModelClient({ model: "fixture" }),
  });
  await f.engine.diagnose(f.claim, {
    onContextBudget: (report) => reports.push(report),
  });
  assert.deepEqual(
    reports.map((r) => r.phase),
    ["started", "compacted"],
  );
  assert.ok(reports[0].bytes > 68000);
  assert.equal(reports[0].oversizedLog, true);
  assert.ok(output.length <= 8192);
  assert.match(output, /^HEAD.*ERROR: missing value.*TAIL$/s);
});

test("exact base, canonical patch and fresh replay produce same files without touching source", async (t) => {
  const f = await fixture(t);
  const d = await f.engine.diagnose(f.claim);
  assert.equal(
    d.candidate.baseCommitSha,
    f.claim.task.task.payload.context.commitSha,
  );
  assert.equal(
    d.candidate.patchSha256,
    createHash("sha256").update(d.artifact.patch).digest("hex"),
  );
  assert.match(d.artifact.patch, /^-broken\n\+fixed/m);
  assert.deepEqual(d.evidence.checksPass, ["npm test"]);
  assert.equal(await readFile(join(f.repo, "value.txt"), "utf8"), "later\n");
  f.claim.task.proposal = { candidate: d.candidate };
  const p = await f.engine.prepareExecution(f.claim, d.artifact);
  assert.deepEqual(p.files, [
    { path: "value.txt", mode: "100644", content: "fixed\n" },
  ]);
  await p.cleanup();
});
test("approval diff displays changed UTF-8 lines even when Git attributes disable diff", async (t) => {
  const f = await fixture(t, {
    generate: async () => ({
      summary: "Repair value",
      changes: [{ path: "value.txt", content: "fixed\n" }],
    }),
  });
  await writeFile(join(f.repo, ".gitattributes"), "value.txt -diff\n");
  f.git("add", ".gitattributes");
  f.git("commit", "-qm", "disable textual diff");
  moveBase(f);
  const d = await f.engine.diagnose(f.claim);
  assert.deepEqual(d.diff, [
    {
      path: "value.txt",
      additions: 1,
      deletions: 1,
      lines: [
        { type: "remove", content: "later" },
        { type: "add", content: "fixed" },
      ],
    },
  ]);
  f.claim.task.proposal = { candidate: d.candidate };
  const p = await f.engine.prepareExecution(f.claim, d.artifact);
  assert.equal(p.files[0].content, "fixed\n");
  await p.cleanup();
});
test("approval and replay read only the exact changed filename, not its glob matches", async (t) => {
  const path = "[ID].js";
  const f = await fixture(t, {
    generate: async () => ({
      summary: "Repair bracketed file",
      changes: [{ path, content: "fixed\n" }],
    }),
    runCheck: async ({ cwd }) => ({
      exitCode: (await readFile(join(cwd, path), "utf8")) === "fixed\n" ? 0 : 1,
    }),
  });
  await writeFile(join(f.repo, path), "broken\n");
  await writeFile(join(f.repo, "I.js"), "untouched\n");
  f.git("add", "-A");
  f.git("commit", "-qm", "track literal and matching filenames");
  moveBase(f);
  const d = await f.engine.diagnose(f.claim);
  assert.deepEqual(
    d.diff.map((file) => file.path),
    [path],
  );
  f.claim.task.proposal = { candidate: d.candidate };
  const p = await f.engine.prepareExecution(f.claim, d.artifact);
  assert.deepEqual(p.files, [{ path, mode: "100644", content: "fixed\n" }]);
  await p.cleanup();
});
test("rejects non-reproducing baseline without asking model", async (t) => {
  let called = false;
  const f = await fixture(t, {
    runCheck: async () => ({ exitCode: 0 }),
    generate: async () => {
      called = true;
    },
  });
  await assert.rejects(f.engine.diagnose(f.claim), /reproduce/i);
  assert.equal(called, false);
});
for (const [size, exitCode, code] of [
  [4000, 7, "MODEL_NO_CANDIDATE"],
  [4000, 0, "BASELINE_NOT_REPRODUCED"],
  [4001, 7, "BASELINE_EVIDENCE_TOO_LARGE"],
]) {
  test(`no candidate preserves only complete baseline evidence: ${code}`, async (t) => {
    const generate = t.mock.fn(async () => ({
      summary: "private model response",
      changes: [],
    }));
    const f = await fixture(t, {
      generate,
      runCheck: async ({ id }) => ({
        exitCode: id.startsWith("test") ? exitCode : 0,
        stdout: "private stdout",
        stderr: "private stderr",
      }),
    });
    f.claim.lease = claim().lease;
    const receipts = [];
    const worker = createWorkerRuntime(
      {
        ...config(),
        repository: f.config.repository,
        heartbeatIntervalMs: 30000,
      },
      {
        engine: f.engine,
        journal: memory(),
        publisher: {
          readBase: async () => f.claim.task.task.payload.context.commitSha,
        },
        client: {
          claim: async () => f.claim,
          complete: async (_, body) => receipts.push(body.result),
        },
      },
    );
    const ids = Array.from({ length: 15 }, (_, i) =>
      String(i).padEnd(227, "x"),
    );
    ids.push("test".padEnd(size === 4000 ? 226 : 227, "x"));
    f.claim.context.safety.requiredChecks = ids;
    f.config.checks.commands = Object.fromEntries(
      ids.map((id) => [id, ["test"]]),
    );
    const expected = ids.map((id, i) => ({
      id,
      exitCode: i === 15 ? exitCode : 0,
    }));
    assert.equal(JSON.stringify(expected).length, size);
    assert.deepEqual(await worker.runOnce(), { stopped: true });
    const receipt = receipts.at(-1);
    assert.equal(
      generate.mock.callCount(),
      code === "MODEL_NO_CANDIDATE" ? 1 : 0,
    );
    assert.equal(receipt.error.code, code);
    assert.deepEqual(receipt.logs, []);
    assert.doesNotMatch(JSON.stringify(receipt), /private/);
    if (size === 4000) {
      assert.deepEqual(
        JSON.parse(receipt.evidence.beforeState.summary),
        expected,
      );
    } else {
      assert.deepEqual(receipt.evidence, {});
    }
  });
}

test("an admissible long baseline keeps the trace inside the Hub limit", async (t) => {
  const f = await fixture(t);
  const ids = Array.from(
    { length: 16 },
    (_, i) => "x".repeat(222) + String(i).padStart(2, "0"),
  );
  f.claim.context.safety.requiredChecks = ids;
  f.config.checks.commands = Object.fromEntries(
    ids.map((id) => [id, ["test"]]),
  );
  const result = await f.engine.diagnose(f.claim);
  assert.ok(result.evidence.beforeState.summary.length <= 4000);
  assert.deepEqual(
    JSON.parse(result.evidence.beforeState.summary).map((x) => x.id),
    ids,
  );
  const { readTrace } =
    await import("../apps/healing-hub/src/console-domain.mjs");
  assert.equal(readTrace(result.trace)[0].id, "worker.baseline-reproduced.v1");
});

test("explicit manual, empty or mismatched Hub findings stop before model use", async (t) => {
  let calls = 0;
  const f = await fixture(t, {
    generate: async () => {
      calls++;
      throw Error("unexpected model");
    },
  });
  const source = f.claim.task.task.payload.context.source;
  Object.assign(source, {
    eventId: "a".repeat(64),
    buildNumber: 8,
    result: "FAILURE",
  });
  const finding = {
    ruleId: "jenkins.verified-failure.v1",
    type: "ci-failure",
    confidence: "high",
    repairability: "requires-reproduction",
    evidence: source,
  };
  for (const value of [
    [],
    [{ ...finding, confidence: "low", repairability: "manual" }],
    [{ ...finding, evidence: { ...source, commitSha: "b".repeat(40) } }],
    [{ ...finding, evidence: { ...source, eventId: "b".repeat(64) } }],
  ]) {
    f.claim.task.findings = value;
    await assert.rejects(f.engine.diagnose(f.claim), /manual triage/);
  }
  assert.equal(calls, 0);
});

test("only failed baseline checks produce findings, with or without Hub triage", async (t) => {
  const requests = [];
  const f = await fixture(t, {
    runCheck: async ({ id, cwd }) => {
      const baseline =
        (await readFile(join(cwd, "value.txt"), "utf8")) === "broken\n";
      const exitCode = baseline ? { lint: 0, test: 1, build: 124 }[id] : 0;
      return { exitCode, stdout: exitCode ? "failed" : "passing output" };
    },
    generate: async (request) => {
      requests.push(request);
      return {
        summary: "Repair value",
        changes: [{ path: "value.txt", content: "fixed\n" }],
      };
    },
  });
  f.config.checks.commands = {
    lint: ["lint"],
    test: ["test"],
    build: ["build"],
  };
  f.claim.context.safety.requiredChecks = ["lint", "test", "build"];
  const hub = {
    ruleId: "jenkins.verified-failure.v1",
    type: "ci-failure",
    confidence: "high",
    repairability: "requires-reproduction",
    evidence: {
      eventId: "a".repeat(64),
      commitSha: f.claim.task.task.payload.context.commitSha,
      buildNumber: 27,
      result: "FAILURE",
    },
  };
  Object.assign(f.claim.task.task.payload.context.source, hub.evidence);
  for (const hubFindings of [[], [hub]]) {
    if (hubFindings.length)
      f.claim.task.findings = [
        {
          ...hub,
          internal: "private",
          evidence: { ...hub.evidence, raw: "private" },
        },
      ];
    const d = await f.engine.diagnose(f.claim);
    assert.deepEqual(d.evidence.checksPass, ["lint", "test", "build"]);
    const baseline = [
      { id: "lint", exitCode: 0 },
      { id: "test", exitCode: 1 },
      { id: "build", exitCode: 124 },
    ];
    assert.deepEqual(JSON.parse(d.evidence.beforeState.summary), baseline);
    const request = requests.at(-1);
    assert.deepEqual(request.hubFindings, hubFindings);
    assert.deepEqual(
      request.findings,
      baseline.slice(1).map(({ id, exitCode }) => ({
        ruleId: "worker.baseline-reproduced.v1",
        type: "check-failure",
        confidence: "high",
        repairability: "candidate",
        evidence: { checkId: id, exitCode },
      })),
    );
    assert.deepEqual(
      request.failures.map((r) => r.id),
      ["test", "build"],
    );
    assert.doesNotMatch(JSON.stringify(request), /passing output|private/);
  }
  assert.equal(requests.length, 2);
});

for (const exitCode of [125, 126, 127, 128, 137, 255]) {
  test(`baseline exit ${exitCode} overrides a previous failure and stops before generation`, async (t) => {
    const checked = [];
    const generate = t.mock.fn();
    const f = await fixture(t, {
      generate,
      runCheck: async ({ id }) => {
        checked.push(id);
        return { exitCode: id === "broken" ? 1 : exitCode };
      },
    });
    f.config.checks.commands = { broken: ["a"], abnormal: ["b"], later: ["c"] };
    f.claim.context.safety.requiredChecks = ["broken", "abnormal", "later"];
    const onBaseline = t.mock.fn();
    await assert.rejects(
      f.engine.diagnose(f.claim, { onBaseline }),
      /Baseline execution requires manual triage/,
    );
    assert.equal(onBaseline.mock.callCount(), 0);
    assert.equal(generate.mock.callCount(), 0);
    assert.deepEqual(checked, ["broken", "abnormal"]);
  });
}

function dockerFixture(t, docker, generate) {
  return fixture(t, {
    generate,
    runCheck: undefined,
    runCommand: (command, ...args) =>
      command === "docker"
        ? docker.runCommand(command, ...args)
        : runCommand(command, ...args),
  });
}

test("Docker baseline reserved exits require manual triage, but launch failures stay distinct", async (t) => {
  const docker = createDockerTransport();
  const generate = t.mock.fn();
  const f = await dockerFixture(t, docker, generate);
  for (const workloadExitCode of [125, 126, 127, 137]) {
    docker.control.workloadExitCode = workloadExitCode;
    await assert.rejects(
      f.engine.diagnose(f.claim),
      /Baseline execution requires manual triage/,
    );
    assert.equal(docker.containers.size, 0);
  }
  for (const control of [
    { workloadExitCode: 1, startExitCode: 127 },
    { skipExecution: true, startExitCode: 125 },
    { createExitCode: 125 },
  ]) {
    const docker = createDockerTransport();
    const f = await dockerFixture(t, docker, generate);
    Object.assign(docker.control, control);
    await assert.rejects(
      f.engine.diagnose(f.claim),
      /Docker check could not start/,
    );
    assert.equal(docker.containers.size, 0);
  }
  assert.equal(generate.mock.callCount(), 0);
});

test("a verified reserved Docker candidate exit keeps its original error", async (t) => {
  const docker = createDockerTransport();
  docker.control.workloadExitCode = 1;
  const f = await dockerFixture(t, docker, async () => {
    docker.control.workloadExitCode = 127;
    return {
      summary: "Repair value",
      changes: [{ path: "value.txt", content: "fixed\n" }],
    };
  });
  await assert.rejects(f.engine.diagnose(f.claim), {
    message: "Docker check could not start",
    code: "CHECK_RESERVED_EXIT",
    exitCode: 127,
  });
  assert.equal(docker.containers.size, 0);
});

test("an abnormal candidate exit still fails candidate verification", async (t) => {
  let calls = 0;
  const f = await fixture(t, {
    runCheck: async () => ({ exitCode: calls++ === 0 ? 1 : 137 }),
  });
  await assert.rejects(
    f.engine.diagnose(f.claim),
    /Candidate required checks failed/,
  );
  assert.equal(calls, 2);
});

test("checks may not change source files or implant executable Git configuration", async (t) => {
  for (const metadata of [false, true]) {
    const f = await fixture(t, {
      runCheck: async ({ cwd }) => {
        await writeFile(
          join(cwd, metadata ? ".git/config" : "value.txt"),
          metadata
            ? "[core]\n fsmonitor = touch /tmp/worker-compromised\n"
            : "mutated\n",
        );
        return { exitCode: 1 };
      },
    });
    await assert.rejects(f.engine.diagnose(f.claim), /modified|metadata/i);
  }
});
test("rejects malformed, unsafe, duplicate and protected model changes", async (t) => {
  for (const changes of [
    [{ path: "../escape", content: "x" }],
    [{ path: ".git/config", content: "x" }],
    [{ path: "deploy/prod", content: "x" }],
    [
      { path: "value.txt", content: "x" },
      { path: "value.txt", content: "y" },
    ],
    [{ path: "value.txt", content: "\u0000" }],
  ]) {
    const f = await fixture(t, {
      generate: async () => ({ summary: "bad", changes }),
    });
    await assert.rejects(f.engine.diagnose(f.claim));
  }
});
test("context can read edit-only lockfiles from configuration and failure output", async (t) => {
  const f = await fixture(t);
  const path = "package-lock.json";
  const content = "{}\n";
  await writeFile(join(f.repo, path), content);
  f.git("add", path);
  const safety = { protectedPaths: [path], editOnlyPaths: [path] };
  for (const policy of [safety, { protectedPaths: ["deploy/"] }]) {
    assert.deepEqual(
      await collectContext(f.repo, { configPaths: [path], safety: policy }),
      [{ path, content }],
    );
  }
  assert.deepEqual(
    await collectContext(f.repo, {
      failures: [{ exitCode: 1, stderr: "./package-lock.json:1" }],
      git: (_, args) => f.git(...args),
      safety,
    }),
    [{ path, content }],
  );
  await assert.rejects(
    applyChanges(f.repo, [{ path, content: "changed" }], safety),
    /Protected file path/,
  );
});
test("context keeps original exclusions and honors both Hub policy formats", async (t) => {
  const f = await fixture(t);
  const read = (path, safety) =>
    collectContext(f.repo, { configPaths: [path], safety });
  for (const path of [
    ".git/config",
    "nested/.GiT/HEAD",
    ".env",
    ".gitattributes",
    ".gitmodules",
    "Jenkinsfile",
    ".github/workflows/ci.yml",
  ]) {
    await assert.rejects(
      read(path, { protectedPaths: [], editOnlyPaths: [] }),
      /(?:Unsafe|Protected(?: credential)?) file path/,
      path,
    );
  }
  const protectedPaths = ["deploy/", "package-lock.json"];
  for (const path of ["deploy/release.yml", "package-lock.json"]) {
    await assert.rejects(read(path, { protectedPaths }), /Protected file path/);
    await assert.rejects(
      read(path, { protectedPaths, editOnlyPaths: [] }),
      /Protected file path/,
    );
  }
});
test("workspace edits enforce mandatory and additional protected paths", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "worker-edits-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const noExtras = { protectedPaths: [] };
  const safety = { protectedPaths: ["deploy/"] };
  for (const path of [
    ".git/config",
    "nested/.GiT/HEAD",
    ".gitmodules",
    "app/.GitModules",
    ".gitattributes",
    "src/.GITATTRIBUTES",
    ".github/workflows/ci.yml",
    ".GitHub/Workflows/build.yml",
    "Jenkinsfile",
    "jenkinsFILE",
    ".gitlab-ci.yml",
    ".GITLAB-CI.YML",
    "package-lock.json",
    "app/Package-Lock.JSON",
    "pnpm-lock.yaml",
    "app/PNPM-LOCK.YAML",
    "yarn.lock",
    "app/Yarn.Lock",
  ]) {
    await t.test(path, async () => {
      const file = join(cwd, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, "original");
      await assert.rejects(
        applyChanges(cwd, [{ path, content: "changed" }], noExtras),
        /(?:Unsafe|Protected) file path/,
      );
      await assert.rejects(
        applyChanges(cwd, [{ path, content: null }], safety),
        /(?:Unsafe|Protected) file path/,
      );
      assert.equal(await readFile(file, "utf8"), "original");
    });
  }
  await t.test("custom directory blocks file creation", async () => {
    const path = "deploy/release.yml";
    await assert.rejects(
      applyChanges(cwd, [{ path, content: "changed" }], safety),
      /Protected file path/,
    );
    await assert.rejects(readFile(join(cwd, path)), { code: "ENOENT" });
  });
  await t.test("similar ordinary filenames remain editable", async () => {
    const path = "deployment/yarn.lock.md";
    await applyChanges(cwd, [{ path, content: "original" }], safety);
    await applyChanges(cwd, [{ path, content: "fixed" }], safety);
    assert.equal(await readFile(join(cwd, path), "utf8"), "fixed");
  });
});
test("artifact tampering, missing manifest and stale approved identities fail before checks", async (t) => {
  const f = await fixture(t);
  const d = await f.engine.diagnose(f.claim);
  f.claim.task.proposal = { candidate: d.candidate };
  for (const artifact of [
    undefined,
    { ...d.artifact, patch: d.artifact.patch + "corruption" },
    { ...d.artifact, candidate: { ...d.candidate, treeSha: "0".repeat(40) } },
    {
      ...d.artifact,
      files: [{ path: "value.txt", mode: "100644", content: "tampered" }],
    },
  ])
    await assert.rejects(f.engine.prepareExecution(f.claim, artifact));
  f.claim.task.proposal.candidate = {
    ...d.candidate,
    baseCommitSha: "a".repeat(40),
  };
  await assert.rejects(f.engine.prepareExecution(f.claim, d.artifact));
});
test("model cannot supply check claims and symlink context is rejected", async (t) => {
  const f = await fixture(t, {
    generate: async () => ({
      summary: "fake",
      changes: [{ path: "value.txt", content: "fixed\n" }],
      checksPass: ["npm test"],
    }),
  });
  await assert.rejects(f.engine.diagnose(f.claim));
  await symlink("/etc/passwd", join(f.repo, "link"));
  f.git("add", "link");
  f.git("commit", "-qm", "symlink");
  moveBase(f);
  await assert.rejects(f.engine.diagnose(f.claim), /symlink|regular|mode/i);
});
test("tampered metadata is rejected before any subsequent Git command can invoke its helper", async (t) => {
  const f = await fixture(t);
  const sentinel = join(f.root, "helper-ran");
  const helper = join(f.root, "evil-helper");
  await writeFile(helper, `#!/bin/sh\ntouch '${sentinel}'\n`, { mode: 0o755 });
  const { createWorkspaceEngine } = await import(modulePath);
  const engine = createWorkspaceEngine(f.config, {
    generate: async () => {
      throw new Error("must not generate");
    },
    runCheck: async ({ cwd }) => {
      await writeFile(
        join(cwd, ".git/config"),
        `[core]\nfsmonitor = ${helper}\n`,
      );
      return { exitCode: 1 };
    },
  });
  await assert.rejects(engine.diagnose(f.claim), /metadata/);
  await assert.rejects(readFile(sentinel), { code: "ENOENT" });
});
test("unregistered checks and changed source reject before model invocation", async (t) => {
  const f = await fixture(t);
  f.claim.context.safety.requiredChecks = ["npm test; touch /tmp/escape"];
  await assert.rejects(f.engine.diagnose(f.claim), /Unregistered/);
  f.claim.context.safety.requiredChecks = ["npm test"];
  f.claim.task.task.payload.context.source.commitSha = "1".repeat(40);
  await assert.rejects(f.engine.diagnose(f.claim), /source/);
});
test("rejects invalid Unicode replacement and non-UTF-8 baseline bytes", async (t) => {
  const f = await fixture(t, {
    generate: async () => ({
      summary: "bad unicode",
      changes: [{ path: "value.txt", content: "\ud800" }],
    }),
  });
  await assert.rejects(f.engine.diagnose(f.claim), /UTF/);
  await writeFile(join(f.repo, "value.txt"), Buffer.from([0xff, 10]));
  f.git("commit", "-qam", "binary");
  moveBase(f);
  await assert.rejects(f.engine.diagnose(f.claim), /UTF/);
});
test("candidate failures are not promoted and oversized context is rejected", async (t) => {
  const f = await fixture(t, { runCheck: async () => ({ exitCode: 1 }) });
  await assert.rejects(f.engine.diagnose(f.claim), /required checks/);
  await writeFile(join(f.repo, "value.txt"), "x".repeat(128 * 1024 + 1));
  f.git("commit", "-qam", "large");
  moveBase(f);
  await assert.rejects(f.engine.diagnose(f.claim), /context.*limit/);
});
test("source Git config and host credentials are never copied to checkout", async (t) => {
  const f = await fixture(t);
  f.git("config", "credential.helper", "dangerous-helper");
  f.git("config", "core.fsmonitor", "/nonexistent-helper");
  let calls = 0;
  const { createWorkspaceEngine } = await import(modulePath);
  const engine = createWorkspaceEngine(f.config, {
    generate: async () => ({
      summary: "fix",
      changes: [{ path: "value.txt", content: "fixed\n" }],
    }),
    runCheck: async ({ cwd }) => {
      assert.doesNotMatch(
        await readFile(join(cwd, ".git/config"), "utf8"),
        /dangerous-helper|nonexistent-helper/,
      );
      return { exitCode: calls++ === 0 ? 1 : 0 };
    },
  });
  await engine.diagnose(f.claim);
});
test("renames are rejected even when expressed as structured deletion and addition", async (t) => {
  const f = await fixture(t, {
    generate: async () => ({
      summary: "rename",
      changes: [
        { path: "value.txt", content: null },
        { path: "renamed.txt", content: "broken\n" },
      ],
    }),
  });
  await assert.rejects(f.engine.diagnose(f.claim), /rename/i);
});
test("published files retain UTF-8 BOM, missing final newline and executable mode", async (t) => {
  const f = await fixture(t, {
    generate: async ({ context }) => {
      assert.equal(context[0].content, "\ufeffbroken");
      return {
        summary: "fix exact text",
        changes: [{ path: "value.txt", content: "\ufefffixed" }],
      };
    },
    runCheck: async ({ cwd }) => ({
      exitCode:
        (await readFile(join(cwd, "value.txt"), "utf8")) === "\ufefffixed"
          ? 0
          : 1,
    }),
  });
  await writeFile(join(f.repo, "value.txt"), "\ufeffbroken");
  await chmod(join(f.repo, "value.txt"), 0o755);
  f.git("add", "value.txt");
  f.git("commit", "-qm", "BOM source");
  moveBase(f);
  const d = await f.engine.diagnose(f.claim);
  assert.equal(d.artifact.files[0].content, "\ufefffixed");
  assert.equal(d.artifact.files[0].mode, "100755");
  f.claim.task.proposal = { candidate: d.candidate };
  const prepared = await f.engine.prepareExecution(f.claim, d.artifact);
  assert.deepEqual(prepared.files, d.artifact.files);
  await prepared.cleanup();
});

for (const [attribute, content] of [
  ["text eol=crlf", "fixed\r\n"],
  ["working-tree-encoding=ISO-8859-1", "fixé\n"],
]) {
  test(`rejects publisher bytes transformed by Git ${attribute}`, async (t) => {
    let checkCalls = 0;
    const f = await fixture(t, {
      generate: async () => ({
        summary: "Fix value",
        changes: [{ path: "value.txt", content }],
      }),
      runCheck: async () => ({ exitCode: checkCalls++ === 0 ? 1 : 0 }),
    });
    await writeFile(join(f.repo, ".gitattributes"), `value.txt ${attribute}\n`);
    await writeFile(join(f.repo, "value.txt"), "broken\n");
    f.git("add", ".");
    f.git("commit", "-qm", "attribute fixture");
    moveBase(f);
    await assert.rejects(
      f.engine.diagnose(f.claim),
      /bytes.*blob|transformation/i,
    );
    assert.equal(checkCalls, 1, "reject divergence before candidate checks");
  });
}
test("saved CRLF artifact cannot replay publisher bytes different from its approved blob", async (t) => {
  let checkCalls = 0;
  const f = await fixture(t, {
    runCheck: async () => {
      checkCalls++;
      return { exitCode: 0 };
    },
  });
  await writeFile(join(f.repo, ".gitattributes"), "value.txt text eol=crlf\n");
  await writeFile(join(f.repo, "value.txt"), "broken\n");
  f.git("add", ".");
  f.git("commit", "-qm", "attribute baseline");
  moveBase(f);
  const base = f.claim.task.task.payload.context.commitSha;
  await writeFile(join(f.repo, "value.txt"), "fixed\r\n");
  f.git("add", "value.txt");
  const patch = execFileSync(
    "git",
    [
      "diff",
      "--cached",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--full-index",
      "--binary",
      base,
      "--",
    ],
    { cwd: f.repo, encoding: "utf8" },
  );
  const patchSha256 = createHash("sha256").update(patch).digest("hex");
  const candidate = {
    version: 2,
    baseCommitSha: base,
    patchSha256,
    artifactId: patchSha256,
    treeSha: f.git("write-tree"),
  };
  const artifact = {
    candidate,
    patch,
    files: [{ path: "value.txt", mode: "100644", content: "fixed\r\n" }],
    diff: [
      {
        path: "value.txt",
        additions: 1,
        deletions: 1,
        lines: [
          { type: "remove", content: "broken" },
          { type: "add", content: "fixed" },
        ],
      },
    ],
  };
  f.claim.task.proposal = { candidate };
  await assert.rejects(
    f.engine.prepareExecution(f.claim, artifact),
    /bytes.*blob|transformation/i,
  );
  assert.equal(checkCalls, 0);
});

for (const path of [
  ".env",
  "config/.env.production",
  ".aws/credentials",
  "config/service-account.json",
  "keys/client.pem",
  ".npmrc",
]) {
  test(`credential path ${path} cannot enter model context or artifacts with empty caller protection`, async (t) => {
    let generated = false;
    const f = await fixture(t, {
      generate: async () => {
        generated = true;
        return {
          summary: "Fix",
          changes: [{ path: "value.txt", content: "fixed\n" }],
        };
      },
    });
    await mkdir(join(f.repo, path.split("/").slice(0, -1).join("/")), {
      recursive: true,
    });
    await writeFile(join(f.repo, path), "API_TOKEN=fixture-secret\n");
    f.git("add", ".");
    f.git("commit", "-qm", "credential fixture");
    moveBase(f);
    f.claim.context.safety.protectedPaths = [];
    f.config.model.contextPaths = [path];
    await assert.rejects(f.engine.diagnose(f.claim), /protected|credential/i);
    assert.equal(
      generated,
      false,
      "credential context must never reach generator",
    );
    f.config.model.contextPaths = [];
    let checks = 0;
    const { createWorkspaceEngine } = await import(modulePath);
    const changed = createWorkspaceEngine(f.config, {
      generate: async () => ({
        summary: "Rewrite credential",
        changes: [{ path, content: "changed\n" }],
      }),
      runCheck: async () => ({ exitCode: checks++ === 0 ? 1 : 0 }),
    });
    await assert.rejects(changed.diagnose(f.claim), /protected|credential/i);
    assert.equal(
      checks,
      1,
      "no candidate check or artifact after forbidden change",
    );
  });
}

test("baseline failure output auto-loads referenced tracked files into model context without exposing credentials", async (t) => {
  let receivedContext = null;
  let runCount = 0;
  const f = await fixture(t, {
    generate: async ({ context }) => {
      receivedContext = context;
      return {
        summary: "Fix broken value referenced in check output",
        changes: [{ path: "value.txt", content: "fixed\n" }],
      };
    },
    runCheck: async ({ cwd }) => {
      const current = await readFile(join(cwd, "value.txt"), "utf8");
      if (runCount++ === 0 || current !== "fixed\n") {
        return {
          exitCode: 1,
          stdout:
            "/workspace/value.txt(1,1): error TS1234: broken\n./.env:1: secret\nmissing/nope.ts:2:1\n",
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "ok\n", stderr: "" };
    },
  });
  await writeFile(join(f.repo, ".env"), "SECRET_KEY=do-not-leak\n");
  f.git("add", ".");
  f.git("commit", "-qm", "add tracked secret fixture");
  moveBase(f);
  f.config.model.contextPaths = [];
  const d = await f.engine.diagnose(f.claim);
  assert.deepEqual(
    receivedContext.map((item) => item.path),
    ["value.txt"],
  );
  assert.equal(receivedContext[0].content, "later\n");
  assert.equal(d.diff.length, 1);
  assert.equal(d.diff[0].path, "value.txt");
});
