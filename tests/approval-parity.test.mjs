import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { snapshot } from "../apps/console/test/helpers/snapshot.mjs";
import { renderApprovalPage } from "../apps/console/public/approval-views.js";
import { createDemoSnapshot } from "../apps/console/public/data.js";
import { createWorkbenchController } from "../apps/console/public/workbench-controller.js";
import {
  initialWorkbench,
  workbenchScope,
} from "../apps/console/public/workbench-model.js";

function taskState() {
  const { tasks } = createDemoSnapshot(Date.parse("2026-11-09T10:00:00Z"));
  return {
    mode: "live",
    view: "approvals",
    approvalScope: "tasks",
    snapshot: snapshot({
      tasks: tasks.filter((item) => item.reviewState === "pending"),
      capabilities: { approve: true },
    }),
  };
}

test("approval rows use this round’s submitter, never a gate owner or another round", () => {
  const state = taskState();
  const [first, second] = state.snapshot.tasks;
  first.approvalFlow.history[0].actor = "previous";
  first.approvalFlow.round++;
  first.approvalFlow.history.push({
    decision: "resubmitted",
    round: first.approvalFlow.round,
    actor: "new<actor>",
    at: "2026-11-09T10:00:00Z",
  });
  second.approvalFlow.history = [];
  const html = renderApprovalPage(state);
  const rows = html.match(
    /<button[^>]+data-action="select-approval"[^>]*>[\s\S]*?<\/button>/g,
  );
  assert.equal(rows.length, 2);
  assert.match(rows[0], /new&lt;actor&gt;/);
  assert.match(rows[0], /18:00/);
  assert.doesNotMatch(rows[0], /previous|new<actor>/);
  assert.match(rows[1], /未提供/);
  assert.doesNotMatch(rows[1], /new&lt;actor&gt;/);
  for (const row of rows)
    assert.doesNotMatch(row, /type="submit"|approve-gate|reject-gate/);
});

test("task filters distinguish approval from execution and never enable a read-only decision", () => {
  const state = taskState();
  const approved = state.snapshot.tasks[1];
  approved.approvalFlow.source = "server";
  approved.approvalFlow.status = "approved";
  approved.approvalFlow.gates.forEach((gate) => (gate.status = "approved"));
  approved.status.status = "failed";
  state.snapshot.capabilities.approve = false;
  state.approvalFilter = "all";
  state.approvalError = "决定未保存";
  assert.doesNotMatch(renderApprovalPage(state), /决定未保存/);
  state.approvalTaskId = state.snapshot.tasks[0].task.id;
  const html = renderApprovalPage(state);
  assert.match(html, /type="search"/);
  assert.match(html, /已授权，执行失败/);
  assert.match(html, /已拒绝/);
  assert.match(html, /决定未保存/);
  for (const value of ["approve-gate", "reject-gate"])
    assert.match(html, new RegExp(`value="${value}"[^>]*disabled`));
});

test("the inbox searches only the current identity’s loaded page and keeps batch decisions guarded", () => {
  const state = taskState();
  state.approvalScope = "requirements";
  const { project, auth } = state.snapshot;
  const item = {
    number: 7,
    title: "Fixture requirement",
    state: "open",
    contractHash: "b".repeat(64),
    baselineSha: "a".repeat(40),
    expectedVersion: 1,
    requirementStatus: "submit",
  };
  state.workbench = {
    ...initialWorkbench("requirements"),
    scope: workbenchScope(state),
    data: {
      source: "local-inbox",
      projectId: project.id,
      repo: project.repo,
      actor: auth.actor,
      items: [item, { ...item, number: 8, title: "补充审计标准" }],
      page: 1,
    },
  };
  const controller = createWorkbenchController({ state, render() {} });
  const html = () => renderApprovalPage(state);
  assert.match(html(), /id="wb-search"/);
  assert.match(html(), /待我处理的需求/);
  controller.handleInput({ target: { id: "wb-search", value: "审计" } });
  assert.doesNotMatch(html(), /Fixture requirement/);
  assert.match(html(), /补充审计标准/);
  assert.match(html(), /1 \/ 2（本页）/);
  assert.match(html(), /data-action="wb-unavailable"[^>]*disabled/);
  state.snapshot.capabilities.approve = false;
  assert.match(html(), /data-action="wb-batch-open"[^>]*disabled/);
  assert.match(html(), /刷新权限/);
  state.snapshot.auth = { actor: "another" };
  assert.doesNotMatch(html(), /审计|Fixture requirement/);
});

