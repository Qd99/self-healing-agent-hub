import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  measure,
  defaultPolicy,
} from "../apps/healing-hub/src/test-retention.mjs";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
const token = "fixture-independent-runner-token";
const content = 'throw Error("私有源码_SENTINEL");\n';
const evidence = {
  passed: true,
  durationMs: 100,
  coveredLines: ["src/cart.js:2"],
  coveredBranches: ["src/cart.js:2:0:1"],
  killedMutants: ["m1"],
  survivedMutants: ["m2"],
};
const report = {
  projectId: "p",
  repo: "owner/repo",
  requestId: "run-1",
  baselineSha: "a".repeat(40),
  policyVersion: 0,
  test: {
    path: "tests/cart.test.mjs",
    content,
    sha256: createHash("sha256").update(content).digest("hex"),
  },
  baseline: evidence,
  candidate: {
    ...evidence,
    durationMs: 30200,
    coveredLines: [...evidence.coveredLines, "src/cart.js:3"],
    killedMutants: ["m2", "m1"],
    survivedMutants: [],
  },
};
const decision = {
  id: "b1535f39-63ac-4b3b-9ee0-7377fa5432be",
  retained: true,
  reasons: [],
  warning: true,
  metrics: {
    passed: true,
    newLines: 1,
    newBranches: 0,
    newKills: 1,
    survivors: 1,
    lostCoverage: 0,
    revived: 0,
    baselineMs: 100,
    candidateMs: 30200,
  },
  addedMs: 30100,
};

