import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { setImmediate as flush } from "node:timers/promises";
import { createApiClient } from "../apps/console/public/api-client.js";
import { createV20Hub } from "./helpers/v20-hub.mjs";
import { createAutoloopWorkspace, renderAutoloopWorkspace } from "../apps/console/public/autoloop-workspace.js";

const at = "2027-01-01T08:00:00.000Z";
function ledger(marker = "REAL") {
  return {
    source: "autoloop", observedAt: at, seq: 7, hasMore: false,
    totals: { done: 23, doneToday: 4, running: 1, queued: 2, attention: 1 },
    runs: [{ rule: marker + "-RULE", agent: marker + "-RUNNER", state: "failed", createdAt: at,
      summary: marker + "-SUMMARY", error: marker + "-ERROR", events: [{ source: "schedule", type: "tick",
        subject: marker + "-SUBJECT", summary: marker + "-EVENT" }] }],
    cards: [{ state: "open", title: marker + "-CARD", text: marker + "-CARD-DETAIL", rule: marker + "-RULE",
      options: ["approve"], createdAt: at, link: "https://example.invalid/card" }],
    agents: [{ id: "a", name: marker + "-AGENT", use: "readonly", worker: marker + "-HOST", online: true,
      seenAt: at, totals: { done: 23 } }],
    lines: [{ id: "l", name: marker + "-LINE", agent: "a", every: "5m", next: at, totals: { done: 23 } }],
    channels: [{ id: "c", name: marker + "-CHANNEL", online: true, seenAt: at }],
  };
}
function setup(api = { async callExisting() { return ledger(); } }) {
  const state = { mode: "live", view: "autoloop", snapshot: { mode: "live", csrfToken: "fixture-session-A",
    project: { id: "A", repo: "org/A" }, storage: { status: "read-only" } }, pendingAction: "" };
  const auth = [], renders = [];
  const controller = createAutoloopWorkspace({ state, api, render: () => renders.push(renderAutoloopWorkspace(state)),
    requireAuthentication(error) { auth.push(error); state.authRequired = true; } });
  return { state, controller, auth, renders, html: () => renderAutoloopWorkspace(state) };
}
const failure = (status, code, message = "UPSTREAM <error>") => Object.assign(new Error(message), { status, code });

test("G05: real transport reads only autoloopRead and displays every ledger section", async () => {
  const requests = [];
  const api = createApiClient({ fetch: async (path, init) => { requests.push({ path, ...init }); return Response.json(ledger()); } });
  const f = setup(api);
  await f.controller.sync();
  const html = f.html();
  for (const marker of ["REAL-RULE", "REAL-RUNNER", "REAL-SUMMARY", "REAL-ERROR", "REAL-CARD", "REAL-CARD-DETAIL",
    "REAL-AGENT", "REAL-HOST", "REAL-LINE", "REAL-CHANNEL", "REAL-SUBJECT", "REAL-EVENT"])
    assert.ok(html.includes(marker), marker);
  for (const section of ["Autoloop", "运行记录", "人工决策卡片", "执行器心跳", "通知通道", "巡检规则线", "执行事件", "今日完成"])
    assert.ok(html.includes(section), section);
  assert.match(html, /只读/);
  assert.match(html, /不是 OTLP span/);
  assert.match(html, /不等于 Hub 审批/);
  assert.doesNotMatch(html, /<form\b|<button\b|data-command=|data-action=|undefined|NaN/);
  assert.deepEqual(requests.map(r => [r.method, r.path]), [["GET", "/api/healing/workbench/autoloop"]]);
  assert.equal(requests[0].credentials, "same-origin");
  assert.equal(requests[0].body, undefined);
  assert.equal(requests[0].headers.Authorization, undefined);
  assert.equal(requests[0].headers["X-Heal-CSRF"], undefined);
});

test("G05: loading, genuinely empty and unknown counts remain distinct", async () => {
  const pending = Promise.withResolvers();
  const f = setup({ callExisting: () => pending.promise });
  assert.match(f.html(), /尚未读取/);
  const read = f.controller.sync();
  assert.match(f.html(), /正在读取/);
  assert.doesNotMatch(f.html(), /还没有运行记录|已完成<\/dt><dd>0/);
  pending.resolve({ ...ledger(), totals: {}, runs: [], cards: [], agents: [], lines: [], channels: [] });
  await read;
  for (const text of ["还没有运行记录", "没有待处理卡片", "没有登记的执行器", "没有登记通道", "没有登记规则线", "没有已采集的执行事件", "未采集"])
    assert.ok(f.html().includes(text), text);
  assert.equal(f.state.autoloopWorkspace.state, "ready");
});

