import assert from "node:assert/strict";
import test from "node:test";
import { createWorkbenchController } from "../apps/console/public/workbench-controller.js";
import {
  initialWorkbench,
  workbenchScope,
} from "../apps/console/public/workbench-model.js";
import { createWorkbenchConnectors } from "../apps/healing-hub/src/workbench-connectors.mjs";

const oldHead = "a".repeat(40);
const newHead = "b".repeat(40);
const project = { id: "p", repo: "fixture/repo", defaultBranch: "main" };
const settle = () => new Promise((resolve) => setImmediate(resolve));
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const item = (number, headSha) => ({
  number,
  title: `Item ${number}`,
  headSha,
  body: "Body",
  state: "open",
});

function harness() {
  const state = { mode: "live", view: "requirements", snapshot: { project } };
  state.workbench = {
    ...initialWorkbench(state.view),
    scope: workbenchScope(state),
    tab: "github-prs",
  };
  const requests = [],
    frames = [];
  let listHead = oldHead,
    detailHead = oldHead,
    pendingDetail;
  const controller = createWorkbenchController({
    state,
    api: {
      async readWorkbench(kind, params) {
        requests.push([kind, params.number]);
        if (kind === "github-prs")
          return { items: [item(7, listHead), item(8, listHead)] };
        if (pendingDetail) await pendingDetail;
        return { item: item(params.number, detailHead), comments: [] };
      },
    },
    render() {
      frames.push({
        rows: state.workbench?.data?.items.length,
        detail: state.workbench?.detail?.item.number,
      });
    },
  });
  return {
    state,
    controller,
    requests,
    frames,
    delayDetail(promise) {
      pendingDetail = promise;
    },
    heads(list, detail) {
      listHead = list;
      detailHead = detail;
    },
    click(action, data) {
      controller.handleClick({}, { dataset: { action, ...data } });
    },
  };
}

test("a verified GitHub list renders while its first detail is still pending", async () => {
  const h = harness();
  const detail = deferred();
  h.delayDetail(detail.promise);
  const pending = h.controller.sync(true);
  await settle();
  const early = h.frames.slice();
  detail.resolve();
  await pending;
  assert.ok(
    early.some(({ rows, detail }) => rows === 2 && detail === undefined),
  );
  assert.equal(h.state.workbench.detail.item.number, 7);
});

test("selecting a row on the already loaded GitHub page requests only that detail", async () => {
  const h = harness();
  await h.controller.sync(true);
  h.requests.length = 0;
  h.click("wb-select", { id: "8" });
  await settle();
  assert.deepEqual(h.requests, [["github-pr", 8]]);
  assert.equal(h.state.workbench.detail.item.number, 8);
});

test("a new HEAD on direct selection rechecks the list instead of displaying conflicting facts", async () => {
  const h = harness();
  await h.controller.sync(true);
  h.requests.length = 0;
  h.heads(newHead, newHead);
  h.click("wb-select", { id: "8" });
  await settle();
  assert.deepEqual(h.requests, [
    ["github-pr", 8],
    ["github-prs", undefined],
    ["github-pr", 8],
  ]);
  assert.equal(h.state.workbench.detail.item.headSha, newHead);
});

const fullRecord = {
  number: 7,
  title: "Fixture",
  body: "Body",
  state: "open",
  head: { sha: oldHead },
  base: { ref: "main" },
};
function connectorHarness(kind, heldPath) {
  const hold = deferred();
  const requests = [];
  const connectors = createWorkbenchConnectors({
    env: { HUB_GITHUB_READ_ENABLED: "1" },
    async fetchImpl(url) {
      const path = new URL(url).pathname;
      requests.push(path);
      if (path.endsWith(heldPath)) await hold.promise;
      if (/\/(issues|pulls)\/7$/.test(path)) return Response.json(fullRecord);
      if (path.endsWith("/check-runs"))
        return Response.json({ total_count: 0, check_runs: [] });
      if (path.endsWith("/commits/main"))
        return Response.json({ sha: oldHead });
      return Response.json([]);
    },
  });
  return {
    requests,
    hold,
    read: () =>
      connectors.read(kind, { project }, new URLSearchParams({ number: "7" })),
  };
}

test("Issue baseline starts without waiting for its comments page", async () => {
  const h = connectorHarness("github-issue", "/comments");
  const pending = h.read();
  await settle();
  const early = h.requests.slice();
  h.hold.resolve();
  assert.equal((await pending).item.baselineSha, oldHead);
  assert.ok(early.some((path) => path.endsWith("/commits/main")));
});

test("PR HEAD checks start without waiting for the changed-file page", async () => {
  const h = connectorHarness("github-pr", "/files");
  const pending = h.read();
  await settle();
  const early = h.requests.slice();
  h.hold.resolve();
  assert.equal((await pending).item.checksState, "ready");
  assert.ok(
    early.some((path) => path.includes(`/commits/${oldHead}/check-runs`)),
  );
});
