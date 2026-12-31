import test from "node:test";
import { once } from "node:events";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createConsoleServer } from "../apps/healing-hub/src/console-server.mjs";
import assert from "node:assert/strict";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createRequirementHub } from "./helpers/requirement-lifecycle.mjs";

const second = () => ({
  number: 8,
  title: "补充审计标准",
  body: "审计需留证。",
  state: "open",
  labels: [],
  comments: 0,
  user: { login: "reviewer" },
  updated_at: "2026-03-04T12:00:00Z",
});

async function openQueue(t, options = {}) {
  const other = second();
  const hub = await createRequirementHub(t, {
    ...options,
    additionalIssues: [other],
  });
  const { project, requestApi } = hub;
  const detail = async (number) =>
    (await requestApi("workbench/github-issue?number=" + number)).item;
  const post = (body) => requestApi("workbench/requirement-inbox/reject", body);
  const record = async (number, decision, version) => {
    const { contractHash, baselineSha } = await detail(number);
    return requestApi("workbench/records", {
      kind: "requirement-decision",
      projectId: project.id,
      repo: project.repo,
      expectedVersion: version,
      payload: {
        issueNumber: number,
        contractHash,
        baselineSha,
        decision,
        note: "本地评审",
      },
    });
  };
  await record(7, "submit", 0);
  await record(8, "submit", 0);
  const { items: rows } = await requestApi("workbench/requirement-inbox");
  const items = rows.map(
    ({ number, contractHash, baselineSha, expectedVersion }) => ({
      issueNumber: number,
      contractHash,
      baselineSha,
      expectedVersion,
    }),
  );
  return {
    ...hub,
    other,
    record,
    post,
    detail,
    body: {
      requestId: "fixture-reject-batch",
      projectId: project.id,
      repo: project.repo,
      note: "范围有待明确",
      items,
    },
  };
}

test("authenticated batch rejection checks every pending version and replays a durable atomic receipt", async (t) => {
  const { requestApi, body, post, detail, record, other } = await openQueue(t);
  assert.equal(body.items.length, 2);
  for (const item of body.items) {
    assert.match(item.contractHash, /^[a-f0-9]{64}$/);
    assert.match(item.baselineSha, /^[a-f0-9]{40}$/);
    assert.equal(item.expectedVersion, 1);
  }
  const last = body.items.at(-1);
  await assert.rejects(
    post({ ...body, items: [body.items[0], { ...last, expectedVersion: 2 }] }),
    { status: 409 },
  );
  assert.equal(
    (await detail(body.items[0].issueNumber)).requirementDecision.payload
      .decision,
    "submit",
  );
  const receipt = await post(body);
  assert.deepEqual(receipt, {
    requestId: body.requestId,
    decisions: body.items.map(({ issueNumber }) => ({
      issueNumber,
      version: 2,
    })),
  });
  assert.equal(
    (await requestApi("workbench/requirement-inbox")).items.length,
    0,
  );
  await record(7, "resubmit", 2);
  other.state = "closed";
  assert.deepEqual(await post(body), receipt);
  assert.equal((await detail(7)).requirementDecision.version, 3);
  await assert.rejects(post({ ...body, note: "不同的决定" }), { status: 409 });
});

test("batch rejection leaves all items pending if a source changed or a request lacks authority", async (t) => {
  const { requestApi, request, body, post, detail, other, base, login } =
    await openQueue(t);
  for (const invalid of [
    { note: " " },
    { items: [body.items[0], body.items[0]] },
    { items: [] },
    { items: Array(11).fill(body.items[0]) },
  ])
    await assert.rejects(post({ ...body, ...invalid }), { status: 400 });
  await assert.rejects(post({ ...body, projectId: "foreign" }), {
    status: 409,
  });
  const path = "/api/healing/workbench/requirement-inbox/reject";
  assert.equal((await request(path, { method: "POST", body })).status, 401);
  const session = await login();
  assert.equal(
    (
      await request(path, {
        method: "POST",
        body,
        headers: { Cookie: session.cookie, Origin: base },
      })
    ).status,
    403,
  );
  other.body += "已变更";
  await assert.rejects(post(body), { status: 409 });
  assert.equal(
    (await detail(7)).requirementDecision.payload.decision,
    "submit",
  );
  assert.equal(
    (await requestApi("workbench/requirement-inbox")).items.length,
    1,
  );
});

