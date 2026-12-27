import { issuedEntry } from "./fixtures/delivery-b-formal-import.mjs";
import { deliveryList } from "../apps/console/public/v20/domains/operations/delivery-model.js";
import test from "node:test";
import assert from "node:assert/strict";
import { routeHref } from "../apps/console/public/v20/app/routes.js";
import { mountConsole } from "../apps/console/public/v20/app/main.js";
import { createV20Client } from "../apps/console/public/v20/api/client.js";
import { deferred, json, memoryStorage, snapshot } from "../apps/console/test/helpers/snapshot.mjs";
import { renderDelivery } from "../apps/console/public/v20/domains/operations/index.js";
import {
  entryCandidateHash,
  hasSideEffects,
  publicTask,
  readEvidence,
  readResult,
  requireReconciliation,
  validateProposal,
  validateSuccessfulResult,
} from "../apps/healing-hub/src/console-domain.mjs";
import {
  normalizeVerificationPolicy,
  verificationTarget,
} from "../apps/healing-hub/src/github-verification.mjs";

const at = "2026-12-26T08:00:00.000Z";
const base = "aa".repeat(20);
const head = "b1".repeat(20);
const tree = "cc".repeat(20);
const patch = "dd".repeat(32);
const projectScope = JSON.stringify(["qa", "qa/console"]);
const policy = normalizeVerificationPolicy({
  requiredStatusContexts: ["jenkins/test"],
  trustedStatusCreators: ["ci[bot]"],
});
const taskHref = (taskId) => routeHref({ page: "tasks", taskId });
const uuid = (n) => `601dd74b-83da-4991-9ded-${String(n).padStart(12, "0")}`;

function ordinary(n, title, repo = "qa/console") {
  const id = uuid(n);
  return {
    projectScope,
    task: {
      id, type: "ci-failure", priority: "high",
      payload: {
        repo, branch: "main", files: [],
        errorDetails: { message: title }, context: { retryCount: 0 },
      },
      metadata: { triggeredBy: "manual", triggeredAt: at, source: "operator", createdAt: at },
    },
    title, engineId: "repair", revision: 1, executionPhase: "diagnose",
    cancellationRequested: false, diff: [], trace: [],
    status: { taskId: id, status: "pending", progress: 0, message: "已加入队列" },
  };
}

function candidate(n, title, repo) {
  const entry = ordinary(n, title, repo);
  const { payload } = entry.task;
  const buildUrl = `https://ci.example/job/repair/${n}/`;
  payload.context = {
    retryCount: 0, commitSha: base, ciJobUrl: buildUrl,
    source: {
      kind: "jenkins", sourceId: "ci", generation: "1", jobName: "repair",
      buildNumber: n, buildUrl, repo: payload.repo, branch: payload.branch,
      eventId: n.toString(16).padStart(64, "0"), commitSha: base,
      result: "FAILURE", observedAt: at,
    },
  };
  payload.files = ["src/index.js"];
  entry.diff = [{
    path: payload.files[0], additions: 1, deletions: 0,
    lines: [{ type: "add", content: "export const ready = true;" }],
  }];
  entry.routingRule = { processor: { action: "create-pr" } };
  entry.executionPhase = "review";
  entry.reviewState = "pending";
  entry.status = { ...entry.status, status: "running", progress: 50, message: "等待审批" };
  entry.evidence = readEvidence({
    beforeState: { commitSha: base, summary: '[{"id":"tests","exitCode":1}]' },
    afterState: "passed", testsRun: ["tests"], checksPass: ["tests"], checksFail: [],
  });
  entry.proposal = {
    id: uuid(1000 + n), summary: "Repair the failing test", submittedAt: at, version: 2,
    candidate: { version: 2, baseCommitSha: base, treeSha: tree, patchSha256: patch, artifactId: patch },
  };
  entry.proposal.contentHash = entryCandidateHash(entry);
  return entry;
}

function deliveredEntry(n = 1, { title = "修复归档超时", repo, commit = head, pr = 732 } = {}) {
  const entry = candidate(n, title, repo);
  entry.verificationPolicy = policy;
  entry.executionPhase = "done";
  entry.reviewState = "approved";
  entry.status = { ...entry.status, status: "completed", progress: 100, message: "执行完成" };
  entry.result = readResult({
    success: true, action: "pr-created", logs: ["passed"], evidence: entry.evidence,
    changes: { files: entry.task.payload.files, pr, commit },
  }, entry, { claimedAt: at }, at);
  return entry;
}

function delivered(n, options) {
  return publicTask(deliveredEntry(n, options));
}

