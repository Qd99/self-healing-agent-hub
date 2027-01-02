import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { createWorkbenchController } from "../apps/console/public/workbench-controller.js";
import {
  initialWorkbench,
  workbenchScope,
} from "../apps/console/public/workbench-model.js";
import { renderRequirements } from "../apps/console/public/workbench-requirements.js";
import { renderShell } from "../apps/console/public/views.js";

const repo = "fixture/docs";
const sha = "a".repeat(40);
const item = {
  number: 7,
  title: "Example requirement",
  state: "open",
  author: "fixture",
  updatedAt: "2026-12-01T00:00:00.000Z",
  body: "DOCUMENT-BODY",
  baselineSha: sha,
  contractHash: "b".repeat(64),
  headSha: sha,
  baseRef: "main",
  labels: ["triage"],
  comments: 1,
  reviews: [],
  reviewsState: "ready",
  files: [],
  filesState: "ready",
  checks: [],
  checksTotal: 0,
  checksTruncated: false,
  checksState: "ready",
};
function fixture(pr = false) {
  const state = {
    mode: "live",
    view: "requirements",
    snapshot: {
      project: { id: "p", repo },
      activity: [],
      tasks: [],
      capabilities: {},
    },
  };
  state.workbench = {
    ...initialWorkbench(state.view),
    scope: workbenchScope(state),
    tab: pr ? "github-prs" : "github-issues",
    selected: "7",
    data: { items: [item], page: 1, hasMore: true },
    detail: {
      item,
      comments: [{ id: 1, author: "fixture", body: "SIDE-COMMENT" }],
      page: 1,
    },
  };
  const controller = createWorkbenchController({
    state,
    api: {
      readWorkbench() {
        throw Error("View controls must not make requests");
      },
    },
    render() {},
  });
  return {
    state,
    html: () => renderRequirements(state, state.workbench),
    click: (action, value) =>
      controller.handleClick({}, { dataset: { action, value } }),
  };
}

test("the requirements page presents one reading plane and compact source actions", () => {
  const { state } = fixture();
  const html = renderShell(state);
  assert.equal((html.match(/<h1>需求与审批<\/h1>/g) ?? []).length, 1);
  assert.match(
    html,
    /class="rw-surface"[^>]*>[\s\S]*<aside class="rw-rail"[\s\S]*<article class="rw-reader"/,
  );
  assert.match(
    html,
    /class="rw-page-actions"[\s\S]*id="wb-github-sync"[\s\S]*href="https:\/\/github\.com\/fixture\/docs"/,
  );
  assert.match(html, /需求工作区/);
  assert.match(html, /DOCUMENT-BODY[\s\S]*需求属性/);
  assert.doesNotMatch(html, /本地三方评审账本/);
});

test("the requirement pool leads with the document and the inbox leads with the decision", () => {
  const h = fixture();
  assert.match(h.html(), /需求流转[\s\S]*DOCUMENT-BODY[\s\S]*class="rw-decision"/);
  h.state.view = "approvals";
  h.state.approvalScope = "requirements";
  h.state.workbench.scope = workbenchScope(h.state);
  assert.match(h.html(), /需求流转[\s\S]*class="rw-decision"[\s\S]*DOCUMENT-BODY/);
});

test("opening the discussion rail leaves the selected document in place", () => {
  const h = fixture();
  assert.doesNotMatch(h.html(), /SIDE-COMMENT/);
  h.click("wb-discussion-toggle");
  const html = h.html();
  assert.match(html, /aria-controls="wb-discussion-content"/);
  assert.match(
    html,
    /<\/article><aside id="wb-discussion-content" class="rw-discussion"[\s\S]*SIDE-COMMENT/,
  );
  assert.match(html, /DOCUMENT-BODY/);
});

test("only the selected reader section appears; switching PR checks and Issue review is read-only", () => {
  const pr = fixture(true);
  assert.match(pr.html(), /概览/);
  assert.match(pr.html(), /DOCUMENT-BODY/);
  assert.doesNotMatch(pr.html(), /GitHub 未返回此 HEAD 的检查运行/);
  pr.click("wb-requirement-section", "checks");
  assert.match(pr.html(), /GitHub 未返回此 HEAD 的检查运行/);
  assert.doesNotMatch(pr.html(), /DOCUMENT-BODY/);
  const issue = fixture();
  issue.click("wb-requirement-section", "reviews");
  assert.match(issue.html(), /本地三方评审账本/);
  assert.doesNotMatch(issue.html(), /DOCUMENT-BODY/);
});

test("the review tab does not label an unread ledger as no reviews", () => {
  const issue = fixture();
  issue.click("wb-requirement-section", "reviews");
  assert.match(issue.html(), /尚未读取本地评审记录/);
  assert.doesNotMatch(issue.html(), />未记录</);
  issue.state.workbench.reviews = { items: [] };
  assert.doesNotMatch(issue.html(), />未记录<|0\s*\/\s*3/);
  assert.match(issue.html(), /未核|无法核对|待核/);
  issue.state.workbench.detail.source = "github";
  issue.state.workbench.detail.sync = { sourceInstanceId: "github:" + repo };
  issue.state.workbench.detail.item = { ...issue.state.workbench.detail.item, kind:"issue", bodyTruncated:false, bodyRedacted:false };
  issue.state.workbench.reviews = { items:[], total:0, page:1, pageSize:20, pageCount:1, history:false };
  assert.match(issue.html(), /0\s*\/\s*3/);
});

test("the keyboard-scrollable reader keeps its key on refresh but changes it for another issue or tab", () => {
  const h = fixture();
  const w = h.state.workbench;
  const reader = () => h.html().match(/<div class="rw-reader-body"[^>]*>/)?.[0];
  const key = () => reader()?.match(/data-requirement-scroll="([^"]+)"/)?.[1];
  assert.match(reader(), /tabindex="0"/);
  const original = key();
  assert.ok(original);
  w.detail = { ...w.detail, item: { ...item, body: "UPDATED-DOCUMENT" } };
  assert.equal(key(), original);
  w.detail = { ...w.detail, item: { ...item, number: 8 } };
  const next = key();
  assert.ok(next);
  assert.notEqual(next, original);
  h.click("wb-requirement-section", "reviews");
  assert.ok(key());
  assert.notEqual(key(), next);
});

test("both classic entries load the same requirements stylesheet", async () => {
  const html = await readFile(
    new URL("../apps/console/public/index.html", import.meta.url),
    "utf8",
  );
  assert.match(html, /name="console-default-mode" content="live"/);
  assert.match(html, /v20\/app\/muse-main\.js/);
  const legacy = await readFile(
    new URL("../apps/console/public/console-v20.html", import.meta.url),
    "utf8",
  );
  assert.match(legacy, /href="\.\/workbench-requirements\.css"/);
});
