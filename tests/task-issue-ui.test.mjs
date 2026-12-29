import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as flush } from "node:timers/promises";
import { createWorkspace97Controller } from "../apps/console/public/workspace97-controller.js";
import { renderRequirements97, renderTasks97 } from "../apps/console/public/workspace97-views.js";
import { taskTypes } from "../apps/console/public/v20/api/contract.generated.js";
import { workbenchScope } from "../apps/console/public/workbench-model.js";
import { createApiClient } from "../apps/console/public/api-client.js";

const project = { id: "sample", repo: "org/repo", defaultBranch: "dev" };
const source = { sourceInstanceId: "github:org/repo", scope: "single-page",
  observedAt: "2025-01-02T00:00:00.000Z", rateLimit: null };

function row(id, issueNumber) {
  return {
    task: {
      id, type: "lint-error", priority: "high",
      payload: { repo: project.repo, context: { issueNumber } },
      metadata: { createdAt: "2025-02-02T00:00:00Z" },
    },
    title: "需求 #91", status: { status: "completed" },
    execution: { workerId: "worker-not-owner" },
    result: { changes: { issue: 93 }, timings: { durationMs: 4000 } },
  };
}

const detail = (number, fields = {}) => ({
  item: { number, title: "sample", body: "private body", ...fields }, comments: [], sync: source,
});

function setup(tasks, read = detail) {
  const state = { mode: "live", view: "tasks", taskViewMode: "list",
    snapshot: { mode: "live", project, tasks, csrfToken: "synthetic-a", capabilities: { trigger: true } } };
  const calls = [], writes = [], auth = [];
  const api = {
    readWorkbench(kind, params, { signal }) {
      calls.push({ kind, params, signal });
      return read(params.number);
    },
    triggerTask(input) { writes.push(input); },
  };
  const ctrl = createWorkspace97Controller({
    state, api, render() {}, toast() {}, runMutation: (_, request) => request(),
    requireAuthentication(error) { auth.push(error); state.authRequired = true; },
  });
  // The browser supplies the markers painted by the real filtered and paginated view.
  function paint(force = false) {
    const html = renderTasks97(state);
    const nodes = Array.from(html.matchAll(/data-task-issue="(\d+)"/g),
      ([, taskIssue]) => ({ dataset: { taskIssue } }));
    ctrl.syncIssues({ querySelectorAll: () => nodes }, force);
    return nodes;
  }
  return { state, calls, writes, auth, api, ctrl, paint };
}

function forms(t) {
  let type;
  t.mock.method(globalThis, "FormData", function () {
    return new Map([["type", type], ["priority", "high"], ["title", "manual #7"]]);
  });
  const { state, ctrl, writes } = setup([]);
  state.view = "requirements";
  const data = { sync: source, items: [{ number: 7, title: "sample" }] };
  state.workbench = { view: "requirements", scope: workbenchScope(state), tab: "github-issues", data };
  const submit = (action, number, selected) => {
    type = selected;
    const id = String(number);
    if (action === "convert" || !state.workspace97.newOpen)
      ctrl.handleClick(null, { dataset: { action: "ws97-requirement-" + action, id } });
    ctrl.handleSubmit({ preventDefault() {}, target: { id: "ws97-" + action + "-form", dataset: { number: id } } });
  };
  return { state, data, ctrl, writes, submit };
}

test("only the current requirement conversion attaches the top-level binding", t => {
  const { state, data, writes, submit } = forms(t);
  submit("convert", 7, "architecture-violation");
  assert.deepEqual(writes[0], { title: "需求 #7：sample", type: "architecture-violation", priority: "high",
    branch: "dev", issueBinding: { projectId: "sample", repo: "org/repo", number: 7 } });
  submit("new", undefined, "architecture-violation");
  assert.equal(Object.hasOwn(writes[1], "issueBinding"), false);
  for (const number of [0, -1, 7.5, Number.MAX_SAFE_INTEGER + 1]) {
    data.items = [{ number, title: "invalid" }];
    submit("convert", number, "doc-outdated");
  }
  data.items = [{ number: 7, title: "sample" }];
  data.sync = { sourceInstanceId: "github:org/other" };
  submit("convert", 7, "architecture-violation");
  data.sync = source;
  state.snapshot.capabilities.trigger = false;
  submit("convert", 7, "architecture-violation");
  assert.equal(writes.length, 2);
});

for (const action of ["convert", "new"]) {
  test(action + " requires a deliberate choice among the existing task types", t => {
    const { writes, submit } = forms(t);
    submit(action, 7, "doc-outdated");
    submit(action, 7, "architecture-violation");
    assert.deepEqual(writes.map(x => x.type), ["doc-outdated", "architecture-violation"]);
    for (const type of [undefined, "", "constructor", "other"]) submit(action, 7, type);
    assert.equal(writes.length, 2);
  });
}

