import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createV20Hub } from "./helpers/v20-hub.mjs";

function writeHeaders(hub, session) {
  return {
    Cookie: session.cookie,
    Origin: hub.base,
    "Content-Type": "application/json",
    "X-Heal-CSRF": session.csrf,
  };
}

test("canonical / serves Muse UI and /v20/ keeps a compatibility redirect document", async (t) => {
  const publicDir = fileURLToPath(new URL("../apps/console/public/", import.meta.url));
  const hub = await createV20Hub(t, { publicDir });
  const root = await hub.request("/");
  assert.equal(root.status, 200);
  const html = await root.text();
  assert.match(html, /name="console-default-mode" content="live"/);
  assert.match(html, /muse-main\.js/);
  assert.doesNotMatch(html, /app\.js/);

  const legacy = await hub.request("/v20/?demo=1");
  assert.equal(legacy.status, 200);
  const redirect = await legacy.text();
  assert.equal(redirect, await readFile(new URL("../apps/console/public/v20/index.html", import.meta.url), "utf8"));
  assert.match(redirect, /location\.search/);
  assert.match(redirect, /location\.hash/);

  const old = await fetch(hub.base + "/console-v20.html?x=1", { redirect: "manual" });
  assert.equal(old.status, 307);
  assert.match(old.headers.get("location") || "", /\/?\?x=1|\/\?x=1/);
});

test("phase 4 live Hub evals, knowledge, radar and deploy writes honor CSRF and requestId", async (t) => {
  const hub = await createV20Hub(t);
  const session = await hub.login();
  const evals = await hub.request("/api/healing/evals", { headers: { Cookie: session.cookie } });
  assert.equal(evals.status, 200);
  const evalBody = await evals.json();
  assert.equal(evalBody.empty, true);
  assert.equal(evalBody.note, "尚未执行评测批次");

  const denied = await hub.request("/api/healing/deploy/releases", {
    method: "POST",
    headers: { Cookie: session.cookie, Origin: hub.base, "Content-Type": "application/json" },
    body: { requestId: "req-deploy-1", environment: "dev", action: "release", version: "1.0.0" },
  });
  assert.equal(denied.status, 403);

  const released = await hub.request("/api/healing/deploy/releases", {
    method: "POST",
    headers: writeHeaders(hub, session),
    body: { requestId: "req-deploy-1", environment: "prod", action: "release", version: "1.0.0", impact: "prod release 1.0.0" },
  });
  assert.equal(released.status, 200, await released.clone().text());
  const receipt = await released.json();
  assert.equal(receipt.environment, "prod");
  const replay = await hub.request("/api/healing/deploy/releases", {
    method: "POST",
    headers: writeHeaders(hub, session),
    body: { requestId: "req-deploy-1", environment: "prod", action: "release", version: "1.0.0" },
  });
  assert.equal((await replay.json()).at, receipt.at);

  const freeze = await hub.request("/api/healing/deploy/freeze", {
    method: "POST",
    headers: writeHeaders(hub, session),
    body: { requestId: "req-freeze-sit", environment: "sit", action: "freeze", reason: "窗口冻结" },
  });
  assert.equal(freeze.status, 200);

  const docs = await hub.request("/api/healing/knowledge/docs", { headers: { Cookie: session.cookie } });
  assert.equal((await docs.json()).empty, true);
  const created = await hub.request("/api/healing/knowledge/docs", {
    method: "POST",
    headers: writeHeaders(hub, session),
    body: { requestId: "req-doc-1", title: "<img src=x onerror=alert(1)>", body: "正文", source: "https://example.invalid/doc" },
  });
  assert.equal(created.status, 201);

  const topology = await hub.request("/api/healing/topology/services", { headers: { Cookie: session.cookie } });
  const graph = await topology.json();
  assert.equal(graph.empty, true);
  assert.equal(graph.note, "数据源未上报服务调用关系");
  assert.equal(graph.nodes.length, 0);
});
