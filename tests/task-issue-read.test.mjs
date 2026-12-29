import assert from "node:assert/strict";
import test from "node:test";
import { createWorkbenchConnectors, digest } from "../apps/healing-hub/src/workbench-connectors.mjs";
import { validateExisting } from "../packages/contract/src/validate.mjs";

const snapshot = { project: { id: "p", repo: "owner/repo", defaultBranch: "main" } };
const base = "https://api.github.com/repos/owner/repo";
const sha = "c".repeat(40);
const issue = { number: 7, title: "Plan", state: "open", body: null };
const due = "2028-02-29T12:00:00Z";

function fixture(data, env = { HUB_GITHUB_READ_ENABLED: "1" }) {
  const calls = [];
  const connector = createWorkbenchConnectors({
    env,
    async fetchImpl(url, { method, redirect }) {
      calls.push({ url, method, redirect });
      const path = new URL(url).pathname;
      if (path.endsWith("/commits/main")) return Response.json({ sha });
      if (/\/(comments|reviews|files)$/.test(path)) return Response.json([]);
      return data instanceof Response ? data : Response.json(data);
    },
  });
  const read = (number = 7) => connector.read("github-issue", snapshot,
    new URLSearchParams({ number, page: 2, repo: "other/repo", projectId: "other" }));
  return { read, calls, connector };
}

test("Issue detail projects cleaned planning fields on the existing snapshot reads", async () => {
  const { read, calls } = fixture({
    ...issue,
    url: base + "/issues/7",
    html_url: "https://github.com/Owner/Repo/issues/7",
    repository_url: base,
    assignees: [{ login: "alice" }, null, { login: 1 }, { login: " " }, { login: "token=fixture" }],
    labels: [{ name: "triage" }, null, { name: "secret=fixture" }],
    milestone: { due_on: due, title: "private marker" },
  });
  const detail = await read();
  assert.equal(validateExisting("githubIssue", detail), detail);
  assert.equal(detail.sync.sourceInstanceId, "github:owner/repo");
  assert.deepEqual(calls, [
    base + "/issues/7", base + "/issues/7/comments?page=2&per_page=20", base + "/commits/main",
  ].map((url) => ({ url, method: "GET", redirect: "error" })));
  assert.deepEqual(detail.item.assignees, ["alice", "token=[REDACTED]"]);
  assert.deepEqual(detail.item.labels, ["triage", "secret=[REDACTED]"]);
  assert.equal(detail.item.milestoneDueAt, "2028-02-29T12:00:00.000Z");
  assert.equal(detail.item.baselineSha, sha);
  assert.equal(detail.item.contractHash, digest([issue.title, issue.body, issue.state]));
  assert.doesNotMatch(JSON.stringify(detail), /fixture|private marker/);
});

test("absent issue fields stay empty even with an author and actual timestamps", async () => {
  const { item } = await fixture({
    ...issue, user: { login: "reporter" }, created_at: due, updated_at: due,
    closed_at: due, due_on: due, assignees: null, labels: null, milestone: null,
  }).read();
  assert.deepEqual(item.assignees, []);
  assert.deepEqual(item.labels, []);
  assert.equal(item.milestoneDueAt, null);
  assert.equal(Object.hasOwn(item, "plannedStartAt"), false);
});

test("invalid or missing milestone instants cannot roll over or inherit a different date", async () => {
  for (const due_on of [undefined, null, 0, "", "today", "2026-02-29T00:00:00Z",
    "2026-03-01T24:00:00Z", "2026-03-01T00:00:00", "2026-03-01", "2026-00-01T00:00:00Z"]) {
    const { item } = await fixture({ ...issue, milestone: { due_on, updated_at: due } }).read();
    assert.equal(item.milestoneDueAt, null, String(due_on));
  }
});

test("a valid offset may cross a UTC date boundary", async () => {
  const milestone = { due_on: "2028-02-29T00:00:00.500+08:00" };
  const { item } = await fixture({ ...issue, milestone }).read();
  assert.equal(item.milestoneDueAt, "2028-02-28T16:00:00.500Z");
});

test("assignee names use the existing GitHub text and row bounds", async () => {
  const assignees = Array.from({ length: 41 }, () => ({ login: "a".repeat(101) }));
  const { item } = await fixture({ ...issue, assignees }).read();
  assert.equal(item.assignees?.length, 40);
  assert.ok(item.assignees.every((name) => name === "a".repeat(100)));
});