test("both forms render an empty required option and every supported type", t => {
  const { state, ctrl } = forms(t);
  for (const action of ["convert", "new"])
    ctrl.handleClick(null, { dataset: { action: "ws97-requirement-" + action, id: "7" } });
  assert.doesNotMatch(renderRequirements97(state), /id="ws97-convert-form"/);
  state.workbench.data.source = "github";
  state.workbench.data.items[0].kind = "issue";
  const html = renderRequirements97(state);
  for (const id of ["ws97-convert-form", "ws97-new-form"]) {
    const form = html.split('id="' + id + '"')[1].split("</form>")[0];
    const select = form.match(/<select [^>]*name="type"[^>]*>[\s\S]*?<\/select>/)?.[0];
    assert.match(select, /required[^>]*>\s*<option value=""/);
    assert.doesNotMatch(select, /value="[^"]+"[^>]*selected/);
    for (const value of Object.keys(taskTypes)) assert.ok(select.includes('value="' + value + '"'));
  }
});

test("unbound tasks show missing planning fields and separate measured duration in all layouts", () => {
  const { state } = setup([row("only")]);
  for (const mode of ["list", "board", "waterfall", "full"]) {
    state.taskViewMode = mode;
    state.taskFullList = mode === "full";
    const html = renderTasks97(state).replace(/<[^>]*>/g, " ");
    for (const label of ["负责人", "标签", "计划开始", "计划截止"])
      assert.match(html, new RegExp(label + "\\s+未设置"));
    assert.match(html, /实际耗时/);
    assert.match(html, /4s/);
    assert.doesNotMatch(html, /负责人\s+worker-not-owner/);
  }
});

