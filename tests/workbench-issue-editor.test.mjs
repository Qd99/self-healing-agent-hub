import assert from "node:assert/strict";
import test from "node:test";
import { createWorkbenchController } from "../apps/console/public/workbench-controller.js";
import {
  initialWorkbench,
  workbenchScope,
} from "../apps/console/public/workbench-model.js";
import { renderRequirements } from "../apps/console/public/workbench-requirements.js";
import { renderDocumentMarkdown } from "../apps/console/public/workbench-markdown.js";

const time = "2026-12-01T00:00:00.000Z";
const item = {
  number: 7,
  title: "Issue",
  body: "# Original",
  state: "open",
  contractHash: "a".repeat(64),
  updatedAt: time,
  baselineSha: "b".repeat(40),
  bodyTruncated: false,
  bodyRedacted: false,
};
function fixture() {
  const state = {
    mode: "live",
    view: "requirements",
    snapshot: {
      project: { id: "p", repo: "fixture/repo" },
      storage: { status: "ready" },
    },
  };
  state.workbench = {
    ...initialWorkbench("requirements"),
    scope: workbenchScope(state),
    tab: "github-issues",
    data: { items: [{ number: 7, title: "Issue" }] },
    detail: { item, comments: [] },
    selected: "7",
  };
  const calls = [],
    render = () => {};
  const api = {
    readIssueDraft: async () => ({ draft: null }),
    saveIssueDraft: async (body) => {
      calls.push(body);
      return { draft: { ...body, version: 1, savedAt: time } };
    },
  };
  const controller = createWorkbenchController({
    state,
    api,
    render,
    runMutation: async (_key, request, { onSuccess, onError } = {}) => {
      try {
        const result = await request();
        onSuccess?.(result);
        return result;
      } catch (error) {
        onError?.(error);
        return null;
      }
    },
  });
  return {
    state,
    calls,
    api,
    controller,
    html: () => renderRequirements(state, state.workbench),
    click(action) {
      controller.handleClick({}, { dataset: { action } });
    },
  };
}