for (const [error, expectedState, label] of [
  [failure(422, "WORKBENCH_UNCONFIGURED"), "unconfigured", "尚未配置"],
  [failure(403, "FORBIDDEN"), "forbidden", "无权读取"],
  [failure(404, "NOT_FOUND"), "missing", "此入口未接入"],
  [failure(502, "UPSTREAM_UNAVAILABLE"), "error", "读取失败"],
  [failure(0, "TIMEOUT"), "error", "读取失败"],
]) test("G05: " + expectedState + "/" + error.code + " never masquerades as empty ledger", async () => {
  const f = setup({ async callExisting() { throw error; } });
  await f.controller.sync();
  assert.equal(f.state.autoloopWorkspace.state, expectedState);
  assert.equal(f.state.autoloopWorkspace.value, null);
  assert.match(f.html(), new RegExp(label));
  assert.doesNotMatch(f.html(), /还没有运行记录|REAL-|<error>/);
  assert.deepEqual(f.auth, []);
});

test("G05: the existing response contract rejects malformed ledger before rendering", async () => {
  for (const patch of [{ source: "other" }, { runs: [{}] }, { agents: [{ id: "a", online: true }] }, { channels: null }]) {
    const f = setup({ async callExisting() { return { ...ledger(), ...patch }; } });
    await f.controller.sync();
    assert.equal(f.state.autoloopWorkspace.state, "error");
    assert.equal(f.state.autoloopWorkspace.value, null);
    assert.match(f.html(), /INVALID_RESPONSE/);
    assert.doesNotMatch(f.html(), /REAL-|还没有运行记录/);
  }
});

test("G05: server ledger and error text are escaped; cards never become writable decisions", async () => {
  const f = setup({ async callExisting() { return ledger('<img src=x onerror="boom()">'); } });
  await f.controller.sync();
  assert.match(f.html(), /&lt;img src=x onerror=&quot;boom\(\)&quot;&gt;/);
  assert.doesNotMatch(f.html(), /<img|<form\b|<button\b|data-command=/);
  const broken = setup({ async callExisting() { throw failure(502, "UPSTREAM_UNAVAILABLE", "<script>bad</script>"); } });
  await broken.controller.sync();
  assert.match(broken.html(), /&lt;script&gt;bad&lt;\/script&gt;/);
  assert.doesNotMatch(broken.html(), /<script>/);
});

test("G05: unrelated pages and blocked sessions neither read nor expose cached data", async () => {
  for (const patch of [{ view: "agents" }, { view: "rooms" }, { view: "dm" }, { mode: "demo" }, { authRequired: true },
    { authPending: true }, { pendingAction: "session-logout" }, { snapshot: null }]) {
    let reads = 0;
    const f = setup({ async callExisting() { reads++; return ledger(); } });
    await f.controller.sync();
    Object.assign(f.state, patch);
    assert.doesNotMatch(f.html(), /REAL-/);
    await f.controller.sync(true);
    assert.equal(reads, 1, JSON.stringify(patch));
  }
});

test("G05: same scope caches ready reads, explicit refresh and reset load fresh records", async () => {
  let reads = 0;
  const f = setup({ async callExisting(action, { query }) {
    assert.equal(action, "autoloopRead"); assert.deepEqual(query, {}); return ledger("R" + ++reads);
  } });
  await f.controller.sync();
  f.state.snapshot = structuredClone(f.state.snapshot);
  await f.controller.sync();
  assert.equal(reads, 1);
  await f.controller.sync(true);
  assert.match(f.html(), /R2-RULE/);
  f.controller.reset();
  assert.doesNotMatch(f.html(), /R2-/);
  await f.controller.sync();
  assert.match(f.html(), /R3-RULE/);
});

for (const outcome of ["success", "failure"]) test("G05: latest manual refresh survives an older " + outcome, async () => {
  const old = Promise.withResolvers();
  let reads = 0;
  const f = setup({ callExisting: () => ++reads === 1 ? old.promise : ledger("NEW") });
  const first = f.controller.sync();
  await f.controller.sync(true);
  if (outcome === "success") old.resolve(ledger("OLD"));
  else old.reject(failure(502, "UPSTREAM_UNAVAILABLE"));
  await first;
  assert.match(f.html(), /NEW-RULE/);
  assert.doesNotMatch(f.html(), /OLD-|UPSTREAM_UNAVAILABLE/);
});

