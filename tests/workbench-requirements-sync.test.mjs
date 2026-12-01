import test from "node:test";
import assert from "node:assert/strict";
import { createApiClient } from "../apps/console/public/api-client.js";
import { createWorkbenchController } from "../apps/console/public/workbench-controller.js";
import {
  initialWorkbench,
  workbenchScope,
} from "../apps/console/public/workbench-model.js";
import { renderRequirements } from "../apps/console/public/workbench-requirements.js";

const commit = "a".repeat(40);
const nextCommit = "b".repeat(40);
const at = "2026-12-01T00:00:00.000Z";
const sync = (observedAt = at) => ({
  sourceInstanceId: "github:owner/repo",
  observedAt,
  scope: "single-page",
  rateLimit: { remaining: 0, resetAt: Date.parse("2026-12-01T01:00:00.000Z") },
});
const item = (headSha = commit) => ({
  number: 7,
  title: "PR for requirements",
  kind: "pr",
  state: "open",
  headSha,
  body: "Fixture PR body",
  checks: [],
  checksState: "ready",
  checksTotal: 0,
  checksTruncated: false,
});
const list = (headSha, observedAt) => ({
  page: 1,
  hasMore: true,
  items: [item(headSha)],
  sync: sync(observedAt),
});
const detail = (row = item(), observedAt) => ({
  item: row,
  comments: [],
  page: 1,
  hasMore: false,
  sync: sync(observedAt),
});

function stateWithPrs() {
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
  return state;
}

