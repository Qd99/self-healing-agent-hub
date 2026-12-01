import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIssueDraftStore } from "../apps/healing-hub/src/issue-draft-store.mjs";
import { createIssuePublisher } from "../apps/healing-hub/src/issue-publisher.mjs";
import { createWorkbenchConnectors } from "../apps/healing-hub/src/workbench-connectors.mjs";
import { createV20Hub } from "./helpers/v20-hub.mjs";

const project = { id: "fixture", repo: "owner/repo", defaultBranch: "main" };
const sha = "a".repeat(40);
const at = "2026-12-01T00:00:00.000Z";
const requestId = "8adff75d-8a55-422a-80dd-b89b8aff161e";
function fixture() {
  let issue = {
    number: 7,
    title: "Title",
    body: "# Original",
    state: "open",
    updated_at: at,
    user: { login: "writer" },
  };
  let failAck = false,
    changedBeforeSend = false;
  const calls = [];
  const transport = async (url, options) => {
    const path = new URL(url).pathname;
    calls.push({ path, method: options.method });
    if (options.method === "PATCH") {
      if (changedBeforeSend)
        issue = {
          ...issue,
          body: "# Other author",
          updated_at: "2026-12-01T01:00:00.000Z",
        };
      if (failAck) {
        issue = { ...issue, body: JSON.parse(options.body).body };
        throw Error("ACK lost");
      }
      issue = {
        ...issue,
        body: JSON.parse(options.body).body,
        updated_at: "2026-12-01T02:00:00.000Z",
      };
      return Response.json(issue);
    }
    if (path.endsWith("/issues/7")) return Response.json(issue);
    if (path.endsWith("/issues/7/comments")) return Response.json([]);
    if (path.endsWith("/commits/main")) return Response.json({ sha });
    throw Error("Unexpected GET: " + path);
  };
  return {
    calls,
    transport,
    get issue() {
      return issue;
    },
    modify(value) {
      issue = { ...issue, ...value };
    },
    loseAck() {
      failAck = true;
    },
    changeBeforeSend() {
      changedBeforeSend = true;
    },
  };
}
async function setup(t) {
  const folder = await mkdtemp(join(tmpdir(), "hub-issue-publish-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const editorFile = join(folder, "editor-token");
  const writeFilePath = join(folder, "github-token");
  await writeFile(editorFile, "isolated-editor-value", { mode: 0o600 });
  await writeFile(writeFilePath, "isolated-github-value", { mode: 0o600 });
  const env = {
    HUB_GITHUB_READ_ENABLED: "1",
    HUB_GITHUB_ISSUE_EDIT_ENABLED: "1",
    HUB_GITHUB_ISSUE_EDITOR_ID: "fixture-editor",
    HUB_GITHUB_ISSUE_EDITOR_TOKEN_FILE: editorFile,
    HUB_GITHUB_ISSUE_WRITE_TOKEN_FILE: writeFilePath,
  };
  const f = fixture();
  const drafts = createIssueDraftStore({ dataDir: folder });
  t.after(() => drafts.close());
  const workbench = createWorkbenchConnectors({
    env,
    fetchImpl: f.transport,
    clock: () => Date.parse(at),
  });
  const original = await workbench.issue({ project }, 7);
  const draft = await drafts.save(
    project,
    {
      number: 7,
      baseHash: original.item.contractHash,
      baseUpdatedAt: at,
      expectedVersion: 0,
      body: "# Updated\n\n- [ ] AC",
    },
    "manager",
  );
  const publisher = createIssuePublisher({
    env,
    fetchImpl: f.transport,
    drafts,
    workbench,
    clock: () => Date.parse(at),
    consoleToken: "manager-secret",
  });
  return { folder, f, env, draft: draft.draft, drafts, workbench, publisher };
}
const editor = {
  via: "session",
  actor: "manager",
  editorToken: "isolated-editor-value",
};

test("publishing a frozen draft sends one PATCH, reads back the Issue and records a durable receipt", async (t) => {
  const { f, publisher, draft, drafts } = await setup(t);
  f.calls.length = 0;
  const receipt = await publisher.publish(project, editor, {
    number: 7,
    draftVersion: draft.version,
    requestId,
    confirm: true,
  });
  assert.equal(receipt.state, "verified");
  assert.equal(receipt.issue.body, draft.body);
  assert.equal(receipt.issue.state, "open");
  assert.equal((await drafts.read(project, 7)).draft, null);
  assert.equal(f.calls.filter((call) => call.method === "PATCH").length, 1);
  const repeated = await publisher.publish(project, editor, {
    number: 7,
    draftVersion: draft.version,
    requestId,
    confirm: true,
  });
  assert.equal(repeated.state, "verified");
  assert.equal(f.calls.filter((call) => call.method === "PATCH").length, 1);
});

test("an uncertain write survives process restart and reconciliation never replays PATCH", async (t) => {
  const { folder, env, f, drafts, workbench, draft, publisher } =
    await setup(t);
  f.calls.length = 0;
  f.loseAck();
  assert.equal(
    (
      await publisher.publish(project, editor, {
        number: 7,
        draftVersion: draft.version,
        requestId,
        confirm: true,
      })
    ).state,
    "unknown",
  );
  await drafts.close();
  const reopened = createIssueDraftStore({ dataDir: folder });
  t.after(() => reopened.close());
  const resumed = createIssuePublisher({
    env,
    drafts: reopened,
    workbench,
    fetchImpl: f.transport,
  });
  assert.equal(
    (
      await resumed.publish(project, editor, {
        number: 7,
        draftVersion: draft.version,
        requestId,
        confirm: true,
      })
    ).state,
    "unknown",
  );
  assert.equal(
    (await resumed.reconcile(project, editor, requestId)).state,
    "verified",
  );
  assert.equal(f.calls.filter((call) => call.method === "PATCH").length, 1);
});

test("a second intent for one frozen draft is rejected before external sending", async (t) => {
  const { drafts, draft } = await setup(t);
  const first = await drafts.reserve(
    project,
    { number: 7, draftVersion: draft.version, requestId },
    "editor",
  );
  assert.equal(first.created, true);
  await assert.rejects(
    drafts.reserve(
      project,
      {
        number: 7,
        draftVersion: draft.version,
        requestId: "7ba9d383-c1b3-4a9f-a325-c9e777a833cc",
      },
      "editor",
    ),
    { code: "ISSUE_DRAFT_CONFLICT" },
  );
});

test("a stalled PATCH becomes unknown without an automatic second send", async (t) => {
  const { env, drafts, workbench, draft, f } = await setup(t);
  let patchCount = 0;
  const publisher = createIssuePublisher({
    env,
    drafts,
    workbench,
    timeoutMs: 25,
    fetchImpl: async (url, options) => {
      if (options.method === "PATCH") {
        patchCount++;
        return new Promise(() => {});
      }
      return f.transport(url, options);
    },
  });
  const result = await publisher.publish(project, editor, {
    number: 7,
    draftVersion: draft.version,
    requestId,
    confirm: true,
  });
  assert.equal(result.state, "unknown");
  const repeat = await publisher.publish(project, editor, {
    number: 7,
    draftVersion: draft.version,
    requestId,
    confirm: true,
  });
  assert.equal(repeat.state, "unknown");
  assert.equal(patchCount, 1);
});

test("old GitHub text refuses a PATCH and retains the draft", async (t) => {
  const { f, publisher, draft, drafts } = await setup(t);
  f.modify({ body: "# Concurrent", updated_at: "2026-12-01T01:00:00.000Z" });
  f.calls.length = 0;
  await assert.rejects(
    publisher.publish(project, editor, {
      number: 7,
      draftVersion: draft.version,
      requestId,
      confirm: true,
    }),
    { code: "ISSUE_SOURCE_CONFLICT" },
  );
  assert.equal(f.calls.filter((call) => call.method === "PATCH").length, 0);
  assert.equal((await drafts.read(project, 7)).draft.body, draft.body);
});

test("lost PATCH ACK is reconciled by read; identical request never sends twice", async (t) => {
  const { f, publisher, draft } = await setup(t);
  f.calls.length = 0;
  f.loseAck();
  const uncertain = await publisher.publish(project, editor, {
    number: 7,
    draftVersion: draft.version,
    requestId,
    confirm: true,
  });
  assert.equal(uncertain.state, "unknown");
  assert.equal(f.calls.filter((call) => call.method === "PATCH").length, 1);
  const read = await publisher.reconcile(project, editor, requestId);
  assert.equal(read.state, "verified");
  await publisher.publish(project, editor, {
    number: 7,
    draftVersion: draft.version,
    requestId,
    confirm: true,
  });
  assert.equal(f.calls.filter((call) => call.method === "PATCH").length, 1);
});

test("management HTTP cannot publish without the independent editor credential", async (t) => {
  const hub = await createV20Hub(t);
  const { cookie, csrf } = await hub.login();
  const status = await hub.request("/api/healing/workbench/issue-edit-status", {
    headers: { Cookie: cookie },
  });
  assert.equal(status.status, 200);
  assert.equal((await status.json()).enabled, false);
  const denied = await hub.request("/api/healing/workbench/issue-publish", {
    method: "POST",
    headers: { Cookie: cookie, Origin: hub.base, "X-Heal-CSRF": csrf },
    body: { number: 7, draftVersion: 1, requestId, confirm: true },
  });
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).error.code, "ISSUE_EDIT_DISABLED");
  const noCsrf = await hub.request("/api/healing/workbench/issue-publish", {
    method: "POST",
    headers: { Cookie: cookie, Origin: hub.base },
    body: { number: 7, draftVersion: 1, requestId, confirm: true },
  });
  assert.equal(noCsrf.status, 403);
});

