import assert from "node:assert/strict";
import test from "node:test";
import { renderRequirements97 } from "../apps/console/public/workspace97-views.js";
import { createWorkbenchController } from "../apps/console/public/workbench-controller.js";
import { initialWorkbench, workbenchScope } from "../apps/console/public/workbench-model.js";
import { createWorkbenchConnectors } from "../apps/healing-hub/src/workbench-connectors.mjs";

function fixture() {
  const project = { id: "lab", repo: "lab/fixture" };
  const state = {
    mode: "live", view: "requirements",
    snapshot: { project, tasks: [], activity: [], capabilities: {} },
  };
  const source = { source: "github", sync: { sourceInstanceId: "github:" + project.repo } };
  const issue = (number, title, updatedAt) => ({
    number, title, updatedAt, labels: [], state: "open", kind: "issue",
    contractHash: String(number).repeat(64),
    activity: { projectId: project.id, repo: project.repo, issueNumber: number, threads: [] },
  });
  const first = issue(1, "目录", "2026-04-02T01:02:03Z");
  first.requirementStatus = "submit";
  const second = issue(2, "排版", "2026-04-05T04:00:00Z");
  second.activity.threads.push({
    id: "task", name: "<thread>", prNumber: 53, omittedRuns: 1,
    runs: [{ agentName: "Print", status: "running" }],
  });
  const third = issue(3, "独立记录", "");
  third.state = "closed";
  const item = {
    ...first, bodyTruncated: false, bodyRedacted: false,
    body: "- [ ] 父项\n  - [x] 子项 <i>\n\n```\n- [x] 代码示例\n```",
  };
  const w = state.workbench = {
    ...initialWorkbench(state.view), scope: workbenchScope(state), selected: "1",
    data: { ...source, page: 1, items: [first, second, third] },
    detail: { ...source, item, comments: [] },
  };
  const calls = [];
  const controller = createWorkbenchController({
    state, render() {}, api: { readWorkbench(kind) { calls.push(kind); } },
  });
  const click = (value, action = "wb-req-view") =>
    controller.handleClick({}, { dataset: { action, value } });
  const html = () => renderRequirements97(state);
  const pool = () => html().split('aria-label="需求拆解">')[1]?.split("</section>")[0] || "";
  return { state, w, controller, click, calls, html, pool };
}

test("the same page projects into three local views without losing the decision or reading again", () => {
  const { w, click, calls, html, pool } = fixture();
  const draft = w.decisionDraft = { note: "未保存" };
  const detail = w.detail;
  for (const view of ["list", "board", "waterfall", "list"]) {
    click(view);
    assert.ok(pool().includes(`data-value="${view}" aria-pressed="true"`));
    assert.equal(pool().match(/data-action="wb-select"/g)?.length, 3);
    assert.match(pool(), /待评审/);
    assert.match(pool(), /处理中/);
    assert.match(pool(), /Issue 已关闭/);
    assert.doesNotMatch(pool(), /已合并|已批准|待建单/);
    assert.match(html(), /需求流转/);
    assert.match(html(), /任务审批入口/);
    assert.equal(w.decisionDraft, draft);
    assert.equal(w.detail, detail);
    assert.equal(w.selected, "1");
  }
  click("other");
  assert.equal(w.reqView, "list");
  assert.deepEqual(calls, []);
});

test("only a matching full current Issue contributes real GFM checkboxes, with nested ancestry", () => {
  const { w, pool } = fixture();
  assert.match(pool(), /1 \/ 2 子任务/);
  assert.match(pool(), /父项[\s\S]*<ul><li>[\s\S]*子项 &lt;i&gt;/);
  assert.doesNotMatch(pool(), /代码示例|<i>子项/);
  assert.equal(pool().match(/<progress /g)?.length, 1);
  for (const change of [{ bodyTruncated: true }, { bodyRedacted: true }, { contractHash: "f".repeat(64) }]) {
    const saved = w.detail.item;
    w.detail.item = { ...saved, ...change };
    assert.doesNotMatch(pool(), /父项|<progress /);
    assert.match(pool(), /待核/);
    w.detail.item = saved;
  }
  w.detail.item.body = "- [ ] 尚未完成";
  assert.match(pool(), /0 \/ 1 子任务/);
  w.detail.item.body = "";
  assert.match(pool(), /正文无清单/);
  w.detail.item.body = Array(55).fill("- [x] 校对").join("\n");
  assert.match(pool(), /55 \/ 55 子任务/);
  w.selected = "2";
  assert.doesNotMatch(pool(), /校对|<progress /);
});

