import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { format } from "node:util";
import { loadConfig, pollOnce, saveConfig } from "../apps/agent-daemon/src/index.mjs";

const config = { hubUrl: "https://hub.invalid", agentName: "fixture", nodeCredential: "PRIVATE_NODE" };
const model = { provider: "PRIVATE_PROVIDER", model: "PRIVATE_MODEL", apiKey: "PRIVATE_KEY", keyStatus: "active" };
const run = { id: "run-0001", task: "PRIVATE_TASK\n第二行", model: model.model };
const detail = [run.task, config.nodeCredential, model.apiKey, model.model].join(" ");
const privateText = /PRIVATE_|第二行/;

async function configFile(t) {
  const dir = await mkdtemp(join(tmpdir(), "heal-agent-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return saveConfig(config, join(dir, "config.json"));
}

async function poll(t, { execute, failAt } = {}) {
  const path = await configFile(t);
  const previous = process.env.HEAL_AGENT_CONFIG;
  process.env.HEAL_AGENT_CONFIG = path;
  t.after(() => {
    if (previous === undefined) delete process.env.HEAL_AGENT_CONFIG;
    else process.env.HEAL_AGENT_CONFIG = previous;
  });
  const lines = [];
  for (const method of ["log", "error", "warn"])
    t.mock.method(console, method, (...args) => lines.push(format(...args)));
  const reports = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url.pathname.endsWith("/model-config")) {
      assert.equal(options.headers.Authorization, `Bearer ${config.nodeCredential}`);
      return Response.json({ config: model });
    }
    const { nodeCredential, ...body } = JSON.parse(options.body);
    assert.equal(nodeCredential, config.nodeCredential);
    if (url.pathname.endsWith("/heartbeat")) return Response.json({});
    if (url.pathname.endsWith("/claim")) return Response.json({ runs: [run] });
    assert.equal(url.pathname, `/api/healing/superagent/node/runs/${run.id}/report`);
    reports.push(body);
    if (body.status === failAt) return Response.json({ error: { message: detail } }, { status: 503 });
    return Response.json({});
  });
  assert.equal(await pollOnce(config, { execute }), 1);
  assert.deepEqual((await loadConfig(path)).modelConfig, model);
  const logs = lines.join("\n");
  assert.doesNotMatch(logs, privateText);
  return { logs, reports };
}

test("default daemon logs run identity and acknowledged status without echoing private data", async (t) => {
  const { reports, logs } = await poll(t);
  assert.deepEqual(reports.map((r) => r.status), ["running", "completed"]);
  assert.doesNotMatch(JSON.stringify(reports), privateText);
  assert.match(reports[1].progress, /占位/);
  assert.match(logs, /run-0001.*running/);
  assert.match(logs, /run-0001.*completed/);
});

test("executor output still reaches the Hub with its length limit and stays out of logs", async (t) => {
  const output = "PRIVATE_OUTPUT".repeat(200);
  const { reports } = await poll(t, { execute: async () => output });
  assert.equal(reports[1].status, "completed");
  assert.equal(reports[1].progress, output.slice(0, 2000));
});

test("executor failure reports blocked without forwarding the exception", async (t) => {
  const { reports, logs } = await poll(t, { execute: async () => { throw new Error(detail); } });
  assert.deepEqual(reports.map((r) => r.status), ["running", "blocked"]);
  assert.doesNotMatch(reports[1].progress, privateText);
  assert.match(logs, /run-0001.*blocked/);
});

test("a rejected completion is not logged as completed and does not echo the Hub error", async (t) => {
  const { reports, logs } = await poll(t, { failAt: "completed" });
  assert.deepEqual(reports.map((r) => r.status), ["running", "completed", "blocked"]);
  assert.doesNotMatch(reports[2].progress, privateText);
  assert.doesNotMatch(logs, /completed/);
  assert.match(logs, /run-0001.*blocked/);
});

test("a rejected blocked report leaves a diagnostic instead of an unconfirmed status", async (t) => {
  const { reports, logs } = await poll(t, {
    execute: async () => { throw new Error(detail); },
    failAt: "blocked",
  });
  assert.deepEqual(reports.map((r) => r.status), ["running", "blocked"]);
  assert.match(logs, /run-0001.*上报失败/);
  assert.doesNotMatch(logs, /blocked/);
});

async function cli(t, command, status) {
  const path = await configFile(t);
  const daemon = fileURLToPath(new URL("../apps/agent-daemon/src/index.mjs", import.meta.url));
  const body = status === 200 ? { config: model } : { error: { message: detail } };
  // Stub all HTTP and leave the daemon idle after its first poll.
  const preload = `
    globalThis.fetch = async (url) => url.pathname.endsWith("/claim")
      ? Response.json({ runs: [${JSON.stringify(run)}] })
      : Response.json(${JSON.stringify(body)}, { status: ${status} });
    globalThis.setTimeout = () => {};
  `;
  const child = spawnSync(process.execPath, [
    "--import", `data:text/javascript,${encodeURIComponent(preload)}`, daemon, command,
  ], { encoding: "utf8", env: { HEAL_AGENT_CONFIG: path }, timeout: 5000 });
  assert.ifError(child.error);
  assert.doesNotMatch(child.stdout + child.stderr, privateText);
  return child;
}

test("run keeps the default executor's stdout and stderr free of private data", async (t) => {
  const result = await cli(t, "run", 200);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /run-0001.*running[\s\S]*run-0001.*completed/);
  assert.equal(result.stderr, "");
});

test("run logs both sync and polling failures without Hub response text", async (t) => {
  const result = await cli(t, "run", 503);
  assert.equal(result.status, 0);
  assert.match(result.stderr, /模型配置同步失败/);
  assert.match(result.stderr, /轮询失败/);
});

test("config confirms sync without printing model content", async (t) => {
  const result = await cli(t, "config", 200);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /模型配置已同步/);
  assert.match(result.stdout, /Key 状态 active/);
});

test("CLI failure retains a diagnostic and nonzero exit without Hub response text", async (t) => {
  const result = await cli(t, "config", 503);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /失败/);
});

test("pair still gives usage when its required flags are missing", async (t) => {
  const result = await cli(t, "pair", 503);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /用法：heal-agent pair --hub .* --code /);
});
