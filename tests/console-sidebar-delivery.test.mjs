import test from "node:test";
import assert from "node:assert/strict";
import { NAV_GROUPS } from "../apps/console/public/navigation.js";
import { pages, renderShell } from "../apps/console/public/views.js";
import { snapshot } from "../apps/console/test/helpers/snapshot.mjs";

const prototypeGroups = [
  ["工作区", ["overview", "tasks", "requirements"]],
  ["研发", ["trace", "tests", "delivery", "jenkins"]],
  ["运维", ["metrics", "healing", "engines", "activity"]],
  ["其他", ["knowledge", "radar"]],
];
const managementRoutes = [
  ["approvals", "审批中心"],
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

test("sidebar groups match the prototype's thirteen routes in order", () => {
  assert.deepEqual(NAV_GROUPS, prototypeGroups);
});

test("the rendered sidebar contains the prototype routes and the settings footer", () => {
  const html = renderHash("#settings");
  const sidebar = html.match(
    /<aside id="primary-navigation"[\s\S]*?<\/aside>/,
  )?.[0];
  assert.ok(sidebar, "primary navigation should be rendered");
  assert.doesNotMatch(sidebar, /审批中心|监控面板|执行引擎|路由规则|安全策略/);
  assert.deepEqual(
    [...sidebar.matchAll(/data-nav="([^"]+)"/g)].map((match) => match[1]),
    [...prototypeGroups.flatMap(([, routes]) => routes), "settings"],
  );
  assert.match(sidebar, /aria-label="执行器"/);
});

test("delivery shows an explicit empty state and a deployment evidence notice", () => {
  const html = renderHash("#delivery");
  assert.match(html, /<h1>交付<\/h1>/);
  assert.match(html, /PR 与 CI 核验记录/);
  assert.match(html, /暂无 PR 与 CI 核验记录/);
  assert.match(
    html,
    /未接可信部署回执、实际版本或制品；PR\/CI 通过不代表部署完成/,
  );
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
  const rows = html.match(/<tbody>[\s\S]*?<\/tbody>/)?.[0] ?? "";
  assert.match(html, /<th scope="col">任务<\/th>/);
  assert.match(html, /<th scope="col">PR 编号<\/th>/);
  assert.match(html, /<th scope="col">提交<\/th>/);
  assert.match(html, /<th scope="col">CI 核验状态<\/th>/);
  assert.match(
    rows,
    /修复 &lt;组件&gt;[\s\S]*#42[\s\S]*0123456789abcdef0123456789abcdef01234567[\s\S]*passed/,
  );
  assert.match(rows, /待核验任务[\s\S]*#43[\s\S]*未核验/);
  assert.doesNotMatch(rows, /无交付记录的任务|修复 <组件>/);
});

test("settings links to each retained management page", () => {
  const html = renderHash("#settings");
  assert.match(html, /更多管理入口/);
  assert.match(html, /从侧边栏移至设置，原有链接仍可用/);
  for (const [route, title] of managementRoutes) {
    const link = html.match(
      new RegExp(`<a\\b[^>]*href="#${route}"[^>]*>[\\s\\S]*?</a>`),
    )?.[0];
    assert.ok(
      link?.includes(title),
      `settings link to #${route} should show ${title}`,
    );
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
