import test from "node:test";
import assert from "node:assert/strict";
import { createWorkbenchConnectors } from "../apps/healing-hub/src/workbench-connectors.mjs";
import { validateExisting } from "../packages/contract/src/validate.mjs";

const head = "a".repeat(40);
const other = "b".repeat(40);
const snapshot = {
  project: { id: "p", repo: "owner/repo", defaultBranch: "main" },
};

const pr = {
  number: 7,
  title: "Add requirement review",
  state: "open",
  draft: false,
  user: { login: "author" },
  updated_at: "2026-11-30T00:00:00.000Z",
  comments: 0,
  labels: [],
  body: "Body",
  head: { sha: head, ref: "feature" },
  base: { ref: "main" },
};

function fixture(overrides = {}) {
  return async (url) => {
    const target = String(url);
    const body = target.includes("/reviews")
      ? [
          {
            id: 1,
            user: { login: "reviewer" },
            state: "APPROVED",
            body: "LGTM",
            submitted_at: "2026-11-30T01:00:00.000Z",
          },
          {
            id: 2,
            user: { login: "other" },
            state: "COMMENTED",
            body: null,
            submitted_at: "2026-11-30T02:00:00.000Z",
          },
        ]
      : target.includes("/files")
        ? [
            {
              filename: "apps/console/public/x.js",
              status: "modified",
              additions: 3,
              deletions: 1,
            },
            {
              filename: "README.md",
              status: "added",
              additions: 10,
              deletions: 0,
            },
          ]
        : target.includes("/check-runs")
          ? {
              total_count: 2,
              check_runs: [
                {
                  id: 11,
                  name: "PR Gate",
                  status: "completed",
                  conclusion: "success",
                  head_sha: head,
                },
                {
                  id: 12,
                  name: "Old Gate",
                  status: "completed",
                  conclusion: "failure",
                  head_sha: other,
                },
              ],
            }
          : target.includes("/comments")
            ? []
            : target.includes("/commits/")
              ? { sha: head }
              : pr;
    const headers = { "Content-Type": "application/json" };
    if (target.includes("/pulls/7")) {
      headers["x-ratelimit-remaining"] = "4999";
      headers["x-ratelimit-reset"] = "1764550000";
    }
    return new Response(JSON.stringify(overrides[target] ?? body), { headers });
  };
}

const connectors = (fetchImpl) =>
  createWorkbenchConnectors({
    env: { HUB_GITHUB_READ_ENABLED: "1" },
    fetchImpl,
    clock: () => Date.parse("2026-11-30T03:00:00.000Z"),
  });

test("PR detail exposes reviews, changed files and checks bound to the current head", async () => {
  const result = await connectors(fixture()).read(
    "github-pr",
    snapshot,
    new URLSearchParams({ number: "7" }),
  );
  assert.equal(validateExisting("githubPr", result), result);
  assert.equal(result.item.number, 7);
  assert.equal(result.item.headSha, head);
  assert.deepEqual(
    result.item.reviews.map((r) => [r.author, r.state, r.body]),
    [
      ["reviewer", "APPROVED", "LGTM"],
      ["other", "COMMENTED", ""],
    ],
  );
  assert.equal(result.item.reviews[0].submittedAt, "2026-11-30T01:00:00.000Z");
  assert.deepEqual(
    result.item.files.map((f) => [
      f.filename,
      f.status,
      f.additions,
      f.deletions,
    ]),
    [
      ["apps/console/public/x.js", "modified", 3, 1],
      ["README.md", "added", 10, 0],
    ],
  );
  // Only the check run for the current head counts; an older head must not follow.
  assert.deepEqual(
    result.item.checks.map((c) => [c.name, c.status, c.conclusion, c.headSha]),
    [["PR Gate", "completed", "success", head]],
  );
  assert.equal(result.item.checksTruncated, true);
  assert.equal(result.item.checksTotal, null);
  assert.equal(result.sync.sourceInstanceId, "github:owner/repo");
  assert.equal(result.sync.observedAt, "2026-11-30T03:00:00.000Z");
  assert.equal(result.sync.scope, "single-page");
  assert.deepEqual(result.sync.rateLimit, {
    remaining: 4999,
    resetAt: 1764550000000,
  });
});

test("PR detail reports missing check data honestly instead of a pass", async () => {
  const fetchImpl = async (url) => {
    const target = String(url);
    if (target.includes("/check-runs"))
      return new Response("nope", { status: 500 });
    return fixture()(url);
  };
  const result = await connectors(fetchImpl).read(
    "github-pr",
    snapshot,
    new URLSearchParams({ number: "7" }),
  );
  assert.deepEqual(result.item.checks, []);
  assert.equal(result.item.checksState, "unavailable");
});

