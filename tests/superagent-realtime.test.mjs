import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuperagentService } from "../apps/healing-hub/src/superagent-service.mjs";
import { saveConfig, loadConfig } from "../apps/agent-daemon/src/index.mjs";

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), "heal-superagent-rt-"));
  const service = createSuperagentService({ dataDir });
  t.after(async () => {
    await service.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const { pairingCode } = await service.createPairingCode({}, "管理员");
  const registered = await service.registerRuntime({
    pairingCode,
    machineName: "MacBook Pro",
    agentName: "Mac Codex",
    clis: [{ name: "codex", version: "0.164.0" }],
  });
  return { service, ...registered };
}

test("dispatch -> claim -> report completes with a persisted event trail", async (t) => {
  const { service, agent, nodeCredential } = await fixture(t);
  const seen = [];
  const unsubscribe = service.subscribe((event) => seen.push(event));

  const { run } = await service.createRun({ agentId: agent.id, task: "修 #51 切片" }, "管理员");
  assert.equal(run.status, "queued");

  const claimed = await service.claimRuns(nodeCredential);
  assert.equal(claimed.runs.length, 1);
  assert.equal(claimed.runs[0].status, "dispatched");

  await service.reportRun(nodeCredential, run.id, { status: "running", progress: "开始" });
  const done = await service.reportRun(nodeCredential, run.id, {
    status: "completed",
    progress: "完成",
    cost: 0.12,
  });
  assert.equal(done.run.status, "completed");
  assert.equal(done.run.cost, 0.12);
  unsubscribe();

  const types = seen.map((event) => event.type);
  assert.ok(types.includes("run.created"));
  assert.ok(types.includes("run.progress"));
  const seqs = seen.map((event) => event.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
});

test("events replay by since without loss (SSE reconnect basis)", async (t) => {
  const { service, agent } = await fixture(t);
  await service.createRun({ agentId: agent.id, task: "任务一" }, "管理员");
  const all = await service.listEvents(0);
  assert.ok(all.events.length >= 2);
  assert.equal(all.events[0].type, "runtime.registered");
  const tail = await service.listEvents(all.events[0].seq);
  assert.equal(tail.events.length, all.events.length - 1);
  assert.ok(tail.events.every((event) => event.seq > all.events[0].seq));
  assert.equal(tail.lastSeq, all.lastSeq);
});

test("illegal run transition and foreign node report are rejected", async (t) => {
  const { service, agent, nodeCredential } = await fixture(t);
  const { run } = await service.createRun({ agentId: agent.id, task: "任务" }, "管理员");
  await assert.rejects(
    service.reportRun(nodeCredential, run.id, { status: "completed" }),
    /不能从 queued 迁移到 completed/,
  );
  await assert.rejects(service.claimRuns("wrong-credential"), /节点凭据无效/);
  await assert.rejects(
    service.createRun({ agentId: "missing-agent", task: "x" }, "管理员"),
    /Agent 不存在/,
  );

  const { pairingCode } = await service.createPairingCode({}, "管理员");
  const other = await service.registerRuntime({
    pairingCode, machineName: "Second machine", agentName: "Second agent", clis: [],
  });
  assert.deepEqual((await service.claimRuns(other.nodeCredential)).runs, []);
  const { runs } = await service.claimRuns(nodeCredential);
  assert.equal(runs[0].id, run.id);
  const before = await service.listEvents();
  const report = { status: "running", progress: "开始执行", cost: 0.12 };
  await assert.rejects(service.reportRun(other.nodeCredential, run.id, report), {
    status: 404, code: "RUN_NOT_FOUND",
  });
  assert.deepEqual((await service.listRuns()).runs, runs);
  assert.deepEqual(await service.listEvents(), before);

  const accepted = await service.reportRun(nodeCredential, run.id, report);
  assert.equal(accepted.run.id, run.id);
  assert.equal(accepted.run.status, report.status);
  assert.equal(accepted.run.progress, report.progress);
  assert.equal(accepted.run.cost, report.cost);
  const { events } = await service.listEvents(before.lastSeq);
  assert.ok(events.some((event) => event.type === "run.progress" && event.runId === run.id));
});

test("waiting_approval emits approval.requested", async (t) => {
  const { service, agent, nodeCredential } = await fixture(t);
  const { run } = await service.createRun({ agentId: agent.id, task: "需审批" }, "管理员");
  await service.claimRuns(nodeCredential);
  await service.reportRun(nodeCredential, run.id, { status: "running" });
  await service.reportRun(nodeCredential, run.id, { status: "waiting_approval" });
  const { events } = await service.listEvents(0);
  assert.ok(events.some((event) => event.type === "approval.requested" && event.runId === run.id));
});

test("daemon config file is written with 0600 permissions", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "heal-agent-cfg-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "nested", "config.json");
  await saveConfig({ hubUrl: "http://localhost", nodeCredential: "secret" }, path);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await loadConfig(path)).hubUrl, "http://localhost");
});

test("SSE stream replays missed events by since and pushes live ones", async (t) => {
  const { createConsoleServer } = await import("../apps/healing-hub/src/console-server.mjs");
  const { once } = await import("node:events");
  const { mkdir, copyFile } = await import("node:fs/promises");
  const rootDir = await mkdtemp(join(tmpdir(), "heal-sse-"));
  const dataDir = join(rootDir, "data");
  await mkdir(join(rootDir, "configs"), { recursive: true });
  for (const file of ["healing-config.example.json", "healing-rules.example.json"])
    await copyFile(new URL("../configs/" + file, import.meta.url), join(rootDir, "configs", file));
  await mkdir(join(rootDir, "public"), { recursive: true });
  await mkdir(dataDir, { recursive: true });
  const server = createConsoleServer({
    rootDir, dataDir, publicDir: join(rootDir, "public"),
    consoleToken: "test-console-token", workerToken: "test-worker-token",
    integrationsEnv: {},
  });
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await rm(rootDir, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  const auth = { Authorization: "Bearer test-console-token", Origin: base, "Content-Type": "application/json" };
  const headers = auth; // bearer writes are CSRF-exempt in console-auth
  const codeRes = await fetch(base + "/api/healing/superagent/pairing-codes", { method: "POST", headers, body: "{}", signal: AbortSignal.timeout(5000) });
  assert.equal(codeRes.status, 201);
  const code = await codeRes.json();
  const regRes = await fetch(base + "/api/healing/superagent/register", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pairingCode: code.pairingCode, machineName: "M", agentName: "A", clis: [] }),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(regRes.status, 201);
  const reg = await regRes.json();
  // Connect after registration: replay must include runtime.registered.
  const controller = new AbortController();
  const stream = await fetch(base + "/api/healing/superagent/events/stream?since=0", {
    headers: { Authorization: "Bearer test-console-token", Origin: base }, signal: controller.signal,
  });
  assert.equal(stream.headers.get("content-type"), "text/event-stream");
  const reader = stream.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const readUntil = async (needle) => {
    while (!buffer.includes(needle)) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
    }
    return buffer;
  };
  assert.ok((await readUntil("runtime.registered")).includes("runtime.registered"));
  // Live push: dispatch a run while connected.
  const runRes = await fetch(base + "/api/healing/superagent/runs", {
    method: "POST", headers, body: JSON.stringify({ agentId: reg.agent.id, task: "SSE 任务" }),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(runRes.status, 201);
  assert.ok((await readUntil("run.created")).includes("run.created"));
  controller.abort();
});
