import assert from "node:assert/strict";
import test from "node:test";
import { createWorkbenchConnectors } from "../apps/healing-hub/src/workbench-connectors.mjs";
import { createWorkbenchController } from "../apps/console/public/workbench-controller.js";
import { createWorkspace97Controller } from "../apps/console/public/workspace97-controller.js";
import { renderRequirements97 } from "../apps/console/public/workspace97-views.js";

const project = { id: "sample", repo: "org/repo", defaultBranch: "dev" };

async function fixture(t) {
  const state = {
    view: "requirements", mode: "live",
    snapshot: { project, tasks: [], capabilities: { trigger: true, approve: true } },
  };
  const writes = [], calls = [];
  const reply = { title: "原有标题", repo: project.repo };
  const connector = createWorkbenchConnectors({
    env: { HUB_GITHUB_READ_ENABLED: "1" },
    async fetchImpl(url) {
      const path = new URL(url).pathname;
      const issue = {
        number: 7, title: reply.title, state: "open", body: "正文",
        repository_url: "https://api.github.com/repos/" + reply.repo,
      };
      const other = { ...issue, number: 8, title: "另一条", state: "closed" };
      if (path.endsWith("/issues")) return Response.json([issue, other]);
      if (path.endsWith("/issues/7")) return Response.json(issue);
      if (path.endsWith("/issues/8")) return Response.json(other);
      if (path.endsWith("/commits/dev")) return Response.json({ sha: "a".repeat(40) });
      if (path.endsWith("/comments")) return Response.json([]);
      assert.fail("Unexpected read " + path);
    },
  });
  const api = {
    async readWorkbench(kind, params) {
      calls.push(kind);
      if (reply[kind]) return reply[kind]();
      if (kind === "records") return { items: [] };
      return connector.read(kind, state.snapshot, new URLSearchParams(params));
    },
    triggerTask(input) { writes.push(input); },
  };
  const options = { state, api, render() {}, toast() {}, runMutation: (_, request) => request() };
  const wb = createWorkbenchController(options);
  const ws = createWorkspace97Controller(options);
  await wb.sync(true);
  assert.equal(state.workbench.error, "");
  const pool = () => renderRequirements97(state).split('aria-label="需求拆解">')[1].split("</section>")[0];
  const convert = (id = 7) => ws.handleClick(null, {
    dataset: { action: "ws97-requirement-convert", id: String(id) },
  });
  const form = (number = 7) => ({ id: "ws97-convert-form", dataset: { number: String(number) } });
  t.mock.method(globalThis, "FormData", function () {
    return new Map([["type", "doc-outdated"], ["priority", "high"], ["title", "手动创建"]]);
  });
  const submit = (target = form()) => ws.handleSubmit({ target, preventDefault() {} });
  const change = (name, value, target = form()) => ws.handleChange({ target: { form: target, name, value } });
  return { state, reply, wb, ws, calls, writes, pool, convert, change, submit, form };
}

function blocked(h) {
  const html = h.pool();
  assert.match(html, /role="status"[^>]*>[^<]*待确认/);
  assert.doesNotMatch(html, /id="ws97-convert-form"/);
  const buttons = html.match(/<button[^>]+data-action="ws97-requirement-convert"[^>]*>/g) || [];
  assert.ok(buttons.length > 0);
  for (const button of buttons) assert.match(button, /disabled/);
}

test("rejected cross-repository refresh marks the cached page in all views, including empty filters", async t => {
  const h = await fixture(t);
  h.convert();
  assert.match(h.pool(), /确认转任务/);
  h.reply.repo = "other/repo";
  await h.wb.sync(true);
  const w = h.state.workbench;
  assert.deepEqual(w.githubReadError, { code: "UPSTREAM_FORMAT", part: "list" });
  for (const value of ["list", "board", "waterfall"]) {
    h.wb.handleClick({}, { dataset: { action: "wb-req-view", value } });
    assert.match(h.pool(), /需求读取失败.*旧/);
    assert.match(h.pool(), /原有标题/);
    blocked(h);
  }
  w.query = "无匹配记录";
  assert.match(h.pool(), /需求读取失败.*待确认/);
});

