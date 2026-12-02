import test from "node:test";
import assert from "node:assert/strict";
import { createApiClient } from "../apps/console/public/api-client.js";
import { createWorkbenchController } from "../apps/console/public/workbench-controller.js";
import {
  initialWorkbench,
  workbenchScope,
} from "../apps/console/public/workbench-model.js";
import { renderRequirements } from "../apps/console/public/workbench-requirements.js";

const at = "2026-12-01T00:00:00.000Z";
const sha = "a".repeat(40);
const row = (number = 7) => ({
  number,
  title: `Requirement ${number}`,
  body: "Body",
  state: "open",
  headSha: sha,
});
const comment = (id, author, body) => ({ id, author, body, at });
const comments = [
  comment(1, "Reviewer", "Discussion-body-sentinel"),
  comment(2, "tester", "<img src=x onerror=alert(1)>Coverage"),
];
const json = (data) =>
  new Response(JSON.stringify(data), {
    headers: { "Content-Type": "application/json" },
  });
const settle = () => new Promise((resolve) => setImmediate(resolve));
function harness() {
  const state = {
    mode: "live",
    view: "requirements",
    snapshot: { project: { id: "p", repo: "owner/repo" } },
  };
  state.workbench = {
    ...initialWorkbench(state.view),
    scope: workbenchScope(state),
    tab: "github-prs",
  };
  let clock = Date.parse(at);
  let fetchedAt = at;
  let delayedList;
  const requests = [];
  const sync = () => ({
    sourceInstanceId: `github:${state.snapshot.project.repo}`,
    observedAt: fetchedAt,
    scope: "single-page",
    rateLimit: null,
  });
  const api = createApiClient({
    fetch: (path, options) => {
      requests.push({ path, options });
      if (path.includes("/issue-draft"))
        return Promise.resolve(json({ draft: null, pending: null }));
      if (path.includes("/issue-edit-status"))
        return Promise.resolve(json({ enabled: false }));
      if (path.includes("/records"))
        return Promise.resolve(json({ items: [] }));
      if (/\/github-(?:prs|issues)\?/.test(path))
        return delayedList
          ? delayedList()
          : Promise.resolve(
              json({
                page: 1,
                items: [row(), row(8)],
                hasMore: false,
                sync: sync(),
              }),
            );
      const params = new URL(path, "https://console.invalid").searchParams;
      const page = Number(params.get("page"));
      return Promise.resolve(
        json({
          item: row(Number(params.get("number"))),
          comments: page === 1 ? comments : [],
          page,
          hasMore: page === 1,
          sync: sync(),
        }),
      );
    },
  });
  const controller = createWorkbenchController({
    state,
    api,
    now: () => clock,
    render() {},
  });
  const click = (action, data = {}) =>
    controller.handleClick({}, { dataset: { action, ...data } });
  const input = (value, isComposing = false) =>
    controller.handleInput({
      target: { id: "wb-comment-search", value },
      isComposing,
    });
  return {
    state,
    controller,
    click,
    input,
    requests,
    html: () => renderRequirements(state, state.workbench),
    setDelay(read) {
      delayedList = read;
    },
    async tick() {
      clock += 30001;
      fetchedAt = new Date(clock).toISOString();
      await controller.sync();
    },
  };
}
const discussion = (html) =>
  html.match(/<aside id="wb-discussion-content"[\s\S]*?<\/aside>/)?.[0] ?? "";

test("discussion is collapsed by default, reveals bounded source data and preserves its open state", async () => {
  const h = harness();
  await h.controller.sync(true);
  assert.match(h.html(), /id="wb-discussion-toggle"[^>]*aria-expanded="false"/);
  assert.doesNotMatch(h.html(), /Discussion-body-sentinel/);
  assert.match(h.html(), /本页 2 条/);
  const reads = h.requests.length;
  h.click("wb-discussion-toggle");
  const html = discussion(h.html());
  assert.match(h.html(), /id="wb-discussion-toggle"[^>]*aria-expanded="true"/);
  assert.doesNotMatch(html, /aria-label="讨论记录" hidden/);
  assert.match(html, /Discussion-body-sentinel/);
  assert.match(html, /&lt;img/);
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /GitHub.*#7/);
  assert.match(html, /当前评论页/);
  assert.equal(h.requests.length, reads);
  await h.tick();
  assert.match(h.html(), /id="wb-discussion-toggle"[^>]*aria-expanded="true"/);
});

