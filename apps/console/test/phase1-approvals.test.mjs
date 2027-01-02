import test from "node:test";
import assert from "node:assert/strict";
import {
  collectApprovals,
  filterApprovals,
  latestHandler,
  pathMatchesProtectedPattern,
  slaView,
  SLA_UNCONFIGURED,
  renderApprovalsPage,
  renderApprovalModal,
  renderCandidateEvidence,
} from "../public/v20/domains/approvals/index.js";
import { can, readonlyReason } from "../public/v20/shared/can.js";
import { snapshot } from "./helpers/snapshot.mjs";

const pendingTask = (overrides = {}) => ({
  task: { id: "task-xss", payload: { title: '<img src=x onerror=alert(1)>' } },
  title: '<img src=x onerror=alert(1)>',
  revision: 3,
  reviewState: "pending",
  execution: { phase: "review" },
  approvalFlow: {
    round: 1,
    status: "pending",
    gates: [{ id: "code-review", title: "代码审阅", status: "pending" }],
    history: [],
  },
  proposal: { contentHash: "abc" },
  evidence: {
    beforeState: '<img src=x onerror=alert(1)>',
    afterState: "ok",
    checksPass: ["lint"],
    checksFail: [],
  },
  diff: [{ path: "src/app.js", additions: 1, deletions: 0, lines: [] }],
  safety: { protectedPaths: ["src/"] },
  ...overrides,
});

test("live approvals never synthesize SLA countdowns without backend fields", () => {
  const sla = slaView({ title: "x" });
  assert.equal(sla.configured, false);
  assert.equal(sla.label, SLA_UNCONFIGURED);
  const html = renderApprovalsPage(
    snapshot({
      capabilities: { approve: true },
      tasks: [pendingTask()],
    }),
    { status: "待处理", query: "", sla: "全部" },
    { status: "ready" },
  );
  assert.match(html, /sla-kpi[\s\S]*未配置 SLA \/ 默认人工审批（fail-closed）/);
  assert.match(html, /hint2">未配置 SLA \/ 默认人工审批（fail-closed）/);
  assert.match(html, /sla-badge default"><i><\/i>默认人工审批/);
  assert.doesNotMatch(html, /sla-badge default[\s\S]*未配置 SLA/);
  assert.match(html, /data-sla="临近超时"[^>]*disabled/);
  assert.doesNotMatch(html, /剩余 \d+ 分钟/);
});

test("protected-path items are badged and list matched paths", () => {
  const items = collectApprovals(
    snapshot({
      protectedPathChange: {
        changeId: "chg-1",
        previousPaths: [".git"],
        protectedPaths: [".git", "secrets/"],
      },
      tasks: [pendingTask()],
    }),
  );
  assert.equal(items[0].kind, "protected-path");
  assert.equal(items[0].protectedPath, true);
  const html = renderApprovalsPage(
    snapshot({
      capabilities: { approve: true, approveProtectedPaths: true },
      protectedPathChange: {
        changeId: "chg-1",
        previousPaths: [".git"],
        protectedPaths: [".git", "secrets/"],
      },
      tasks: [],
    }),
    { status: "全部", query: "", sla: "全部", selectedId: "chg-1" },
    { status: "ready" },
  );
  assert.match(html, /受保护路径/);
  const modal = renderApprovalModal(items[0], { decision: "approve" }, false);
  assert.match(modal, /受保护路径/);
  assert.match(modal, /secrets\//);
});

test("empty, filter-miss, readonly and error states stay distinct", () => {
  const empty = renderApprovalsPage(
    snapshot({ tasks: [], capabilities: { approve: true } }),
    { status: "待处理", query: "", sla: "全部" },
    { status: "ready" },
  );
  assert.match(empty, /当前没有审批单/);
  assert.doesNotMatch(empty, /APR-231|演示/);

  const missed = renderApprovalsPage(
    snapshot({ tasks: [pendingTask()], capabilities: { approve: true } }),
    { status: "已拒绝", query: "", sla: "全部" },
    { status: "ready" },
  );
  assert.match(missed, /没有匹配的审批单/);
  assert.match(missed, /重置筛选/);

  const readonly = renderApprovalsPage(
    snapshot({
      storage: { status: "read-only", message: "持久状态已达到容量上限。" },
      capabilities: { approve: false },
      tasks: [pendingTask()],
    }),
    { status: "待处理", query: "", sla: "全部" },
    { status: "ready" },
  );
  assert.match(readonly, /容量上限/);
  assert.match(readonly, /disabled/);
  assert.equal(can(snapshot({ storage: { status: "read-only" }, capabilities: { approve: true } }), "approve"), false);
  assert.match(readonlyReason(snapshot({ storage: { status: "read-only", message: "锁丢失" } })), /锁丢失/);

  const failed = renderApprovalsPage(
    null,
    { status: "待处理" },
    { status: "stale", error: { message: "接口暂不可用" } },
  );
  assert.match(failed, /接口暂不可用/);
  assert.match(failed, /重试/);
  assert.doesNotMatch(failed, /demo=1|APR-231/);
});

test("approval titles and evidence escape untrusted HTML", () => {
  const item = collectApprovals(snapshot({ tasks: [pendingTask()] }))[0];
  const html = renderApprovalsPage(
    snapshot({ tasks: [pendingTask()], capabilities: { approve: true } }),
    { status: "全部", query: "", sla: "全部" },
    { status: "ready" },
  );
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(html, /<img src=x/);
  const evidence = renderCandidateEvidence(item);
  assert.match(evidence, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(evidence, /<img src=x/);
  assert.match(evidence, /hash-line/);
});

test("filter helper hides SLA urgency buckets until the backend provides deadlines", () => {
  const items = collectApprovals(snapshot({ tasks: [pendingTask()] }));
  assert.equal(filterApprovals(items, { status: "待处理", sla: "已超时" }).length, 0);
});

test("protected-path matching follows Hub globs and path-segment boundaries", () => {
  assert.equal(pathMatchesProtectedPattern("src/app.js", "src/**"), true);
  assert.equal(pathMatchesProtectedPattern("apps/hub/secrets.yaml", "apps/*/secrets.yaml"), true);
  assert.equal(pathMatchesProtectedPattern("documentation.md", "docs"), false);
  assert.equal(pathMatchesProtectedPattern("docs/readme.md", "docs"), true);
  assert.equal(pathMatchesProtectedPattern("docs/readme.md", "docs/"), true);
  const items = collectApprovals(
    snapshot({
      tasks: [
        pendingTask({
          safety: { protectedPaths: ["src/**"] },
          diff: [{ path: "src/app.js", additions: 1, deletions: 0, lines: [] }],
        }),
      ],
    }),
  );
  assert.equal(items[0].protectedPath, true);
  assert.deepEqual(items[0].protectedPaths, ["src/app.js"]);
});

test("protected-path handler lookup uses the exact change id and latest activity", () => {
  const handler = latestHandler(
    { id: "chg-1", kind: "protected-path" },
    {
      protectedPathChange: null,
      activity: [
        { actor: "旧操作者", message: "已批准 repo 保护清单第 1 版，变更 chg-10。", at: "2027-01-02T01:00:00.000Z" },
        { actor: "误匹配", message: "备注里提到变更 chg-1 但不是审批记录", at: "2027-01-02T03:00:00.000Z" },
        { actor: "新操作者", message: "已批准 repo 保护清单第 2 版，变更 chg-1。", at: "2027-01-02T02:00:00.000Z" },
      ],
    },
  );
  assert.equal(handler.actor, "新操作者");
  assert.equal(handler.status, "approved");
});