test("a linked thread is evidence for its project, repository and issue only", () => {
  const { w, pool } = fixture();
  const row = w.data.items[1];
  assert.match(pool(), /&lt;thread&gt;[\s\S]*PR #53/);
  assert.match(pool(), /Print/);
  assert.match(pool(), /运行中/);
  assert.match(pool(), /另有 1 条 Run/);
  for (const change of [{ issueNumber: 1 }, { projectId: "foreign" }, { repo: "other/repo" }]) {
    const saved = row.activity;
    row.activity = { ...saved, ...change };
    assert.doesNotMatch(pool(), /Print|处理中|PR #53|&lt;thread&gt;/);
    row.activity = saved;
  }
  row.activityError = "unavailable";
  w.data.requirementStatusError = "forbidden";
  assert.doesNotMatch(pool(), /Print|处理中|待评审|PR #53/);
  assert.match(pool(), /待核/);
});

test("waterfall plots observed timestamps only and handles one, no and invalid instants", () => {
  const { w, click, pool } = fixture();
  click("waterfall");
  assert.match(pool(), /未提供排期/);
  assert.equal(pool().match(/class="req-point"/g)?.length, 2);
  assert.match(pool(), /时间未提供/);
  w.data.items[0].updatedAt = "n/a";
  assert.equal(pool().match(/class="req-point"/g)?.length, 1);
  w.data.items[1].updatedAt = null;
  assert.doesNotMatch(pool(), /req-point|NaN|Infinity|1970/);
  for (const invalid of ["0", "2026-02-30T10:00:00Z", "2026-01-01T09:15:00"]) {
    w.data.items[1].updatedAt = invalid;
    assert.doesNotMatch(pool(), /req-point|NaN|Infinity/);
  }
});

test("search, group filtering, errors, draft isolation and conversion permissions survive projections", () => {
  const { state, w, controller, click, html, pool } = fixture();
  click("board");
  controller.handleInput({ target: { id: "wb-search", value: "排版" } });
  assert.match(pool(), /排版/);
  assert.doesNotMatch(pool(), /独立记录|目录/);
  w.query = "";
  click("closed", "wb-req-filter");
  assert.match(pool(), /独立记录/);
  assert.doesNotMatch(pool(), /排版|目录/);
  click("all", "wb-req-filter");
  const convert = () => pool().match(/data-action="ws97-requirement-convert"[^>]*>/)?.[0];
  assert.match(convert(), /disabled/);
  state.snapshot.capabilities.trigger = true;
  assert.doesNotMatch(convert(), /disabled/);
  state.pendingAction = "trigger";
  assert.match(convert(), /disabled/);
  w.githubReadError = { part: "detail" };
  w.error = "未能读取";
  assert.match(html(), /重试详情/);
  assert.doesNotMatch(pool(), /父项|<progress /);
  w.tab = "github-prs";
  assert.doesNotMatch(pool(), /wb-req-view|转任务/);
  w.tab = "github-issues";
  state.snapshot.project = { id: "new", repo: "new/repo" };
  assert.doesNotMatch(html(), /Print|排版|父项/);
});

test("a changed contract cannot carry its earlier decision into a group", () => {
  const { w, pool } = fixture();
  w.detail.item.contractHash = "e".repeat(64);
  assert.doesNotMatch(pool(), /待评审|父项/);
  w.data.items[1].activity.threads[0].runs[0].status = "completed";
  assert.doesNotMatch(pool(), /处理中|已合并/);
  assert.match(pool(), /Run · 已完成/);
  w.data.sync = { sourceInstanceId: "github:lab/other" };
  assert.doesNotMatch(pool(), /排版|Print|目录/);
  assert.match(pool(), /来源待核/);
});

test("group collapse stays local, can be reopened by filter, and cannot affect the inbox", () => {
  const { state, w, controller, click, calls, pool } = fixture();
  controller.handleToggle({ target: { dataset: { reqGroup: "review" }, isConnected: true, open: false } });
  click("board");
  assert.match(pool(), /data-req-group="review">/);
  click("review", "wb-req-filter");
  assert.match(pool(), /data-req-group="review" open>/);
  state.view = "approvals";
  state.approvalScope = "requirements";
  click("waterfall");
  assert.notEqual(state.workbench, w);
  assert.equal(state.workbench.reqView, undefined);
  assert.deepEqual(calls, []);
});

test("a view change restores local form input only for the same workspace and Issue", t => {
  const { state, click } = fixture();
  const form = { id: "ws97-convert-form", dataset: { number: "1" } };
  const old = { form, name: "priority", value: "urgent" };
  const field = { value: "medium" };
  const current = { dataset: { number: "1" }, elements: { namedItem: () => field } };
  const original = globalThis.document;
  t.after(() => {
    if (original === undefined) delete globalThis.document;
    else globalThis.document = original;
  });
  globalThis.document = { querySelectorAll: () => [old], getElementById: () => current };
  click("board");
  assert.equal(field.value, "urgent");
  current.dataset.number = "2";
  field.value = "medium";
  click("list");
  assert.equal(field.value, "medium");
  current.dataset.number = "1";
  state.snapshot = { ...state.snapshot, project: { id: "next", repo: "other/repo" } };
  click("board");
  assert.equal(field.value, "medium");
});

test("the real Issue connector projects only the selected matching checklist, never the PR or quoted example", async () => {
  const { state, w, pool } = fixture();
  state.snapshot.project.defaultBranch = "main";
  const issue = {
    number: 1, title: "复核", state: "open", updated_at: "2026-04-20T19:00:00Z",
    body: "> - [x] 引用示例\n\n- [ ] 检查交付", labels: [{ name: "workflow" }],
  };
  const connector = createWorkbenchConnectors({
    env: { HUB_GITHUB_READ_ENABLED: "1" },
    async fetchImpl(url, init) {
      assert.equal(init.method ?? "GET", "GET");
      const path = new URL(url).pathname;
      if (path.endsWith("/issues"))
        return Response.json([issue, { ...issue, number: 2, title: "错误的 PR", pull_request: {} }]);
      if (path.endsWith("/issues/1")) return Response.json(issue);
      if (path.endsWith("/comments")) return Response.json([]);
      if (path.endsWith("/commits/main")) return Response.json({ sha: "a".repeat(40) });
      assert.fail("unexpected request");
    },
  });
  w.data = await connector.read("github-issues", state.snapshot, new URLSearchParams());
  assert.doesNotMatch(pool(), /检查交付|<progress /);
  w.detail = await connector.read("github-issue", state.snapshot, new URLSearchParams("number=1"));
  assert.match(pool(), /0 \/ 1 子任务/);
  assert.match(pool(), /检查交付/);
  assert.doesNotMatch(pool(), /引用示例|错误的 PR|优先级 P3/);
  assert.match(pool(), /2026\/04\/21 03:00/);
});