test("neither a previous form nor a new conversion can submit after a failed list read; fresh data recovers", async t => {
  const h = await fixture(t);
  h.convert();
  h.reply.repo = "other/repo";
  await h.wb.sync(true);
  h.submit();
  h.convert(8);
  h.submit(h.form(8));
  assert.deepEqual(h.writes, []);
  h.reply.repo = project.repo;
  h.reply.title = "更新后标题";
  await h.wb.sync(true);
  assert.doesNotMatch(h.pool(), /待确认|原有标题/);
  h.submit();
  assert.equal(h.writes.length, 0);
  h.convert();
  h.submit();
  assert.deepEqual(h.writes, [{
    title: "需求 #7：更新后标题", type: "doc-outdated", priority: "high", branch: "dev",
    issueBinding: { projectId: project.id, repo: project.repo, number: 7 },
  }]);
});

test("a delayed success cannot re-enable conversion after a newer failure", async t => {
  const h = await fixture(t);
  h.convert();
  const first = Promise.withResolvers();
  const old = h.state.workbench.data;
  h.reply["github-issues"] = () => first.promise;
  const pending = h.wb.sync(true);
  h.submit();
  assert.equal(h.writes.length, 0);
  blocked(h);
  h.reply["github-issues"] = () => { throw Error("连接失败"); };
  await h.wb.sync(true);
  first.resolve(old);
  await pending;
  blocked(h);
  h.submit();
  assert.equal(h.writes.length, 0);
});

test("pausing an unfinished list read cannot certify the old list; a manual refresh still works", async t => {
  const h = await fixture(t);
  h.convert();
  const delayed = Promise.withResolvers();
  h.reply["github-issues"] = () => delayed.promise;
  const pending = h.wb.sync(true);
  h.wb.handleClick({}, { dataset: { action: "wb-github-pause" } });
  delayed.resolve(h.state.workbench.data);
  await pending;
  h.submit();
  assert.equal(h.writes.length, 0);
  blocked(h);
  delete h.reply["github-issues"];
  await h.wb.sync(true);
  h.convert();
  h.submit();
  assert.equal(h.writes.length, 1);
});

test("requesting detail during a list refresh cannot bypass the pending list check", async t => {
  const h = await fixture(t);
  h.convert();
  const delayed = Promise.withResolvers();
  const previous = h.state.workbench.data;
  h.reply["github-issues"] = () => delayed.promise;
  const pending = h.wb.sync(true);
  h.reply["github-issues"] = () => { throw Error("列表不可用"); };
  await h.wb.sync(true, { reuseGithubList: true });
  delayed.resolve(previous);
  await pending;
  h.submit();
  assert.equal(h.writes.length, 0);
  assert.equal(h.state.workbench.githubReadError.part, "list");
  blocked(h);
});

test("a newer detail title invalidates only the conflicting list row", async t => {
  const h = await fixture(t);
  h.convert();
  h.reply.title = "新标题";
  await h.wb.sync(true, { reuseGithubList: true });
  assert.equal(h.state.workbench.detail.item.title, "新标题");
  assert.equal(h.state.workbench.data.items[0].title, "原有标题");
  h.submit();
  assert.equal(h.writes.length, 0);
  assert.match(h.pool(), /待确认/);
  const buttons = h.pool().match(/<button[^>]+data-action="ws97-requirement-convert"[^>]*>/g);
  assert.match(buttons.find(b => b.includes('data-id="7"')), /disabled/);
  assert.doesNotMatch(buttons.find(b => b.includes('data-id="8"')), /disabled/);
  assert.doesNotMatch(h.pool(), /确认转任务/);
  h.convert(8);
  h.submit(h.form(8));
  assert.equal(h.writes[0].issueBinding.number, 8);
  h.state.workbench.selected = "8";
  await h.wb.sync(true, { reuseGithubList: true });
  h.convert();
  h.submit();
  assert.equal(h.writes.length, 1);
  h.state.workbench.selected = "7";
  await h.wb.sync(true);
  h.convert();
  h.submit();
  assert.equal(h.writes[1].title, "需求 #7：新标题");
});

test("detail failure blocks conversion without dropping editor changes or binding a manual creation", async t => {
  const h = await fixture(t);
  h.wb.handleClick({}, { dataset: { action: "wb-editor-open" } });
  h.wb.handleInput({ target: { id: "wb-editor-body", value: "草稿" } });
  h.reply["github-issue"] = () => { throw Error("详情不可用"); };
  await h.wb.sync(true);
  assert.equal(h.state.workbench.githubReadError.part, "detail");
  h.convert();
  h.submit();
  h.ws.handleClick(null, { dataset: { action: "ws97-requirement-new" } });
  h.submit({ id: "ws97-new-form" });
  assert.deepEqual(h.writes, [{ title: "手动创建", type: "doc-outdated", priority: "high", branch: "dev" }]);
  assert.equal(h.state.workbench.editorBody, "草稿");
  blocked(h);
});