test("a decision retains the stage established by reviews of exactly its contract at decision time", async (t) => {
  const { requestApi, record, body, detail, issue, project } =
    await openQueue(t);
  const source = body.items.find((item) => item.issueNumber === 7);
  const review = {
    kind: "review",
    expectedVersion: 0,
    payload: {
      issueNumber: 7,
      contractHash: source.contractHash,
      baselineSha: source.baselineSha,
      role: "testing",
      verdict: "changes-required",
      note: "补充测试",
    },
  };
  assert.equal((await record(7, "return", 1)).record.reviewStage, "review");
  await requestApi("workbench/records", review);
  assert.equal((await detail(7)).requirementDecision.reviewStage, "review");
  await record(7, "resubmit", 2);
  assert.equal((await record(7, "reject", 3)).record.reviewStage, "three");
  assert.equal((await record(8, "return", 1)).record.reviewStage, "review");
  issue.body += "更新要求";
  const updated = await detail(7);
  const newBody = {
    kind: "requirement-decision",
    projectId: project.id,
    repo: project.repo,
    expectedVersion: 0,
    payload: {
      issueNumber: 7,
      contractHash: updated.contractHash,
      baselineSha: updated.baselineSha,
      decision: "return",
      note: "尚需验收标准",
    },
  };
  await assert.rejects(
    requestApi("workbench/records", { ...newBody, reviewStage: "three" }),
    { status: 400 },
  );
  assert.equal(
    (await requestApi("workbench/records", newBody)).record.reviewStage,
    "review",
  );
});

test("an expired session during upstream verification cannot commit a batch", async (t) => {
  let now = Date.now(),
    expire = false;
  const { post, body, login, request } = await openQueue(t, {
    clock: () => now,
    beforeRead: (path) => {
      if (expire && /\/issues\/\d+$/.test(path)) {
        expire = false;
        now += 9 * 60 * 60 * 1000;
      }
    },
  });
  expire = true;
  await assert.rejects(post(body), { status: 401 });
  const current = await login();
  const inbox = await request("/api/healing/workbench/requirement-inbox", {
    headers: { Cookie: current.cookie },
  });
  assert.equal(inbox.status, 200);
  assert.equal((await inbox.json()).items.length, 2);
});

test("reconfiguring the bound project during a batch prevents an old write", async (t) => {
  let switchProject;
  const hub = await openQueue(t, {
    beforeRead: async (path) => {
      if (switchProject && /\/issues\/\d+$/.test(path)) {
        const apply = switchProject;
        switchProject = null;
        await apply();
      }
    },
  });
  const path = join(hub.rootDir, "configs", "healing-config.json");
  const original = JSON.parse(
    await readFile(
      join(hub.rootDir, "configs", "healing-config.example.json"),
      "utf8",
    ),
  );
  switchProject = () =>
    writeFile(
      path,
      JSON.stringify({
        ...original,
        project: { ...original.project, id: "changed-project" },
      }),
    );
  await assert.rejects(hub.post(hub.body), { status: 409 });
  await writeFile(path, JSON.stringify(original));
  assert.equal(
    (await hub.requestApi("workbench/requirement-inbox")).items.length,
    2,
  );
});

test("an inbox read cannot join another project's collaboration scope during a configuration change", async (t) => {
  let changeProject;
  const hub = await openQueue(t, {
    beforeRead: async (path) => {
      if (path.endsWith("/issues/7")) await changeProject?.();
    },
  });
  const { room } = await hub.requestApi("superagent/rooms", {
    type: "task", name: "原项目线程", issueNumber: 7,
  });
  const configs = join(hub.rootDir, "configs");
  const original = JSON.parse(await readFile(join(configs, "healing-config.example.json"), "utf8"));
  const configure = (project) => writeFile(
    join(configs, "healing-config.json"), JSON.stringify({ ...original, project }),
  );
  changeProject = () => configure({ ...original.project, id: "another-project" });
  const inbox = () => hub.requestApi("workbench/requirement-inbox");
  await assert.rejects(inbox(), { status: 409 });
  changeProject = undefined;
  assert.deepEqual((await inbox()).items, []);
  assert.deepEqual((await hub.detail(7)).activity.threads, []);
  await configure(original.project);
  const row = (await inbox()).items.find(item => item.number === 7);
  assert.deepEqual(row.activity.threads.map(thread => thread.id), [room.id]);
});

