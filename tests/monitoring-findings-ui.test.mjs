import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { createApiClient } from "../apps/console/public/api-client.js";
import { createWorkbenchController } from "../apps/console/public/workbench-controller.js";
import { renderWorkbenchPage } from "../apps/console/public/workbench-views.js";

const id = "ba075a7c-ab09-4906-b40e-dc5c512bb060";
const at = "2026-12-24T00:00:00Z";
const taskId = "job-42";
const path = "/api/healing/monitoring/findings";
const finding = {
  id,
  namespace: "api",
  alertName: "<CPU>",
  severity: "critical",
  fingerprint: "grafana-fp",
  status: "firing",
  startsAt: at,
  endsAt: null,
  firstSeenAt: at,
  lastSeenAt: at,
  deliveries: 5,
  groupKeyHash: "0011223344556677",
  taskId: null,
  taskStatus: null,
  buildNumber: null,
  events: ["firing", "repeat", "late"].map((kind, i) => ({
    at,
    kind,
    count: i + 1,
  })),
};
const list = (row = {}, page = {}) => ({
  namespace: "api",
  projectId: "p",
  enabled: true,
  page: 1,
  pageSize: 15,
  total: 1,
  items: [{ ...finding, ...row }],
  ...page,
});
const source = {
  configured: true,
  jobName: "team/app",
  sourceId: "ci",
  sourceFingerprint: "jenkins-fp",
};
const expired = () =>
  Response.json({ error: { message: "expired" } }, { status: 401 });

function panel(reply = () => list(), overrides = {}) {
  const state = {
    mode: "live",
    view: "metrics",
    snapshot: {
      mode: "live",
      project: { id: "p" },
      csrfToken: "session-a",
      tasks: [],
      storage: { status: "ready" },
      capabilities: { importCi: true },
      integrations: { jenkins: { ...source } },
      monitoring: { namespaces: ["api", "jobs"] },
      ...overrides,
    },
  };
  const calls = [];
  const api = createApiClient({
    async fetch(url, init) {
      calls.push({ url, ...init });
      const response = await reply(url, init);
      return response instanceof Response ? response : Response.json(response);
    },
  });
  api.setSnapshot(state.snapshot);
  const controller = createWorkbenchController({
    state,
    api,
    render() {},
    requireAuthentication() {
      state.authRequired = true;
    },
    async refreshSnapshot() {
      state.snapshot.tasks = [{ task: { id: taskId } }];
    },
    async runMutation(key, request, hooks) {
      state.pendingAction = key;
      try {
        const result = await request();
        hooks.onSuccess?.(result);
        return result;
      } catch (error) {
        if (!hooks.isCurrent()) return null;
        if (error.status === 401) state.authRequired = true;
        hooks.onError?.(error);
        return null;
      } finally {
        state.pendingAction = "";
      }
    },
  });
  const click = (action, data) =>
    controller.handleClick({}, { dataset: { action, ...data } });
  const tab = (value) => click("wb-tab", { tab: value });
  tab("findings");
  return {
    state,
    calls,
    tab,
    click,
    sync: controller.sync,
    history: (findingHistory, open) =>
      controller.handleToggle({
        target: { dataset: { findingHistory }, isConnected: true, open },
      }),
    toggle: (hash, open) =>
      controller.handleToggle({
        target: { dataset: { findingGroup: hash }, open, isConnected: true },
      }),
    html: () => renderWorkbenchPage(state),
    namespace: (value) =>
      controller.handleChange({ target: { id: "wb-namespace", value } }),
    open: () => click("wb-finding-repair", { id }),
    submit: (value = "42", checked = true, targetId = id) =>
      controller.handleSubmit({
        preventDefault() {},
        target: {
          id: "wb-finding-form",
          dataset: { id: targetId },
          elements: { buildNumber: { value }, confirm: { checked } },
        },
      }),
    posts: () => calls.filter((c) => c.method === "POST"),
  };
}

