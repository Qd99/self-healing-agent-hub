import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve } from "node:path";

const REPOSITORY = "Qd99/self-healing-agent-hub";
const PLAN_ID = "HUB-FLOW-20261212";
const PLAN_VERSION = "v1.1";
const PLAN_SHA256 = "fa94a49d6a975c71842f9297f6222e5c13e0ba5810284ddb2683ce82b78bb593";
const BASELINE_SHA = "2727b074706229f93511cd683bd12c4acdd1351a";
const BASELINE_TREE = "5dfdbb2d2ab2463e05bcb104a14770bf31457c9c";
const COLLECTOR_ID = "github-readonly-mcp/Qd99/self-healing-agent-hub";
const PROTECTED_DIGEST = "59bfc65e4c5ed0b9696c1b1b092922ac4b3d108dd54b02bde4f4c1730080b8f8";
const STATUSES = new Set(["implemented", "partial", "planned", "unverified"]);
const DECISIONS = new Set(["reuse", "supplement", "defer", "blocked", "verify"]);
const ISSUE_IDS = [
  ...Array.from({ length: 19 }, (_, index) => index + 3),
  24,
  25,
];
const PR_IDS = [2, 23, 22, 28];
const BLOCKERS = Array.from({ length: 8 }, (_, index) => `B-${String(index + 1).padStart(2, "0")}`);
const SHA40 = /^[a-f0-9]{40}$/;
const SHA64 = /^[a-f0-9]{64}$/;

const fail = (message) => {
  throw new Error(message);
};

const object = (value, label) => {
  if (!value || typeof value !== "object" || Array.isArray(value))
    fail(`${label} must be an object`);
  return value;
};

const text = (value, label) => {
  if (typeof value !== "string" || !value.trim()) fail(`${label} must be non-empty text`);
  return value;
};

const digest = (value, label, pattern) => {
  if (typeof value !== "string" || !pattern.test(value)) fail(`${label} must be a hexadecimal digest`);
  return value;
};

const list = (value, label) => {
  if (!Array.isArray(value) || !value.length || value.some((item) => typeof item !== "string" || !item.trim()))
    fail(`${label} must be a non-empty string list`);
  return [...value];
};

const canonicalize = (value) => {
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
};

const protectedDigest = (facts) =>
  createHash("sha256")
    .update(canonicalize({ collectorId: COLLECTOR_ID, facts }))
    .digest("hex");

function validateIssue(issue, expectedNumber) {
  object(issue, `issue #${expectedNumber}`);
  if (issue.number !== expectedNumber) fail(`issues must be ordered and contain #${expectedNumber}`);
  text(issue.title, `issue #${expectedNumber}.title`);
  if (
    issue.url !== `https://github.com/${REPOSITORY}/issues/${expectedNumber}`
  )
    fail(`issue #${expectedNumber}.url is not canonical`);
  for (const key of ["status", "enabled", "acceptance"])
    if (!STATUSES.has(issue[key])) fail(`issue #${expectedNumber}.${key} has an invalid status`);
  if (!DECISIONS.has(issue.decision)) fail(`issue #${expectedNumber}.decision is invalid`);
  text(issue.gap, `issue #${expectedNumber}.gap`);
  text(issue.owner, `issue #${expectedNumber}.owner`);
  list(issue.sourceRefs, `issue #${expectedNumber}.sourceRefs`);
  list(issue.evidenceRefs, `issue #${expectedNumber}.evidenceRefs`);
  return {
    number: expectedNumber,
    title: issue.title,
    url: issue.url,
    status: issue.status,
    enabled: issue.enabled,
    acceptance: issue.acceptance,
    gap: issue.gap,
    decision: issue.decision,
    owner: issue.owner,
    sourceRefs: [...issue.sourceRefs],
    evidenceRefs: [...issue.evidenceRefs],
  };
}

function validatePullRequest(pr, expectedNumber) {
  object(pr, `PR #${expectedNumber}`);
  if (pr.number !== expectedNumber) fail(`pullRequests must be ordered and contain #${expectedNumber}`);
  if (pr.url !== `https://github.com/${REPOSITORY}/pull/${expectedNumber}`)
    fail(`PR #${expectedNumber}.url is not canonical`);
  if (!["open", "closed"].includes(pr.state)) fail(`PR #${expectedNumber}.state is invalid`);
  if (pr.merged !== (expectedNumber === 2 || expectedNumber === 23))
    fail(`PR #${expectedNumber}.merged does not match the required fact`);
  if (expectedNumber === 2 || expectedNumber === 23) {
    if (pr.state !== "closed") fail(`PR #${expectedNumber} must be closed`);
  } else {
    if (pr.state !== "open" || pr.draft !== true) fail(`PR #${expectedNumber} must remain an open draft`);
  }
  if (expectedNumber === 28 && pr.mergeableState !== "dirty")
    fail("PR #28 must retain its dirty mergeability fact");
  return { ...pr };
}