// The Hub publishes "pass" in checks and "success" in provider status records.
// Neither is the overall verification status, which is "passed".
function verifiedEntry(n, options, outcome = "passed") {
  const entry = deliveredEntry(n, options);
  const checks = { pullRequest: "pass", commit: "pass", files: "pass", ci: "pass" };
  let statuses = [{ context: "jenkins/test", state: "success", id: 73, updatedAt: at }];
  if (outcome === "pending" || outcome === "failed") {
    checks.ci = outcome === "pending" ? "pending" : "fail";
    statuses[0].state = outcome === "pending" ? "pending" : "failure";
  } else if (outcome === "error" || outcome === "mismatch") {
    Object.assign(checks, {
      pullRequest: outcome === "mismatch" ? "fail" : "unknown",
      commit: "unknown", files: "unknown", ci: "unknown",
    });
    statuses = [];
  }
  entry.verification = {
    schemaVersion: 1, provider: "github", status: outcome, checkedAt: at,
    message: {
      passed: "已独立核验 PR、提交、文件与可信 CI 状态。", failed: "必需 CI 状态失败。",
      pending: "等待必需 CI 状态。", error: "GitHub 核验读取不可用、超时或响应不完整。",
      mismatch: "远端事实与批准候选或可信 CI 策略不一致。",
    }[outcome],
    target: verificationTarget({ ...entry, policy: entry.verificationPolicy }), checks, statuses,
  };
  return entry;
}

function verified(n, options, outcome) {
  return publicTask(verifiedEntry(n, options, outcome));
}

function render(tasks, options = {}) {
  return renderDelivery({
    apiVersion: 1, mode: "live", generatedAt: at, tasks,
    project: { id: "qa", repo: "qa/console", defaultBranch: "main" },
    integrations: { verification: { configured: true, requiredStatusContexts: policy.requiredStatusContexts } },
  }, { taskHref, ...options });
}

function listed(html, item) {
  return html.includes(`href="${taskHref(item.task.id)}"`);
}