const json = (value, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
const html = (s) => renderRequirements(s, s.workbench);
function harness() {
  const state = stateWithPrs();
  let listReply = () => json(list());
  let detailReply = () => json(detail());
  let clock = Date.parse(at);
  const api = createApiClient({
    fetch: (path) =>
      path.includes("/github-prs") ? listReply() : detailReply(),
  });
  const controller = createWorkbenchController({
    state,
    api,
    render() {},
    now: () => clock,
  });
  return {
    state,
    controller,
    setList(reply) {
      listReply = reply;
    },
    setDetail(reply) {
      detailReply = reply;
    },
    tick() {
      clock += 30001;
      return controller.sync();
    },
  };
}

test("the synchronization panel displays only seen pages and reports actual zero quota", async () => {
  const { state, controller } = harness();
  await controller.sync(true);
  assert.match(html(state), /同步状态/);
  assert.match(html(state), /aria-expanded="false"/);
  controller.handleClick({}, { dataset: { action: "wb-github-sync" } });
  const markup = html(state);
  assert.match(markup, /aria-expanded="true"/);
  assert.match(markup, /github:owner\/repo/);
  assert.match(markup, /第 1 页[^<]*有下一页/);
  assert.match(markup, /评论第 1 页/);
  assert.match(markup, /不是全仓同步/);
  assert.match(markup, /配额余量<\/dt><dd>0<\/dd>/);
});

test("the expanded synchronization panel distinguishes truncated, confirmed empty and unavailable PR reads", async () => {
  const h = harness();
  h.setDetail(() =>
    json(
      detail({
        ...item(),
        reviews: [],
        reviewsState: "ready",
        files: [],
        filesState: "unavailable",
        checks: [
          {
            headSha: commit,
            name: "Node check",
            status: "completed",
            conclusion: "success",
          },
        ],
        checksTotal: 50,
        checksTruncated: true,
      }),
    ),
  );
  await h.controller.sync(true);
  h.controller.handleClick({}, { dataset: { action: "wb-github-sync" } });
  const panel = html(h.state).match(
    /<section id="wb-github-sync-panel"[\s\S]*?<\/section>/,
  )?.[0];
  assert.ok(panel);
  assert.match(html(h.state), /部分资源未读取/);
  assert.match(panel, /审查记录<\/dt><dd>0 条/);
  assert.match(panel, /HEAD 检查<\/dt><dd>1 \/ 50 条[^<]*仅首页/);
  assert.match(panel, /变更文件<\/dt><dd>未读取/);
  await h.tick();
  assert.match(html(h.state), /aria-expanded="true"/);
});

test("original links derive from the configured repository, not upstream URLs", () => {
  const state = stateWithPrs();
  state.workbench.detail = detail({
    ...item(),
    html_url: "https://example.invalid/not-the-source",
  });
  assert.match(
    html(state),
    /href="https:\/\/github\.com\/owner\/repo\/pull\/7"/,
  );
  assert.doesNotMatch(html(state), /example\.invalid/);
  state.snapshot.project.repo = "owner/..";
  assert.doesNotMatch(html(state), /href="https:\/\/github\.com/);
});

test("empty Check Runs, missing reads and incomplete coverage are distinct", () => {
  const state = stateWithPrs();
  state.workbench.requirementSection = "checks";
  state.workbench.detail = detail();
  assert.match(html(state), /GitHub 未返回此 HEAD 的检查运行/);
  state.workbench.detail = detail({
    ...item(),
    checksState: "unavailable",
    checksTotal: null,
  });
  assert.match(html(state), /当前 HEAD 的检查未读取，不能据此判断通过/);
  assert.doesNotMatch(
    html(state),
    /GitHub 未返回此 HEAD 的检查运行|该提交没有检查记录/,
  );
  state.workbench.detail = detail({
    ...item(),
    checksTruncated: false,
    checksTotal: null,
  });
  assert.match(html(state), /检查覆盖不完整/);
  assert.doesNotMatch(
    html(state),
    /GitHub 未返回此 HEAD 的检查运行|该提交没有检查记录/,
  );
});

test("rate-limited refresh keeps the same selection stale and polling recovers after success", async () => {
  const h = harness();
  await h.controller.sync(true);
  h.setList(() =>
    json({ error: { code: "GITHUB_RATE_LIMITED", message: "Limited" } }, 429),
  );
  await h.tick();
  assert.equal(h.state.workbench.detail.sync.observedAt, at);
  assert.match(html(h.state), /GitHub 限流 · 上次数据已陈旧/);
  h.setList(() => json(list(nextCommit, "2026-12-01T00:01:00.000Z")));
  h.setDetail(() => json(detail(item(nextCommit), "2026-12-01T00:01:00.000Z")));
  await h.tick();
  assert.equal(h.state.workbench.detail.item.headSha, nextCommit);
  assert.notEqual(h.state.workbench.detail.sync.observedAt, at);
  assert.doesNotMatch(html(h.state), /数据已陈旧|GitHub 限流/);
});

test("loss of GitHub read permission clears retained content without logging the user out", async () => {
  const h = harness();
  await h.controller.sync(true);
  h.setList(() =>
    json(
      { error: { code: "GITHUB_FORBIDDEN", message: "Access revoked" } },
      403,
    ),
  );
  await h.tick();
  assert.equal(h.state.workbench.detail, null);
  assert.equal(h.state.workbench.data, null);
  const markup = html(h.state);
  assert.match(markup, /GitHub 拒绝读取/);
  assert.doesNotMatch(markup, /Fixture PR body|本页没有记录/);
});

test("a GitHub resource that is no longer visible does not leave its body in the page", async () => {
  const h = harness();
  await h.controller.sync(true);
  h.setDetail(() =>
    json(
      { error: { code: "GITHUB_NOT_VISIBLE", message: "Not visible" } },
      404,
    ),
  );
  await h.tick();
  assert.equal(h.state.workbench.detail, null);
  assert.match(html(h.state), /GitHub 资源不可见/);
  assert.match(html(h.state), /data-id="7"[^>]*>[\s\S]*#7<\/span><strong>PR for requirements/);
  assert.doesNotMatch(html(h.state), /Fixture PR body|数据已陈旧/);
});

test("an access denial during the existing review save clears its now-invisible issue", async () => {
  const state = stateWithPrs();
  const w = state.workbench;
  Object.assign(w, {
    tab: "github-issues",
    selected: "7",
    data: list(),
    detail: detail(),
    reviews: { items: [] },
  });
  w.reviewDraft.note = "Fixture opinion";
  const controller = createWorkbenchController({
    state,
    runMutation: async (_action, _save, { onError }) => {
      onError({
        status: 403,
        code: "GITHUB_FORBIDDEN",
        message: "Fixture visibility changed",
      });
      return null;
    },
  });
  controller.handleSubmit({
    target: { id: "wb-review-form" },
    preventDefault() {},
  });
  assert.equal(w.detail, null);
  assert.match(html(state), /GitHub 拒绝读取/);
});

test("an offline Issue draft can be discarded but cannot be submitted against stale data", () => {
  const state = stateWithPrs();
  const w = state.workbench;
  Object.assign(w, {
    tab: "github-issues",
    detail: detail(),
    reviews: { items: [] },
    requirementSection: "reviews",
    githubReadError: { part: "detail", code: "GITHUB_RATE_LIMITED" },
  });
  w.reviewDraft.note = "Fixture draft";
  const markup = html(state);
  assert.match(markup, /Fixture draft/);
  assert.match(markup, /type="submit" disabled>保存人工评审记录/);
  assert.match(markup, /清除草稿/);
});

test("a different source instance cannot fill the current project's selected PR", async () => {
  const h = harness();
  h.setDetail(() =>
    json({
      ...detail(),
      sync: { ...sync(), sourceInstanceId: "github:owner/other" },
    }),
  );
  await h.controller.sync(true);
  assert.equal(h.state.workbench.detail, null);
  assert.doesNotMatch(html(h.state), /Fixture PR body/);
});

test("an old check projection is discarded when the list sees a new HEAD and the detail read fails", async () => {
  const h = harness();
  await h.controller.sync(true);
  h.setList(() => json(list(nextCommit)));
  h.setDetail(() =>
    json(
      { error: { code: "UPSTREAM_UNAVAILABLE", message: "Read failed" } },
      502,
    ),
  );
  await h.tick();
  assert.equal(h.state.workbench.detail, null);
  assert.doesNotMatch(
    html(h.state),
    /Fixture PR body|GitHub 未返回此 HEAD 的检查运行/,
  );
});

test("a successful old detail cannot fill a PR whose list now has a different HEAD", async () => {
  const h = harness();
  await h.controller.sync(true);
  h.setList(() => json(list(nextCommit)));
  await h.tick();
  assert.equal(h.state.workbench.detail, null);
  assert.match(html(h.state), /PR 提交正在变化/);
});

test("a detail failure uses the refreshed list quota and marks only retained detail stale", async () => {
  const h = harness();
  h.setDetail(() =>
    json({
      ...detail(),
      sync: { ...sync(), rateLimit: { remaining: 9, resetAt: Date.parse(at) } },
    }),
  );
  await h.controller.sync(true);
  h.controller.handleClick({}, { dataset: { action: "wb-github-sync" } });
  h.setDetail(() =>
    json(
      { error: { code: "UPSTREAM_UNAVAILABLE", message: "Read failed" } },
      502,
    ),
  );
  await h.tick();
  assert.match(html(h.state), /详情刷新失败 · 上次数据已陈旧/);
  assert.match(html(h.state), /配额余量<\/dt><dd>0<\/dd>/);
});

test("a failed detail can be retried without fetching the current list again", async () => {
  const h = harness();
  let listReads = 0;
  h.setList(() => {
    listReads++;
    return json(list());
  });
  h.setDetail(() => json({ error: { code: "UPSTREAM_UNAVAILABLE", message: "读取失败" } }, 502));
  await h.controller.sync(true);
  assert.match(html(h.state), /data-action="wb-retry-github-detail"[^>]*><span>重试详情/);
  assert.equal(h.state.workbench.githubReadError.part, "detail");

  h.setDetail(() => json(detail()));
  h.controller.handleClick({}, { dataset: { action: "wb-retry-github-detail" } });
  await new Promise(setImmediate);
  assert.equal(listReads, 1);
  assert.equal(h.state.workbench.detail.item.number, 7);
  assert.equal(h.state.workbench.githubReadError, null);
  assert.doesNotMatch(html(h.state), /data-action="wb-retry-github-detail"/);
});

test("a partial GitHub detail reports a sub-resource limit without saying the whole page is stale", () => {
  const state = stateWithPrs();
  state.workbench.detail = {
    ...detail(),
    sync: { ...sync(), rateLimited: true, rateLimit: null },
  };
  const markup = html(state);
  assert.match(markup, /部分读取受限/);
  assert.doesNotMatch(markup, /数据已陈旧/);
});