test("discussion search matches author or body on this page without reading GitHub", async () => {
  const h = harness();
  await h.controller.sync(true);
  h.click("wb-discussion-toggle");
  const reads = h.requests.length;
  assert.equal(h.input("REVIEWER"), true);
  assert.match(discussion(h.html()), /Discussion-body-sentinel/);
  assert.doesNotMatch(discussion(h.html()), /&lt;img/);
  h.input("coverage");
  assert.match(discussion(h.html()), /&lt;img/);
  assert.doesNotMatch(discussion(h.html()), /Discussion-body-sentinel/);
  h.input("no such comment");
  assert.match(discussion(h.html()), /本页没有匹配评论/);
  assert.match(
    discussion(h.html()),
    /data-action="wb-comment-page"[^>]*data-page="2"/,
  );
  assert.equal(h.requests.length, reads);
  h.click("wb-comment-clear");
  assert.match(discussion(h.html()), /Discussion-body-sentinel/);
  assert.equal(h.requests.length, reads);
});

test("comment paging keeps filter and expansion for one item and selection clears both", async () => {
  const h = harness();
  await h.controller.sync(true);
  h.click("wb-discussion-toggle");
  h.input("no match");
  h.click("wb-comment-page", { page: "2" });
  await settle();
  assert.match(h.html(), /id="wb-discussion-toggle"[^>]*aria-expanded="true"/);
  assert.match(discussion(h.html()), /本页没有评论/);
  assert.match(discussion(h.html()), /value="no match"/);
  h.click("wb-select", { id: "8" });
  await settle();
  assert.match(h.html(), /id="wb-discussion-toggle"[^>]*aria-expanded="false"/);
  assert.equal(h.state.workbench.commentQuery, "");
  assert.equal(h.state.workbench.detail.item.number, 8);
});

test("pausing aborts an in-flight read and fences its late response while manual refresh stays one-shot", async () => {
  const h = harness();
  await h.controller.sync(true);
  let finish;
  h.setDelay(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const pending = h.controller.sync(true);
  assert.equal(h.state.workbench.loading, true);
  const signal = h.requests.at(-1).options.signal;
  h.click("wb-github-pause");
  finish(json({ page: 1, items: [row(99)], hasMore: false }));
  await pending;
  assert.equal(signal.aborted, true);
  assert.equal(h.state.workbench.loading, false);
  assert.equal(h.state.workbench.detail.item.number, 7);
  assert.equal(h.state.workbench.data.items[0].number, 7);
  const reads = h.requests.length;
  await h.tick();
  assert.equal(h.requests.length, reads);
  assert.match(h.html(), /自动更新已暂停/);
  h.setDelay(null);
  await h.controller.sync(true);
  assert.equal(h.requests.length, reads + 2);
  assert.equal(h.state.workbench.githubPaused, true);
  h.click("wb-github-pause");
  await settle();
  assert.equal(h.requests.length, reads + 4);
  assert.equal(h.state.workbench.githubPaused, false);
});

test("resuming automatic reads preserves an unsaved review and reset never carries pause across projects", async () => {
  const h = harness();
  await h.controller.sync(true);
  h.click("wb-github-pause");
  h.state.workbench.reviewDraft.note = "unsaved review";
  const reads = h.requests.length;
  h.click("wb-github-pause");
  await settle();
  assert.equal(h.state.workbench.reviewDraft.note, "unsaved review");
  assert.equal(h.requests.length, reads);
  h.click("wb-github-pause");
  h.state.snapshot.project = { id: "other", repo: "owner/other" };
  await h.controller.sync();
  assert.equal(h.state.workbench.githubPaused, false);
  assert.equal(h.state.workbench.discussionOpen, false);
  assert.equal(h.state.workbench.reviewDraft.note, "");
  assert.equal(
    h.state.workbench.detail.sync.sourceInstanceId,
    "github:owner/other",
  );
});
