import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createWorkbenchConnectors } from "../apps/healing-hub/src/workbench-connectors.mjs";
import { createApiClient } from "../apps/console/public/api-client.js";
import { createWorkbenchController } from "../apps/console/public/workbench-controller.js";
import { renderMetrics } from "../apps/console/public/workbench-metrics.js";
import { createV20Hub } from "./helpers/v20-hub.mjs";

const end = 1_800_000_000;
const clock = () => end * 1000;
const monitoring = {
  grafana: {
    baseUrl: "https://grafana.invalid",
    dashboardUid: "dash",
    orgId: 9,
  },
  datasource: { type: "prometheus", uid: "prom", name: "main" },
  namespaces: ["api", "jobs"],
};
const snapshot = { monitoring };
const matrix = (...result) => ({
  status: "success",
  data: { resultType: "matrix", result },
});
const series = matrix({
  metric: {},
  values: [
    [end - 15, "NaN"],
    [end, "1.25"],
  ],
});
const alerts = {
  status: "success",
  data: {
    alerts: [
      { labels: { namespace: "jobs", alertname: "Busy" }, state: "firing" },
      { labels: { namespace: "api", alertname: "Other" } },
      { labels: { alertname: "Global" } },
    ],
  },
};

async function upstream(t, reply) {
  const calls = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    calls.push({ url, headers: req.headers, method: req.method });
    reply(url, res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { origin: "http://127.0.0.1:" + server.address().port, calls };
}

test("Grafana 401 stays an error unless the operator explicitly selects Prometheus", async (t) => {
  const grafana = await upstream(t, (_, res) => res.writeHead(401).end());
  const prom = await upstream(t, (url, res) => {
    res.end(
      JSON.stringify(url.pathname === "/api/v1/alerts" ? alerts : series),
    );
  });
  const config = {
    monitoring: {
      ...monitoring,
      grafana: { ...monitoring.grafana, baseUrl: grafana.origin },
    },
  };
  const options = {
    clock,
    grafanaAllowedOrigins: [grafana.origin],
    grafanaToken: "fixture-secret",
  };
  for (const env of [{}, { HUB_PROMETHEUS_ORIGIN: "  " }]) {
    const connector = createWorkbenchConnectors({ ...options, env });
    await assert.rejects(connector.read("metrics", config), {
      status: 502,
      code: "UPSTREAM_UNAVAILABLE",
    });
  }
  assert.equal(prom.calls.length, 0);
  assert.equal(grafana.calls.length, 2);
  for (const { headers, url } of grafana.calls) {
    assert.equal(url.pathname, "/api/datasources/uid/prom");
    assert.equal(headers.authorization, "Bearer fixture-secret");
    assert.equal(headers["x-grafana-org-id"], "9");
  }

  const env = { HUB_PROMETHEUS_ORIGIN: prom.origin };
  const direct = createWorkbenchConnectors({ ...options, env });
  env.HUB_PROMETHEUS_ORIGIN = grafana.origin;
  const data = await direct.read("metrics", config);
  assert.deepEqual(data.points, [
    [clock() - 15000, null],
    [clock(), 1.25],
  ]);
  assert.equal((await direct.read("alerts", config)).items[0].name, "Other");
  assert.equal(grafana.calls.length, 2);
  assert.equal(prom.calls.length, 2);
  for (const { headers } of prom.calls) {
    assert.equal(headers.authorization, undefined);
    assert.equal(headers["x-grafana-org-id"], undefined);
  }
});

test("authenticated legacy console reads real HTTP samples and scoped alerts without forwarding the session", async (t) => {
  const prom = await upstream(t, (url, res) => {
    res.end(
      JSON.stringify(url.pathname === "/api/v1/alerts" ? alerts : series),
    );
  });
  const hub = await createV20Hub(t, {
    clock,
    integrationsEnv: { HUB_PROMETHEUS_ORIGIN: prom.origin },
  });
  const configs = join(hub.rootDir, "configs");
  const config = JSON.parse(
    await readFile(join(configs, "healing-config.example.json"), "utf8"),
  );
  await writeFile(
    join(configs, "healing-config.json"),
    JSON.stringify({ ...config, monitoring }),
  );
  const path = "/api/healing/workbench/metrics";
  assert.equal((await hub.request(path)).status, 401);
  const { cookie, body } = await hub.login();
  assert.equal(
    (await hub.request(path, { method: "POST", headers: { cookie } })).status,
    405,
  );
  const api = createApiClient({
    fetch: (path, init) =>
      fetch(hub.base + path, { ...init, headers: { ...init.headers, cookie } }),
  });
  await assert.rejects(api.readWorkbench("metrics", { origin: hub.base }), {
    status: 400,
    code: "INVALID_WORKBENCH_QUERY",
  });
  assert.equal(prom.calls.length, 0);
  const state = { mode: "live", view: "metrics", snapshot: body.snapshot };
  const controller = createWorkbenchController({ state, api, render() {} });
  await controller.sync(true);
  assert.equal(state.workbench.data?.unit, "cores");
  const html = renderMetrics(state, state.workbench);
  assert.match(html, /1\.25/);
  assert.match(html, /<svg/);
  const data = await api.readWorkbench("alerts", { namespace: "jobs" });
  assert.deepEqual(
    data.items.map((x) => [x.name, x.namespace]),
    [["Busy", "jobs"]],
  );
  assert.equal(data.excluded, 2);
  assert.ok(!JSON.stringify(data).includes(prom.origin));
  assert.deepEqual(
    prom.calls.map((x) => x.url.pathname),
    ["/api/v1/query_range", "/api/v1/alerts"],
  );
  assert.equal(prom.calls[1].url.search, "");
  for (const { method, headers } of prom.calls) {
    assert.equal(method, "GET");
    assert.equal(headers.cookie, undefined);
    assert.equal(headers.authorization, undefined);
  }
});

test("only the three namespace aggregates and fixed range budgets reach the configured ClusterIP", async () => {
  const origin = "http://10.96.0.10:9090";
  const calls = [];
  const direct = createWorkbenchConnectors({
    env: { HUB_PROMETHEUS_ORIGIN: origin },
    clock,
    fetchImpl: async (url, init) => {
      calls.push({ url: new URL(url), init });
      return Response.json(series);
    },
  });
  for (const [metric, unit, range, seconds, step, query] of [
    [
      "cpu",
      "cores",
      "15m",
      900,
      15,
      'sum(rate(container_cpu_usage_seconds_total{namespace="jobs",container!="",container!="POD"}[5m]))',
    ],
    [
      "memory",
      "bytes",
      "1h",
      3600,
      15,
      'sum(container_memory_working_set_bytes{namespace="jobs",container!="",container!="POD"})',
    ],
    [
      "restarts",
      "count",
      "6h",
      21600,
      90,
      'sum(kube_pod_container_status_restarts_total{namespace="jobs"})',
    ],
  ]) {
    const params = { namespace: "jobs", metric, range };
    const data = await direct.read(
      "metrics",
      snapshot,
      new URLSearchParams(params),
    );
    assert.deepEqual(data, {
      ...params,
      source: "prometheus",
      observedAt: new Date(clock()).toISOString(),
      namespaces: monitoring.namespaces,
      query,
      unit,
      start: (end - seconds) * 1000,
      end: clock(),
      points: [
        [clock() - 15000, null],
        [clock(), 1.25],
      ],
      partial: false,
    });
    const { url, init } = calls.at(-1);
    assert.equal(url.origin, origin);
    assert.equal(url.pathname, "/api/v1/query_range");
    assert.equal(init.redirect, "error");
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      query,
      start: String(end - seconds),
      end: String(end),
      step: String(step),
      timeout: "5s",
    });
  }
  assert.equal(calls.length, 3);
});