function normalize(input) {
  object(input, "snapshot");
  const integrity = object(input.integrity, "integrity");
  if (
    Object.keys(integrity).sort().join(",") !== "collectorId,factsDigest" ||
    integrity.collectorId !== COLLECTOR_ID ||
    integrity.factsDigest !== PROTECTED_DIGEST
  )
    fail("snapshot integrity metadata is not trusted");
  const { integrity: ignoredIntegrity, ...facts } = input;
  void ignoredIntegrity;
  if (protectedDigest(facts) !== PROTECTED_DIGEST)
    fail("snapshot integrity digest mismatch");
  if (input.schemaVersion !== 1) fail("schemaVersion must be 1");
  const plan = object(input.plan, "plan");
  if (plan.id !== PLAN_ID || plan.version !== PLAN_VERSION) fail("plan identity does not match SL-01");
  digest(plan.sha256, "plan.sha256", SHA64);
  if (plan.sha256 !== PLAN_SHA256) fail("plan.sha256 does not match frozen v1.1");
  if (input.repository !== REPOSITORY) fail("repository does not match the Hub");
  digest(input.baseline, "baseline", SHA40);
  digest(input.tree, "tree", SHA40);
  if (input.baseline !== BASELINE_SHA) fail("baseline does not match frozen main");
  if (input.tree !== BASELINE_TREE) fail("tree does not match frozen main");
  text(input.queriedAt, "queriedAt");
  if (!Number.isFinite(Date.parse(input.queriedAt))) fail("queriedAt must be an ISO timestamp");

  if (!Array.isArray(input.issues) || input.issues.length !== ISSUE_IDS.length)
    fail(`issues must contain exactly ${ISSUE_IDS.length} entries`);
  const issues = ISSUE_IDS.map((number, index) => validateIssue(input.issues[index], number));

  if (!Array.isArray(input.pullRequests) || input.pullRequests.length !== PR_IDS.length)
    fail("pullRequests must contain #2, #23, #22 and #28 exactly once");
  const pullRequests = PR_IDS.map((number, index) => validatePullRequest(input.pullRequests[index], number));

  const checks = object(input.checks, "checks");
  const ci = object(checks.ci, "checks.ci");
  if (!STATUSES.has(ci.status)) fail("checks.ci.status is invalid");
  list(ci.evidence, "checks.ci.evidence");
  text(ci.gap, "checks.ci.gap");
  const testCounts = object(checks.testCounts, "checks.testCounts");
  if (testCounts.status !== "blocked") fail("testCounts must remain blocked until B-02 is explained");
  if (
    !Array.isArray(testCounts.values) ||
    testCounts.values.length !== 3 ||
    testCounts.values.some((value) => !Number.isSafeInteger(value) || value <= 0)
  )
    fail("testCounts must contain the 812/818/710 evidence set");
  list(testCounts.evidence, "checks.testCounts.evidence");
  text(testCounts.gap, "checks.testCounts.gap");
  if (JSON.stringify([...input.blockers]) !== JSON.stringify(BLOCKERS))
    fail("all B-01 through B-08 blockers must be retained in order");

  return {
    schemaVersion: 1,
    plan: { id: plan.id, version: plan.version, sha256: plan.sha256 },
    repository: input.repository,
    baseline: input.baseline,
    tree: input.tree,
    queriedAt: input.queriedAt,
    issues,
    pullRequests,
    checks: {
      ci: { status: ci.status, evidence: [...ci.evidence], gap: ci.gap },
      testCounts: { status: "blocked", values: [...testCounts.values], evidence: [...testCounts.evidence], gap: testCounts.gap },
    },
    blockers: [...BLOCKERS],
    integrity: {
      collectorId: integrity.collectorId,
      factsDigest: integrity.factsDigest,
    },
  };
}

