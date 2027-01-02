import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createV20Hub } from "./helpers/v20-hub.mjs";
import { createV20Client } from "../apps/console/public/v20/api/client.js";
import { decisionBody, collectApprovals } from "../apps/console/public/v20/domains/approvals/index.js";

function browser(hub) {
  let cookie;
  const requests = [];
  const api = createV20Client({
    fetch: async (path, init) => {
      const headers = new Headers(init.headers);
      headers.set("Origin", hub.base);
      if (cookie) headers.set("Cookie", cookie);
      requests.push({
        path,
        method: init.method,
        csrf: headers.get("X-Heal-CSRF"),
      });
      const res = await fetch(hub.base + path, { ...init, headers });
      const next = res.headers.get("set-cookie");
      if (next) cookie = next.split(";")[0];
      return res;
    },
  });
  return { api, requests, cookie: () => cookie };
}

async function propose(hub, cookie) {
  const created = await hub.request("/api/healing/trigger", {
    method: "POST",
    headers: {
      Cookie: cookie,
      Origin: hub.base,
      "Content-Type": "application/json",
      "X-Heal-CSRF": (await (await hub.request("/api/healing/snapshot", { headers: { Cookie: cookie } })).json()).csrfToken,
    },
    body: { title: "Phase1 审批任务", type: "lint-error", priority: "high" },
  });
  assert.equal(created.status, 201, await created.clone().text());
  const claim = await hub.request("/api/healing/worker/claim", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${hub.workerToken}`,
      "Content-Type": "application/json",
    },
    body: { engineId: "fast", workerId: "phase1-agent" },
  });
  const claimed = await claim.json();
  assert.equal(claim.status, 200, JSON.stringify(claimed));
  const proposal = await hub.request(`/api/healing/worker/tasks/${claimed.task.task.id}/proposal`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${hub.workerToken}`,
      "Content-Type": "application/json",
    },
    body: {
      leaseId: claimed.lease.id,
      summary: "移除未使用的导入",
      diff: [
        {
          path: "src/app.js",
          additions: 0,
          deletions: 1,
          lines: [{ type: "remove", content: "import unused from 'unused';" }],
        },
      ],
      evidence: {
        beforeState: "lint 报告一个未使用导入",
        afterState: "候选工作区 lint 通过",
        testsRun: ["npm run typecheck", "npm run lint", "npm run test"],
        checksPass: ["npm run typecheck", "npm run lint", "npm run test"],
        checksFail: [],
      },
    },
  });
  assert.equal(proposal.status, 200, await proposal.clone().text());
  return claimed.task.task.id;
}

test("Phase 1 live approvals require CSRF, expectedRevision, and reject stale writes with 409", async (t) => {
  const hub = await createV20Hub(t, {
    publicDir: new URL("../apps/console/public/", import.meta.url).pathname,
  });
  const missing = await hub.request("/api/healing/approvals/missing/decision", {
    method: "POST",
    headers: { Origin: hub.base, "Content-Type": "application/json" },
    body: { decision: "approve" },
  });
  assert.equal(missing.status, 401);

  const login = await hub.login();
  assert.match(login.response.headers.get("set-cookie") || "", /HttpOnly/i);
  assert.match(login.response.headers.get("set-cookie") || "", /SameSite=Strict/i);

  const noCsrf = await hub.request("/api/healing/trigger", {
    method: "POST",
    headers: {
      Cookie: login.cookie,
      Origin: hub.base,
      "Content-Type": "application/json",
    },
    body: { title: "no csrf", type: "lint-error", priority: "high" },
  });
  assert.equal(noCsrf.status, 403);

  const { api, requests } = browser(hub);
  await api.login(hub.token);
  const taskId = await propose(hub, login.cookie);
  const snap = await api.read();
  const item = collectApprovals(snap).find((row) => row.id === taskId);
  assert.ok(item?.gate);
  assert.equal(item.sla.configured, false);

  const first = await api.mutateExisting("approvalDecide", {
    id: taskId,
    body: decisionBody(item, { decision: "approve", comment: "已核对证据" }),
  });
  assert.equal(requests.at(-1).csrf !== null, true);
  const after = first.snapshot.tasks.find((row) => row.task.id === taskId);
  assert.equal(after.approvalFlow.gates[0].status, "approved");

  await assert.rejects(
    api.mutateExisting("approvalDecide", {
      id: taskId,
      body: {
        expectedRevision: item.revision,
        round: item.round,
        decision: "approve",
        comment: "旧版本",
        nodeId: item.gate.id,
      },
    }),
    (error) => error.status === 409,
  );

  const rejectedId = await propose(hub, login.cookie);
  const fresh = await api.read();
  const rejectItem = collectApprovals(fresh).find((row) => row.id === rejectedId);
  const rejected = await api.mutateExisting("approvalDecide", {
    id: rejectedId,
    body: decisionBody(rejectItem, { decision: "reject", comment: "证据不足" }),
  });
  assert.equal(
    rejected.snapshot.tasks.find((row) => row.task.id === rejectedId).approvalFlow.status,
    "rejected",
  );
  assert.ok(
    rejected.snapshot.activity.some((row) => /审批|拒绝|approve|reject/i.test(row.message + row.action)),
  );
});

test("protected-path approval uses the dedicated endpoint and changeId", async (t) => {
  const hub = await createV20Hub(t);
  const { api } = browser(hub);
  await api.login(hub.token);
  const file = join(hub.rootDir, "configs/healing-config.example.json");
  const config = JSON.parse(await readFile(file, "utf8"));
  config.safety.protectedPaths = ["<infra>/"];
  await writeFile(join(hub.rootDir, "configs/healing-config.json"), JSON.stringify(config));
  const snap = await api.read();
  const item = collectApprovals(snap).find((row) => row.kind === "protected-path");
  assert.ok(item);
  assert.equal(item.protectedPath, true);
  const result = await api.mutateExisting("protectedPathsApprove", {
    body: decisionBody(item, { decision: "approve" }),
  });
  assert.equal(result.snapshot.protectedPathChange, undefined);
  assert.ok(result.snapshot.safety.protectedPaths.includes("<infra>/"));
});