test("invalid direct configuration never sends requests or silently selects a usable Grafana", async () => {
  const calls = [];
  for (const origin of [
    "http://user:secret@host",
    "http://public.example.org:9090",
    "http://10.0.0.1.example.org:9090",
    "http://8.8.8.8",
    "http://169.254.169.254",
    "http://@host",
    "https://host/api",
    "https://host/a/..",
    "https://host/%2e",
    "https://host?",
    "http://host#frag",
    "http://host\\path",
    "file:///tmp",
    "http:///host",
    "http://host:98765",
    "bad",
    42,
  ]) {
    const c = createWorkbenchConnectors({
      env: { HUB_PROMETHEUS_ORIGIN: origin },
      grafanaAllowedOrigins: [monitoring.grafana.baseUrl],
      fetchImpl: async (url) => {
        calls.push(url);
        return Response.json({});
      },
    });
    await assert.rejects(c.read("metrics", snapshot), {
      status: 422,
      code: "WORKBENCH_UNCONFIGURED",
    });
  }
  assert.deepEqual(calls, []);
});

test("direct mode rejects missing monitoring and caller overrides before any upstream read", async () => {
  const calls = [];
  const c = createWorkbenchConnectors({
    env: { HUB_PROMETHEUS_ORIGIN: "https://prom.invalid" },
    fetchImpl: async (url) => {
      calls.push(url);
      return Response.json({});
    },
  });
  await assert.rejects(c.read("metrics", {}), {
    code: "WORKBENCH_UNCONFIGURED",
  });
  for (const kind of ["alerts", "metrics"]) {
    for (const query of [
      "namespace=other",
      "namespace=api&namespace=jobs",
      "origin=http://other",
      "url=http://other",
      "query=up",
      "start=1",
      "end=2",
      "step=1",
      "range=24h",
      "metric=constructor",
      "metric=cpu&metric=memory",
      "range=1h&range=6h",
      "namespace=",
    ]) {
      await assert.rejects(c.read(kind, snapshot, new URLSearchParams(query)), {
        status: 400,
        code: "INVALID_WORKBENCH_QUERY",
      });
    }
  }
  assert.deepEqual(calls, []);
});

