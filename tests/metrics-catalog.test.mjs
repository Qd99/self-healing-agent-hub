import assert from "node:assert/strict";
import test from "node:test";
import { createWorkbenchConnectors } from "../apps/healing-hub/src/workbench-connectors.mjs";

const origin = "https://fixture.invalid";
const snapshot = {
  project: { id: "fixture", repo: "example/project" },
  monitoring: {
    namespaces: ["sandbox"],
    grafana: { baseUrl: origin, dashboardUid: "overview", orgId: 1 },
    datasource: { uid: "samples", type: "prometheus" },
  },
};
const binding = {
  projectId: "fixture",
  repo: "example/project",
  baseUrl: origin,
  orgId: 1,
  namespace: "sandbox",
  primaryDashboardUid: "overview",
  datasourceUid: "samples",
  dashboards: [{ uid: "trends", embedPanelIds: [7] }],
  datasources: [{ uid: "logs", type: "loki" }],
};
function connector(reply, bindings = [binding]) {
  return createWorkbenchConnectors({
    env: { HUB_GRAFANA_CATALOG_JSON: JSON.stringify(bindings) },
    grafanaAllowedOrigins: [origin],
    grafanaFetch: async (href, options) => {
      assert.equal(options.method, "GET");
      assert.equal(options.redirect, "error");
      return reply(new URL(href));
    },
  });
}
const params = (input) =>
  new URLSearchParams({ namespace: "sandbox", ...input });
test("project-bound Grafana catalog discovers scoped panels and sources without returning targets", async () => {
  const calls = [];
  const c = connector((url) => {
    calls.push(url.pathname);
    if (url.pathname.includes("/datasources/uid/")) {
      const uid = url.pathname.split("/").at(-1);
      return Response.json({
        uid,
        type: uid === "logs" ? "loki" : "prometheus",
        name: uid,
        url: "hidden-origin",
      });
    }
    return Response.json({
      meta: { slug: "rate-chart" },
      dashboard: {
        uid: "trends",
        title: "Requests",
        panels: [
          {
            id: 2,
            type: "row",
            panels: [
              {
                id: 7,
                type: "timeseries",
                title: "Observed rate",
                targets: ["hidden-expression"],
              },
            ],
          },
          { id: 8, type: "stat", title: "Latency" },
        ],
      },
    });
  });
  const data = await c.read(
    "panels",
    snapshot,
    params({ dashboard: "trends" }),
  );
  assert.equal(data.dashboard.uid, "trends");
  assert.deepEqual(
    data.panels.map((p) => [p.id, p.title, p.canEmbed]),
    [
      [7, "Observed rate", true],
      [8, "Latency", false],
    ],
  );
  assert.deepEqual(
    data.datasources.map((d) => [d.uid, d.type]),
    [
      ["samples", "prometheus"],
      ["logs", "loki"],
    ],
  );
  assert.equal(calls.length, 3);
  assert.doesNotMatch(JSON.stringify(data), /hidden-origin|hidden-expression/);
  const count = calls.length;
  for (const q of [
    params({ dashboard: "unbound" }),
    params({ namespace: "outside" }),
    params({ url: origin }),
  ])
    await assert.rejects(c.read("panels", snapshot, q), { status: 400 });
  assert.equal(calls.length, count);
  await assert.rejects(
    c.read(
      "panels",
      { ...snapshot, project: { ...snapshot.project, id: "another" } },
      params({ dashboard: "trends" }),
    ),
    { status: 400 },
  );
  assert.equal(calls.length, count);
});
test("upstream Grafana authentication is distinguished from the Hub session", async () => {
  for (const status of [401, 403]) {
    await assert.rejects(
      connector(() => new Response(null, { status })).read(
        "panels",
        snapshot,
        params(),
      ),
      { status: 502, code: "MONITORING_UPSTREAM_AUTH" },
    );
  }
});
test("alert rules expose only explicitly scoped definitions, apart from active instances", async () => {
  const c = connector((url) => {
    if (url.pathname.includes("/datasources/uid/"))
      return Response.json({ uid: "samples", type: "prometheus" });
    assert.equal(
      url.pathname,
      "/api/datasources/proxy/uid/samples/api/v1/rules",
    );
    assert.equal(url.searchParams.get("type"), "alert");
    return Response.json({
      status: "success",
      warnings: ["limited"],
      data: {
        groups: [
          {
            name: "Example",
            rules: [
              {
                type: "alerting",
                name: "Latency",
                query: "fixture_metric > 10",
                duration: 30,
                health: "ok",
                labels: { namespace: "sandbox" },
                alerts: [{ value: "secret-field" }],
              },
              {
                type: "alerting",
                name: "Other",
                query: "out-of-scope",
                labels: { namespace: "other" },
              },
            ],
          },
        ],
      },
    });
  });
  const data = await c.read("alert-rules", snapshot, params());
  assert.equal(data.partial, true);
  assert.deepEqual(
    data.items.map((x) => [
      x.group,
      x.name,
      x.expression,
      x.durationSeconds,
      x.health,
    ]),
    [["Example", "Latency", "fixture_metric > 10", 30, "ok"]],
  );
  assert.doesNotMatch(JSON.stringify(data), /secret-field|out-of-scope/);
});
test("a configured query template compiles a namespace aggregate with fixed bounds", async () => {
  const template = {
    id: "hub-events",
    label: "Events/sec",
    series: "fixture_events_total",
    operation: "rate",
    unit: "perSecond",
  };
  let expression;
  const c = connector(
    (url) => {
      if (url.pathname.includes("/api/datasources/uid/"))
        return Response.json({ uid: "samples", type: "prometheus" });
      expression = url.searchParams.get("query");
      return Response.json({
        status: "success",
        data: { resultType: "matrix", result: [] },
      });
    },
    [{ ...binding, queries: [template] }],
  );
  const data = await c.read(
    "metrics",
    snapshot,
    params({ metric: template.id, range: "15m" }),
  );
  assert.equal(data.unit, "perSecond");
  assert.equal(
    expression,
    'sum(rate(fixture_events_total{namespace="sandbox"}[5m]))',
  );
  assert.deepEqual(data.templates, [
    { id: "hub-events", label: "Events/sec", unit: "perSecond" },
  ]);
  await assert.rejects(
    c.read("metrics", snapshot, params({ metric: "unlisted" })),
    { status: 400 },
  );
});
test("additional source denial is visible while the primary identity remains required", async () => {
  const read = (status) =>
    connector((url) => {
      if (url.pathname.endsWith("/uid/overview"))
        return Response.json({ dashboard: { uid: "overview", panels: [] } });
      if (url.pathname.endsWith("/uid/logs"))
        return new Response(null, { status: 403 });
      if (status !== 200) return new Response(null, { status });
      return Response.json({ uid: "samples", type: "prometheus" });
    }).read("panels", snapshot, params());
  const result = await read(200);
  assert.equal(result.datasources[1].state, "denied");
  await assert.rejects(read(401), { code: "MONITORING_UPSTREAM_AUTH" });
});