test("two management identities sharing one project see and decide only their own queued requirements", async (t) => {
  const hub = await openQueue(t, { sharedState: true });
  const secondOperator = createConsoleServer({
    rootDir: hub.rootDir,
    publicDir: hub.publicDir,
    dataDir: join(hub.rootDir, "data"),
    actor: "second-operator",
    consoleToken: hub.token,
    integrationsFetch: hub.fixtureRead,
    integrationsEnv: {
      HUB_GITHUB_READ_ENABLED: "1",
      HEALING_SHARED_STATE: "1",
    },
  });
  t.after(() => secondOperator.shutdown());
  secondOperator.listen(0, "127.0.0.1");
  await once(secondOperator, "listening");
  const inbox =
    "http://127.0.0.1:" +
    secondOperator.address().port +
    "/api/healing/workbench/requirement-inbox";
  const headers = {
    Authorization: "Bearer " + hub.token,
    "Content-Type": "application/json",
  };
  const response = await fetch(inbox, { headers });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).items, []);
  const rejected = await fetch(inbox + "/reject", {
    headers,
    method: "POST",
    body: JSON.stringify(hub.body),
  });
  assert.equal(rejected.status, 403);
  assert.equal(
    (await hub.requestApi("workbench/requirement-inbox")).items.length,
    2,
  );
});

test("pool decisions use the full current Issue and fresh default baseline even when GitHub returns 304", async (t) => {
  let tip = "a".repeat(40),
    baselineReads = 0,
    cacheHits = 0,
    baselineFailure = 0,
    pageForbidden = false,
    etag = '"page-v1"';
  const hub = await createRequirementHub(t, {
    beforeRead(path, init) {
      if (path.includes("/commits/")) {
        baselineReads++;
        return baselineFailure
          ? new Response(null, { status: baselineFailure })
          : Response.json({ sha: tip });
      }
      if (path.endsWith("/issues")) {
        if (pageForbidden) return new Response(null, { status: 403 });
        if (new Headers(init.headers).get("if-none-match") === etag) {
          cacheHits++;
          return new Response(null, { status: 304 });
        }
        return Response.json([hub.issue], { headers: { ETag: etag } });
      }
    },
  });
  const pool = async () =>
    (await hub.requestApi("workbench/github-issues")).items[0];
  assert.equal((await pool()).requirementStatus, undefined);
  assert.equal(baselineReads, 0);
  const item = (await hub.requestApi("workbench/github-issue?number=7")).item;
  const save = async (decision, expectedVersion) =>
    hub.requestApi("workbench/records", {
      kind: "requirement-decision",
      projectId: hub.project.id,
      repo: hub.project.repo,
      expectedVersion,
      payload: {
        issueNumber: 7,
        contractHash: item.contractHash,
        baselineSha: item.baselineSha,
        decision,
        note: "核实范围",
      },
    });
  await save("submit", 0);
  const before = baselineReads;
  assert.equal((await pool()).requirementStatus, "submit");
  assert.equal(baselineReads, before + 1);
  tip = "b".repeat(40);
  assert.equal((await pool()).requirementStatus, undefined);
  assert.equal(baselineReads, before + 2);
  assert.equal(cacheHits, 2);
  tip = "a".repeat(40);
  for (const [version, decision] of [
    [1, "reject"],
    [2, "resubmit"],
    [3, "return"],
  ]) {
    await save(decision, version);
    assert.equal((await pool()).requirementStatus, decision);
  }
  for (const [status, expected] of [
    [403, "forbidden"],
    [429, "rate-limited"],
    [503, "unavailable"],
  ]) {
    baselineFailure = status;
    const page = await hub.requestApi("workbench/github-issues");
    assert.equal(page.items[0].title, item.title);
    assert.equal(page.items[0].requirementStatus, undefined);
    assert.equal(page.requirementStatusError, expected);
  }
  pageForbidden = true;
  await assert.rejects(pool(), { status: 403 });
  pageForbidden = false;
  baselineFailure = 0;
  etag = '"page-v2"';
  hub.issue.body += "更新的验收条件";
  const prior = baselineReads;
  assert.equal((await pool()).requirementStatus, undefined);
  assert.equal(baselineReads, prior);
});

test("both list projections show the real bound Run owner without returning Run details", async (t) => {
  const hub = await openQueue(t);
  const { pairingCode } = await hub.requestApi("superagent/pairing-codes", {});
  const registration = await hub.requestApi("superagent/register", {
    pairingCode,
    machineName: "fixture-node",
    os: "Linux",
    daemonVersion: "0.1.0",
    agentName: "可视化测试 Agent",
    clis: [{ name: "codex", version: "1.0.0" }],
  });
  const { room } = await hub.requestApi("superagent/rooms", {
    type: "task",
    name: "需求线程",
    issueNumber: 7,
  });
  const { run } = await hub.requestApi("superagent/runs", {
    agentId: registration.agent.id,
    roomId: room.id,
    task: "合成任务",
  });
  for (const path of [
    "workbench/github-issues",
    "workbench/requirement-inbox",
  ]) {
    const { items } = await hub.requestApi(path);
    const row = items.find((item) => item.number === 7);
    assert.deepEqual(row.activity.threads[0].runs, [
      { agentName: "可视化测试 Agent", status: run.status },
    ]);
    assert.equal(row.requirementStatus, "submit");
    assert.equal(
      items.find((item) => item.number === 8).activity.threads.length,
      0,
    );
  }
});

