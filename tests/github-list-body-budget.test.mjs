import test from "node:test";
import assert from "node:assert/strict";
import {
  createJsonReader,
  upstreamError,
} from "../apps/healing-hub/src/bounded-json.mjs";
import { createWorkbenchConnectors } from "../apps/healing-hub/src/workbench-connectors.mjs";

const p = { id: "a", repo: "owner/repo" };

// A GitHub issue body is capped at 65536 characters upstream, so a page of 20
// issues can legitimately carry well over the reader's default 256 KiB budget.
// The observed page for miniiphone/smallphone was 415814 bytes with 325982
// bytes of it inside `body`; the largest single body was 55827 bytes.
const githubBody = (bytes) => "x".repeat(bytes);
const githubPage = (bodies) =>
  bodies.map((body, index) => ({
    number: index + 1,
    title: `Issue ${index + 1}`,
    state: "open",
    user: { login: "owner" },
    updated_at: "2026-11-29T00:00:00.000Z",
    comments: 0,
    labels: [],
    body,
  }));

test("reader rejects a body larger than its default budget", async () => {
  const reader = createJsonReader({
    origin: "https://api.github.com",
    fetchImpl: async () =>
      new Response(JSON.stringify([{ body: githubBody(300000) }]), {
        headers: { "Content-Type": "application/json" },
      }),
  });
  try {
    await assert.rejects(() =>
      reader.get("https://api.github.com/repos/owner/repo/issues"),
    );
  } finally {
    reader.close();
  }
});

test("reader honours an explicitly declared larger budget", async () => {
  const reader = createJsonReader({
    origin: "https://api.github.com",
    maxBytes: 1048576,
    fetchImpl: async () =>
      new Response(JSON.stringify([{ body: githubBody(300000) }]), {
        headers: { "Content-Type": "application/json" },
      }),
  });
  try {
    const { data } = await reader.get(
      "https://api.github.com/repos/owner/repo/issues",
    );
    assert.equal(data[0].body.length, 300000);
  } finally {
    reader.close();
  }
});

test("an explicit budget still refuses a body beyond that budget", async () => {
  const reader = createJsonReader({
    origin: "https://api.github.com",
    maxBytes: 1048576,
    fetchImpl: async () =>
      new Response(JSON.stringify([{ body: githubBody(1200000) }]), {
        headers: { "Content-Type": "application/json" },
      }),
  });
  try {
    await assert.rejects(() =>
      reader.get("https://api.github.com/repos/owner/repo/issues"),
    );
  } finally {
    reader.close();
  }
});

test("a declared budget rejects a body that overflows it", async () => {
  const reader = createJsonReader({
    origin: "https://api.github.com",
    maxBytes: 4096,
    fetchImpl: async () =>
      new Response(JSON.stringify([{ body: githubBody(9000) }]), {
        headers: { "Content-Type": "application/json" },
      }),
  });
  try {
    await assert.rejects(() =>
      reader.get("https://api.github.com/repos/owner/repo/issues"),
    );
  } finally {
    reader.close();
  }
});

test("GitHub issue and PR lists read a page whose bodies exceed the default budget", async () => {
  const urls = [];
  const connector = createWorkbenchConnectors({
    env: { HUB_GITHUB_READ_ENABLED: "1" },
    fetchImpl: async (url) => {
      urls.push(String(url));
      const bodies = Array.from({ length: 20 }, (_, index) =>
        githubBody(40000 + index * 1000),
      );
      return new Response(JSON.stringify(githubPage(bodies)), {
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  const snapshot = { project: { ...p, defaultBranch: "main" } };
  const issues = await connector.read(
    "github-issues",
    snapshot,
    new URLSearchParams("state=open&page=1"),
  );
  assert.equal(issues.items.length, 20);
  assert.equal(issues.source, "github");
  const pulls = await connector.read(
    "github-prs",
    snapshot,
    new URLSearchParams("state=open&page=1"),
  );
  assert.equal(pulls.items.length, 20);
  assert.match(
    urls[0],
    /^https:\/\/api\.github\.com\/repos\/owner\/repo\/issues\?/,
  );
  assert.match(
    urls[1],
    /^https:\/\/api\.github\.com\/repos\/owner\/repo\/pulls\?/,
  );
});

test("the GitHub list request still declares its page size to the caller", async () => {
  const connector = createWorkbenchConnectors({
    env: { HUB_GITHUB_READ_ENABLED: "1" },
    fetchImpl: async () =>
      new Response(JSON.stringify(githubPage(["body"])), {
        headers: { "Content-Type": "application/json" },
      }),
  });
  const result = await connector.read(
    "github-issues",
    { project: { ...p, defaultBranch: "main" } },
    new URLSearchParams("state=open&page=1"),
  );
  assert.equal(result.pageSize, 20);
  assert.equal(result.page, 1);
  assert.equal(result.hasMore, false);
});

test("a GitHub list body beyond the declared budget is still refused", async () => {
  const connector = createWorkbenchConnectors({
    env: { HUB_GITHUB_READ_ENABLED: "1" },
    fetchImpl: async () =>
      new Response(JSON.stringify(githubPage([githubBody(4000000)])), {
        headers: { "Content-Type": "application/json" },
      }),
  });
  await assert.rejects(
    () =>
      connector.read(
        "github-issues",
        { project: { ...p, defaultBranch: "main" } },
        new URLSearchParams("state=open&page=1"),
      ),
    (error) => {
      assert.equal(error.status, 502);
      assert.equal(error.code, "UPSTREAM_UNAVAILABLE");
      return true;
    },
  );
});

test("429 stays an ordinary upstream failure for existing classified readers", async () => {
  const reader = createJsonReader({
    origin: "https://example.invalid",
    classifyHttpStatus: true,
    fetchImpl: async () => new Response(null, { status: 429 }),
  });
  try {
    await assert.rejects(reader.get("https://example.invalid/status"), {
      status: 502,
      code: "UPSTREAM_UNAVAILABLE",
    });
  } finally {
    reader.close();
  }
});

test("an oversized GitHub list fails instead of silently dropping items", async () => {
  const connector = createWorkbenchConnectors({
    env: { HUB_GITHUB_READ_ENABLED: "1" },
    fetchImpl: async () =>
      new Response(JSON.stringify(githubPage(Array(21).fill("body")))),
  });
  await assert.rejects(connector.read("github-issues", { project: p }), {
    code: "UPSTREAM_FORMAT",
  });
});

test("upstreamError keeps its status and code", () => {
  const error = upstreamError();
  assert.equal(error.status, 502);
  assert.equal(error.code, "UPSTREAM_UNAVAILABLE");
});