test("authenticated HTTP writes only the selected Issue body, reads it back, and never replays an accepted request", async (t) => {
  const secrets = await mkdtemp(join(tmpdir(), "hub-issue-http-secrets-"));
  t.after(() => rm(secrets, { recursive: true, force: true }));
  const editorPath = join(secrets, "editor");
  const githubPath = join(secrets, "github");
  await writeFile(editorPath, "test-editor-credential", { mode: 0o600 });
  await writeFile(githubPath, "test-github-write-token", { mode: 0o600 });
  const fixture = {
    number: 7,
    title: "Fixture",
    body: "# Original",
    state: "open",
    updated_at: at,
    user: { login: "fixture" },
  };
  const actions = [];
  const env = {
    HUB_GITHUB_READ_ENABLED: "1",
    HUB_GITHUB_ISSUE_EDIT_ENABLED: "1",
    HUB_GITHUB_ISSUE_EDITOR_ID: "test-editor",
    HUB_GITHUB_ISSUE_EDITOR_TOKEN_FILE: editorPath,
    HUB_GITHUB_ISSUE_WRITE_TOKEN_FILE: githubPath,
  };
  const hub = await createV20Hub(t, {
    integrationsEnv: env,
    integrationsFetch: async (url, init) => {
      const path = new URL(url).pathname;
      actions.push({
        path,
        method: init.method,
        token: init.headers.Authorization,
      });
      if (init.method === "PATCH") {
        assert.deepEqual(JSON.parse(init.body), { body: "# Changed" });
        assert.equal(
          init.headers.Authorization,
          "Bearer test-github-write-token",
        );
        fixture.body = "# Changed";
        fixture.updated_at = "2026-12-01T01:00:00.000Z";
        return Response.json(fixture);
      }
      if (path.endsWith("/issues/7")) return Response.json(fixture);
      if (path.endsWith("/issues/7/comments")) return Response.json([]);
      if (path.endsWith("/commits/main")) return Response.json({ sha });
      throw Error("unexpected GET");
    },
  });
  const { cookie, csrf } = await hub.login();
  const headers = { Cookie: cookie, Origin: hub.base, "X-Heal-CSRF": csrf };
  const detail = await hub.request(
    "/api/healing/workbench/github-issue?number=7",
    { headers: { Cookie: cookie } },
  );
  const { item } = await detail.json();
  const saved = await hub.request("/api/healing/workbench/issue-draft", {
    method: "POST",
    headers,
    body: {
      number: 7,
      expectedVersion: 0,
      baseHash: item.contractHash,
      baseUpdatedAt: item.updatedAt,
      body: "# Changed",
    },
  });
  assert.equal(saved.status, 200);
  const body = { number: 7, draftVersion: 1, requestId, confirm: true };
  const denied = await hub.request("/api/healing/workbench/issue-publish", {
    method: "POST",
    headers,
    body,
  });
  assert.equal(denied.status, 403);
  const authorized = {
    ...headers,
    "X-Issue-Editor-Token": "test-editor-credential",
  };
  const published = await hub.request("/api/healing/workbench/issue-publish", {
    method: "POST",
    headers: authorized,
    body,
  });
  assert.equal(published.status, 200);
  assert.equal((await published.json()).state, "verified");
  const replay = await hub.request("/api/healing/workbench/issue-publish", {
    method: "POST",
    headers: authorized,
    body,
  });
  assert.equal((await replay.json()).state, "verified");
  assert.equal(actions.filter((x) => x.method === "PATCH").length, 1);
  const readback = await hub.request(
    "/api/healing/workbench/github-issue?number=7",
    { headers: { Cookie: cookie } },
  );
  assert.equal((await readback.json()).item.body, "# Changed");
});