test("expanded delivery history survives background rendering but not a namespace change", async () => {
  const h = panel(() => list());
  await settle();
  h.history(id, true);
  assert.match(h.html(), /data-finding-history="[^"]+" open/);
  await h.sync(false);
  assert.match(h.html(), /data-finding-history="[^"]+" open/);
  h.history(id, false);
  assert.doesNotMatch(h.html(), /data-finding-history="[^"]+" open/);
  h.history(id, true);
  h.namespace("jobs");
  h.namespace("api");
  await settle();
  assert.doesNotMatch(h.html(), /data-finding-history="[^"]+" open/);
});

test("Grafana queue uses configured namespaces, server pages, escaped history and independent signature status", async () => {
  const h = panel((url) => {
    const { searchParams: p } = new URL(url, "https://example.invalid");
    const namespace = p.get("namespace");
    return list(
      { namespace },
      { namespace, page: Number(p.get("page")), total: 16, enabled: false },
    );
  });
  assert.match(h.html(), /告警接入/);
  await settle();
  assert.equal(h.calls[0].url, path + "?namespace=api&page=1");
  assert.equal(h.calls[0].method, "GET");
  for (const text of [
    "人工分诊",
    "签名",
    "未配置",
    "&lt;CPU&gt;",
    "critical",
    "触发",
    "08:00:00",
    "0011223344556677",
    "5 次",
    "历史",
    "重复",
    "迟到",
    "16 条",
  ])
    assert.ok(h.html().includes(text), text);
  assert.doesNotMatch(h.html(), /<CPU>|session-a/);
  h.open();
  assert.match(h.html(), /失败构建号/);
  h.click("wb-page", { page: "2" });
  await settle();
  assert.equal(h.calls.at(-1).url, path + "?namespace=api&page=2");
  h.namespace("jobs");
  await settle();
  assert.equal(h.calls.at(-1).url, path + "?namespace=jobs&page=1");
  assert.doesNotMatch(h.html(), /wb-finding-form/);
  h.namespace("other");
  await settle();
  assert.equal(h.calls.length, 3);
});

for (const change of ["namespace", "session"]) {
  for (const status of [200, 401])
    test(
      "late " +
        status +
        " after " +
        change +
        " cannot replace the current queue",
      async () => {
        const old = Promise.withResolvers();
        let first = true;
        const h = panel((url) => {
          if (first) {
            first = false;
            return old.promise;
          }
          const namespace = new URL(
            url,
            "https://example.invalid",
          ).searchParams.get("namespace");
          return list({ namespace, alertName: "current" }, { namespace });
        });
        if (change === "session") {
          h.state.snapshot = { ...h.state.snapshot, csrfToken: "session-b" };
          h.tab("findings");
        } else h.namespace("jobs");
        await settle();
        old.resolve(
          status === 200 ? list({ alertName: "obsolete" }) : expired(),
        );
        await settle();
        assert.ok(h.calls[0].signal.aborted);
        assert.ok(!h.state.authRequired);
        assert.match(h.html(), /current/);
        assert.doesNotMatch(h.html(), /obsolete/);
      },
    );
}

test("wrong project, row namespace, page or malformed records cannot be used for repair", async () => {
  let value = list();
  const h = panel(() => value);
  await settle();
  assert.match(h.html(), /&lt;CPU&gt;/);
  for (value of [
    list({}, { projectId: "other" }),
    list({ namespace: "jobs" }),
    list({}, { page: 2 }),
    list({ id: "bad" }),
    list({ taskId: undefined }),
    list({ events: [{ kind: "invalid" }] }),
  ]) {
    await h.sync(true);
    assert.match(h.html(), /读取失败/);
    assert.doesNotMatch(h.html(), /&lt;CPU&gt;|wb-finding-repair/);
    h.open();
    h.submit();
  }
  assert.equal(h.posts().length, 0);
});