test("issue detail keeps its existing shape and does not invent PR-only fields", async () => {
  const result = await connectors(fixture()).read(
    "github-issue",
    snapshot,
    new URLSearchParams({ number: "7" }),
  );
  assert.equal(result.item.kind, "issue");
  assert.equal(Object.hasOwn(result.item, "checks"), false);
  assert.equal(result.sync.scope, "single-page");
});

const prDetail = (fetchImpl) =>
  connectors(fetchImpl).read(
    "github-pr",
    snapshot,
    new URLSearchParams("number=7"),
  );
const reply = (body, headers = {}, status = 200) =>
  new Response(JSON.stringify(body), { status, headers });
const run = {
  id: 31,
  name: "Gate",
  head_sha: head,
  status: "completed",
  conclusion: "success",
};

for (const [reason, total, headers, expectedTotal] of [
  [
    "Link reports another page",
    1,
    { Link: '<https://untrusted.invalid/ignored>; rel="next"' },
    null,
  ],
  ["GitHub reports a larger count", 28, {}, 28],
  ["GitHub does not report a valid count", -1, {}, null],
]) {
  test(`PR check coverage is incomplete when ${reason}`, async () => {
    const calls = [];
    const read = fixture();
    const result = await prDetail((url) => {
      calls.push(url);
      if (new URL(url).pathname.endsWith("/check-runs"))
        return reply({ total_count: total, check_runs: [run] }, headers);
      return read(url);
    });
    assert.equal(result.item.checksState, "ready");
    assert.equal(result.item.checks[0].headSha, head);
    assert.equal(result.item.checksTotal, expectedTotal);
    assert.equal(result.item.checksTruncated, true);
    assert.equal(calls.filter((url) => url.includes("/check-runs")).length, 1);
    assert.ok(calls.every((url) => new URL(url).hostname === "api.github.com"));
  });
}

test("a successful empty check response differs from failed or unbound reads", async () => {
  const read = fixture();
  const result = await prDetail((url) =>
    url.includes("/check-runs")
      ? reply({ total_count: 0, check_runs: [] })
      : read(url),
  );
  assert.deepEqual(result.item.checks, []);
  assert.equal(result.item.checksState, "ready");
  assert.equal(result.item.checksTotal, 0);
  assert.equal(result.item.checksTruncated, false);
});

test("first-page review coverage reports a next page without following its URL", async () => {
  const read = fixture();
  const result = await prDetail(async (url) => {
    if (!url.includes("/reviews")) return read(url);
    return reply(await (await read(url)).json(), {
      Link: '<https://api.github.com/repos/owner/repo/pulls/7/reviews?page=2>; rel="next"',
    });
  });
  assert.equal(result.item.reviewsHasMore, true);
});

test("list sync describes an actual query page and reports numeric zero quota", async () => {
  const result = await connectors(async () =>
    reply([], {
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": "1764550000",
    }),
  ).read("github-issues", snapshot, new URLSearchParams("page=2"));
  assert.equal(result.page, 2);
  assert.deepEqual(result.sync, {
    sourceInstanceId: "github:owner/repo",
    observedAt: result.observedAt,
    scope: "single-page",
    rateLimit: { remaining: 0, resetAt: 1764550000000 },
  });
});

for (const [status, headers, code] of [
  [403, { "x-ratelimit-remaining": "0" }, "GITHUB_RATE_LIMITED"],
  [403, { "retry-after": "30" }, "GITHUB_RATE_LIMITED"],
  [429, {}, "GITHUB_RATE_LIMITED"],
  [403, {}, "GITHUB_FORBIDDEN"],
  [401, {}, "GITHUB_FORBIDDEN"],
  [404, {}, "GITHUB_NOT_VISIBLE"],
]) {
  test(`GitHub ${status} ${JSON.stringify(headers)} keeps upstream errors separate from Hub login`, async () => {
    const c = connectors(async () =>
      reply({ message: "upstream detail" }, headers, status),
    );
    await assert.rejects(() => c.read("github-prs", snapshot), {
      status: code === "GITHUB_RATE_LIMITED" ? 429 : status === 404 ? 404 : 403,
      code,
    });
  });
}

test("a rate limit on a PR sub-resource keeps the base detail and marks missing coverage", async () => {
  const urls = [];
  const read = fixture();
  const result = await prDetail((url) => {
    urls.push(url);
    if (url.includes("/reviews"))
      return reply(
        {},
        { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1764550000" },
        403,
      );
    return read(url);
  });
  assert.equal(result.item.headSha, head);
  assert.equal(result.item.reviewsState, "unavailable");
  assert.equal(result.item.checksState, "unavailable");
  assert.equal(result.sync.rateLimited, true);
  assert.equal(result.sync.rateLimit.remaining, 0);
  assert.ok(urls.every((url) => !/\/files|\/check-runs/.test(url)));
});