test("an empty Issue plan never borrows actual timestamps, worker, author or changes, including zero duration", async () => {
  const task = row("no-plan", 42);
  task.status.startedAt = task.status.completedAt = "2025-03-05T00:00:00Z";
  task.result.timings.durationMs = 0;
  const { state, paint } = setup([task], n => detail(n, {
    author: "author-not-owner", updatedAt: "2025-03-05T00:00:00Z",
    assignees: [], labels: [], milestoneDueAt: null,
  }));
  const [node] = paint();
  await flush();
  const plan = node.innerHTML.replace(/<[^>]*>/g, " ");
  for (const label of ["负责人", "标签", "计划开始", "计划截止"])
    assert.match(plan, new RegExp(label + "\\s+未设置"));
  assert.doesNotMatch(plan, /2025|worker-|author-|#93/);
  for (const mode of ["list", "board", "waterfall", "full"]) {
    state.taskViewMode = mode;
    state.taskFullList = mode === "full";
    assert.match(renderTasks97(state), /\b0s\b/);
  }
  task.status = { status: "pending" };
  delete task.result;
  assert.match(renderTasks97(state), /class="tl-duration-value">未设置</);
});

test("only visible project bindings read the existing API once across modes, folding, paging and polling", async () => {
  const foreign = row("00", 7);
  foreign.task.payload.repo = "org/other";
  const conflict = row("01", 8);
  conflict.deliveryBinding = { projectScope: JSON.stringify(["other", project.repo]) };
  const folded = row("02", 9);
  folded.status.status = "failed";
  const tasks = [foreign, conflict, folded, ...[7, 7, "7", null, 0, -1, 1.1, 11, 12].map((n, i) => row("a" + i, n))];
  const { state, paint, api } = setup(tasks);
  const paths = [];
  api.readWorkbench = createApiClient({ fetch: async (path, options) => {
    paths.push([path, options.method]);
    return Response.json(detail(Number(new URL(path, "http://local").searchParams.get("number")), {
      assignees: ["<owner>", "second"], labels: ["<label>"], milestoneDueAt: "2028-02-29T12:00:00.000Z",
    }));
  } }).readWorkbench;
  state.taskCollapsedGroups = new Set(["failed"]);
  paint();
  paint();
  await flush();
  assert.deepEqual(paths, [["/api/healing/workbench/github-issue?number=7&page=1", "GET"]]);
  for (const mode of ["list", "board", "waterfall"]) {
    state.taskViewMode = mode;
    state.snapshot = { ...state.snapshot };
    paint();
    await flush();
    const html = renderTasks97(state);
    assert.equal(html.match(/&lt;owner&gt;/g)?.length, mode === "list" ? 2 : 3);
    assert.match(html, /second/);
    assert.match(html, /&lt;label&gt;/);
    assert.match(html, /2028-02-29/);
    assert.doesNotMatch(html, /<owner>|<label>|private body|synthetic-a/);
  }
  assert.equal(paths.length, 2);
  state.taskPage = 2;
  state.taskFilters = { query: "a8" };
  paint();
  await flush();
  assert.equal(paths.length, 3);
  assert.match(paths[2][0], /number=12&/);
  state.taskFilters = {};
  paint();
  await flush();
  assert.equal(paths.length, 4);
  assert.match(paths[3][0], /number=11&/);
});

test("different project, session and manual refresh discard late results including an old 401", async () => {
  const pending = [];
  const { state, paint, auth, ctrl } = setup([row("a", 3)], () => {
    const request = Promise.withResolvers();
    pending.push(request);
    return request.promise;
  });
  paint();
  state.snapshot = { ...state.snapshot, project: { ...project, id: "other" } };
  paint();
  state.snapshot = { ...state.snapshot, csrfToken: "synthetic-b" };
  paint();
  paint(true);
  assert.equal(pending.length, 4);
  pending[3].resolve(detail(3, { assignees: ["current-owner"] }));
  await flush();
  pending[1].reject({ status: 401 });
  pending[0].resolve(detail(3, { labels: ["old-project"] }));
  pending[2].resolve(detail(3, { labels: ["old-refresh"] }));
  await flush();
  assert.match(renderTasks97(state), /current-owner/);
  assert.doesNotMatch(renderTasks97(state), /old-project|old-refresh/);
  assert.equal(auth.length, 0);
  ctrl.reset();
  assert.doesNotMatch(renderTasks97(state), /current-owner/);
  paint();
  pending[4].reject({ status: 401 });
  await flush();
  assert.equal(auth.length, 1);
  paint();
  assert.equal(pending.length, 5);
});

test("wrong source, wrong number and failed reads are distinct from empty fields and refreshable", async () => {
  const { state, paint, calls } = setup([row("a", 1), row("b", 2), row("c", 3)], async number => {
    if (calls.length > 3) return detail(number);
    if (number === 1) throw new Error("private reason");
    if (number === 2) return detail(42, { labels: ["wrong-number"] });
    return { ...detail(number, { labels: ["wrong-source"] }), sync: { sourceInstanceId: "github:other/repo" } };
  });
  paint();
  await flush();
  paint();
  const html = renderTasks97(state);
  assert.equal(calls.length, 3);
  assert.equal(html.match(/读取失败/g)?.length, 3);
  assert.doesNotMatch(html, /wrong-|private reason/);
  paint(true);
  await flush();
  assert.equal(calls.length, 6);
  assert.doesNotMatch(renderTasks97(state), /读取失败|读取中/);
  assert.match(renderTasks97(state), /未设置/);
});

test("request concurrency and retained results stay bounded, with no queued reads after navigation", async () => {
  const wait = Promise.withResolvers();
  const tasks = Array.from({ length: 110 }, (_, i) => row(String(i).padStart(3, "0"), i + 1));
  const { state, calls, paint } = setup(tasks, async number => {
    await wait.promise;
    return detail(number);
  });
  state.taskPageSize = 50;
  paint();
  paint();
  assert.ok(calls.length > 0 && calls.length <= 4);
  const started = calls.length;
  state.view = "overview";
  paint();
  wait.resolve();
  await flush();
  assert.equal(calls.length, started);
  state.view = "tasks";
  for (const taskPage of [1, 2, 3, 1]) {
    state.taskPage = taskPage;
    paint();
    await flush();
  }
  assert.equal(calls.filter(({ params }) => params.number === 1).length, 3);
  state.mode = "demo";
  const total = calls.length;
  paint(true);
  assert.equal(calls.length, total);
});

test("list attribution is checked before the conversion can construct a local binding", async t => {
  const { createWorkbenchConnectors } = await import("../apps/healing-hub/src/workbench-connectors.mjs");
  const { state, writes, submit } = forms(t);
  for (const repo of ["other/repo", project.repo]) {
    const connector = createWorkbenchConnectors({
      env: { HUB_GITHUB_READ_ENABLED: "1" },
      fetchImpl: async () => Response.json([{
        number: 7, title: "sample", state: "open",
        repository_url: "https://api.github.com/repos/" + repo,
        html_url: "https://github.com/" + repo + "/issues/7",
      }]),
    });
    const read = connector.read("github-issues", state.snapshot);
    state.workbench.data = null;
    if (repo === project.repo) state.workbench.data = await read;
    else await assert.rejects(read, { code: "UPSTREAM_FORMAT" });
    submit("convert", 7, "lint-error");
    assert.equal(writes.length, Number(repo === project.repo));
  }
  assert.deepEqual(writes[0].issueBinding, { projectId: project.id, repo: project.repo, number: 7 });
});