test("unavailable auxiliary Run storage preserves the verified Issue, list and inbox", async (t) => {
  const hub = await openQueue(t, { sharedState: true });
  // Exercise a storage read failure in this isolated HTTP fixture.
  const projects = join(hub.rootDir, "data", "projects");
  const scopes = await readdir(projects);
  assert.equal(scopes.length, 1);
  await writeFile(
    join(projects, scopes[0], "superagent", "console-state.json"),
    "invalid synthetic fixture",
  );
  for (const path of [
    "workbench/github-issues",
    "workbench/requirement-inbox",
    "workbench/github-issue?number=7",
  ]) {
    const data = await hub.requestApi(path);
    const row = data.item || data.items.find((item) => item.number === 7);
    assert.equal(row.title, hub.issue.title);
    assert.equal(row.activity, null);
    assert.equal(row.activityError, "unavailable");
    if (data.item) assert.equal(row.body, hub.issue.body);
    else assert.equal(row.requirementStatus, "submit");
  }
});

if (process.env.NAV_BROWSER) {
  for (const entry of ["index.html", "console-v20.html"]) {
    test(`${entry} mobile reader returns to the sidebar, rejects only the selection and opens the bound thread`, async t => {
      // Node runs after hooks in registration order. Close the live chat stream before the fixture server.
      const { chromium } = createRequire(import.meta.url)("playwright");
      const browser = await chromium.launch({ channel: process.env.NAV_BROWSER });
      t.after(() => browser.close());
      const hub = await openQueue(t, {
        publicDir: fileURLToPath(new URL("../apps/console/public/", import.meta.url)),
      });
      await hub.requestApi("superagent/rooms", { type: "task", name: "对照线程", issueNumber: 8 });
      const { room } = await hub.requestApi("superagent/rooms", {
        type: "task", name: "验收日志", issueNumber: 7, prNumber: 12,
      });
      const page = await browser.newPage({
        viewport: { width: 375, height: 812 }, reducedMotion: "reduce", serviceWorkers: "block",
      });
      page.setDefaultTimeout(4000);
      const login = await page.request.post(hub.base + "/api/healing/session", {
        headers: { Authorization: "Bearer " + hub.token, Origin: hub.base },
      });
      assert.equal(login.status(), 200);
      const writes = [], errors = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.route("**/*", route => {
        const request = route.request();
        const { origin, pathname } = new URL(request.url());
        if (origin !== hub.base) return route.abort();
        if (request.method() !== "GET") writes.push(pathname);
        return route.continue();
      });
      await page.goto(hub.base + "/" + entry + "#requirements");
      await page.click("#rw-result-7");
      await page.click("#wb-mobile-back");
      await page.click(".mobile-menu");
      await page.click('[data-nav="approvals"]');
      await page.click('[data-action="approval-scope"][data-value="tasks"]');
      assert.equal(await page.locator(".rw-workspace").count(), 0);
      await page.click(".mobile-menu");
      await page.click('[data-nav="approvals"]');
      await page.click('[data-action="wb-batch-open"]:enabled');
      await page.check('#wb-batch-form input[value="8"]');
      await page.fill("#wb-batch-note", "只拒绝对照项");
      await page.click('#wb-batch-form button[type="submit"]');
      await page.waitForSelector('[data-action="wb-batch-open"]:enabled');
      const inbox = await hub.requestApi("workbench/requirement-inbox");
      assert.deepEqual(inbox.items.map(item => item.number), [7]);
      assert.equal((await hub.detail(8)).requirementDecision.payload.decision, "reject");
      await page.click("#rw-result-7");
      await page.click('[data-action="wb-thread-log"]');
      await page.waitForSelector(".collab-messages");
      assert.equal(new URL(page.url()).hash, "#rooms");
      assert.equal(await page.getAttribute(".collab-messages", "data-room"), room.id);
      assert.deepEqual(writes, ["/api/healing/workbench/requirement-inbox/reject"]);
      assert.deepEqual(errors, []);
    });
  }
}