for (const [name, fields] of [
  ["PR", { pull_request: {} }],
  ["wrong number", { number: 8 }],
  ["another repository", { repository_url: "https://api.github.com/repos/other/repo" }],
  ["conflicting repository", { repository: { full_name: "other/repo" }, repository_url: base }],
  ["another API path", { url: base + "/issues/8" }],
  ["transferred issue", { html_url: "https://github.com/other/repo/issues/7" }],
  ["pull link", { html_url: "https://github.com/owner/repo/pull/7" }],
]) {
  test(`Issue detail rejects ${name} before reading comments or baseline`, async () => {
    const { read, calls } = fixture({ ...issue, ...fields });
    await assert.rejects(read(), { status: 404, code: "WORKBENCH_NOT_FOUND" });
    assert.deepEqual(calls.map((call) => call.url), [base + "/issues/7"]);
  });
}

test("redirects and failed reads retain upstream errors and never request a second URL", async () => {
  const other = "https://api.github.com/repos/other/repo/issues/7";
  const moved = Object.defineProperties(Response.json(issue), {
    redirected: { value: true }, url: { value: other },
  });
  for (const [response, code] of [
    [Response.redirect(other, 301), "UPSTREAM_UNAVAILABLE"],
    [moved, "UPSTREAM_UNAVAILABLE"],
    [new Response(null, { status: 403 }), "GITHUB_FORBIDDEN"],
  ]) {
    const { read, calls } = fixture(response);
    await assert.rejects(read(), { code });
    assert.equal(calls.length, 1);
  }
});

test("a final URL from a different repo is rejected even without a redirect flag", async () => {
  const response = Object.defineProperty(Response.json(issue), "url", {
    value: "https://api.github.com/repos/other/repo/issues/7",
  });
  const { read, calls } = fixture(response);
  await assert.rejects(read(), { status: 502, code: "UPSTREAM_UNAVAILABLE" });
  assert.equal(calls.length, 1);
});

test("only an enabled reader and a positive safe issue number can start a read", async () => {
  const disabled = fixture(issue, {});
  await assert.rejects(disabled.read(), { code: "WORKBENCH_UNCONFIGURED" });
  assert.equal(disabled.calls.length, 0);
  const number = Number.MAX_SAFE_INTEGER;
  const { read, calls, connector } = fixture({ ...issue, number });
  for (const invalid of [0, -1, 1.5, "1e3", number + 1])
    await assert.rejects(read(invalid), { code: "INVALID_WORKBENCH_QUERY" });
  await assert.rejects(connector.issueSource(snapshot, number), { code: "INVALID_WORKBENCH_QUERY" });
  await assert.rejects(connector.issue(snapshot, number), { code: "INVALID_WORKBENCH_QUERY" });
  await assert.rejects(connector.read("github-pr", snapshot, new URLSearchParams({ number })),
    { code: "INVALID_WORKBENCH_QUERY" });
  assert.equal(calls.length, 0);
  assert.equal((await read(number)).item.number, number);
});

test("PR, issue list and publication source keep their original shape", async () => {
  const data = { ...issue, assignees: [{ login: "alice" }], milestone: { due_on: due } };
  const { connector } = fixture(data);
  const pr = await connector.read("github-pr", snapshot, new URLSearchParams("number=7"));
  const list = await fixture([data]).connector.read("github-issues", snapshot);
  const source = await connector.issueSource(snapshot, 7);
  for (const item of [pr.item, list.items[0], source.item]) {
    assert.equal(Object.hasOwn(item, "assignees"), false);
    assert.equal(Object.hasOwn(item, "milestoneDueAt"), false);
  }
  assert.equal(source.item.contractHash, digest([issue.title, issue.body, issue.state]));
});

test("issue lists keep compatible rows and filter GitHub PRs before projecting planning data", async () => {
  const page = await fixture([
    { ...issue, number: 9, pull_request: {}, html_url: "https://github.com/owner/repo/pull/9" },
    issue,
    { ...issue, number: 8, repository_url: base, html_url: "https://github.com/Owner/Repo/issues/8" },
  ]).connector.read("github-issues", snapshot);
  assert.deepEqual(page.items.map(item => item.number), [7, 8]);
  assert.equal(page.sync.sourceInstanceId, "github:owner/repo");
});

for (const fields of [
  { repository_url: "https://api.github.com/repos/other/repo" },
  { html_url: "https://github.com/other/repo/issues/7" },
  { repository: { full_name: "other/repo" } },
  { url: base + "/issues/17" },
]) {
  test("conflicting " + Object.keys(fields)[0] + " cannot enter the bound issue list or draft", async () => {
    const foreign = { ...issue, ...fields };
    const list = fixture([foreign]).connector;
    await assert.rejects(list.read("github-issues", snapshot), { code: "UPSTREAM_FORMAT" });
    await assert.rejects(fixture(foreign).connector.issueSource(snapshot, 7), { code: "WORKBENCH_NOT_FOUND" });
  });
}
