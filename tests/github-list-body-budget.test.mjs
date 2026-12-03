import test from "node:test";
import assert from "node:assert/strict";
import {
  createJsonReader,
  upstreamError,
} from "../apps/healing-hub/src/bounded-json.mjs";
import { createWorkbenchConnectors } from "../apps/healing-hub/src/workbench-connectors.mjs";
import { createApiClient } from "../apps/console/public/api-client.js";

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

test("the browser and Hub finish an Issues list whose body takes over ten seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const headers = { "Content-Type": "application/json" };
  const connector = createWorkbenchConnectors({
    env: { HUB_GITHUB_READ_ENABLED: "1" },
    fetchImpl: async () =>
      new Response(
        new ReadableStream({
          start(stream) {
            const json = JSON.stringify(githubPage(["long body"]));
            const encoder = new TextEncoder();
            stream.enqueue(encoder.encode(json.slice(0, 5)));
            setTimeout(() => {
              stream.enqueue(encoder.encode(json.slice(5)));
              stream.close();
            }, 13000);
          },
        }),
        { headers },
      ),
  });
  const api = createApiClient({
    fetch: async (path, { signal }) => {
      assert.match(path, /\/github-issues\?page=1$/);
      const upstream = connector
        .read("github-issues", { project: p })
        .then((data) => new Response(JSON.stringify(data), { headers }));
      const disconnected = new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      });
      return Promise.race([upstream, disconnected]);
    },
  });
  const result = api.readWorkbench("github-issues", { page: 1 });
  const checked = result.then(({ items }) => assert.equal(items[0].number, 1));
  t.mock.timers.tick(13000);
  await checked;
});

test("a stalled Issues list still has a finite deadline and aborts the upstream read", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let upstreamSignal;
  const connector = createWorkbenchConnectors({
    env: { HUB_GITHUB_READ_ENABLED: "1" },
    fetchImpl: (_url, { signal }) => {
      upstreamSignal = signal;
      return new Promise(() => {});
    },
  });
  const result = connector.read("github-issues", { project: p });
  const rejected = assert.rejects(result, {
    code: "UPSTREAM_UNAVAILABLE",
    status: 502,
  });
  t.mock.timers.tick(17000);
  assert.equal(upstreamSignal.aborted, false);
  t.mock.timers.tick(3000);
  await rejected;
  assert.equal(upstreamSignal.aborted, true);
});

test("GitHub can revalidate an unchanged short Issues page without redownloading it", async () => {
  const calls = [];
  const etag = '"unchanged"';
  let observed = Date.parse("2026-12-02T00:00:00Z");
  let denied = false;
  const connector = createWorkbenchConnectors({
    env: { HUB_GITHUB_READ_ENABLED: "1" },
    clock: () => observed,
    fetchImpl: async (url, { headers }) => {
      const tag = new Headers(headers).get("if-none-match");
      calls.push([new URL(url).searchParams.get("page"), tag]);
      if (denied) return new Response(null, { status: 403 });
      if (tag === etag)
        return new Response(null, {
          status: 304,
          headers: {
            "X-RateLimit-Remaining": "99",
            "X-RateLimit-Reset": "1796173200",
          },
        });
      return new Response(JSON.stringify(githubPage(["body"])), {
        headers: { ETag: etag },
      });
    },
  });
  const read = (page) =>
    connector.read(
      "github-issues",
      { project: p },
      new URLSearchParams({ page }),
    );
  const first = await read(1);
  observed += 30000;
  const next = await read(1);
  assert.deepEqual(next.items, first.items);
  assert.equal(next.sync.observedAt, new Date(observed).toISOString());
  assert.equal(next.sync.rateLimit.remaining, 99);
  assert.equal(next.hasMore, false);
  denied = true;
  await assert.rejects(read(1), { code: "GITHUB_FORBIDDEN", status: 403 });
  denied = false;
  await read(2);
  assert.deepEqual(calls, [
    ["1", null],
    ["1", etag],
    ["1", etag],
    ["2", null],
  ]);
});

test("a full Issues page still fetches its pagination metadata on each read", async () => {
  let calls = 0;
  const connector = createWorkbenchConnectors({
    env: { HUB_GITHUB_READ_ENABLED: "1" },
    fetchImpl: async (_url, { headers }) => {
      assert.equal(new Headers(headers).get("if-none-match"), null);
      const link =
        '<https://api.github.com/repos/owner/repo/issues?page=2>; rel="next"';
      return new Response(JSON.stringify(githubPage(Array(20).fill("body"))), {
        headers: { ETag: '"page"', ...(++calls === 2 ? { Link: link } : {}) },
      });
    },
  });
  const read = () => connector.read("github-issues", { project: p });
  assert.equal((await read()).hasMore, false);
  assert.equal((await read()).hasMore, true);
});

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