for (const [reason, row, snapshot] of [
  ["已恢复", { status: "resolved", endsAt: "2026-12-24T03:00:00Z" }, {}],
  [
    "已关联",
    { taskId, buildNumber: 42, taskStatus: "running" },
    { tasks: [{ task: { id: taskId } }] },
  ],
  ["未配置 Jenkins", {}, { integrations: { jenkins: { configured: false } } }],
  [
    "未配置 Jenkins",
    {},
    { integrations: { jenkins: { ...source, sourceFingerprint: "" } } },
  ],
  ["只读", {}, { storage: { status: "read-only" } }],
  ["权限", {}, { capabilities: { importCi: false } }],
])
  test(
    reason + " blocks a forced submit as well as the visible control",
    async () => {
      const h = panel(() => list(row), snapshot);
      await settle();
      assert.ok(h.html().includes(reason));
      h.open();
      assert.doesNotMatch(h.html(), /wb-finding-form/);
      h.submit();
      assert.equal(h.posts().length, 0);
      if (row.endsAt) assert.match(h.html(), /11:00:00/);
      if (row.taskId) {
        assert.match(h.html(), /data-action="open-task"[^>]*data-id="job-42"/);
        assert.match(h.html(), /#42/);
      }
    },
  );

test("repair requires confirmation, a positive safe integer and a still-current Jenkins source", async () => {
  const h = panel();
  await settle();
  h.submit();
  h.open();
  assert.match(h.html(), /name="confirm"[^>]*required/);
  assert.match(h.html(), /team\/app/);
  h.submit("42", false);
  for (const raw of ["", "-1", "0", "1.5", "1e3", "9007199254740992"])
    h.submit(raw);
  assert.match(h.html(), /正整数/);
  h.state.snapshot.integrations.jenkins.sourceFingerprint = "new-source";
  h.submit();
  assert.equal(h.posts().length, 0);
  assert.match(h.html(), /来源已变/);
});

for (const outcome of ["created", "duplicate", "ignored"])
  test(
    "confirmed " +
      outcome +
      " uses only configured source and input, then refreshes without a response snapshot",
    async () => {
      let submitted = false;
      const linked = outcome !== "ignored";
      const h = panel((url, init) => {
        if (init.method === "POST") {
          submitted = true;
          return {
            outcome,
            taskId: linked ? taskId : null,
            message: "<receipt>",
          };
        }
        return submitted
          ? list(
              linked
                ? { taskId, taskStatus: "pending", buildNumber: 42 }
                : { status: "resolved", endsAt: at },
            )
          : list({
              sourceId: "untrusted",
              sourceFingerprint: "from-alert",
              command: "never",
            });
      });
      await settle();
      h.open();
      h.submit();
      h.submit();
      await settle();
      assert.equal(h.posts().length, 1);
      const [post] = h.posts();
      assert.equal(post.url, path + "/" + id + "/repair");
      assert.equal(post.headers["X-Heal-CSRF"], "session-a");
      assert.deepEqual(JSON.parse(post.body), {
        sourceId: "ci",
        sourceFingerprint: "jenkins-fp",
        buildNumber: 42,
      });
      assert.deepEqual(
        h.calls.map((c) => c.method),
        ["GET", "POST", "GET"],
      );
      assert.match(h.html(), /&lt;receipt&gt;/);
      if (linked) {
        assert.equal(h.state.snapshot.tasks[0].task.id, taskId);
        assert.match(h.html(), /data-action="open-task"[^>]*data-id="job-42"/);
      } else assert.doesNotMatch(h.html(), /open-task|已创建/);
      h.open();
      h.submit();
      assert.equal(h.posts().length, 1);
    },
  );

for (const change of ["namespace", "session"]) {
  for (const status of [200, 401])
    test(
      "late repair " +
        status +
        " after " +
        change +
        " cannot refresh, sign out or notify a different queue",
      async () => {
        const post = Promise.withResolvers();
        const h = panel((url, init) => {
          if (init.method === "POST") return post.promise;
          const namespace = new URL(
            url,
            "https://example.invalid",
          ).searchParams.get("namespace");
          return list(
            { namespace, alertName: "queue-" + namespace },
            { namespace },
          );
        });
        await settle();
        h.open();
        h.submit();
        assert.equal(h.posts().length, 1);
        if (change === "session") {
          h.state.snapshot = { ...h.state.snapshot, csrfToken: "session-b" };
          assert.doesNotMatch(h.html(), /queue-api/);
          h.tab("findings");
        } else h.namespace("jobs");
        await settle();
        const calls = h.calls.length;
        post.resolve(
          status === 200
            ? { message: "obsolete", taskId, outcome: "created" }
            : expired(),
        );
        await settle();
        assert.equal(h.calls.length, calls);
        assert.ok(!h.state.authRequired);
        assert.deepEqual(h.state.snapshot.tasks, []);
        assert.match(
          h.html(),
          change === "session" ? /queue-api/ : /queue-jobs/,
        );
        assert.doesNotMatch(h.html(), /obsolete|expired|job-42/);
      },
    );
}

test("cancel, revoked permission and refreshed state invalidate the open repair form", async () => {
  let result = list();
  const h = panel(() => result);
  await settle();
  h.open();
  h.click("wb-finding-cancel");
  h.submit();
  assert.equal(h.posts().length, 0);
  h.open();
  h.state.snapshot.capabilities.importCi = false;
  h.submit();
  assert.equal(h.posts().length, 0);
  h.state.snapshot.capabilities.importCi = true;
  for (const change of [{ taskId }, { status: "resolved", endsAt: at }]) {
    result = list();
    await h.sync(true);
    h.open();
    result = list(change);
    await h.sync(true);
    h.submit();
    assert.doesNotMatch(h.html(), /wb-finding-form/);
    assert.equal(h.posts().length, 0);
  }
});

test("a repair conflict rechecks the queue without replaying the POST or claiming success", async () => {
  let resolved = false;
  const h = panel((url, init) => {
    if (init.method === "POST") {
      resolved = true;
      return Response.json(
        { error: { message: "<已在别处恢复>" } },
        { status: 409 },
      );
    }
    return resolved ? list({ status: "resolved", endsAt: at }) : list();
  });
  await settle();
  h.open();
  h.submit();
  await settle();
  assert.match(h.html(), /&lt;已在别处恢复&gt;/);
  assert.match(h.html(), /已恢复/);
  assert.doesNotMatch(h.html(), /已创建|wb-finding-repair/);
  assert.deepEqual(
    h.calls.map((c) => c.method),
    ["GET", "POST", "GET"],
  );
});

test("missing namespaces, empty queue, current 401 and unavailable tasks have distinct states", async () => {
  const absent = panel(() => list(), { monitoring: { namespaces: [] } });
  assert.equal(absent.calls.length, 0);
  assert.match(absent.html(), /未配置监控命名空间/);
  let result = list({}, { items: [], total: 0 });
  const h = panel(() => result);
  await settle();
  assert.match(h.html(), /暂无接入告警/);
  result = list({ taskId });
  await h.sync(true);
  assert.match(h.html(), /刷新任务快照/);
  assert.doesNotMatch(h.html(), /data-action="open-task"/);
  result = expired();
  await h.sync(true);
  assert.ok(h.state.authRequired);
  assert.doesNotMatch(h.html(), /job-42/);
});

test("losing import permission during snapshot polling discards the old confirmation", async () => {
  const h = panel();
  await settle();
  h.open();
  h.state.snapshot.capabilities.importCi = false;
  await h.sync();
  h.state.snapshot.capabilities.importCi = true;
  await h.sync();
  h.submit();
  assert.equal(h.posts().length, 0);
  assert.doesNotMatch(h.html(), /wb-finding-form/);
});

const groupedHash = "1234567890ab" + "f".repeat(52);
const secondId = "bae2ae0f-0165-4eff-9f37-6a6f6a0d2f5f";
const thirdId = "9678af2c-3feb-43af-9417-23145fc71f11";
const groupedRows = [
  { ...finding, groupKeyHash: groupedHash, fingerprint: "cpu-fingerprint" },
  {
    ...finding,
    id: secondId,
    groupKeyHash: groupedHash,
    alertName: "Disk",
    fingerprint: "disk-fingerprint",
    status: "resolved",
    endsAt: at,
    events: [{ at, kind: "resolved", count: 1 }],
  },
  {
    ...finding,
    id: thirdId,
    groupKeyHash: groupedHash,
    alertName: "Queue",
    fingerprint: "queue-fingerprint",
    taskId,
    taskStatus: "running",
    buildNumber: 38,
    events: [{ at, kind: "linked", count: 1 }],
  },
];

test("a group starts expanded with independent events, statuses, linked task and repair per finding", async () => {
  const h = panel(
    (url, init) =>
      init.method === "POST"
        ? { message: "ok", taskId: null, outcome: "ignored" }
        : list({}, { items: groupedRows, total: 3 }),
    { tasks: [{ task: { id: taskId } }] },
  );
  await settle();
  const html = h.html();
  assert.match(html, /<details class="wm-finding-group"[^>]* open>/);
  assert.match(html, /<summary>[^<]*3 条告警<\/summary>/);
  assert.equal(html.match(/class="wb-section wm-finding"/g).length, 3);
  assert.equal(html.match(/查看历史/g).length, 3);
  for (const text of [
    "cpu-fingerprint",
    "disk-fingerprint",
    "queue-fingerprint",
    "重复投递",
    "已恢复",
    "关联任务",
    "运行中",
    "#38",
    "job-42",
  ])
    assert.ok(html.includes(text), text);
  assert.equal(html.match(/data-action="wb-finding-repair"/g).length, 1);
  for (const blocked of [secondId, thirdId]) {
    h.click("wb-finding-repair", { id: blocked });
    assert.doesNotMatch(h.html(), /wb-finding-form/);
  }
  h.open();
  h.submit();
  await settle();
  assert.deepEqual(
    h.posts().map((call) => call.url),
    [path + "/" + id + "/repair"],
  );
});

test("empty Grafana group hashes and equal display prefixes leave single rows ungrouped", async () => {
  const emptyHash =
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
  const rows = [
    ...groupedRows,
    { ...finding, id: "cbd593d2-6916-4ec2-a17d-7112b3fee67b" },
  ].map((row, i) => ({
    ...row,
    groupKeyHash: [
      emptyHash,
      emptyHash,
      groupedHash,
      groupedHash.slice(0, -1) + "a",
    ][i],
  }));
  const h = panel(() => list({}, { items: rows, total: rows.length }));
  await settle();
  assert.doesNotMatch(h.html(), /wm-finding-group/);
  assert.equal(h.html().match(/查看历史/g).length, 4);
});

test("a group counts only current page and namespace, even when the full hash is reused", async () => {
  const h = panel((url) => {
    const query = new URL(url, "https://example.invalid").searchParams;
    const namespace = query.get("namespace"),
      page = Number(query.get("page"));
    const n = namespace === "jobs" ? 2 : page === 1 ? 3 : 1;
    const items = groupedRows.slice(0, n).map((row) => ({ ...row, namespace }));
    return list({}, { items, namespace, page, total: 16 });
  });
  await settle();
  assert.match(h.html(), /3 条告警/);
  h.toggle(groupedHash, false);
  await h.sync(true);
  assert.doesNotMatch(h.html(), /<details class="wm-finding-group"[^>]* open>/);
  h.click("wb-page", { page: "2" });
  await settle();
  assert.doesNotMatch(h.html(), /wm-finding-group|disk-fingerprint/);
  h.namespace("jobs");
  await settle();
  assert.match(h.html(), /2 条告警/);
  assert.match(h.html(), /<details class="wm-finding-group"[^>]* open>/);
  assert.doesNotMatch(h.html(), /queue-fingerprint|3 条告警/);
});

test("reopening a group keeps both active fingerprints and submits only the chosen finding", async () => {
  const rows = [
    groupedRows[0],
    {
      ...groupedRows[1],
      endsAt: null,
      status: "firing",
      events: finding.events,
    },
  ];
  const h = panel((url, init) =>
    init.method === "POST"
      ? { message: "ok", taskId: null, outcome: "ignored" }
      : list({}, { items: rows, total: 2 }),
  );
  await settle();
  h.toggle(groupedHash, false);
  assert.doesNotMatch(h.html(), /<details class="wm-finding-group"[^>]* open>/);
  h.toggle(groupedHash, true);
  assert.match(h.html(), /<details class="wm-finding-group"[^>]* open>/);
  assert.equal(h.html().match(/data-action="wb-finding-repair"/g).length, 2);
  h.click("wb-finding-repair", { id: secondId });
  h.submit();
  assert.equal(h.posts().length, 0);
  h.submit("123", true, secondId);
  await settle();
  assert.deepEqual(
    h.posts().map((call) => call.url),
    [path + "/" + secondId + "/repair"],
  );
  assert.equal(JSON.parse(h.posts()[0].body).buildNumber, 123);
});
