import test from "node:test";
import assert from "node:assert/strict";
import {
  museTaskList,
  renderMuseTasks,
  shortTaskId,
} from "../public/v20/domains/tasks/index.js";
import { parseMuseRoute, museHref } from "../public/v20/app/muse-routes.js";
import { snapshot } from "./helpers/snapshot.mjs";

const uuid = (n) =>
  `02e9411b-cc85-4b90-80c2-19e00c5bf5${String(n).padStart(2, "0")}`;

function task(n, extra = {}) {
  const id = extra.id || uuid(n);
  return {
    task: {
      id,
      type: extra.type || "ci-failure",
      priority: "medium",
      payload: {
        repo: "test/repository",
        branch: "main",
        context: extra.jobName
          ? {
              retryCount: 0,
              source: {
                kind: "jenkins",
                jobName: extra.jobName,
              },
            }
          : { retryCount: 0 },
      },
      metadata: {
        createdAt: extra.createdAt || "2027-01-02T01:00:00.000Z",
        triggeredBy: extra.triggeredBy || (extra.jobName ? "jenkins" : "manual"),
        source: extra.jobName ? "jenkins" : "local-admin",
      },
    },
    title: extra.title || `Jenkins ${extra.jobName || "manual"} #${n} 失败`,
    revision: 1,
    engineId: "fast",
    status: {
      status: extra.status || "pending",
      progress: 0,
      message: "queued",
      startedAt: extra.startedAt,
      completedAt: extra.completedAt,
    },
    execution: { phase: extra.status === "cancelled" ? "done" : "diagnose", cancelRequested: false },
  };
}

const longTitle = "Jenkins smallphone-defect-pipeline #1375 失败";

test("waterfall rows keep title, short id and source apart instead of concatenating a 36-char UUID", () => {
  const tasks = [
    task(1, {
      title: longTitle,
      jobName: "smallphone-defect-pipeline",
      startedAt: "2027-01-02T01:00:00.000Z",
      completedAt: "2027-01-02T02:00:00.000Z",
      status: "failed",
    }),
    task(2, {
      title: "Jenkins smallphone-unit-tests #884 单元测试失败",
      jobName: "smallphone-unit-tests",
      type: "unit-test-failure",
    }),
  ];
  const model = museTaskList(snapshot({ tasks }), { view: "gantt", pageSize: 20 });
  const html = renderMuseTasks(model, snapshot({ tasks }), { selected: new Map(), view: "gantt" });
  assert.match(html, /class="gantt"/);
  assert.match(html, /class="p2-task-title"/);
  assert.match(html, new RegExp(longTitle));
  assert.equal(html.includes(`${uuid(1)}${longTitle}`), false);
  assert.equal(html.includes(`${uuid(1)} ${longTitle}`), false);
  assert.match(html, /class="tid"[^>]*>02e9411b</);
  assert.match(html, /smallphone-defect-pipeline/);
  assert.match(html, /smallphone-unit-tests/);
  assert.match(html, /class="gnote"/);
  assert.match(html, /缺少时间字段时只显示最短占位/);
  assert.equal(shortTaskId(uuid(1)), "02e9411b");
});

test("waterfall uses real start and end times and only a shortest placeholder when times are missing", () => {
  const timed = task(3, {
    title: longTitle,
    jobName: "healing-hub-verify",
    startedAt: "2027-01-02T03:00:00.000Z",
    completedAt: "2027-01-02T04:00:00.000Z",
    status: "completed",
  });
  const missing = task(4, {
    title: "手工巡检：缺时间字段只显示最短占位",
    triggeredBy: "manual",
  });
  const tasks = [timed, missing];
  const html = renderMuseTasks(
    museTaskList(snapshot({ tasks }), { view: "gantt" }),
    snapshot({ tasks }),
    { selected: new Map(), view: "gantt" },
  );
  assert.match(html, /class="gbar done"/);
  assert.match(html, /is-placeholder/);
  assert.match(html, /缺少完整起止时间，仅显示最短占位/);
  assert.doesNotMatch(html, /Date\.now/);
});

test("tasks default to every source and can filter by aggregated pipeline or module", () => {
  const tasks = [
    task(5, { jobName: "smallphone-defect-pipeline", title: longTitle }),
    task(6, { jobName: "smallphone-deploy-sit", title: "Jenkins smallphone-deploy-sit #221 部署失败" }),
    task(7, { triggeredBy: "manual", type: "format-error", title: "手工创建：修复登录页格式化回归" }),
  ];
  const all = museTaskList(snapshot({ tasks }), { view: "list" });
  assert.equal(all.source, "all");
  assert.equal(all.items.length, 3);
  assert.deepEqual(
    all.sources.map((item) => item.key).sort(),
    ["job:smallphone-defect-pipeline", "job:smallphone-deploy-sit", "kind:manual"].sort(),
  );
  const filtered = museTaskList(snapshot({ tasks }), {
    view: "board",
    source: "job:smallphone-deploy-sit",
  });
  assert.equal(filtered.items.length, 1);
  assert.equal(filtered.items[0].sourceJobName, "smallphone-deploy-sit");
  const html = renderMuseTasks(all, snapshot({ tasks }), { selected: new Map(), view: "list" });
  assert.match(html, /全部来源/);
  assert.match(html, /data-action="task-source"/);
  assert.match(html, /p2-seg/);
  assert.match(html, /p2-toolbar-split/);
  assert.match(html, /p2-bulk is-compact/);
  const selected = renderMuseTasks(
    museTaskList(snapshot({ tasks }), { view: "board" }),
    snapshot({ tasks }),
    {
      selected: new Map([[tasks[0].task.id, 1]]),
      view: "board",
    },
  );
  assert.match(selected, /p2-bulk is-active/);
  assert.match(selected, /class="board"/);
  assert.equal(selected.includes(`${uuid(5)}${longTitle}`), false);
});

test("tasks source filter round-trips through the Muse hash without dropping view or scope", () => {
  const route = parseMuseRoute("#tasks?view=gantt&scope=attention&source=job%3Asmallphone-unit-tests");
  assert.equal(route.view, "gantt");
  assert.equal(route.scope, "attention");
  assert.equal(route.source, "job:smallphone-unit-tests");
  assert.equal(
    museHref({
      page: "tasks",
      view: "gantt",
      scope: "attention",
      source: "job:smallphone-unit-tests",
    }),
    "#tasks?scope=attention&source=job%3Asmallphone-unit-tests&view=gantt",
  );
  assert.equal(parseMuseRoute("#tasks").source, "all");
});
