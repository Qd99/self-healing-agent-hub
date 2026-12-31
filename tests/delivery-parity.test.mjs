import assert from "node:assert/strict";
import test from "node:test";
import { renderDeliveryPage } from "../apps/console/public/delivery-views.js";
import { paintDeliveryCanvas } from "../apps/console/public/v20/app/delivery-canvas-paint.js";
import { renderDeliveryCanvas } from "../apps/console/public/v20/domains/delivery/index.js";
import { deliveryList } from "../apps/console/public/v20/shared/delivery-model.js";

const project = { id: "sample", repo: "test/widget" };
const head = "a".repeat(40);
const at = "2026-12-29T01:00:00Z";
const entry = {
  task: { id: "local", payload: { repo: project.repo } },
  title: "合成候选",
  deliveryBinding: { projectScope: JSON.stringify([project.id, project.repo]) },
  result: { changes: { pr: 17, commit: head } },
  verification: { status: "passed" },
};
const snapshot = { project, generatedAt: at, tasks: [entry] };
const app = {
  projectId: project.id, repo: project.repo, environment: "lab", application: "sample-app",
  destinationNamespace: "testing", matchesProjectRepo: true, comparisonVerified: true,
  sync: "Synced", health: "Healthy", revision: head, observedAt: at, reconciledAt: at,
  resources: [{ kind: "Service", name: "example-service", health: null }],
  history: [
    { id: 7, revision: head, deployedAt: at },
    { id: 5, revision: "b".repeat(40), deployedAt: "2026-12-27T12:00:00Z" },
  ],
};
function render(changes = {}, state = "ready") {
  return renderDeliveryCanvas(snapshot, deliveryList(snapshot).rows, {
    state, environment: "lab", environments: ["lab", "other"], observation: { ...app, ...changes },
  });
}
const section = (html, id) => html.split('id="' + id + '"')[1]?.split("</section>")[0] || "";

test("deployment history stays distinct from PR, CI, business acceptance and rollback authority", () => {
  const html = render();
  for (const id of ["deploys", "envs", "gates"]) {
    assert.ok(html.includes('aria-controls="dc-panel-' + id + '"'));
  }
  assert.match(section(html, "dc-panel-deploys"), /部署时间线[\s\S]*#7[\s\S]*#5/);
  assert.match(section(html, "dc-panel-envs"), /example-service[\s\S]*健康未知/);
  assert.match(section(html, "dc-panel-gates"), /未核验[\s\S]*晋级[\s\S]*禁用/);
  assert.match(html, /PR 合并不等于业务交付/);
  assert.match(renderDeliveryPage({ snapshot }), /PR 合并不等于业务交付/);
  assert.doesNotMatch(html, /CI 通过|已激活|已合并|已晋级|自动回滚|data-command=/);
  assert.match(html, /采样时同步且健康/);
  assert.match(html, /disabled>执行回滚已禁用/);
  assert.match(html, /激活回执<\/span><b>缺少激活回执/);
});

test("a missing, denied or unrelated observation cannot donate a timeline, version or resource", () => {
  for (const [changes, state, label] of [
    [{ projectId: "another" }, "ready", "来源不匹配"],
    [{ repo: "test/another" }, "ready", "来源不匹配"],
    [{ environment: "other" }, "ready", "来源不匹配"],
    [{}, "forbidden", "读取未获授权"],
    [{}, "loading", "正在读取"],
    [{}, "unconfigured", "未配置"],
  ]) {
    const html = render(changes, state);
    assert.ok(section(html, "dc-panel-deploys").includes(label));
    assert.ok(html.includes("激活回执</span><b>—</b><small>" + label));
    assert.doesNotMatch(html, /缺少制品回执|缺少激活回执/);
    assert.doesNotMatch(html, /sample-app|example-service|b{12}|采样时同步且健康/);
  }
});

test("a tag and missing exports never turn into a verified version or zero available rollbacks", () => {
  for (const revision of [null, "release-g123456789abc"]) {
    const html = render({ revision, history: [], resources: [], resourcesTruncated: true });
    assert.match(section(html, "dc-panel-deploys"), /未返回部署历史/);
    assert.match(section(html, "dc-panel-envs"), /资源列表已截断/);
    assert.match(html, /观测修订[\s\S]*未提供/);
    assert.doesNotMatch(html, /已激活|采样时同步且健康|可回滚|已部署/);
  }
});

test("history only shows dated observations by sampling time and flags a truncated source", () => {
  const html = render({ historyTruncated: true, history: [
    { id: 9, revision: "c".repeat(40), deployedAt: "2026-12-30T01:00:00Z" },
    ...app.history.toReversed(),
  ] });
  const timeline = section(html, "dc-panel-deploys");
  assert.match(timeline, /#7[\s\S]*#5[\s\S]*部署历史已截断/);
  assert.doesNotMatch(timeline, /#9|c{12}/);
  assert.doesNotMatch(section(html, "delivery-rollback"), /c{12}/);
});

test("a denied environment repaint preserves the selected view without restoring prior evidence", () => {
  const tab = { id: "dc-envs", checked: false };
  const oldDialog = { id: "delivery-proof", scrollTop: 10 };
  const newDialog = {
    closest: () => ({ dataset: { deliveryContext: "new" } }),
    showPopover: () => assert.fail("reopened proof for a different environment"),
  };
  const canvas = {
    dataset: { deliveryContext: "old" },
    contains: () => false,
    querySelector: selector => selector.includes(":checked") ? tab : oldDialog,
  };
  const root = {
    querySelector: () => canvas,
    ownerDocument: { getElementById: id => id === tab.id ? tab : newDialog },
  };
  paintDeliveryCanvas(root, snapshot, { state: "forbidden", environment: "other", observation: app });
  assert.match(canvas.outerHTML, /读取未获授权/);
  assert.doesNotMatch(canvas.outerHTML, /sample-app|example-service/);
  assert.equal(tab.checked, true);
});

test("rollback draft distinguishes missing access from an observed empty history and recovery", () => {
  for (const [state, changes, reason] of [
    ["idle", {}, "尚未读取"],
    ["loading", {}, "正在读取"],
    ["forbidden", {}, "读取未获授权"],
    ["unconfigured", {}, "未配置"],
    ["ready", { environment: "other" }, "来源不匹配"],
  ]) {
    const draft = section(render(changes, state), "delivery-rollback");
    assert.ok(draft.includes(reason), state);
    assert.doesNotMatch(draft, /缺少可与当前观测版本核对的更早部署记录|历史 #5/);
    assert.match(draft, /disabled>执行回滚已禁用/);
  }
  const empty = section(render({ history: [] }), "delivery-rollback");
  assert.match(empty, /缺少可与当前观测版本核对的更早部署记录/);
  const restored = section(render(), "delivery-rollback");
  assert.match(restored, /历史 #5/);
  assert.doesNotMatch(restored, /未获授权|历史 #7/);
});