// Exclude controls and page-level explanations from assertions about evidence.
function recordText(html) {
  return html.replace(/<(form|select|button|nav|thead)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<header\b[^>]*class="v-section-head"[^>]*>[\s\S]*?<\/header>/gi, " ")
    .replace(/<p\b[^>]*class="[^"]*\bv-deferred\b[^"]*"[^>]*>[\s\S]*?<\/p>/gi, " ")
    .replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

function stageText(html, title) {
  const marker = "<h3>" + title + "</h3>";
  assert.ok(html.includes(marker), "missing stage: " + title);
  return recordText(html.split(marker)[1].split(/<h3>|<\/details>/)[0]);
}

function currentCiText(html) {
  const value = /<dt>当前 CI<\/dt>\s*<dd>([\s\S]*?)<\/dd>/.exec(html)?.[1];
  assert.ok(value !== undefined, "missing current CI conclusion");
  return recordText(value);
}
const unresolved = /未核验|待核验|尚未核验|未确认|未验证|无法确认|缺少|缺失|不匹配|不一致|过期|重新核验|待核对|未绑定|未提供|stale|mismatch|unverified/i;

const absentFreeze = { status: "unverified", recordRef: null, frozenRevision: null, reasonCode: "policy-origin-missing" };
const qaProject = { id: "qa", repo: "qa/console", defaultBranch: "main" };
const ordinaryVerifiedEntry = (t, ciResult = "passed", { buildNumber = 7, head, prNumber = 732 } = {}) => issuedEntry(t, {
  project: qaProject, checkCi: true, prNumber, context: "jenkins/test", creator: "ci[bot]", ciResult, buildNumber, head,
});

test("publicTask projects the current scope and validated policy hash without publishing the policy", async (t) => {
  const entry = await ordinaryVerifiedEntry(t);
  const item = publicTask(entry);
  assert.match(policy.policyHash, /^[a-f0-9]{64}$/);
  assert.deepEqual(item.deliveryBinding, { projectScope, policyHash: policy.policyHash, policyOrigin: {
    status: "confirmed", recordRef: entry.verificationPolicyFreeze.recordRef,
    frozenRevision: entry.verificationPolicyFreeze.frozenRevision, reasonCode: null,
  } });
  assert.equal(item.verification.target.policyHash, item.deliveryBinding.policyHash);
  assert.equal(item.verification.target.repo, entry.task.payload.repo);
  assert.ok(!Object.hasOwn(item, "verificationPolicy"));
});

test("publicTask projects null bindings for a legacy entry without scope or policy", () => {
  const entry = ordinary(1, "旧任务");
  delete entry.projectScope;
  assert.deepEqual(publicTask(entry).deliveryBinding, { projectScope: null, policyHash: null, policyOrigin: absentFreeze });
});

for (const policyState of ["missing", "inconsistent hash"]) {
  test(`a matching receipt cannot pass when the current frozen policy has ${policyState} data`, () => {
    const entry = verifiedEntry(1);
    if (policyState === "missing") delete entry.verificationPolicy;
    else entry.verificationPolicy = { ...policy, requiredStatusContexts: ["jenkins/other"] };
    const item = publicTask(entry);
    assert.deepEqual(item.deliveryBinding, { projectScope, policyHash: null, policyOrigin: absentFreeze });
    const html = render([item]);
    assert.ok(listed(html, item));
    assert.match(currentCiText(html), unresolved);
    assert.ok(!listed(render([item], { deliveryStatus: "passed" }), item), "unbound policy passed CI");
  });
}

for (const scopeState of ["another project", "missing scope"]) {
  test(`a delivery with ${scopeState} is excluded even for the same repository and PR`, () => {
    const current = verified(1);
    const entry = verifiedEntry(2);
    if (scopeState === "missing scope") delete entry.projectScope;
    else entry.projectScope = JSON.stringify(["other", "qa/console"]);
    const outside = publicTask(entry);
    for (const options of [{}, { deliveryStatus: "passed" }, { deliveryQuery: "732" }]) {
      const html = render([current, outside], options);
      assert.ok(listed(html, current), "keep the current project's matching delivery");
      assert.ok(!listed(html, outside), `delivery leaked from ${scopeState}`);
    }
  });
}

test("the existing taskHref-only call escapes a remote title and links to the task", () => {
  const item = delivered(1, { title: "<em>外部标题</em> & QA" });
  const html = render([item]);
  assert.ok(listed(html, item));
  assert.ok(!html.includes("<em>外部标题</em>"));
  assert.match(html, /&lt;em&gt;外部标题&lt;\/em&gt; &amp; QA/);
});

test("a current GitHub verification with all four checks passing is visible as CI passed", async (t) => {
  const item = publicTask(await ordinaryVerifiedEntry(t));
  const html = render([item], { deliveryStatus: "passed" });
  assert.ok(listed(html, item), "current matching verification must survive the passed filter");
  assert.equal(currentCiText(html), "CI 通过");
});

for (const [key, replacement] of [
  ["headCommitSha", "e1".repeat(20)], ["repo", "qa/other"], ["prNumber", 733],
  ["baseCommitSha", "e2".repeat(20)], ["expectedTreeSha", "e3".repeat(20)],
  ["proposalId", uuid(2000)], ["proposalHash", "e4".repeat(32)],
  ["policyHash", "e5".repeat(32)],
  ["missing target", null],
]) {
  test(`passed receipt with ${key} changed cannot establish current CI success`, () => {
    const item = verified(1);
    if (replacement === null) delete item.verification.target;
    else item.verification.target[key] = replacement;
    const html = render([item]);
    assert.ok(listed(html, item), "retain the delivery record");
    assert.match(currentCiText(html), unresolved, "show that current CI evidence is unconfirmed");
    assert.ok(!listed(render([item], { deliveryStatus: "passed" }), item),
      "a historical pass must be excluded from current CI passes");
  });
}

test("a receipt without a target policy hash cannot pass under the current policy", () => {
  const item = verified(1);
  delete item.verification.target.policyHash;
  const html = render([item]);
  assert.ok(listed(html, item));
  assert.match(currentCiText(html), unresolved);
  assert.ok(!listed(render([item], { deliveryStatus: "passed" }), item), "missing policy hash passed CI");
});

test("the current source repository, PR and receipt are bound to a formal same-project import", async (t) => {
  const item = publicTask(await ordinaryVerifiedEntry(t));
  const result = deliveryList({ project: qaProject, generatedAt: at, tasks: [item] }, { deliveryStatus: "passed" });
  assert.equal(result.rows.length, 1, "matching source-repository receipt must pass");
  assert.equal(result.rows[0].target.repo, item.task.payload.repo);
  assert.equal(result.rows[0].target.repo, item.verification.target.repo);
  assert.equal(result.rows[0].target.prNumber, item.result.changes.pr);
  assert.ok(listed(render([item], { deliveryStatus: "passed" }), item));
});

test("a listed historical source repository remains distinct without claiming current CI or artifact verification", () => {
  // Ordinary, already returned history only. No request to the source project.
  const item = verified(41, { repo: "qa/atlas" });
  const snapshot = { project: qaProject, generatedAt: at, tasks: [item] };
  const { rows } = deliveryList(snapshot, { deliveryQuery: "#732" });
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.deepEqual(row.entry.deliveryBinding.policyOrigin, absentFreeze);
  assert.equal(row.target.repo, "qa/atlas");
  assert.notEqual(row.target.repo, qaProject.repo);
  assert.equal(row.entry.task.payload.context.source.repo, row.target.repo);
  assert.equal(row.entry.verification.target.repo, row.target.repo, "receipt retains its original source repository");
  assert.equal(row.target.prNumber, item.result.changes.pr);
  assert.equal(row.target.headCommitSha, item.result.changes.commit);
  assert.equal(row.ci.state, "unknown");
  assert.ok(listed(render([item]), item));
  assert.ok(!listed(render([item], { deliveryStatus: "passed" }), item));
  assert.doesNotMatch(stageText(render([item]), "制品"), /制品已核验|制品已验证/);
});

for (const [outcome, label] of [
  ["failed", /failed|失败/i], ["pending", /pending|等待|进行中|待核验/i],
  ["error", /error|错误|异常|未完成|不可用/i], ["mismatch", /mismatch|不一致|不匹配/i],
]) {
  test(`a ${outcome} verification shows its outcome and is excluded from current passes`, async (t) => {
    const item = ["pending", "failed"].includes(outcome) ? publicTask(await ordinaryVerifiedEntry(t, outcome)) : verified(1, undefined, outcome);
    const html = render([item]);
    assert.ok(listed(html, item));
    assert.match(currentCiText(html), label);
    assert.ok(!listed(render([item], { deliveryStatus: "passed" }), item),
      `${outcome} appeared in the passed filter`);
  });
}

for (const check of ["pullRequest", "commit", "files", "ci"]) {
  test(`a passed label with an unknown ${check} check is insufficient`, () => {
    const item = verified(1);
    item.verification.checks[check] = "unknown";
    assert.ok(!listed(render([item], { deliveryStatus: "passed" }), item),
      `unconfirmed ${check} appeared in current CI passes`);
  });
}

test("a PR receipt without GitHub verification labels the missing CI evidence", () => {
  const item = delivered();
  const html = render([item]);
  assert.ok(listed(html, item));
  assert.match(currentCiText(html), unresolved);
  assert.ok(!listed(render([item], { deliveryStatus: "passed" }), item), "PR alone passed CI");
});

test("PR, verification, code-change proposal and recorded commit each qualify for delivery", () => {
  const prOnly = delivered(1);
  delete prOnly.proposal;
  delete prOnly.evidence;
  const verificationEntry = ordinary(2, "已有核验记录");
  verificationEntry.verificationPolicy = policy;
  verificationEntry.verification = verifiedEntry(2).verification;
  const verificationOnly = publicTask(verificationEntry);
  const proposed = publicTask(candidate(3, "等待执行的交付候选"));
  const committed = delivered(4, { title: "已记录交付提交" });
  delete committed.proposal;
  delete committed.evidence;
  committed.result.action = "committed";
  delete committed.result.changes.pr;
  const tasks = [prOnly, verificationOnly, proposed, committed];
  const html = render(tasks);
  for (const item of tasks) assert.ok(listed(html, item), `missing delivery record: ${item.title}`);
});

test("ordinary tasks and free-text diagnostic evidence are outside the delivery list", () => {
  const plain = publicTask(ordinary(5, "普通排队任务"));
  const diagnostic = publicTask(ordinary(6, "诊断日志里提到了 PR 和 QA passed"));
  diagnostic.evidence = readEvidence({
    afterState: "passed", testsRun: ["diagnose"], checksPass: ["diagnose"], checksFail: [],
  });
  const anchor = delivered();
  const html = render([plain, diagnostic, anchor]);
  assert.ok(listed(html, anchor));
  assert.ok(!listed(html, plain));
  assert.ok(!listed(html, diagnostic));
});

function failedFileResult(n, files) {
  const entry = ordinary(n, "报告实际文件但执行失败");
  const lease = { phase: "diagnose", claimedAt: at };
  entry.result = readResult({
    success: false, action: "failed", changes: { files },
    evidence: { testsRun: ["partial"], checksPass: ["partial"] },
  }, entry, lease, at);
  validateSuccessfulResult(entry.result, entry, lease);
  assert.equal(hasSideEffects(entry.result), files.length > 0);
  entry.status = { ...entry.status, status: "failed", message: "执行器已报告失败。" };
  entry.executionPhase = "done";
  if (hasSideEffects(entry.result))
    requireReconciliation(entry, "执行中断或失败，外部操作结果需要核对。", at);
  return entry;
}

function formalAction(n, completed = false) {
  const entry = ordinary(n, "跟踪已校验诊断结果");
  entry.routingRule = { processor: { action: "create-issue" } };
  entry.evidence = readEvidence({
    testsRun: ["diagnose"], checksPass: ["diagnose"],
  });
  entry.proposal = {
    id: uuid(n + 1000), kind: "action", summary: "登记待跟进问题", submittedAt: at,
  };
  entry.proposal.contentHash = entryCandidateHash(entry);
  validateProposal(entry);
  entry.executionPhase = "review";
  entry.reviewState = "pending";
  entry.status = { ...entry.status, status: "running", message: "等待审批" };
  if (completed) {
    const lease = { phase: "execute", claimedAt: at };
    entry.result = readResult({
      success: true, action: "issue-created", changes: { files: [], issue: 42 },
      evidence: entry.evidence,
    }, entry, lease, at);
    validateSuccessfulResult(entry.result, entry, lease);
    assert.ok(hasSideEffects(entry.result));
    entry.status = { ...entry.status, status: "completed", progress: 100 };
    entry.executionPhase = "done";
    entry.reviewState = "approved";
  }
  return entry;
}

function assertDeliveryWithoutVerification(item) {
  const html = render([item]);
  assert.ok(listed(html, item), "retain actual delivery: " + item.title);
  assert.match(currentCiText(html), /未核验/);
  const review = stageText(html, "独立 QA / Review");
  assert.match(review, /独立 QA\s+未核验/);
  assert.match(review, /独立 Review\s+未核验/);
  assert.match(stageText(html, "制品"), /^未核验/);
  assert.match(stageText(html, "发布"), /^未核验/);
  assert.ok(!listed(render([item], { deliveryStatus: "passed" }), item));
  return html;
}

test("actual files reported on failure qualify for delivery and require reconciliation", () => {
  const item = publicTask(failedFileResult(91, ["src/actual-change.js"]));
  assert.equal(item.reconciliation.status, "required");
  const html = assertDeliveryWithoutVerification(item);
  const development = stageText(html, "开发");
  assert.match(development, /failed|失败/);
  assert.match(development, /src\/actual-change\.js/);
  assert.match(development, /(?:人工|需要|待).*核对/);
  assert.match(stageText(html, "独立 QA / Review"), /执行结果自报检查.*partial/);
});

test("a validated action proposal without PR or result qualifies for delivery", () => {
  const item = publicTask(formalAction(92));
  assert.equal(item.proposal.kind, "action");
  assert.equal(item.result, undefined);
  const html = assertDeliveryWithoutVerification(item);
  assert.match(stageText(html, "开发"), /登记待跟进问题/);
  assert.match(stageText(html, "开发"), /尚无执行回执/);
});

test("a validated issue-created receipt displays its issue even without PR or commit", () => {
  const complete = publicTask(formalAction(93, true));
  const sparse = structuredClone(complete);
  delete sparse.proposal;
  delete sparse.evidence;
  for (const item of [complete, sparse]) {
    const html = assertDeliveryWithoutVerification(item);
    const development = stageText(html, "开发");
    assert.match(development, /issue-created|已创建(?:Issue|议题|工单)/i);
    assert.match(development, /(?:Issue|议题|工单|问题)[^#\d]{0,30}#?42\b/i);
  }
});

test("the receipt expansion preserves scope and excludes empty side effects", () => {
  const empty = publicTask(failedFileResult(94, []));
  const foreignFailure = failedFileResult(95, ["src/foreign.js"]);
  const foreignAction = formalAction(96, true);
  for (const entry of [foreignFailure, foreignAction])
    entry.projectScope = JSON.stringify(["other", "qa/console"]);
  const excluded = [empty, publicTask(foreignFailure), publicTask(foreignAction)];
  assert.match(recordText(render(excluded)), /当前项目暂无交付记录/);
  const anchor = verified(97);
  const html = render([anchor, ...excluded]);
  assert.ok(listed(html, anchor));
  for (const item of excluded) assert.ok(!listed(html, item));
});

function searchTasks() {
  return [
    verified(41, { title: "月末归档", repo: "qa/atlas", pr: 921, commit: head }),
    verified(82, { title: "队列重试", repo: "qa/relay", pr: 408, commit: "f2".repeat(20) }, "failed"),
  ];
}

for (const [field, query] of [
  ["title", "月末归档"], ["task ID", uuid(41)], ["repository", "qa/atlas"],
  ["PR", "921"], ["head SHA", head],
]) {
  test(`current snapshot search matches ${field} and excludes unrelated tasks`, () => {
    const tasks = searchTasks();
    const html = render(tasks, { deliveryQuery: query });
    assert.ok(listed(html, tasks[0]), `missing ${field} hit`);
    assert.ok(!listed(html, tasks[1]), `unrelated task survived ${field} search`);
  });
}

async function currentSearchRows(t) {
  // Ordinary candidate inputs vary before import, not after the receipt is generated.
  const passed = publicTask(await ordinaryVerifiedEntry(t, "passed", { buildNumber: 41, prNumber: 921 }));
  const failed = publicTask(await ordinaryVerifiedEntry(t, "failed", { buildNumber: 82, prNumber: 408 }));
  assert.notEqual(passed.title, failed.title);
  assert.notEqual(passed.task.id, failed.task.id);
  return [passed, failed];
}

test("current CI status and text select formally imported rows while historical sources remain searchable", async (t) => {
  const [passed, failed] = await currentSearchRows(t);
  const [history] = searchTasks();
  const rows = [history, passed, failed];
  const snapshot = { project: qaProject, generatedAt: at, tasks: rows };
  const ids = (query, status) => deliveryList(snapshot, { deliveryQuery: query, deliveryStatus: status })
    .rows.map(({ entry }) => entry.task.id);
  assert.deepEqual(ids("qa/", "passed"), [passed.task.id]);
  assert.deepEqual(ids("qa/", "failed"), [failed.task.id]);
  assert.deepEqual(ids(failed.title, "passed"), []);
  assert.deepEqual(ids("qa/atlas", "all"), [history.task.id]);
  assert.deepEqual(ids("qa/atlas", "passed"), []);
  const old = deliveryList(snapshot, { deliveryQuery: history.task.id }).rows[0];
  assert.equal(old.target.repo, "qa/atlas");
  assert.equal(old.entry.verification.target.repo, old.target.repo);
  assert.equal(old.target.prNumber, 921);
  assert.equal(old.target.headCommitSha, head);
  assert.deepEqual(old.entry.deliveryBinding.policyOrigin, absentFreeze);
  assert.equal(old.ci.state, "unknown");
  const html = render(rows, { deliveryStatus: "passed", deliveryQuery: "qa/" });
  assert.ok(listed(html, passed));
  assert.ok(!listed(html, failed) && !listed(html, history));
});

test("status and query intersect on the current snapshot", () => {
  const [passed, failed] = searchTasks();
  const stale = structuredClone(passed);
  stale.verification.target.headCommitSha = "03".repeat(20);
  const options = { deliveryStatus: "passed", deliveryQuery: "qa/" };
  const html = render([passed, failed], options);
  assert.ok(listed(html, passed));
  assert.ok(!listed(html, failed), "failed task survived the status filter");
  assert.ok(!listed(render([passed, failed], { ...options, deliveryQuery: failed.title }), passed),
    "passed task survived a nonmatching query");
  assert.ok(!listed(render([stale, failed], options), stale), "refresh retained an obsolete pass");
});

test("zero matches explains the filtered result and offers to clear the filters", () => {
  const tasks = searchTasks();
  const html = render(tasks, { deliveryQuery: "missing-archive", deliveryStatus: "failed" });
  for (const item of tasks) assert.ok(!listed(html, item), "nonmatching task link in empty result");
  assert.match(recordText(html), /无.*(?:匹配|命中)|没有.*(?:匹配|符合)|未找到|0\s*(?:条|个).*结果/);
  assert.match(html, /<(?:button|a)\b[^>]*>(?:(?!<\/(?:button|a)>)[\s\S])*?(?:清空|清除|重置)/);
  const cleared = render(tasks, { deliveryQuery: "", deliveryStatus: "all" });
  for (const item of tasks) assert.ok(listed(cleared, item), "clear must restore each eligible task");
});

function numericSearchTasks() {
  const pr = verified(101, { title: "归档", repo: "qa/atlas", pr: 921 });
  const hash = verified(102, {
    title: "队列重试", pr: 408, commit: "921" + "7".repeat(37),
  }, "failed");
  const title = verified(103, { title: "发布批号 921", pr: 409 });
  const digest = publicTask(candidate(104, "仅候选"));
  // Shape-only search fixture: 64 decimal digits are a legal hex query.
  // No verification receipt claims this synthetic digest.
  digest.proposal.contentHash = "6".repeat(64);
  return [pr, hash, title, digest];
}

test("numeric PR remains exact while full numeric hashes, task ID and ordinary text still search", () => {
  const tasks = numericSearchTasks();
  const [pr, hash, title, digest] = tasks;
  for (const [query, match] of [
    ["921", pr], ["#921", pr], [hash.result.changes.commit, hash],
    [digest.proposal.contentHash, digest], [title.task.id, title], ["qa/atlas", pr],
  ]) {
    const html = render(tasks, { deliveryQuery: query });
    for (const item of tasks) assert.equal(listed(html, item), item === match, query);
  }
});

test("explicit text: search finds numeric SHA and title while respecting status, with a discoverable hint", async (t) => {
  const [pr, source, title, digest] = numericSearchTasks();
  const hash = publicTask(await ordinaryVerifiedEntry(t, "failed", {
    buildNumber: 82, prNumber: source.result.changes.pr, head: source.result.changes.commit,
  }));
  assert.equal(hash.result.changes.commit, "921" + "7".repeat(37));
  assert.equal(hash.verification.target.headCommitSha, hash.result.changes.commit);
  assert.equal(hash.verification.target.prNumber, 408);
  const tasks = [pr, hash, title, digest];
  const html = render(tasks, { deliveryQuery: "text:921" });
  assert.ok(listed(html, hash), "explicit text must find the SHA containing 921");
  assert.ok(listed(html, title), "explicit text must find the title containing 921");
  assert.ok(!listed(html, digest), "unrelated digest must not match");
  const filtered = render(tasks, { deliveryQuery: "text:921", deliveryStatus: "failed" });
  assert.ok(listed(filtered, hash), "explicit text and status intersect");
  assert.ok(!listed(filtered, title));
  assert.match(render(tasks), /text:/i, "show the explicit text syntax before typing");
});

test("only the precisely bound canonical receipt passes; differently cased head stays stale", () => {
  const item = verified(105);
  assert.equal(currentCiText(render([item])), "CI 通过");
  item.verification.target.headCommitSha = item.verification.target.headCommitSha.toUpperCase();
  assert.notEqual(item.verification.target.headCommitSha, item.result.changes.commit);
  assert.match(currentCiText(render([item])), /过期|不匹配|未核验/);
  assert.ok(!listed(render([item], { deliveryStatus: "passed" }), item));
});

async function mountedDelivery(t, [first, second] = searchTasks()) {
  const original = snapshot({
    project: { id: "qa", repo: "qa/console", defaultBranch: "main" },
    generatedAt: at, tasks: [first, second],
  });
  let current = structuredClone(original), html = "", details = [];
  let loginRender, loginReadStarted = false;
  const requests = [];
  const events = () => {
    const listeners = new Map();
    return {
      addEventListener(name, fn) { listeners.set(name, fn); },
      removeEventListener(name) { listeners.delete(name); },
      fire(name, target, fields = {}) { return listeners.get(name)?.({ target, preventDefault() {}, ...fields }); },
    };
  };
  const doc = { activeElement: null, documentElement: { dataset: {} }, getElementById: () => null };
  const root = {
    ...events(),
    ownerDocument: doc,
    contains: (element) => details.includes(element),
    querySelector: (selector) => selector === "details[data-delivery-id][open]" ? details.find((d) => d.open) ?? null : null,
    querySelectorAll(selector) {
      return selector.includes("data-delivery-id")
        ? details.filter((detail) => !selector.includes("[open]") || detail.open)
        : [];
    },
    get innerHTML() { return html; },
    set innerHTML(value) {
      html = value;
      details = [...value.matchAll(/<details\b[^>]*data-delivery-id="([^"]+)"([^>]*)>/g)]
        .map(([, id, tail]) => ({
          dataset: { deliveryId: id }, open: /\bopen\b/.test(tail), tagName: "DETAILS",
          querySelector(selector) {
            if (selector !== "summary") return null;
            const trigger = (this.trigger ??= { attributes: new Map(), deliveryId: id,
              focus() { doc.activeElement = trigger; }, setAttribute(name, value) { this.attributes.set(name, value); } });
            return trigger;
          },
          getAttribute(name) { return name === "data-delivery-id" ? id : null; },
          matches(selector) { return selector.includes("data-delivery-id"); },
          closest(selector) { return this.matches(selector) ? this : null; },
        }));
      if (loginReadStarted && (details.length || html.includes('id="v20-login-form"')))
        loginRender?.resolve();
    },
  };
  const dialog = { ...events(), open: false, innerHTML: "", showModal() { this.open = true; }, close() { this.open = false; } };
  const host = { ...events(), location: { hash: "#delivery" }, localStorage: memoryStorage(), matchMedia: () => ({ matches: false }) };
  const api = createV20Client({
    fetch: async (path, init) => {
      requests.push([init.method, path]);
      if (path === "/api/healing/workbench/delivery" && init.method === "GET") {
        loginReadStarted = !!loginRender;
        const { project, auth, csrfToken, revision, generatedAt, tasks } = current;
        return json({ view: "delivery", mode: "live", storage: { status: "read-only" },
          project, auth, csrfToken, revision, generatedAt,
          tasks: tasks.map((item) => ({ ...item, deliveryEvidence: {
            mode: "fixture", artifacts: [], environments: [], reasons: ["archive-missing"],
          } })),
        });
      }
      if (path === "/api/healing/snapshot" && init.method === "GET") return json(current);
      if (path === "/api/healing/session" && init.method === "POST")
        return json({ message: "合成会话", snapshot: current });
      if (path === "/api/healing/session" && init.method === "DELETE")
        return json({ message: "合成退出" });
      assert.fail("unexpected network operation " + init.method + " " + path);
    },
  });
  // Simulate only the browser's form/DOM boundary, not the production filters,
  // session, client or composition root.
  const read = api.read;
  api.read = async (options) => {
    try { return await read(options); }
    catch (error) {
      t.diagnostic(`GET ${requests.at(-1)?.[1]} rejected by client: ${error.code ?? error.name}`);
      throw error;
    }
  };
  const NativeFormData = globalThis.FormData;
  globalThis.FormData = class extends NativeFormData {
    constructor(form) { super(); for (const [key, value] of Object.entries(form?.fields ?? {})) this.append(key, value); }
  };
  t.after(() => { globalThis.FormData = NativeFormData; });
  const app = mountConsole({ root, host, detailDialog: dialog, api, storage: memoryStorage() });
  t.after(() => app.dispose());
  await app.ready;
  const find = (item) => details.find((row) => row.dataset.deliveryId === item.task.id);
  const action = (name) => root.fire("click", { closest: (selector) => selector === "[data-action]" ? { dataset: { action: name } } : null });
  return {
    first, second, original, requests,
    closeByButton(item) {
      const target = { dataset: { action: "close-delivery-record" },
        closest(selector) { return selector === "[data-action]" ? target : selector === "details[data-delivery-id]" ? find(item) : null; } };
      return root.fire("click", target);
    },
    escape() { return root.fire("keydown", doc.activeElement, { key: "Escape" }); },
    focusedId: () => doc.activeElement?.deliveryId,
    route: () => host.location.hash,
    visible: (item) => !!find(item),
    open: (item) => find(item)?.open === true,
    toggle(item, open) {
      const row = find(item);
      assert.ok(row, "toggle requires a visible disclosure");
      row.open = open;
      root.fire("toggle", row);
    },
    submit: (deliveryQuery = "", deliveryStatus = "all") =>
      root.fire("submit", { dataset: { local: "delivery" }, fields: { deliveryQuery, deliveryStatus } }),
    action,
    async update(mutator) { mutator(current); current.revision++; await action("refresh"); },
    async login() {
      loginReadStarted = false;
      loginRender = deferred();
      const timeout = setTimeout(() => loginRender.reject(new Error("post-login delivery render timed out")), 2000);
      try {
        await Promise.all([loginRender.promise, root.fire("submit", {
          id: "v20-login-form", elements: { namedItem: () => ({ value: "test-only" }) }, reset() {},
        })]);
      } finally {
        clearTimeout(timeout);
        loginRender = undefined;
      }
    },
    signedOut: () => html.includes('id="v20-login-form"'),
  };
}

test("A closing a selected delivery with its button or Escape returns focus without reopening the row", async (t) => {
  const h = await mountedDelivery(t, await currentSearchRows(t));
  await h.submit("#921", "passed");
  const count = h.requests.length;
  for (const close of [() => h.closeByButton(h.first), () => h.escape()]) {
    assert.ok(h.visible(h.first) && !h.visible(h.second));
    h.toggle(h.first, true);
    await close();
    assert.equal(h.open(h.first), false);
    assert.equal(h.focusedId(), h.first.task.id, "close requests focus on the original row control");
    assert.equal(h.route(), "#delivery");
    await h.submit("#408", "failed");
    await h.submit("#921", "passed");
    assert.equal(h.open(h.first), false, "explicitly closed selection stays closed after reappearing");
  }
  assert.equal(h.requests.length, count, "only local UI operations were needed");
});

test("A clearing only filters restores the hidden selection from the same unchanged delivery snapshot", async (t) => {
  const h = await mountedDelivery(t, await currentSearchRows(t));
  h.toggle(h.first, true);
  await h.submit("#408", "failed");
  assert.ok(!h.visible(h.first) && h.visible(h.second));
  const count = h.requests.length;
  await h.action("clear-delivery");
  assert.ok(h.visible(h.first) && h.visible(h.second), "clearing restores the unfiltered current rows");
  assert.equal(h.open(h.second), false);
  assert.equal(h.requests.length, count);
  assert.equal(h.open(h.first), true, "clearing filters is not explicitly closing the selected record");
});

test("a disclosure temporarily hidden by query or CI filter remains expanded when shown again", async (t) => {
  const h = await mountedDelivery(t, await currentSearchRows(t));
  h.toggle(h.first, true);
  for (const hide of [[h.second.title, "all"], ["", "failed"]]) {
    await h.submit(...hide);
    assert.ok(h.visible(h.second), "the matching row remains visible under both filters");
    assert.ok(!h.visible(h.first));
    await h.submit();
    assert.ok(h.visible(h.first) && h.open(h.first), "hidden disclosure must reopen on removing the filter");
  }
});

test("disclosure memory respects manually closing visible rows, clear, removed and ineligible records", async (t) => {
  const h = await mountedDelivery(t);
  h.toggle(h.first, true);
  h.toggle(h.first, false);
  await h.submit(h.second.title);
  await h.submit();
  assert.ok(h.visible(h.first) && !h.open(h.first), "manual close must not resurrect");

  h.toggle(h.first, true);
  await h.submit(h.second.title);
  await h.action("clear-delivery");
  assert.ok(h.visible(h.first) && h.open(h.first), "clearing only filters restores the same still-eligible selection");

  const ineligible = structuredClone(h.first);
  for (const key of ["proposal", "result", "verification", "evidence"]) delete ineligible[key];
  ineligible.diff = [];
  for (const replacement of [[h.second], [ineligible, h.second]]) {
    h.toggle(h.first, true);
    await h.submit(h.second.title);
    await h.update((value) => { value.tasks = replacement; });
    await h.update((value) => { value.tasks = [h.first, h.second]; });
    await h.submit();
    assert.ok(h.visible(h.first) && !h.open(h.first), "removed/ineligible ID must not regain an old expansion");
  }
});

test("delivery disclosure memory never crosses actor, project, logout or fresh login boundaries", async (t) => {
  const h = await mountedDelivery(t);
  h.toggle(h.first, true);
  await h.submit(h.second.title);
  await h.update((value) => { value.auth.actor = "Second synthetic operator"; });
  assert.ok(h.signedOut() && !h.visible(h.first) && !h.visible(h.second), "actor change withdraws both rows until login");
  await h.login();
  assert.ok(h.visible(h.first) && !h.open(h.first), "actor switch clears prior state");

  h.toggle(h.first, true);
  await h.submit(h.second.title);
  await h.update((value) => {
    value.project.id = "other";
    value.tasks = value.tasks.map((item) => ({
      ...item,
      deliveryBinding: { ...item.deliveryBinding, projectScope: JSON.stringify(["other", "qa/console"]) },
    }));
  });
  assert.ok(h.signedOut() && !h.visible(h.first));
  await h.login();
  assert.ok(h.visible(h.first) && !h.open(h.first), "same ID in new project has no previous expansion");

  h.toggle(h.first, true);
  await h.submit(h.second.title);
  await h.action("logout");
  assert.ok(h.signedOut() && !h.visible(h.first));
  await h.login();
  assert.ok(h.visible(h.first) && !h.open(h.first), "fresh login has no hidden expansion from logout");
  assert.ok(h.requests.every(([method, path]) => method === "GET" || path === "/api/healing/session"));
});
