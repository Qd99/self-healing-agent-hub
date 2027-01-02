import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

const sha256 = (input) => createHash("sha256").update(input).digest("hex");
const receiptType = "hub.doc-report.receipt.v1";
const sourceId = "terminal-source", workerId = "terminal-worker", expectedRule = "文档报告";
const project = { id: "native-fixture", repo: "fixture/docs", defaultBranch: "main" };
const workerCommand = ["fixture-command-not-executed"];
const hostRuntime = new URL("../apps/agent-autoloop/host/runtime.ts", import.meta.url).href;
const hostHttp = new URL("../apps/agent-autoloop/host/http.ts", import.meta.url).href;
const consoleServer = new URL("../apps/healing-hub/src/console-server.mjs", import.meta.url).href;

async function launch(file, privateHome, extras, start) {
  const child = fork(file, [], {
    stdio: ["ignore", "ignore", "pipe", "ipc"], execArgv: ["--disable-warning=ExperimentalWarning"],
    cwd: privateHome,
    env: { HOME: privateHome, TMPDIR: privateHome, PATH: "/usr/bin:/bin", LANG: "C.UTF-8", ...extras },
  });
  const stderr = [];
  child.stderr.on("data", (part) => stderr.push(String(part).slice(0, 1000)));
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  const done = new Promise((resolve, reject) => {
    child.once("message", resolve);
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error("fixture child stopped before reply: " + code + " " + stderr.join("").slice(0, 2000))));
  });
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    if (child.connected) child.send({ kind: "stop" });
    const result = await Promise.race([exited, delay(2000, null)]);
    if (!result) { child.kill("SIGTERM"); await exited; }
  };
  try {
    if (start) child.send(start);
    const reply = await Promise.race([done, delay(5000).then(() => { throw new Error("fixture child start timed out"); })]);
    assert.equal(reply.kind, "ready");
    return { child, reply, stop, diagnostics: () => ({
      pid: child.pid, exitCode: child.exitCode, signalCode: child.signalCode, stderr: stderr.join("").slice(0, 2000),
    }) };
  } catch (error) { await stop(); throw error; }
}

async function writeNativeFixture(file) {
  await writeFile(file, [
    'import { once } from "node:events";',
    'const { addKey, db } = await import(' + JSON.stringify(hostRuntime) + ');',
    'const { serve } = await import(' + JSON.stringify(hostHttp) + ');',
    'const sourceToken = addKey("source", ' + JSON.stringify(sourceId) + ');',
    'const workerToken = addKey("worker", ' + JSON.stringify(workerId) + ');',
    'const server = serve(0, "127.0.0.1");',
    'await once(server, "listening");',
    'process.send({kind:"ready", base:"http://127.0.0.1:"+server.address().port, sourceToken, workerToken, pid:process.pid});',
    'process.on("message", (m) => { if(m.kind!=="stop") return; server.closeAllConnections(); server.close(()=>{ db.close(); process.disconnect(); }); });',
  ].join("\n"), { mode: 0o600 });
}

async function writeHubFixture(file) {
  await writeFile(file, [
    'import assert from "node:assert/strict";',
    'import { once } from "node:events";',
    'import { readFile, stat } from "node:fs/promises";',
    'import { createHash } from "node:crypto";',
    'const config=await new Promise(resolve=>process.once("message",resolve));',
    'const { createConsoleServer } = await import(' + JSON.stringify(consoleServer) + ');',
    'const base=new URL(config.vendorBase);assert.equal(base.protocol,"http:");assert.equal(base.hostname,"127.0.0.1");',
    'let postCount=0;',
    'async function call(path,method,signal,body) {',
    '  assert.ok(method==="POST"&&path==="/v1/events" || method==="GET"&&(path==="/healthz"||/^\\/v1\\/events\\/[1-9][0-9]*$/.test(path)));',
    '  const response=await fetch(new URL(path,base),{method,signal,redirect:"error",headers:{Authorization:"Bearer "+config.sourceToken,...(body?{"Content-Type":"application/json"}:{})},...(body?{body:JSON.stringify(body)}:{})});',
    '  if(!response.ok) throw new Error("native fixture response "+response.status);return response.json();',
    '}',
    'async function attest(){',
    '  const manifest=JSON.parse(await readFile(config.identityPath,"utf8"));',
    '  const info=await stat(config.ledgerPath);',
    '  if(info.ino!==manifest.ino||info.dev!==manifest.dev) throw new Error("fixture ledger replaced");',
    '  const digest=createHash("sha256").update(await readFile(config.rulesPath)).digest("hex");',
    '  return {...manifest.binding,ruleDigest:digest};',
    '}',
    'const server=createConsoleServer({rootDir:config.rootDir,dataDir:config.dataDir,publicDir:config.publicDir,consoleToken:config.consoleToken,workerToken:"",integrationsEnv:{},integrationsFetch:()=>assert.fail("non-fixture integration"),',
    '  autoloopReport:{sourceId:config.binding.sourceId,expectedRule:config.binding.expectedRule,postEvent:(event,{signal})=>{postCount++;return call("/v1/events","POST",signal,event)},observe:{binding:config.binding,attest,read:(path,{method,signal})=>call(path,method,signal)}}});',
    'server.listen(0,"127.0.0.1");await once(server,"listening");',
    'process.send({kind:"ready",base:"http://127.0.0.1:"+server.address().port,pid:process.pid});',
    'process.on("message",async(m)=>{if(m.kind==="counts")process.send({kind:"counts",postCount});if(m.kind==="stop"){await server.shutdown();process.disconnect();}});',
  ].join("\n"), { mode: 0o600 });
}

