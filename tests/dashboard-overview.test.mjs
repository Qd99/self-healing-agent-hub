import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { renderStudioDashboard } from "../apps/console/public/dashboard.js";

const now = Date.parse("2026-12-25T10:00:00Z");
const project = { id: "alpha", repo: "org/alpha" };
const ago = (days) => new Date(now - days * 86400000).toISOString();

function failure(id, age, buildNumber = 1373) {
  const source = {
    kind: "jenkins",
    sourceId: "ci",
    generation: "1",
    eventId: String(buildNumber).repeat(16),
    jobName: "project/main",
    buildNumber,
    buildUrl: `http://127.0.0.1/job/project/${buildNumber}/`,
    result: "FAILURE",
    commitSha: "a".repeat(40),
    repo: project.repo,
    branch: "main",
    observedAt: ago(age),
  };
  return {
    title: `Jenkins project/main #${buildNumber} 失败`,
    task: {
      id,
      type: "ci-failure",
      metadata: { createdAt: ago(age) },
      payload: { repo: project.repo, branch: "main", context: { source } },
    },
    status: { status: "failed", startedAt: ago(age) },
  };
}

function render(tasks, days = 7, presentation = "v20") {
  return renderStudioDashboard({
    mode: "live",
    days,
    presentation,
    overviewTab: "focus",
    snapshot: { generatedAt: ago(0), project, tasks },
  });
}

const attention = (html) =>
  html.split('aria-label="需要处理">')[1].split("</section>")[0];
const taskIds = (html) =>
  [...html.matchAll(/data-id="([^"]+)"/g)].map((m) => m[1]);

test.beforeEach((t) => t.mock.method(Date, "now", () => now));

test("suggest only a populated wider period, using the same Shanghai creation dates as the reports", () => {
  const inside = failure("inside", 29);
  inside.task.metadata.createdAt = "2026-11-25T16:00:00.000Z";
  const older = failure("older", 30);
  older.task.metadata.createdAt = "2026-11-25T15:59:59.999Z";
  older.status.startedAt = ago(2);
  const other = failure("wrong-project", 10);
  other.deliveryBinding = {
    projectScope: JSON.stringify(["other", project.repo]),
  };
  const tasks = [inside, older, other, failure("future", -1)];
  for (const layout of ["legacy", "v20"]) {
    const html = render(tasks, 7, layout);
    assert.match(html, /近 7 天没有新任务/);
    assert.match(html, /近 30 天有 1 项任务/);
    assert.match(html, /<button [^>]*data-period="30"[^>]*>[^]*?查看近 30 天/);
    assert.doesNotMatch(
      html,
      /report-trend|dashboard-filter|wrong-project|future/,
    );
    const wider = render(tasks, 30, layout);
    assert.match(wider, /近 30 天创建的 1 项任务：已完成 0 项，失败 1 项/);
    assert.doesNotMatch(wider, /data-period=/);
    const old = render([older, other], 7, layout);
    assert.match(old, /超出近 30 天/);
    assert.match(old, /data-action="navigate" data-view="tasks"/);
    assert.doesNotMatch(old, /data-period=/);
  }
  assert.match(render([failure("yesterday", 1)], 1), /data-period="7"/);
  assert.match(render([inside], 1), /data-period="30"/);
  for (const items of [[], [other], [failure("recent", 1)]])
    assert.doesNotMatch(render(items), /data-period=|超出近 30 天/);
});

test("twelve tasks stay twelve, with two collapsed builds and every member reachable newest first", () => {
  const tasks = Array.from({ length: 12 }, (_, i) =>
    failure(`run-${i}`, 9 + i, i < 8 ? 1373 : 1371),
  ).reverse();
  const original = structuredClone(tasks);
  for (const layout of ["legacy", "v20"]) {
    const html = render(tasks, 7, layout);
    assert.match(html, /全部历史任务[^]*?<strong>12<\/strong>/);
    assert.deepEqual(
      taskIds(
        html
          .split('aria-labelledby="home-tasks-title">')[1]
          .split("</section>")[0],
      ),
      ["run-0", "run-1", "run-2", "run-3"],
    );
    const side = attention(html);
    assert.match(side, /12 项任务/);
    const groups = [
      ...side.matchAll(/<details class="home-build-group">([^]*?)<\/details>/g),
    ];
    assert.equal(groups.length, 2);
    assert.match(
      groups[0][1],
      /<summary>[^]*?project\/main #1373[^]*?8 项失败[^]*?<\/summary>/,
    );
    assert.match(
      groups[1][1],
      /<summary>[^]*?project\/main #1371[^]*?4 项失败[^]*?<\/summary>/,
    );
    assert.deepEqual(
      taskIds(groups[0][1]),
      Array.from({ length: 8 }, (_, i) => `run-${i}`),
    );
    assert.deepEqual(taskIds(groups[1][1]), [
      "run-8",
      "run-9",
      "run-10",
      "run-11",
    ]);
    assert.equal(side.match(/data-action="open-task"/g)?.length, 12);
    assert.doesNotMatch(side, /还有|另有|select-approval/);
    assert.match(
      render(tasks, 30, layout),
      /近 30 天创建的 12 项任务：已完成 0 项，失败 12 项/,
    );
  }
  assert.deepEqual(tasks, original);
});