test("Issue editor uses the exact document renderer for preview and preserves raw Markdown", async () => {
  const h = fixture();
  h.click("wb-editor-open");
  h.controller.handleInput({
    target: { id: "wb-editor-body", value: "## Edited\n\n- [x] Verified" },
  });
  assert.match(h.html(), /## Edited/);
  h.click("wb-editor-preview");
  assert.ok(
    h.html().includes(renderDocumentMarkdown("## Edited\n\n- [x] Verified")),
  );
  assert.equal(h.calls.length, 0);
});

test("saving a draft is bound to the current Issue hash and never publishes", async () => {
  const h = fixture();
  h.click("wb-editor-open");
  h.controller.handleInput({
    target: { id: "wb-editor-body", value: "# Changed" },
  });
  h.controller.handleSubmit({
    target: { id: "wb-issue-draft-form" },
    preventDefault() {},
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.calls, [
    {
      number: 7,
      expectedVersion: 0,
      baseHash: item.contractHash,
      baseUpdatedAt: item.updatedAt,
      body: "# Changed",
    },
  ]);
  assert.equal(h.state.workbench.issueDraft.body, "# Changed");
  assert.match(h.html(), /草稿已保存/);
});

test("publishing requires saved current draft, explicit confirmation and separate editor credential", async () => {
  const h = fixture();
  h.state.workbench.issueEditEnabled = true;
  h.click("wb-editor-open");
  h.controller.handleInput({
    target: { id: "wb-editor-body", value: "# Changed" },
  });
  h.click("wb-editor-confirm");
  assert.doesNotMatch(h.html(), /id="wb-issue-publish-form"/);
  h.controller.handleSubmit({
    target: { id: "wb-issue-draft-form" },
    preventDefault() {},
  });
  await new Promise((resolve) => setImmediate(resolve));
  h.click("wb-editor-confirm");
  assert.match(h.html(), /id="wb-issue-publish-form"/);
  assert.match(h.html(), /原文版本/);
  assert.match(h.html(), /确认将草稿写入 GitHub Issue/);
  assert.doesNotMatch(h.html(), /github_pat_fake_private/);
  h.controller.handleInput({
    target: { id: "wb-editor-token", value: "github_pat_fake_private" },
  });
  h.controller.handleSubmit({
    target: {
      id: "wb-issue-publish-form",
      elements: { confirm: { checked: false } },
    },
    preventDefault() {},
  });
  assert.equal(h.calls.length, 1); // the earlier local draft only
});

test("a changed GitHub version keeps the saved draft and offers explicit refresh and rebind", async () => {
  const h = fixture();
  const w = h.state.workbench;
  w.issueDraft = {
    number: 7,
    version: 1,
    body: "# My draft",
    baseHash: "c".repeat(64),
    baseUpdatedAt: "2026-11-30T00:00:00.000Z",
  };
  h.click("wb-editor-open");
  assert.match(h.html(), /GitHub 原文已变化/);
  assert.match(h.html(), /重新绑定当前原文/);
  assert.doesNotMatch(h.html(), /对比并确认发布到 GitHub/);
  h.click("wb-editor-rebase");
  assert.equal(w.editorBody, "# My draft");
  h.controller.handleSubmit({
    target: { id: "wb-issue-draft-form" },
    preventDefault() {},
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.calls[0].baseHash, item.contractHash);
  assert.equal(h.calls[0].baseUpdatedAt, item.updatedAt);
});

test("refreshing while editing does not advance the opened draft version", async () => {
  const h = fixture(),
    w = h.state.workbench;
  w.issueDraft = {
    number: 7,
    version: 1,
    body: "# Mine",
    baseHash: item.contractHash,
    baseUpdatedAt: item.updatedAt,
  };
  h.click("wb-editor-open");
  h.api.readWorkbench = async (kind) =>
    kind === "github-issues"
      ? { items: [item] }
      : kind === "records"
        ? { items: [] }
        : { item, comments: [] };
  h.api.readIssueDraft = async () => ({
    draft: { ...w.issueDraft, version: 2, body: "# Other editor" },
  });
  h.click("wb-editor-refresh");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(w.issueDraft.version, 1);
  assert.equal(w.editorBody, "# Mine");
});

test("typing while a draft save waits never labels the new text as saved", async () => {
  const h = fixture();
  let finish;
  h.api.saveIssueDraft = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  h.click("wb-editor-open");
  h.controller.handleInput({
    target: { id: "wb-editor-body", value: "# First" },
  });
  h.controller.handleSubmit({
    target: { id: "wb-issue-draft-form" },
    preventDefault() {},
  });
  h.controller.handleInput({
    target: { id: "wb-editor-body", value: "# Second" },
  });
  finish({
    draft: {
      number: 7,
      version: 1,
      body: "# First",
      baseHash: item.contractHash,
      baseUpdatedAt: item.updatedAt,
      savedAt: time,
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.state.workbench.editorBody, "# Second");
  assert.equal(h.state.workbench.editorSaved, false);
});

test("a confirmed send stays bound to the draft shown in the confirmation", async () => {
  const h = fixture(),
    w = h.state.workbench;
  w.issueEditEnabled = true;
  w.issueDraft = {
    number: 7,
    version: 1,
    body: "# Mine",
    baseHash: item.contractHash,
    baseUpdatedAt: item.updatedAt,
  };
  h.click("wb-editor-open");
  h.click("wb-editor-confirm");
  w.issueDraft = { ...w.issueDraft, version: 2, body: "# Other editor" };
  let sent;
  h.api.publishIssueDraft = async (body) => {
    sent = body;
    return { state: "unknown", number: 7, requestId: body.requestId };
  };
  h.controller.handleInput({
    target: { id: "wb-editor-token", value: "editor-token" },
  });
  h.controller.handleSubmit({
    target: {
      id: "wb-issue-publish-form",
      elements: { confirm: { checked: true } },
    },
    preventDefault() {},
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent?.draftVersion, 1);
});

test("a late verified publish cannot close a different Issue editor", async () => {
  const h = fixture(),
    w = h.state.workbench;
  w.issueEditEnabled = true;
  w.issueDraft = {
    number: 7,
    version: 1,
    body: "# Mine",
    baseHash: item.contractHash,
    baseUpdatedAt: item.updatedAt,
  };
  h.click("wb-editor-open");
  h.click("wb-editor-confirm");
  let finish;
  h.api.publishIssueDraft = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  h.controller.handleInput({
    target: { id: "wb-editor-token", value: "editor-token" },
  });
  h.controller.handleSubmit({
    target: {
      id: "wb-issue-publish-form",
      elements: { confirm: { checked: true } },
    },
    preventDefault() {},
  });
  w.selected = "8";
  w.detail = { item: { ...item, number: 8 }, comments: [] };
  w.issueEditing = true;
  w.editorBody = "# Different Issue";
  finish({ state: "verified", number: 7, issue: { body: "# Mine" } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(w.issueEditing, true);
  assert.equal(w.editorBody, "# Different Issue");
  assert.equal(w.issuePublishReceipt, null);
});

test("idle status refresh updates GitHub facts without replacing edited Markdown", async () => {
  const h = fixture(),
    w = h.state.workbench;
  h.click("wb-editor-open");
  h.controller.handleInput({
    target: { id: "wb-editor-body", value: "# Unsent" },
  });
  h.api.readWorkbench = async (kind) =>
    kind === "github-issues"
      ? { items: [item] }
      : kind === "records"
        ? { items: [] }
        : {
            item: {
              ...item,
              state: "closed",
              contractHash: "d".repeat(64),
              updatedAt: "2026-12-01T01:00:00Z",
            },
            comments: [],
          };
  await h.controller.sync();
  assert.equal(w.detail.item.state, "closed");
  assert.equal(w.editorBody, "# Unsent");
  assert.match(h.html(), /GitHub 原文已变化/);
});

test("truncated or redacted Issue cannot enter editing or send a full-body draft", () => {
  const h = fixture();
  h.state.workbench.detail = {
    item: { ...item, bodyTruncated: true },
    comments: [],
  };
  assert.match(h.html(), /正文或标题不完整或已脱敏/);
  assert.doesNotMatch(h.html(), /data-action="wb-editor-open"/);
});