test("failed Prometheus reads never redirect or retry through Grafana", async (t) => {
  const target = await upstream(t, (_, res) => res.end(JSON.stringify(series)));
  const prom = await upstream(t, (url, res) => {
    if (url.pathname === "/api/v1/alerts") res.writeHead(403).end();
    else res.writeHead(302, { Location: target.origin }).end();
  });
  const c = createWorkbenchConnectors({
    env: { HUB_PROMETHEUS_ORIGIN: prom.origin },
    grafanaAllowedOrigins: [target.origin],
  });
  const config = {
    monitoring: {
      ...monitoring,
      grafana: { ...monitoring.grafana, baseUrl: target.origin },
    },
  };
  for (const kind of ["metrics", "alerts"]) {
    await assert.rejects(c.read(kind, config), {
      status: 502,
      code: "UPSTREAM_UNAVAILABLE",
    });
  }
  assert.equal(prom.calls.length, 2);
  assert.equal(target.calls.length, 0);
});

test("malformed, nonaggregate, unordered or out-of-window upstream data cannot become a valid chart", async () => {
  for (const [kind, payload] of [
    ["metrics", { status: "error" }],
    ["metrics", matrix(null)],
    [
      "metrics",
      matrix({ metric: { namespace: "other" }, values: [[end, "1"]] }),
    ],
    ["metrics", matrix({ values: [] }, { values: [] })],
    [
      "metrics",
      matrix({
        values: [
          [end, "1"],
          [end, "2"],
        ],
      }),
    ],
    ["metrics", matrix({ values: [[end - 3601, "1"]] })],
    ["metrics", matrix({ values: [[end + 1, "1"]] })],
    [
      "metrics",
      matrix({
        values: Array.from({ length: 242 }, (_, i) => [end - 241 + i, "1"]),
      }),
    ],
    ["alerts", { status: "success", data: { alerts: [null] } }],
  ]) {
    const c = createWorkbenchConnectors({
      clock,
      env: { HUB_PROMETHEUS_ORIGIN: "https://prom.invalid" },
      fetchImpl: async () => Response.json(payload),
    });
    await assert.rejects(c.read(kind, snapshot), {
      status: 502,
      code: "UPSTREAM_FORMAT",
    });
  }
});

test("Grafana rejects malformed alerts just like direct Prometheus", async () => {
  const c = createWorkbenchConnectors({
    env: {},
    clock,
    grafanaAllowedOrigins: [monitoring.grafana.baseUrl],
    grafanaFetch: async (url) => Response.json(url.endsWith("/uid/prom")
      ? monitoring.datasource
      : { status: "success", data: { alerts: [null] } }),
  });
  await assert.rejects(c.read("alerts", snapshot), {
    status: 502,
    code: "UPSTREAM_FORMAT",
  });
});

test("Grafana cannot pass a foreign series off as the selected namespace", async () => {
  const c = createWorkbenchConnectors({
    env: {},
    clock,
    grafanaAllowedOrigins: [monitoring.grafana.baseUrl],
    grafanaFetch: async (url) => Response.json(url.endsWith("/uid/prom")
      ? monitoring.datasource
      : matrix({ metric: { namespace: "other" }, values: [[end, "7.25"]] })),
  });
  await assert.rejects(c.read("metrics", snapshot), {
    status: 502,
    code: "UPSTREAM_FORMAT",
  });
});

test("without an origin Grafana allowlist, datasource identity and proxy still apply", async () => {
  const calls = [];
  let datasource = { ...monitoring.datasource, name: "wrong" };
  const options = {
    clock,
    env: { HUB_PROMETHEUS_ORIGIN: "" },
    grafanaFetch: async (url) => {
      calls.push(new URL(url).pathname);
      return Response.json(url.endsWith("/uid/prom") ? datasource : series);
    },
  };
  await assert.rejects(
    createWorkbenchConnectors(options).read("metrics", snapshot),
    { code: "WORKBENCH_UNCONFIGURED" },
  );
  assert.equal(calls.length, 0);
  const c = createWorkbenchConnectors({
    ...options,
    grafanaAllowedOrigins: [monitoring.grafana.baseUrl],
  });
  await assert.rejects(c.read("metrics", snapshot), {
    code: "DATASOURCE_MISMATCH",
  });
  datasource = monitoring.datasource;
  const data = await c.read("metrics", snapshot);
  assert.equal(data.metric, "cpu");
  assert.equal(
    calls.at(-1),
    "/api/datasources/proxy/uid/prom/api/v1/query_range",
  );
});