test("prioritize reconciliation, cancellation and approval as separate actions before limiting rows", () => {
  const check = failure("check", 24);
  check.reconciliation = { status: "required" };
  const cancel = failure("cancel", 22);
  cancel.status.status = "running";
  cancel.execution = { cancelRequested: true };
  const review = failure("review", 21);
  review.status.status = "pending";
  review.reviewState = "pending";
  review.approvalFlow = { status: "pending" };
  const done = failure("done", 8);
  done.status.status = "completed";
  const side = attention(
    render([
      done,
      failure("new", 9),
      failure("old", 18),
      review,
      cancel,
      check,
      failure("extra", 19, 1371),
    ]),
  );
  assert.deepEqual(taskIds(side), ["check", "cancel", "review", "new", "old"]);
  assert.match(side, /data-action="open-task" data-id="check"/);
  assert.match(side, /data-action="select-approval" data-id="review"/);
  assert.match(side, /6 项任务/);
  assert.match(side, /2 项失败/);
  assert.match(side, /另有 1 项任务/);
});

test("identical titles alone, invalid build data and conflicting Jenkins identities never merge", () => {
  for (const patch of [
    { kind: "manual" },
    { sourceId: "other" },
    { repo: "org/other" },
    { generation: "2" },
    { eventId: "b".repeat(64) },
    { jobName: "other" },
    { buildNumber: 1371 },
    { commitSha: "b".repeat(40) },
    { buildUrl: "http://127.0.0.1/other/" },
  ]) {
    const second = failure("b", 12);
    Object.assign(second.task.payload.context.source, patch);
    const side = attention(render([failure("a", 11), second]));
    assert.doesNotMatch(side, /<details/);
    assert.deepEqual(taskIds(side), ["a", "b"]);
  }
  for (const source of [
    undefined,
    { kind: "jenkins", jobName: " ", buildNumber: 1 },
    { kind: "jenkins", jobName: "main", sourceId: "ci", buildNumber: 0 },
    { kind: "jenkins", jobName: "main", sourceId: "ci", buildNumber: "1373" },
  ]) {
    const pair = [failure("a", 10), failure("b", 11)];
    for (const entry of pair) entry.task.payload.context.source = source;
    assert.doesNotMatch(attention(render(pair)), /<details/);
  }
});

test("group headers and member actions escape snapshot text", () => {
  const unsafe = '"><img src=x>';
  const pair = [failure(unsafe, 9), failure("b", 10)];
  for (const entry of pair) entry.task.payload.context.source.jobName = unsafe;
  const side = attention(render(pair));
  assert.match(side, /&lt;img src=x&gt; #1373/);
  assert.match(side, /data-id="&quot;&gt;&lt;img src=x&gt;"/);
  assert.doesNotMatch(side, /<img/);
});

async function exerciseDashboardPeriod(t, entry) {
  const documentUrl = new URL(`../apps/console/public/${entry}`, import.meta.url);
  const html = await readFile(documentUrl, "utf8");
  const consoleUi = html.match(/<html\b[^>]*data-console-ui="([^"]+)"/)?.[1];
  const script = html.match(/<script src="([^"]+)" type="module">/);
  assert.ok(script, `Missing app module in ${entry}`);
  const listeners = new Map();
  const node = { addEventListener() {} };
  const app = { ...node, querySelectorAll: () => [] };
  const period = { focus: t.mock.fn() };
  const style = { setProperty: t.mock.fn() };
  const globals = {
    location: { hash: "#overview", search: "" },
    history: { state: null },
    Element: class {},
    window: { ...node, matchMedia: () => ({ ...node, matches: false }) },
    document: {
      documentElement: { dataset: consoleUi ? { consoleUi } : {}, style },
      body: { classList: { toggle() {} } },
      addEventListener(name, fn, capture) {
        if (!capture) listeners.set(name, fn);
      },
      querySelector(selector) {
        if (selector === "#app") return app;
        if (selector === "#period") return period;
        if (selector === ".af-canvas-scroll") return null;
        return { ...node, content: "live" };
      },
      querySelectorAll: () => [],
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = globalThis[key];
    t.after(() => {
      if (previous === undefined) delete globalThis[key];
      else globalThis[key] = previous;
    });
    globalThis[key] = value;
  }
  t.mock.method(globalThis, "setInterval", () => {});
  const task = { ...failure("a", 10), trace: [], diff: [] };
  const requests = t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      apiVersion: 1,
      mode: "live",
      project: { ...project, defaultBranch: "main" },
      tasks: [task],
      capabilities: {},
      safety: {},
      triggers: {},
      rules: [],
      engines: [],
      activity: [],
    }),
  );
  const moduleUrl = new URL(script[1], documentUrl);
  moduleUrl.searchParams.set("entry", entry); // Boot a fresh app for each document.
  await import(moduleUrl.href);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(style.setProperty.mock.calls[0].arguments, ["--sidebar", "200px"]);
  assert.match(app.innerHTML, /近 7 天没有新任务/);
  const button = app.innerHTML.match(
    /<button [^>]*data-action="(dashboard-period)"[^>]*data-period="(30)"/,
  );
  assert.ok(button);
  const click = (value) =>
    listeners.get("click")({
      target: {
        closest: (selector) =>
          selector === "[data-action]"
            ? { dataset: { action: button[1], period: value } }
            : null,
      },
    });
  const select = (value) =>
    listeners.get("change")({ target: { id: "period", value } });
  click(button[2]);
  assert.equal(period.focus.mock.callCount(), 1);
  assert.deepEqual(period.focus.mock.calls[0].arguments, [
    { preventScroll: true },
  ]);
  const wider = app.innerHTML;
  assert.match(wider, /近 30 天创建的 1 项任务/);
  assert.match(wider, /<option value="30" selected>/);
  assert.doesNotMatch(wider, /data-period=/);
  select("7");
  const initial = app.innerHTML;
  assert.match(initial, /近 7 天没有新任务/);
  select("30");
  assert.equal(app.innerHTML, wider);
  click("90");
  assert.equal(app.innerHTML, initial);
  select("1");
  assert.match(app.innerHTML, /今天没有新任务/);
  select("90");
  assert.equal(app.innerHTML, initial);
  // Snapshot + workspace #97 agents/runs reads for the decision line.
  assert.equal(requests.mock.callCount(), 3);
}