test("catalog HTTP routes use the Hub session and scoped GET only", async (t) => {
  const { createV20Hub } = await import("./helpers/v20-hub.mjs");
  const { createApiClient } =
    await import("../apps/console/public/api-client.js");
  const { readFile, writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const calls = [];
  const fixture = await createV20Hub(t, {
    grafanaAllowedOrigins: [origin],
    grafanaFetch: async (href, init) => {
      const url = new URL(href);
      assert.equal(url.origin, origin);
      assert.equal(init.headers.cookie, undefined);
      calls.push(url.pathname);
      if (url.pathname.endsWith("/uid/samples"))
        return Response.json({ uid: "samples", type: "prometheus" });
      if (url.pathname.endsWith("/uid/overview"))
        return Response.json({
          dashboard: {
            uid: "overview",
            panels: [{ id: 2, type: "stat", title: "Workers" }],
          },
        });
      return Response.json({ status: "success", data: { groups: [] } });
    },
  });
  const folder = join(fixture.rootDir, "configs");
  const config = JSON.parse(
    await readFile(join(folder, "healing-config.example.json")),
  );
  await writeFile(
    join(folder, "healing-config.json"),
    JSON.stringify({ ...config, monitoring: snapshot.monitoring }),
  );
  const apiPath = "/api/healing/workbench/panels";
  assert.equal((await fixture.request(apiPath)).status, 401);
  const { cookie } = await fixture.login();
  assert.equal(
    (await fixture.request(apiPath, { method: "POST", headers: { cookie } }))
      .status,
    405,
  );
  const client = createApiClient({
    fetch: (path, init) =>
      fetch(fixture.base + path, {
        ...init,
        headers: { ...init.headers, cookie },
      }),
  });
  const catalog = await client.readWorkbench("panels", {
    namespace: "sandbox",
  });
  assert.deepEqual(
    catalog.panels.map((p) => [p.title, p.canEmbed]),
    [["Workers", false]],
  );
  const rules = await client.readWorkbench("alert-rules", {
    namespace: "sandbox",
  });
  assert.deepEqual(rules.items, []);
  assert.deepEqual(calls, [
    "/api/dashboards/uid/overview",
    "/api/datasources/uid/samples",
    "/api/datasources/uid/samples",
    "/api/datasources/proxy/uid/samples/api/v1/rules",
  ]);
});

test("an invalid optional directory leaves the three built-in metrics readable", async () => {
  let calls = 0;
  const c = createWorkbenchConnectors({
    env: { HUB_GRAFANA_CATALOG_JSON: "incomplete" },
    grafanaAllowedOrigins: [origin],
    grafanaFetch: async (href) => {
      calls++;
      if (href.includes("/api/datasources/uid/"))
        return Response.json({ uid: "samples", type: "prometheus" });
      return Response.json({
        status: "success",
        data: { resultType: "matrix", result: [] },
      });
    },
  });
  for (const name of ["cpu", "memory", "restarts"]) {
    const data = await c.read("metrics", snapshot, params({ metric: name }));
    assert.equal(data.metric, name);
    assert.equal(data.templates, undefined);
  }
  assert.equal(calls, 6);
  await assert.rejects(
    c.read("metrics", snapshot, params({ metric: "additional" })),
    { status: 422 },
  );
  await assert.rejects(c.read("panels", snapshot, params()), { status: 422 });
  assert.equal(calls, 6);
});
