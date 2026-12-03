import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createApiClient } from "../apps/console/public/api-client.js";
import { renderTaskPage } from "../apps/console/public/task-views.js";
import { renderRequirements } from "../apps/console/public/workbench-requirements.js";
import {
  initialWorkbench,
  workbenchScope,
} from "../apps/console/public/workbench-model.js";

const at = "2026-12-02T12:00:00.000Z";
const hash = "a".repeat(64);
const cursor = "11111111-1111-1111-1111-111111111111";
const page = (issueNumber = 80, overrides = {}) => ({
  instance: "fixture-source",
  project: "fixture",
  repoId: 1234,
  seq: 8,
  observedAt: at,
  coverage: "limited",
  truncated: false,
  nextCursor: null,
  items: [
    {
      issueNumber,
      facts: [{ id: 215, kind: "run", version: hash, state: "done", at }],
    },
  ],
  ...overrides,
});
const snapshot = () => ({
  project: { id: "fixture", repo: "fixture/docs" },
  tasks: [],
  capabilities: {},
});
function issueState() {
  const state = { mode: "live", view: "requirements", snapshot: snapshot() };
  state.workbench = {
    ...initialWorkbench(state.view),
    scope: workbenchScope(state),
    selected: "80",
    requirementSection: "intake",
    data: { items: [], page: 1 },
    detail: {
      item: {
        number: 80,
        title: "Intake fixture",
        kind: "issue",
        state: "open",
        updatedAt: at,
        contractHash: hash,
      },
      comments: [],
    },
  };
  return state;
}

test("both shared console layouts expose the read-only Intake view without rebranding done as delivered", async () => {
  for (const entry of ["index.html", "console-v20.html"]) {
    const html = await readFile(
      new URL(`../apps/console/public/${entry}`, import.meta.url),
      "utf8",
    );
    assert.match(html, /src="\.\/app\.js"/);
  }
  const { createIntakeController } =
    await import("../apps/console/public/intake.js");
  for (const presentation of ["legacy", "v20"]) {
    const state = {
      mode: "live",
      view: "tasks",
      presentation,
      snapshot: snapshot(),
      taskIntake: true,
    };
    const controller = createIntakeController({
      state,
      api: { readIntake: async () => page() },
      render() {},
    });
    await controller.sync();
    const html = renderTaskPage(state);
    assert.match(html, /接单/);
    assert.match(html, /Issue #80/);
    assert.match(html, /本轮结束/);
    assert.doesNotMatch(
      html,
      /飞书已批准开工|已上线|data-action="task-create"/,
    );
  }
});

test("the selected Issue uses its own scope, and a late reply does not fill a different Issue or project", async () => {
  const { createIntakeController } =
    await import("../apps/console/public/intake.js");
  const state = issueState();
  const calls = [];
  const controller = createIntakeController({
    state,
    render() {},
    api: {
      readIntake: (query, { signal }) =>
        new Promise((resolve) => calls.push({ query, signal, resolve })),
    },
  });
  const first = controller.sync();
  state.workbench.selected = "81";
  state.workbench.detail.item = { ...state.workbench.detail.item, number: 81 };
  const second = controller.sync();
  assert(calls[0].signal.aborted);
  assert.deepEqual(
    calls.map(({ query }) => query),
    [{ issueNumber: 80 }, { issueNumber: 81 }],
  );
  calls[1].resolve(page(81, { currentVersion: hash }));
  await second;
  calls[0].resolve(page(80, { currentVersion: hash }));
  await first;
  let html = renderRequirements(state, state.workbench);
  assert.match(html, /接单进度/);
  assert.match(html, /当前版本/);
  assert.doesNotMatch(html, /Issue #80/);
  state.snapshot.project.id = "changed";
  html = renderRequirements(state, state.workbench);
  assert.doesNotMatch(html, /本轮结束/);
});

test("an empty filtered page keeps pagination and an unavailable source is not displayed as empty", async () => {
  const { createIntakeController, renderIntake } =
    await import("../apps/console/public/intake.js");
  const state = {
    mode: "live",
    view: "tasks",
    snapshot: snapshot(),
    taskIntake: true,
  };
  const calls = [];
  const controller = createIntakeController({
    state,
    render() {},
    api: {
      async readIntake(query) {
        calls.push(query);
        if (query.cursor)
          throw Object.assign(new Error("fixture must not leak"), {
            status: 502,
          });
        return page(80, { items: [], nextCursor: cursor });
      },
    },
  });
  await controller.sync();
  assert.match(renderIntake(state), /覆盖有限/);
  assert.match(renderIntake(state), /本页无可核验记录/);
  assert.match(renderIntake(state), /下一页/);
  await controller.sync({ next: true });
  assert.deepEqual(calls, [{}, { cursor }]);
  assert.match(renderIntake(state), /数据源不可用/);
  assert.doesNotMatch(
    renderIntake(state),
    /本页无可核验记录|fixture must not leak/,
  );
});

test("history stays outside the current version and a Jenkins observation does not say the build was repaired", async () => {
  const { createIntakeController, renderIntake } =
    await import("../apps/console/public/intake.js");
  const state = issueState();
  const item = {
    issueNumber: 80,
    facts: [
      { kind: "historicalAnswer", id: 11, at },
      {
        kind: "historicalReview",
        id: 12,
        reviewSha: hash,
        state: "open-unconfirmed",
        at,
      },
    ],
  };
  const ci = {
    kind: "ciBuildObservation",
    id: 13,
    jobName: "test-app",
    buildNumber: 7,
    at,
  };
  const controller = createIntakeController({
    state,
    render() {},
    api: {
      async readIntake({ issueNumber }) {
        return page(
          80,
          issueNumber
            ? { currentVersion: hash, items: [item] }
            : { items: [item, ci] },
        );
      },
    },
  });
  await controller.sync();
  let html = renderIntake(state);
  assert.match(html, /历史答复 · 需求版本未核验/);
  assert.match(html, /历史评审/);
  assert.match(html, /未确认飞书送达/);
  assert.doesNotMatch(html, /当前版本|已批准|本轮结束|待飞书答复/);
  state.view = "tasks";
  state.taskIntake = true;
  await controller.sync();
  html = renderIntake(state);
  assert.match(html, /Jenkins test-app #7/);
  assert.match(html, /告警事件 #13/);
  assert.match(html, /同构建告警佐证 · 未绑定自愈任务/);
  assert.doesNotMatch(html, /自愈完成|已上线/);
});

test("the browser contract rejects private CI join data and a version field on a historical answer", async () => {
  const api = (data) =>
    createApiClient({ fetch: async () => Response.json(data) });
  for (const item of [
    {
      kind: "ciBuildObservation",
      id: 1,
      at,
      jobName: "app",
      buildNumber: 7,
      buildDigest: hash,
    },
    {
      issueNumber: 80,
      facts: [{ kind: "historicalAnswer", id: 1, at, version: hash }],
    },
  ])
    await assert.rejects(api(page(80, { items: [item] })).readIntake({}), {
      code: "INVALID_RESPONSE",
    });
});

test("the console client uses the declared scoped GET and no write headers", async () => {
  const calls = [];
  const api = createApiClient({
    fetch: async (url, options) => {
      calls.push([url, options]);
      return Response.json(page());
    },
  });
  await api.readIntake({ issueNumber: 80 });
  assert.equal(calls[0][0], "/api/healing/workbench/intake?issueNumber=80");
  assert.equal(calls[0][1].method, "GET");
  assert(!new Headers(calls[0][1].headers).has("Authorization"));
  assert(!new Headers(calls[0][1].headers).has("X-Heal-CSRF"));
});