test("refreshing, stale snapshots and a project switch block old forms, including same-number Issues", async t => {
  const h = await fixture(t);
  h.convert();
  for (const flag of ["refreshing", "loading", "stale", "error"]) {
    h.state[flag] = true;
    h.submit();
    assert.equal(h.writes.length, 0, flag);
    blocked(h);
    delete h.state[flag];
  }
  h.state.snapshot = { ...h.state.snapshot, project: { ...project, id: "next" } };
  assert.match(h.pool(), /待确认/);
  assert.doesNotMatch(h.pool(), /原有标题/);
  h.submit();
  await h.wb.sync(true);
  h.submit();
  assert.equal(h.writes.length, 0);
  h.convert();
  h.submit();
  assert.equal(h.writes[0].issueBinding.projectId, "next");
});

test("a modern list must still match the pool's source, repository and Issue kind at submission", async t => {
  const h = await fixture(t);
  const w = h.state.workbench, data = w.data;
  for (const invalid of [
    { source: "local-inbox" }, { source: undefined }, { sync: undefined },
    { sync: { sourceInstanceId: "github:other/repo" } },
    { items: [{ ...data.items[0], kind: "pr" }] },
  ]) {
    h.convert();
    w.data = { ...data, ...invalid };
    h.submit();
    h.convert();
    h.submit();
    assert.equal(h.writes.length, 0);
    assert.doesNotMatch(h.pool(), /确认转任务/);
    w.data = data;
  }
});

function values(h) {
  const form = h.pool().match(/<form id="ws97-convert-form"[\s\S]*?<\/form>/)?.[0];
  assert.ok(form);
  return Array.from(form.matchAll(/<option value="([^"]*)"[^>]*selected/g), m => m[1]);
}

test("hiding the active row by group or search keeps both choices, without changing manual creation", async t => {
  const h = await fixture(t);
  const reads = h.calls.length;
  h.convert();
  h.change("type", "doc-outdated");
  h.change("priority", "high");
  const filter = value => h.wb.handleClick({}, { dataset: { action: "wb-req-filter", value } });
  const search = value => h.wb.handleInput({ target: { id: "wb-req-search", value } });
  filter("closed");
  assert.doesNotMatch(h.pool(), /ws97-convert-form/);
  filter("all");
  assert.deepEqual(values(h), ["doc-outdated", "high"]);
  search("另一条");
  assert.doesNotMatch(h.pool(), /ws97-convert-form/);
  search("");
  assert.deepEqual(values(h), ["doc-outdated", "high"]);
  h.ws.handleClick(null, { dataset: { action: "ws97-requirement-new" } });
  const manual = h.pool().split('id="ws97-new-form"')[1];
  assert.doesNotMatch(manual, /value="(doc-outdated|high)"[^>]*selected/);
  assert.equal(h.calls.length, reads);
  assert.deepEqual(h.writes, []);
});

test("different Issue, cancellation, account, project or session cannot inherit draft values", async t => {
  const h = await fixture(t);
  function edit() {
    h.convert();
    h.change("type", "lint-error");
    h.change("priority", "urgent");
    assert.deepEqual(values(h), ["lint-error", "urgent"]);
  }
  edit();
  h.convert(8);
  h.change("priority", "high", h.form(7));
  assert.deepEqual(values(h), ["", "medium"]);
  edit();
  h.ws.handleClick(null, { dataset: { action: "ws97-requirement-convert-cancel" } });
  h.convert();
  assert.deepEqual(values(h), ["", "medium"]);
  for (const change of [
    { auth: { actor: "another" } }, { project: { ...project, id: "other" } }, { csrfToken: "test-session" },
  ]) {
    edit();
    h.state.snapshot = { ...h.state.snapshot, ...change };
    await h.wb.sync(true);
    assert.doesNotMatch(h.pool(), /ws97-convert-form/);
    h.convert();
    h.change("type", "lint-error", { ...h.form(), isConnected: false });
    assert.deepEqual(values(h), ["", "medium"]);
  }
  assert.deepEqual(h.writes, []);
});