const receipt = {
  ...decision,
  fingerprint: measure(report).fingerprint,
  policy: defaultPolicy,
};

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "qa-retention-"));
  const config = join(dir, "config.json");
  const file = join(dir, "report.json");
  const requests = [];
  const server = createServer(async (req, res) => {
    let data = "";
    req.setEncoding("utf8");
    for await (const chunk of req) data += chunk;
    requests.push({
      method: req.method,
      url: req.url,
      auth: req.headers.authorization,
      body: JSON.parse(data),
    });
    res.writeHead(options.status, {
      "Content-Type": "application/json",
      Location: "/unexpected",
    });
    res.end(options.response);
  });
  t.after(async () => {
    server.close();
    await rm(dir, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const hub = "http://127.0.0.1:" + server.address().port + "/";
  const options = {
    hub,
    requests,
    dir,
    status: 200,
    response: JSON.stringify({
      ...receipt,
      test: report.test,
      metrics: { ...decision.metrics, content, [content]: 42 },
    }),
    async cli({
      input = JSON.stringify(report),
      settings = { hub },
      credential = token,
      args = ["--test-retention", file],
      npm = false,
    } = {}) {
      await writeFile(config, JSON.stringify(settings));
      await writeFile(file, input);
      const command = npm
        ? ["run", "workbench:advanced", "--"]
        : [join(root, "scripts/advanced-runner.mjs")];
      const result = await run(
        npm ? "npm" : process.execPath,
        [...command, "--config", config, ...args],
        {
          cwd: npm ? root : dir,
          timeout: 5000,
          env: {
            PATH: process.env.PATH,
            HUB_QA_RUNNER_TOKEN: credential,
            npm_config_offline: "true",
            npm_config_loglevel: "silent",
          },
        },
      ).then(
        (output) => ({ ...output, code: 0 }),
        (error) => error,
      );
      assert.doesNotMatch(
        result.stdout + result.stderr,
        /SENTINEL|fixture-independent-runner-token/,
      );
      return result;
    },
  };
  return options;
}

test("npm retention posts inline UTF-8 evidence once and warns without changing success", async (t) => {
  const f = await fixture(t);
  const { code, stdout, stderr } = await f.cli({ npm: true });
  assert.equal(code, 0, stderr);
  assert.deepEqual(f.requests, [
    {
      method: "POST",
      url: "/api/healing/advanced/runner/test-retention",
      auth: "Bearer " + token,
      body: report,
    },
  ]);
  assert.deepEqual(JSON.parse(stdout), decision);
  assert.match(stderr, /duration.*30100 ms/i);
});

test("filtered decision exits 2 without warning, even with a normal runner config", async (t) => {
  const f = await fixture(t);
  const noGain = {
    ...report,
    candidate: {
      ...report.candidate,
      durationMs: 110,
      coveredLines: evidence.coveredLines,
    },
  };
  const filtered = {
    ...decision,
    retained: false,
    reasons: ["NO_COVERAGE_GAIN"],
    metrics: { ...decision.metrics, newLines: 0, candidateMs: 110 },
    warning: false,
    addedMs: 10,
  };
  f.response = JSON.stringify({
    ...filtered,
    policy: defaultPolicy,
    fingerprint: measure(noGain).fingerprint,
  });
  const settings = { hub: f.hub, profiles: [], worker: "qa", dataDir: f.dir };
  const { code, stdout, stderr } = await f.cli({
    settings,
    input: JSON.stringify(noGain),
  });
  assert.equal(code, 2, stderr);
  assert.deepEqual(JSON.parse(stdout), filtered);
  assert.equal(stderr, "");
  assert.deepEqual(
    f.requests.map((r) => r.url),
    ["/api/healing/advanced/runner/test-retention"],
  );
});

test("invalid evidence, credentials, endpoints and conflicting modes never submit", async (t) => {
  const f = await fixture(t);
  for (const input of [
    '{"content":"SENTINEL",}',
    JSON.stringify({ ...report, test: { path: report.test.path } }),
    JSON.stringify({
      ...report,
      test: { ...report.test, sha256: "0".repeat(64) },
    }),
    JSON.stringify({
      ...report,
      candidate: evidence,
      baseline: { ...evidence, survivedMutants: [] },
    }),
    JSON.stringify({ ...report, baselineSha: "abc" }),
    JSON.stringify({
      ...report,
      candidate: { ...evidence, coveredLines: "line" },
    }),
    JSON.stringify({ ...report, requestId: "x".repeat(951 * 1024) }),
  ]) {
    assert.equal((await f.cli({ input })).code, 1);
  }
  for (const options of [
    { credential: "short" },
    { settings: { hub: f.hub + "?secret=1" } },
    { args: ["--test-retention"] },
    {
      args: ["--test-retention", "report.json", "--print-profiles"],
      settings: { hub: f.hub, profiles: [] },
    },
  ]) {
    assert.equal((await f.cli(options)).code, 1);
  }
  assert.equal(f.requests.length, 0);
});

test("HTTP errors, redirects and malformed decisions fail closed without echoing payloads", async (t) => {
  const f = await fixture(t);
  for (const [status, response] of [
    [403, content],
    [307, JSON.stringify(receipt)],
    [200, "SENTINEL invalid JSON"],
    [200, JSON.stringify({ ...receipt, retained: "false" })],
    [200, JSON.stringify({ ...receipt, reasons: [report.test] })],
    [200, JSON.stringify({ ...receipt, reasons: [content] })],
    [200, JSON.stringify({ ...receipt, warning: "false" })],
    [200, JSON.stringify({ ...receipt, extra: "x".repeat(1024 * 1024) })],
  ]) {
    f.status = status;
    f.response = response;
    const result = await f.cli();
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
  }
  assert.equal(f.requests.length, 8);
});

test("the runner rejects a mismatched report or an inconsistent positive decision", async (t) => {
  const f = await fixture(t);
  for (const mismatch of [
    { fingerprint: "0".repeat(64) },
    { policy: { ...defaultPolicy, version: 2 } },
    { metrics: { ...decision.metrics, newKills: 0 } },
    { reasons: ["NO_NEW_KILLS"] },
    { warning: false },
  ]) {
    f.response = JSON.stringify({ ...receipt, ...mismatch });
    const result = await f.cli();
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
  }
});

test("regular profile printing and one-shot claim keep their original behavior", async (t) => {
  const f = await fixture(t);
  const settings = { hub: f.hub, profiles: [], worker: "qa", dataDir: f.dir };
  const printed = await f.cli({
    settings,
    args: ["--print-profiles"],
    credential: "",
  });
  assert.equal(printed.code, 0, printed.stderr);
  assert.deepEqual(JSON.parse(printed.stdout), []);
  f.response = JSON.stringify({ job: null });
  const once = await f.cli({ settings, args: ["--once"] });
  assert.equal(once.code, 0, once.stderr);
  assert.deepEqual(
    f.requests.map(({ url, body }) => [url, body]),
    [["/api/healing/advanced/runner/claim", { worker: "qa", profiles: [] }]],
  );
});