test("the dashboard action and period select update the same reports and restore focus", async (t) => {
  const { mountMuse } = await import("../apps/console/public/v20/app/muse-main.js");
  const { memoryStorage, snapshot } = await import("../apps/console/test/helpers/snapshot.mjs");
  const html = await readFile(new URL("../apps/console/public/index.html", import.meta.url), "utf8");
  assert.match(html, /muse-main\.js/);
  const listeners = new Map();
  const root = {
    innerHTML: "",
    dataset: {},
    ownerDocument: { activeElement: null, documentElement: { dataset: {} }, getElementById: () => null },
    addEventListener(name, fn) { listeners.set(name, fn); },
    removeEventListener(name) { listeners.delete(name); },
    querySelector() { return null; },
  };
  const host = {
    location: { hash: "#overview", search: "" },
    localStorage: memoryStorage(),
    matchMedia: () => ({ matches: false }),
    history: { replaceState(_s, _t, url) { host.location.hash = url; } },
    addEventListener() {},
    removeEventListener() {},
  };
  const task = { ...failure("a", 10), trace: [], diff: [] };
  const api = {
    read: async () => snapshot({ tasks: [task], engines: [], activity: [] }),
    login: async () => snapshot(),
    logout: async () => {},
    clear() {},
    invalidateReads() {},
    mutateExisting: async () => ({ snapshot: snapshot() }),
    readExisting: async () => { throw Object.assign(new Error("unconfigured"), { status: 422 }); },
    superagent: async () => ({}),
    hub: async () => { throw Object.assign(new Error("unconfigured"), { status: 422 }); },
  };
  const app = mountMuse({
    root,
    host,
    api,
    storage: memoryStorage(),
    fetch: async () => ({ ok: false, status: 503, body: null }),
    now: () => now,
  });
  t.after(() => app.dispose());
  await app.ready;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.match(root.innerHTML, /data-action="overview-period"/);
  assert.match(root.innerHTML, /data-days="7"/);
  listeners.get("click")({
    target: {
      closest: (selector) =>
        selector === "[data-action]"
          ? { dataset: { action: "overview-period", days: "30" }, disabled: false }
          : null,
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(root.innerHTML, /data-days="30"/);
  assert.match(root.innerHTML, /近 30 天|周期内/);
});

test("the V20 dashboard action and period select update the same reports and restore focus", (t) => {
  return exerciseDashboardPeriod(t, "console-v20.html");
});

test("a refreshed dashboard restores only the group with a previously expanded task", () => {
  const tasks = [failure("new", 2), failure("old", 5), failure("other", 6, 1371), failure("different", 8, 1371)];
  function refreshed(ids) {
    return attention(renderStudioDashboard({
      mode: "live", presentation: "v20", days: 7, overviewTab: "focus",
      expandedBuildTasks: new Set(ids),
      snapshot: { generatedAt: ago(0), project, tasks },
    }));
  }
  const html = refreshed(["old"]);
  assert.equal(html.match(/<details[^>]* open>/g)?.length, 1);
  assert.match(html, /<details[^>]* open>\s*<summary>\s*<strong>Jenkins project\/main #1373/);
  assert.doesNotMatch(refreshed(["gone"]), /<details[^>]* open>/);
  assert.doesNotMatch(refreshed([]), /<details[^>]* open>/);
});
