import test from "node:test";
import assert from "node:assert/strict";
import { createWorkbenchConnectors } from "../apps/healing-hub/src/workbench-connectors.mjs";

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
  assert.equal(result.item.checksTruncated, false);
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
