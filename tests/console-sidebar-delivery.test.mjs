import test from "node:test";
import assert from "node:assert/strict";
import { NAV_GROUPS } from "../apps/console/public/navigation.js";
import { pages, renderShell } from "../apps/console/public/views.js";
import { normalizeVerificationPolicy, inspectDeliveryBinding, verificationTarget } from "../apps/healing-hub/src/github-verification.mjs";
import { snapshot } from "../apps/console/test/helpers/snapshot.mjs";

const prototypeGroups = [
  ["工作区", ["overview", "tasks", "requirements", "approvals"]],
  ["协作", ["rooms", "agents", "dm"]],
  ["研发", ["trace", "tests", "ai-evaluations", "delivery", "jenkins"]],
  ["运维", ["metrics", "ai-metrics", "healing", "autoloop", "engines", "activity"]],
  ["其他", ["knowledge", "radar"]],
];
const managementRoutes = [
  ["approvals", "审批"],
  ["monitoring", "监控面板"],
  ["rules", "路由规则"],
  ["safety", "安全策略"],
];

function renderHash(hash, tasks = []) {
  const view = hash.slice(1);
  assert.ok(Object.hasOwn(pages, view), `${hash} must be a registered page`);
  return renderShell({
    view,
    mode: "live",
    theme: "light",
    snapshot: snapshot({ tasks, rules: [], safety: {} }),
  });
}

test("sidebar groups expose the prototype modules and Autoloop in order", () => {
  assert.deepEqual(NAV_GROUPS, prototypeGroups);
  assert.deepEqual(prototypeGroups.flatMap(([, ids]) => ids.map((id) => pages[id].title)), [
    "概览", "任务", "需求", "审批", "群聊", "Agents", "私聊", "链路追踪", "测试", "AI评测集",
    "交付", "Jenkins", "指标", "AI指标", "自愈", "Autoloop", "引擎", "活动", "知识库", "技术雷达",
  ]);
});

test("the rendered sidebar contains the prototype routes and the settings footer", () => {
  const html = renderHash("#settings");
  const sidebar = html.match(/<aside id="primary-navigation"[\s\S]*?<\/aside>/)?.[0];
  assert.ok(sidebar, "primary navigation should be rendered");
  assert.doesNotMatch(sidebar, /审批中心|监控面板|执行引擎|路由规则|安全策略/);
  assert.deepEqual(
    [...sidebar.matchAll(/data-nav="([^"]+)"/g)].map((match) => match[1]),
    [...prototypeGroups.flatMap(([, routes]) => routes), "settings"],
  );
  assert.match(sidebar, /aria-label="引擎"/);
});

test("delivery shows an explicit empty state and a deployment evidence notice", () => {
  const html = renderHash("#delivery");
  assert.match(html, /<h1>交付<\/h1>/);
  assert.match(html, /PR 与 CI 核验记录/);
  assert.match(html, /暂无 PR 与 CI 核验记录/);
  assert.match(html, /未接可信部署回执、实际版本或制品；PR\/CI 通过不代表部署完成/);
});

test("delivery shows PR and CI records from snapshot tasks", () => {
  const commit = "0123456789abcdef0123456789abcdef01234567";
  const html = renderHash("#delivery", [
    {
      title: "修复 <组件>",
      task: { id: "verified" },
      result: { changes: { pr: 42, commit } },
      verification: { status: "passed" },
    },
    {
      title: "待核验任务",
      task: { id: "published" },
      result: { changes: { pr: 43 } },
    },
    { title: "无交付记录的任务", task: { id: "unpublished" } },
  ]);
  // Original rows above are external/self-reported only and lack a project binding.
  const oldRows = html.match(/<tbody>[\s\S]*?<\/tbody>/)?.[0] ?? "";
  assert.doesNotMatch(oldRows, /passed|修复 &lt;组件&gt;|待核验任务|#42|#43/);
  const proj = snapshot().project, repo = proj.repo;
  const scope = JSON.stringify([proj.id, repo]);
  const policy = normalizeVerificationPolicy({ requiredStatusContexts:["synthetic/check"], trustedStatusCreators:["fixture-bot"] });
  const task = { id:"verified",payload:{repo},metadata:{createdAt:"2026-11-25T00:00:00.000Z"} };
  const proposal = {id:"candidate-one",kind:"code-change",version:2,contentHash:"c".repeat(64),
    candidate:{version:2,baseCommitSha:"a".repeat(40),treeSha:"b".repeat(40)}};
  const result = {changes:{pr:42,commit}};
  const binding = inspectDeliveryBinding({projectScope:scope,verificationPolicy:policy}).binding;
  const target = verificationTarget({task,proposal,result,policy});
  const bound = renderHash("#delivery", [
    {title:"修复 <组件>",task,proposal,result,deliveryBinding:binding,verification:{
      schemaVersion:1,provider:"github",status:"passed",checkedAt:"2026-11-25T01:00:00.000Z",target,
      checks:{pullRequest:"pass",commit:"pass",files:"pass",ci:"pass"}}},
    {title:"待核验任务",task:{id:"published",payload:{repo}},deliveryBinding:binding,result:{changes:{pr:43}}},
    {title:"无交付记录的任务",task:{id:"unpublished",payload:{repo}},deliveryBinding:binding},
  ]);
  const rows = bound.match(/<tbody>[\s\S]*?<\/tbody>/)?.[0] ?? "";
  assert.match(bound, /<th scope="col">任务<\/th>/);
  assert.match(bound, /<th scope="col">PR 编号<\/th>/);
  assert.match(bound, /<th scope="col">提交<\/th>/);
  assert.match(bound, /<th scope="col">CI 核验状态<\/th>/);
  assert.match(rows, /修复 &lt;组件&gt;[\s\S]*#42[\s\S]*0123456789abcdef0123456789abcdef01234567[\s\S]*CI\s*(?:已)?通过/);
  assert.match(rows, /待核验任务[\s\S]*#43[\s\S]*未核验/);
  assert.doesNotMatch(rows, /无交付记录的任务|修复 <组件>/);
});

test("settings links to each retained management page", () => {
  const html = renderHash("#settings");
  assert.match(html, /更多管理入口/);
  assert.match(html, /原有链接仍可用/);
  const settingsLinks = html.match(/<nav class="token-list" aria-labelledby="management-links-title">([\s\S]*?)<\/nav>/)[1];
  for (const [route, title] of managementRoutes) {
    const link = settingsLinks.match(new RegExp(`<a\\b[^>]*href="#${route}"[^>]*>[\\s\\S]*?</a>`))?.[0];
    assert.ok(link?.includes(title), `settings link to #${route} should show ${title}`);
  }
});

test("old management hashes still render their pages directly", () => {
  for (const [route, title] of managementRoutes) {
    assert.ok(renderHash(`#${route}`).includes(`<h1>${title}</h1>`));
  }
});

test("healing shows tasks that require attention from the snapshot", () => {
  const html = renderHash("#healing", [
    {
      title: "需要处理的失败任务",
      task: { id: "failed" },
      status: { status: "failed" },
    },
  ]);
  assert.match(html, /<h1>自愈<\/h1>/);
  assert.match(html, /需要处理的失败任务/);
});