test("a definite GitHub permission rejection is recorded as rejected, not uncertain", async (t) => {
  const { env, drafts, workbench, f, draft } = await setup(t);
  const publisher = createIssuePublisher({
    env,
    drafts,
    workbench,
    fetchImpl: async (url, options) =>
      options.method === "PATCH"
        ? Response.json({ message: "Denied" }, { status: 403 })
        : f.transport(url, options),
  });
  const result = await publisher.publish(project, editor, {
    number: 7,
    draftVersion: draft.version,
    requestId,
    confirm: true,
  });
  assert.equal(result.state, "rejected");
  assert.equal((await drafts.read(project, 7)).pending, null);
  assert.equal((await drafts.read(project, 7)).draft.body, draft.body);
});

test("a second preflight conflict is recorded without a PATCH attempt", async (t) => {
  const { env, drafts, workbench, f, draft } = await setup(t);
  let reads = 0;
  const publisher = createIssuePublisher({
    env,
    drafts,
    workbench: {
      issueSource: async (...args) => {
        if (++reads === 2)
          f.modify({
            body: "# Concurrent",
            updated_at: "2026-12-01T03:00:00Z",
          });
        return workbench.issueSource(...args);
      },
    },
    fetchImpl: f.transport,
  });
  const result = await publisher.publish(project, editor, {
    number: 7,
    draftVersion: draft.version,
    requestId,
    confirm: true,
  });
  assert.equal(result.state, "not-sent");
  assert.equal(f.calls.filter((call) => call.method === "PATCH").length, 0);
});