for (const field of ["project", "repository", "session", "reset"]) test("G05: " + field + " ownership rejects late data and stale 401", async () => {
  const old = Promise.withResolvers();
  let reads = 0;
  const f = setup({ callExisting: () => ++reads === 1 ? old.promise : ledger("NEW") });
  const first = f.controller.sync();
  if (field === "project") f.state.snapshot.project = { id: "B", repo: "org/B" };
  if (field === "repository") f.state.snapshot.project.repo = "org/other";
  if (field === "session") f.state.snapshot.csrfToken = "fixture-session-B";
  if (field === "reset") f.controller.reset();
  assert.doesNotMatch(f.html(), /REAL-|OLD-/);
  await f.controller.sync();
  old.reject(failure(401, "AUTH_REQUIRED"));
  await first;
  assert.deepEqual(f.auth, []);
  assert.match(f.html(), /NEW-RULE/);
});

test("G05: current-session 401 clears populated data even from an older refresh", async () => {
  const stale = Promise.withResolvers();
  let reads = 0;
  const error = failure(401, "AUTH_REQUIRED");
  const f = setup({ callExisting: () => ++reads === 2 ? stale.promise : ledger() });
  await f.controller.sync();
  const pending = f.controller.sync(true);
  await f.controller.sync(true);
  assert.match(f.html(), /REAL-RULE/);
  stale.reject(error);
  await pending;
  assert.deepEqual(f.auth, [error]);
  assert.equal(f.state.authRequired, true);
  assert.equal(f.state.autoloopWorkspace.value, null);
  assert.doesNotMatch(f.html(), /REAL-/);
});

test("G05: a captured render hides A immediately before B sync and late A success cannot replace B", async () => {
  const late = Promise.withResolvers();
  let reads = 0;
  const f = setup({ callExisting: () => ++reads === 2 ? late.promise : ledger(reads === 1 ? "A" : "B") });
  await f.controller.sync();
  const old = f.controller.sync(true);
  f.state.snapshot.project = { id: "B", repo: "org/B" };
  assert.doesNotMatch(f.html(), /A-RULE/);
  await f.controller.sync();
  late.resolve(ledger("LATE-A"));
  await old;
  assert.match(f.html(), /B-RULE/);
  assert.doesNotMatch(f.html(), /LATE-A|A-RULE/);
});

test("G05: scoped compatibility CSS covers old renderer classes without old global shell rules", async () => {
  const css = await readFile(new URL("../apps/console/public/autoloop-workspace.css", import.meta.url), "utf8");
  for (const cls of ["v-table", "v-table-scroll", "v-properties", "v-empty", "v-feed-row", "v-status-success", "v-error"])
    assert.ok(css.includes(".autoloop-workspace ." + cls), cls);
  assert.match(css, /overflow-x: auto/);
  assert.match(css, /@media \(max-width: 900px\)/);
  assert.doesNotMatch(css, /--v-|@import|(?:^|\})\s*(?:body|:root|\.sidebar)\s*\{/);
});

test("G05: actual isolated manager, browser client and upstream GET reach the read-only fragment", async t => {
  const calls = [];
  const upstream = { ...ledger("HTTP"), now: at };
  const server = createServer((request, response) => {
    calls.push([request.method, request.url]);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(upstream));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const hub = await createV20Hub(t, { integrationsEnv: { HUB_AUTOLOOP_READ_ENABLED: "1",
    HUB_AUTOLOOP_STATE_URL: "http://127.0.0.1:" + server.address().port + "/" } });
  const session = await hub.login();
  const requests = [];
  const api = createApiClient({ fetch: (path, init) => {
    requests.push([init.method, path]);
    return fetch(hub.base + path, { ...init, headers: { ...init.headers, Cookie: session.cookie, Origin: hub.base } });
  } });
  const f = setup(api);
  f.state.snapshot = session.body.snapshot;
  await f.controller.sync();
  assert.equal(f.state.autoloopWorkspace.state, "ready");
  for (const marker of ["HTTP-RULE", "HTTP-CARD", "HTTP-AGENT", "HTTP-LINE", "HTTP-CHANNEL", "HTTP-EVENT", "HTTP-ERROR"])
    assert.ok(f.html().includes(marker), marker);
  assert.deepEqual(requests, [["GET", "/api/healing/workbench/autoloop"]]);
  assert.deepEqual(calls, [["GET", "/api/state"]]);
  const denied = await hub.request("/api/healing/workbench/autoloop");
  assert.equal(denied.status, 401);
  await flush();
});