function markdown(snapshot) {
  const counts = Object.fromEntries(
    [...STATUSES].map((status) => [status, snapshot.issues.filter((issue) => issue.status === status).length]),
  );
  const rows = snapshot.issues
    .map(
      (issue) =>
        `| #${issue.number} | ${issue.title.replaceAll("|", "\\|")} | ${issue.status} | ${issue.enabled} | ${issue.acceptance} | ${issue.decision} | ${issue.owner} | ${issue.gap.replaceAll("|", "\\|")} |`,
    )
    .join("\n");
  const references = snapshot.issues
    .map((issue) => `- #${issue.number}: ${issue.sourceRefs.join("；")}；证据：${issue.evidenceRefs.join("；")}`)
    .join("\n");
  const prs = snapshot.pullRequests
    .map((pr) => `| #${pr.number} | ${pr.state} | ${pr.merged ? "merged" : pr.draft ? "open draft" : "open"} | ${pr.mergeableState ?? "—"} | ${pr.baseRef ?? "—"} @ ${pr.baseSha ?? "—"} | ${pr.headSha ?? "—"} | ${pr.url} |`)
    .join("\n");
  return `# SL-01 现役能力、21条需求与验收基线只读对账

状态：**${snapshot.issues.length}/${ISSUE_IDS.length} 条需求已逐项登记**；本报告只读，不构成实现验收、授权或外部写入。

## 固定输入

- 仓库：\`${snapshot.repository}\`
- 方案：\`${snapshot.plan.id} ${snapshot.plan.version}\`
- 方案 SHA256：\`${snapshot.plan.sha256}\`
- 代码基线：\`${snapshot.baseline}\`
- 基线 tree：\`${snapshot.tree}\`
- 查询时间：\`${snapshot.queriedAt}\`
- 采集身份：\`${snapshot.integrity.collectorId}\`
- 保护事实摘要：\`${snapshot.integrity.factsDigest}\`
- 状态计数：implemented=${counts.implemented}，partial=${counts.partial}，planned=${counts.planned}，unverified=${counts.unverified}

## 21 条需求矩阵

| Issue | 标题 | 实现 | 启用 | 验收 | 决定 | Owner | 当前差距 |
|---|---|---|---|---|---|---|---|
${rows}

状态含义：implemented=有当前源码落点且证据足够；partial=部分能力存在；planned=当前基线无足够实现落点；unverified=资料或运行事实尚未核验。任何 unverified 不计成功。事实摘要和采集身份由脚本固定校验，普通输入不能同时修改事实与期望摘要。

## PR 与基线事实

| PR | 状态 | 合并/草稿 | mergeable | base | head | 链接 |
|---|---|---|---|---|---|---|
${prs}

- #2、#23 的合并事实不等于当前 main 的生产验收。
- #22 仅为设计 Draft；#28 为旧 base 且 dirty，不作为本次依赖。

## CI、测试数字与阻塞

- CI 状态：**${snapshot.checks.ci.status}**；证据：${snapshot.checks.ci.evidence.join("；")}。${snapshot.checks.ci.gap}
- 历史测试数字：\`${snapshot.checks.testCounts.values.join(" / ")}\`；状态：**blocked**。${snapshot.checks.testCounts.gap}
- 外部 Jenkins 是否存在不能由根目录无 \\.github 推导；本快照只记录可核验事实与 unknown。

保留阻塞：${snapshot.blockers.map((blocker) => `\`${blocker}\``).join("、")}。

## 来源与复核

${references}

重新运行 node scripts/sl01-reconcile.mjs --input <snapshot.json> --output-dir <output-dir> 应生成相同 JSON 与 Markdown 字节；脚本不会访问网络、写 GitHub、修改项目运行时或启用任何策略。
`;
}

function args(argv) {
  const value = (name) => {
    const index = argv.indexOf(name);
    return index < 0 ? undefined : argv[index + 1];
  };
  const input = value("--input");
  const outputDir = value("--output-dir");
  if (!input || !outputDir || argv.some((arg, index) => arg.startsWith("--") && !["--input", "--output-dir"].includes(arg) && argv[index - 1] !== "--input" && argv[index - 1] !== "--output-dir"))
    fail("Use --input <snapshot.json> --output-dir <directory>");
  return { input: resolve(input), outputDir: resolve(outputDir) };
}

async function main() {
  const { input, outputDir } = args(process.argv.slice(2));
  const snapshot = normalize(JSON.parse(await readFile(input, "utf8")));
  await mkdir(outputDir, { recursive: true });
  await writeFile(`${outputDir}/sl-01-baseline.json`, `${JSON.stringify(snapshot, null, 2)}\n`);
  await writeFile(`${outputDir}/sl-01-baseline.md`, markdown(snapshot));
  console.log(`SL-01 reconciliation: ${snapshot.issues.length}/${ISSUE_IDS.length}; output=${outputDir}`);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname);
if (isMain) {
  try {
    await main();
  } catch (error) {
    console.error(`SL-01 reconciliation rejected: ${error.message}`);
    process.exitCode = 1;
  }
}

export { canonicalize, markdown, normalize, protectedDigest };