if (process.env.NAV_BROWSER) {
  test("task decisions follow the visible selected request through filtering and resubmission", async (t) => {
    const { chromium } = createRequire(import.meta.url)("playwright");
    const browser = await chromium.launch({ channel: process.env.NAV_BROWSER });
    t.after(() => browser.close());
    const page = await browser.newPage({
      viewport: { width: 375, height: 812 },
      offline: true,
      serviceWorkers: "block",
      reducedMotion: "reduce",
    });
    page.setDefaultTimeout(4000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/*", (route) => {
      const req = route.request();
      const { origin, pathname } = new URL(req.url());
      if (
        origin !== "http://127.0.0.1" ||
        req.method() !== "GET" ||
        !/^\/healing\/[\w./-]*$/.test(pathname)
      ) {
        errors.push("unexpected request");
        return route.abort();
      }
      const asset = pathname.slice(9) || "index.html";
      return route.fulfill({
        path: fileURLToPath(
          new URL(`../apps/console/public/${asset}`, import.meta.url),
        ),
      });
    });
    await page.goto("http://127.0.0.1/healing/?demo=1#approvals");
    await page.click('[data-action="approval-scope"][data-value="tasks"]');
    const rows = page.locator(".af-request:visible");
    assert.equal(await rows.count(), 2);
    for (const selector of [".af-request-list", ".af-review-tabs"]) {
      assert.ok(
        await page
          .locator(selector)
          .evaluate((el) => el.scrollWidth <= el.clientWidth),
      );
    }
    const id = await rows.last().getAttribute("data-id");
    await page.click('button[data-layout="cards"]');
    await page.fill("#af-search", id);
    assert.equal(await rows.count(), 1);
    assert.equal(
      await page.locator("#approval-decision-form").isVisible(),
      false,
    );
    await rows.first().click();
    const form = page.locator("#approval-decision-form");
    assert.equal(await form.getAttribute("data-task-id"), id);
    assert.equal(await page.inputValue("#af-search"), id);
    assert.equal(
      await page.getAttribute('button[data-layout="cards"]', "aria-pressed"),
      "true",
    );
    await page.click('button[value="reject-gate"]');
    await page.locator(".af-form-error").waitFor();
    await page.fill("#approval-comment", "需补充验证");
    await page.click('button[value="reject-gate"]');
    await page.click('[data-filter="rejected"]');
    assert.equal(await rows.count(), 1);
    await page.fill("#resubmit-comment", "已补充验证");
    await page.click('#approval-resubmit-form button[type="submit"]');
    assert.equal(await form.getAttribute("data-round"), "2");
    assert.equal(await form.isVisible(), true);
    assert.equal(await rows.first().getAttribute("data-id"), id);
    for (const node of ["code-review", "execution-auth"]) {
      assert.equal(await form.getAttribute("data-node-id"), node);
      await page.click('button[value="approve-gate"]');
    }
    await page.click('[data-filter="approved"]');
    assert.equal(await rows.count(), 1);
    assert.equal(await rows.first().getAttribute("data-id"), id);
    assert.equal(await form.count(), 0);
    await page.click('[data-filter="pending"]');
    assert.equal(await rows.count(), 0);
    await page.click(".af-list-empty button");
    assert.equal(await rows.count(), 2);
    assert.deepEqual(errors, []);
  });

  test("a filtered inbox can return from mobile detail after revalidation removes the pending item", async (t) => {
    const { chromium } = createRequire(import.meta.url)("playwright");
    const browser = await chromium.launch({ channel: process.env.NAV_BROWSER });
    t.after(() => browser.close());
    const page = await browser.newPage({
      viewport: { width: 375, height: 812 },
      offline: true,
      serviceWorkers: "block",
    });
    const state = taskState();
    state.approvalScope = "requirements";
    state.workbench = {
      ...initialWorkbench("requirements"),
      scope: workbenchScope(state),
      query: "#7",
      mobileDetail: true,
      data: { items: [], page: 1 },
    };
    await page.setContent(renderApprovalPage(state));
    for (const css of ["approval", "workbench-requirements"]) {
      await page.addStyleTag({
        path: fileURLToPath(
          new URL(`../apps/console/public/${css}.css`, import.meta.url),
        ),
      });
    }
    assert.equal(await page.locator(".rw-decision").count(), 0);
    assert.equal(await page.locator("#wb-mobile-back").isVisible(), true);
  });
}