test("separate Node24 native vendor and Hub processes carry a synthetic document receipt through actual loopback HTTP", {
  skip: Number(process.versions.node.split(".")[0]) < 24 ? "native Autoloop requires Node 24" : false,
  timeout: 45000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "hub-native-report-qa-"));
  const nativeHome = join(root, "native"), hubRoot = join(root, "hub"), docsDir = join(root, "documents");
  const rulesPath = join(nativeHome, "rules.json"), ledgerPath = join(nativeHome, "hub.db");
  const dataDir = join(hubRoot, "data"), publicDir = join(hubRoot, "public");
  const children = [];
  t.after(async () => {
    try { for (const item of children.reverse()) await item.stop(); }
    finally { await rm(root, { recursive: true, force: true }); }
  });
  for (const dir of [nativeHome, hubRoot, docsDir, join(hubRoot, "configs"), publicDir])
    await mkdir(dir, { mode: 0o700 });
  const docPath = join(docsDir, "guide.md");
  await writeFile(docPath, "# 合成文档\nrevision: outdated\n", { mode: 0o600 });
  const nativeRules = {
    timezone: "UTC",
    sources: { [sourceId]: { name: "合成来源" }, "terminal-receipt": { name: "仅本地报告回执" } },
    agents: { "fixture-reader": { name: "合成只读执行器", worker: workerId, use: "command", command: workerCommand, access: "read" } },
    channels: {},
    rules: [{
      name: expectedRule, when: { source: sourceId, types: ["doc-outdated"] },
      to: "fixture-reader", cwd: docsDir, tell: "never",
      emits: { source: "terminal-receipt", types: [receiptType] },
    }],
  };
  await writeFile(rulesPath, JSON.stringify(nativeRules), { mode: 0o600 });
  await writeFile(join(hubRoot, "configs/healing-config.json"), JSON.stringify({
    project, engines: { autoloop: { type: "report" }, fast: { type: "pull-worker" } },
    safety: { maxFilesPerFix: 3, protectedPaths: ["deploy/"], requiredChecks: ["npm test"] },
    triggers: { manual: { enabled: true, requireAuth: true } },
  }));
  await writeFile(join(hubRoot, "configs/healing-rules.json"), JSON.stringify({
    version: "1", rules: [{ id: "doc", name: "doc", enabled: true,
      match: { taskType: "doc-outdated" }, processor: { engine: "autoloop", action: "report", priority: "low" } }],
  }));
  const nativeFile = join(nativeHome, "fixture.mjs"), hubFile = join(hubRoot, "fixture.mjs");
  await writeNativeFixture(nativeFile); await writeHubFixture(hubFile);
  const native = await launch(nativeFile, nativeHome, {
    AGENT_AUTOLOOP_HOME: nativeHome, AGENT_AUTOLOOP_RULES: rulesPath, AGENT_AUTOLOOP_PUBLIC_URL: "",
  });
  children.push(native);
  const { base: vendorBase, sourceToken, workerToken } = native.reply;
  const ledger = await stat(ledgerPath);
  const binding = {
    projectScope: JSON.stringify([project.id, project.repo]), sourceId, expectedRule,
    engineInstanceId: randomUUID(), generation: 1, ruleDigest: sha256(await readFile(rulesPath)),
  };
  const identityPath = join(root, "identity.json");
  await writeFile(identityPath, JSON.stringify({ binding, ino: ledger.ino, dev: ledger.dev }), { mode: 0o600 });
  const consoleToken = randomUUID();
  const hub = await launch(hubFile, hubRoot, {}, {
    kind: "start", vendorBase, sourceToken, consoleToken, binding, rootDir: hubRoot, dataDir, publicDir,
    identityPath, ledgerPath, rulesPath,
  });
  children.push(hub);
  assert.notEqual(hub.reply.pid, native.reply.pid);
  assert.notEqual(hub.reply.pid, process.pid);
  const hubBase = hub.reply.base;

  const session = await fetch(hubBase + "/api/healing/session", {
    method: "POST", headers: { Authorization: "Bearer " + consoleToken, Origin: hubBase },
  });
  assert.equal(session.status, 200);
  const login = await session.json();
  const headers = { Cookie: session.headers.get("set-cookie").split(";")[0], Origin: hubBase, "X-Heal-CSRF": login.snapshot.csrfToken };
  async function hubCall(path, body) {
    const r = await fetch(hubBase + "/api/healing" + path, {
      headers: { ...headers, ...(body ? { "Content-Type": "application/json" } : {}) },
      method: body ? "POST" : "GET", ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(12000),
    });
    return { status: r.status, value: await r.json() };
  }
  async function vendorCall(path, token, body) {
    const r = await fetch(vendorBase + path, {
      method: body ? "POST" : "GET",
      headers: { Authorization: "Bearer " + token, ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}), redirect: "error", signal: AbortSignal.timeout(2000),
    });
    assert.equal(r.status, 200, "native fixture " + path);
    return r.json();
  }
  const body = { type: "doc-outdated", title: "合成报告", description: "只读取本测试文档", priority: "low", requestId: randomUUID() };
  const created = await hubCall("/trigger", body);
  assert.equal(created.status, 201);
  const id = created.value.taskId;
  const disk = JSON.parse(await readFile(join(dataDir, "console-state.json"), "utf8"));
  const mapping = disk.tasks.find((r) => r.task.id === id).engineDispatch;
  assert.equal(mapping.mappingStatus, "received", JSON.stringify(children.map((item) => item.diagnostics())));
  assert.ok(Number.isSafeInteger(mapping.sourceSeq) && mapping.sourceSeq > 0);
  const queued = await vendorCall("/v1/events/" + mapping.sourceSeq, sourceToken);
  assert.equal(queued.runs.length, 1);
  assert.equal(queued.runs[0].state, "queued");

  // In-process synthetic worker speaks the native protocol on loopback. No
  // actual agent process or command is launched; the only scanned file is ours.
  const work = await vendorCall("/v1/work?claim=fixture-claim&wait=0&capacity=1", workerToken);
  const job = work.job;
  assert.equal(job.context.events.length, 1);
  const original = job.context.events[0];
  assert.equal(original.id, mapping.eventId);
  assert.equal(original.subject, id);
  const content = await readFile(docPath);
  const documents = [{ documentIdSha256: sha256("guide.md"), contentSha256: sha256(content),
    outdated: content.toString().includes("revision: outdated") }];
  const evidenceSha256 = sha256(JSON.stringify(documents));
  const receiptId = "hub-report:" + sha256(JSON.stringify([original.id, original.subject]));
  const emitted = { id: receiptId, type: receiptType, subject: id, summary: "本地测试报告", link: "",
    detail: JSON.stringify({ schemaVersion: 1, eventId: original.id, taskId: id, conclusion: "outdated", documents }) };
  const result = { outcome: "done", summary: "完成合成文档读取", events: [emitted] };
  const received = await vendorCall("/v1/runs/" + job.run + "/result", job.token, result);
  assert.deepEqual(received.rejected, []);
  const repeated = await vendorCall("/v1/runs/" + job.run + "/result", job.token, result);
  assert.deepEqual(repeated.rejected, []);
  const outcome = await vendorCall("/v1/events/" + mapping.sourceSeq, sourceToken);
  assert.equal(outcome.runs.length, 1);
  assert.equal(outcome.runs[0].run, job.run);
  assert.equal(outcome.runs[0].state, "done");
  assert.deepEqual(outcome.runs[0].events, [emitted]);

  let snapshot, report;
  const until = performance.now() + 16000;
  do {
    const r = await hubCall("/snapshot"); assert.equal(r.status, 200);
    snapshot = r.value;
    report = snapshot.autoloopReportObservation?.reports.find((item) => item.taskId === id);
    if (report?.receipt || (report?.status === "observed" && report.runs?.done)) break;
    await delay(100);
  } while (performance.now() < until);
  assert.ok(report, "real Hub timer observed the local vendor result");
  const row = snapshot.tasks.find((r) => r.task.id === id);
  assert.equal(row.status.status, "completed", "native structured receipt, not plain done, must trigger business completion");
  assert.ok(report.receipt);
  assert.equal(report.receipt.receiptId, receiptId);
  assert.equal(report.receipt.sourceRunId, job.run);
  assert.equal(report.receipt.sourceFinishedAt, outcome.runs[0].finishedAt);
  assert.equal(report.receipt.evidenceSha256, evidenceSha256);
  assert.equal(report.receipt.checkedCount, 1);
  assert.equal(report.receipt.outdatedCount, 1);
  assert.equal(row.result, undefined);
  const replay = await hubCall("/trigger", body);
  assert.equal(replay.status, 201); assert.equal(replay.value.taskId, id);
  const counts = new Promise((resolve) => hub.child.once("message", resolve));
  hub.child.send({ kind: "counts" });
  const final = await Promise.race([counts, delay(2000).then(() => assert.fail("missing fixture count"))]);
  assert.equal(final.postCount, 1);
  assert.deepEqual(await readFile(docPath), content, "fixture document never changed");
});