test("file-backed read credential cannot also be the write credential", async (t) => {
  const { folder, env, drafts, workbench, f } = await setup(t);
  const readFile = join(folder, "read-token");
  await writeFile(readFile, "isolated-github-value", { mode: 0o600 });
  const duplicate = createIssuePublisher({
    env: { ...env, HUB_GITHUB_READ_TOKEN_FILE: readFile },
    drafts,
    workbench,
    fetchImpl: f.transport,
  });
  assert.equal(duplicate.available(), false);
});

test("the pre-send Issue check does not wait on comment or baseline reads", async (t) => {
  const { env, drafts, draft, workbench, f } = await setup(t);
  f.calls.length = 0;
  const publisher = createIssuePublisher({
    env,
    drafts,
    workbench,
    fetchImpl: f.transport,
  });
  await publisher.publish(project, editor, {
    number: 7,
    draftVersion: draft.version,
    requestId,
    confirm: true,
  });
  assert.ok(
    f.calls.every(
      (call) => call.method === "PATCH" || call.path.endsWith("/issues/7"),
    ),
  );
});

test("publisher stays closed without separate token and named editor identity", async (t) => {
  const { env, f, drafts, workbench, draft } = await setup(t);
  const publisher = createIssuePublisher({
    env: { ...env, HUB_GITHUB_ISSUE_EDIT_ENABLED: "0" },
    drafts,
    workbench,
    fetchImpl: f.transport,
  });
  await assert.rejects(
    publisher.publish(project, editor, {
      number: 7,
      draftVersion: draft.version,
      requestId,
      confirm: true,
    }),
    { code: "ISSUE_EDIT_DISABLED" },
  );
  assert.equal(f.calls.filter((call) => call.method === "PATCH").length, 0);
});
