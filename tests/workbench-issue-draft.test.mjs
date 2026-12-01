import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIssueDraftStore } from "../apps/healing-hub/src/issue-draft-store.mjs";
import { createV20Hub } from "./helpers/v20-hub.mjs";
import { createApiClient } from "../apps/console/public/api-client.js";

const first = { id: "p", repo: "fixture/repo" };
const second = { id: "different", repo: "fixture/repo" };
const input = {
  number: 7,
  expectedVersion: 0,
  baseHash: "a".repeat(64),
  baseUpdatedAt: "2026-12-01T00:00:00.000Z",
  body: "## Requirement\n\nText  \n",
};

test("Issue drafts are durable, CAS protected, project scoped and preserve Markdown bytes", async () => {
  const data = await mkdtemp(join(tmpdir(), "hub-issue-draft-"));
  try {
    const store = createIssueDraftStore({ dataDir: data });
    const saved = await store.save(first, input, "operator");
    assert.equal(saved.draft.version, 1);
    assert.equal(saved.draft.body, input.body);
    assert.equal((await store.read(second, 7)).draft, null);
    await assert.rejects(
      store.save(first, { ...input, body: "changed" }, "operator"),
      { code: "ISSUE_DRAFT_CONFLICT" },
    );
    await store.close();
    const restored = createIssueDraftStore({ dataDir: data });
    assert.equal((await restored.read(first, 7)).draft.body, input.body);
    await assert.rejects(
      restored.save(
        first,
        { ...input, number: 8, body: "ghp_secret_should_not_persist" },
        "operator",
      ),
      { code: "INVALID_ISSUE_DRAFT" },
    );
    await restored.close();
  } finally {
    await rm(data, { recursive: true, force: true });
  }
});

test("GitHub second-precision timestamps save normally and pending writes remain recoverable by Issue", async (t) => {
  const data = await mkdtemp(join(tmpdir(), "hub-issue-github-date-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const store = createIssueDraftStore({ dataDir: data });
  t.after(() => store.close());
  const saved = await store.save(
    first,
    { ...input, baseUpdatedAt: "2026-12-01T00:00:00Z" },
    "editor",
  );
  const id = "8adff75d-8a55-422a-80dd-b89b8aff161e";
  await store.reserve(
    first,
    { number: 7, draftVersion: saved.draft.version, requestId: id },
    "editor",
  );
  assert.equal((await store.read(first, 7)).pending.requestId, id);
  const next = await store.save(
    first,
    { ...input, expectedVersion: 1 },
    "editor",
  );
  await assert.rejects(
    store.reserve(
      first,
      {
        number: 7,
        draftVersion: next.draft.version,
        requestId: "7ba9d383-c1b3-4a9f-a325-c9e777a833cc",
      },
      "editor",
    ),
    { code: "ISSUE_DRAFT_CONFLICT" },
  );
});

test("verified drafts do not reuse an old publication version", async (t) => {
  const data = await mkdtemp(join(tmpdir(), "hub-issue-version-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const store = createIssueDraftStore({ dataDir: data });
  t.after(() => store.close());
  const saved = await store.save(first, input, "editor");
  const requestId = "8adff75d-8a55-422a-80dd-b89b8aff161e";
  await store.reserve(
    first,
    { number: 7, draftVersion: saved.draft.version, requestId },
    "editor",
  );
  await store.verified(first, requestId, {
    number: 7,
    body: input.body,
    state: "open",
    updatedAt: input.baseUpdatedAt,
  });
  const again = await store.save(first, input, "editor");
  assert.ok(again.draft.version > saved.draft.version);
  await store.reserve(
    first,
    {
      number: 7,
      draftVersion: again.draft.version,
      requestId: "7ba9d383-c1b3-4a9f-a325-c9e777a833cc",
    },
    "editor",
  );
});

test("editor response contracts reject malformed drafts and false publication success", async () => {
  const badDraft = createApiClient({
    fetch: async () => Response.json({ draft: { number: 7, body: "partial" } }),
  });
  await assert.rejects(badDraft.readIssueDraft({ number: 7 }), {
    code: "INVALID_RESPONSE",
  });
  const badPublication = createApiClient({
    fetch: async () => Response.json({ state: "passed", number: 7 }),
  });
  badPublication.setSnapshot({
    mode: "live",
    csrfToken: "fixture-csrf",
    revision: 1,
  });
  await assert.rejects(
    badPublication.publishIssueDraft({ number: 7 }, "fixture-editor"),
    { code: "INVALID_RESPONSE" },
  );
});

test("draft routes require session and CSRF; saving never contacts GitHub", async (t) => {
  const calls = [];
  const hub = await createV20Hub(t, {
    integrationsFetch: async (...args) => {
      calls.push(args);
      throw Error("Saving a local draft must not call GitHub");
    },
  });
  const unauth = await hub.request(
    "/api/healing/workbench/issue-draft?number=7",
  );
  assert.equal(unauth.status, 401);
  const { cookie, csrf } = await hub.login();
  const rejected = await hub.request("/api/healing/workbench/issue-draft", {
    method: "POST",
    headers: { Cookie: cookie, Origin: hub.base },
    body: input,
  });
  assert.equal(rejected.status, 403);
  const saved = await hub.request("/api/healing/workbench/issue-draft", {
    method: "POST",
    headers: { Cookie: cookie, Origin: hub.base, "X-Heal-CSRF": csrf },
    body: input,
  });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).draft.body, input.body);
  const read = await hub.request(
    "/api/healing/workbench/issue-draft?number=7",
    { headers: { Cookie: cookie } },
  );
  assert.equal(read.status, 200);
  assert.equal((await read.json()).draft.body, input.body);
  assert.deepEqual(calls, []);
});
