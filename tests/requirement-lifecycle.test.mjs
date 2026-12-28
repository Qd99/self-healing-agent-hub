import assert from "node:assert/strict";
import test from "node:test";
import { renderRequirements } from "../apps/console/public/workbench-requirements.js";
import {
  initialWorkbench,
  workbenchScope,
} from "../apps/console/public/workbench-model.js";
import {
  appendWorkbenchRecord,
  listWorkbenchRecords,
} from "../apps/healing-hub/src/workbench-records.mjs";

const project = {
  id: "fixture",
  repo: "fixture/requirements",
  defaultBranch: "main",
};
const item = {
  number: 7,
  kind: "issue",
  title: "Fixture requirement",
  body: "criteria",
  state: "open",
  bodyTruncated: false,
  bodyRedacted: false,
  contractHash: "b".repeat(64),
  baselineSha: "a".repeat(40),
  labels: ["CI/passed"],
};
const binding = {
  projectId: project.id,
  repo: project.repo,
  issueNumber: item.number,
};
const observed = {
  source: "github",
  sync: { sourceInstanceId: "github:" + project.repo },
};

function workspace(row = item) {
  const state = {
    view: "requirements",
    mode: "live",
    snapshot: { project, capabilities: { approve: true } },
  };
  const w = {
    ...initialWorkbench(state.view),
    scope: workbenchScope(state),
    selected: "7",
    data: { ...observed, items: [row], page: 1, hasMore: false },
    detail: { ...observed, item: row, comments: [], page: 1 },
  };
  return { state, w, html: () => renderRequirements(state, w) };
}

test("the issue reader distinguishes a closed issue from a merged pull and never dispatches from labels", () => {
  const { html } = workspace({ ...item, state: "closed" });
  const content = html();
  assert.match(content, /需求流转/);
  assert.match(content, /Issue 已关闭/);
  assert.match(content, /PR 合并未核验/);
  assert.match(content, /批准并派活/);
  assert.doesNotMatch(content, /data-stage="approved" aria-current="step"/);
});

test("local negative decisions enforce project identity, version and immutable source binding", () => {
  const payload = {
    issueNumber: 7,
    contractHash: item.contractHash,
    baselineSha: item.baselineSha,
    decision: "return",
    note: "请明确验收范围",
  };
  const state = { workbenchRecords: [] };
  const body = {
    kind: "requirement-decision",
    projectId: project.id,
    repo: project.repo,
    expectedVersion: 0,
    payload,
  };
  const save = (request) =>
    appendWorkbenchRecord(
      state,
      project,
      request,
      "fixture-operator",
      "2026-01-01T00:00:00Z",
    );
  assert.throws(() => save({ ...body, projectId: "different" }));
  const first = save(body);
  assert.equal(first.value.record.version, 1);
  assert.equal(save(body).changed, false);
  assert.throws(() =>
    save({ ...body, payload: { ...payload, decision: "reject" } }),
  );
  assert.throws(() =>
    save({ ...body, payload: { ...payload, decision: "approve" } }),
  );
  const next = save({
    ...body,
    expectedVersion: 1,
    payload: { ...payload, decision: "reject" },
  });
  assert.equal(next.value.record.version, 2);
  assert.equal(save(body).value.record.version, 1);
  assert.equal(state.workbenchRecords.length, 2);
  assert.throws(() =>
    appendWorkbenchRecord(
      state,
      project,
      body,
      "other-operator",
      "2026-01-02T00:00:00Z",
    ),
  );
  assert.equal(
    listWorkbenchRecords(
      state.workbenchRecords,
      { ...project, id: "other" },
      { kind: body.kind, issueNumber: 7 },
    ).total,
    0,
  );
});

test("project-bound task threads show the real run, PR reference and independent closure states", () => {
  const thread = {
    id: "room-fixture",
    name: "需求线程",
    prNumber: 12,
    runs: [
      {
        id: "run-fixture",
        agentName: "Studio",
        status: "running",
        progress: "已验证部分用例",
      },
    ],
  };
  const row = {
    ...item,
    activity: { ...binding, threads: [thread] },
    requirementDecision: null,
  };
  const { html, w } = workspace(row);
  assert.match(html(), /data-stage="development" aria-current="step"/);
  assert.match(html(), /实时进展日志/);
  assert.match(html(), /aria-label="执行 Agent：Studio"/);
  w.relatedPull = {
    issue: 7,
    number: 12,
    item: {
      kind: "pr",
      number: 12,
      draft: false,
      state: "open",
      merged: false,
      headSha: "a".repeat(40),
      checksState: "ready",
      checks: [
        { name: "Fixture CI", status: "completed", conclusion: "success" },
      ],
    },
  };
  assert.match(html(), /data-stage="pr" aria-current="step"/);
  assert.match(html(), /Issue 开放 · PR 未合并/);
  assert.doesNotMatch(html(), /data-stage="closed" aria-current/);
  w.relatedPull.item.merged = true;
  w.relatedPull.item.state = "closed";
  assert.match(html(), /Issue 开放 · PR 已合并/);
  assert.doesNotMatch(html(), /data-stage="closed" aria-current/);
  row.state = "closed";
  w.relatedPull.item.baseRef = "feature/predecessor";
  assert.doesNotMatch(html(), /data-stage="closed" aria-current/);
  w.relatedPull.item.baseRef = project.defaultBranch;
  assert.doesNotMatch(html(), /data-stage="closed" aria-current/);
  w.relatedPull.item.defaultBranchMerge = {
    repo: project.repo, branch: project.defaultBranch, headSha: w.relatedPull.item.headSha,
    tipSha: row.baselineSha, mergeSha: "c".repeat(40),
  };
  assert.match(html(), /data-stage="closed" aria-current="step"/);
  assert.match(html(), /Issue 已关闭 · PR 已合并/);
  row.state = "open";
  assert.doesNotMatch(html(), /data-stage="closed" aria-current/);
  row.state = "closed";
  w.relatedPull.item.headSha = "d".repeat(40);
  assert.doesNotMatch(html(), /data-stage="closed" aria-current/);
  w.relatedPull.item.headSha = w.relatedPull.item.defaultBranchMerge.headSha;
  row.baselineSha = "e".repeat(40);
  assert.doesNotMatch(html(), /data-stage="closed" aria-current/);
  row.activity = { ...row.activity, projectId: "different" };
  assert.doesNotMatch(html(), /Studio|run-fixture|读取 PR 与 CI/);
});

test("a legacy negative decision keeps its reason without guessing its stopping point", () => {
  const {html} = workspace({...item,requirementDecision:{
    kind:"requirement-decision",project:JSON.stringify([project.id,project.repo]),actor:"fixture-operator",
    payload:{issueNumber:7,contractHash:item.contractHash,baselineSha:item.baselineSha,decision:"return",note:"请列明验收条件"},
  }});
  assert.match(html(), /原停点未记录/);
  assert.match(html(), /请列明验收条件/);
  assert.doesNotMatch(html(), /aria-current="step"/);
});

test("the authenticated HTTP routes bind decisions to current content and project, without writing upstream", async (t) => {
  const { createRequirementHub } =
    await import("./helpers/requirement-lifecycle.mjs");
  const { requestApi, issue, project } = await createRequirementHub(t);
  const read = () => requestApi("workbench/github-issue?number=7");
  const before = (await read()).item;
  const body = {
    kind: "requirement-decision",
    projectId: project.id,
    repo: project.repo,
    expectedVersion: 0,
    payload: {
      issueNumber: 7,
      contractHash: before.contractHash,
      baselineSha: before.baselineSha,
      decision: "return",
      note: "补充保留期限",
    },
  };
  await assert.rejects(
    requestApi("workbench/records", { ...body, projectId: "external" }),
    { status: 409 },
  );
  assert.equal(
    (await requestApi("workbench/records", body)).record.payload.decision,
    "return",
  );
  assert.equal((await requestApi("workbench/records", body)).duplicate, true);
  assert.equal((await read()).item.requirementDecision.version, 1);
  issue.body = "范围已更新";
  assert.equal((await read()).item.requirementDecision, null);
  await assert.rejects(requestApi("workbench/records", body), { status: 409 });
  const room = (
    await requestApi("superagent/rooms", {
      type: "task",
      name: "核对日志",
      issueNumber: 7,
      prNumber: 12,
    })
  ).room;
  assert.equal((await read()).item.activity.threads[0].id, room.id);
  const pr = (await requestApi("workbench/github-pr?number=12")).item;
  assert.equal(pr.merged, false);
  assert.equal(pr.checks[0].conclusion, "success");
  issue.state = "closed";
  assert.equal((await read()).item.state, "closed");
  assert.equal(pr.merged, false);
});

test("the related PR must reach the observed default branch at its exact GitHub merge commit", async t => {
  const {createRequirementHub} = await import("./helpers/requirement-lifecycle.mjs");
  const mergeSha = "c".repeat(40), tipSha = "a".repeat(40);
  let denied = false;
  const comparisons = [];
  const comparison = { status: "ahead", base_commit: {sha: mergeSha}, merge_base_commit: {sha: mergeSha} };
  const {requestApi, pull, project} = await createRequirementHub(t, {
    compare(path) { comparisons.push(path); return denied ? Response.json({}, {status: 403}) : comparison; },
  });
  Object.assign(pull, {state: "closed", merged: true, merge_commit_sha: mergeSha});
  pull.base = {ref: "feature/predecessor", repo: {full_name: project.repo, default_branch: project.defaultBranch}};
  const read = async () => (await requestApi("workbench/github-pr?number=12")).item;
  assert.equal((await read()).defaultBranchMerge, undefined);
  pull.base.ref = project.defaultBranch;
  const expected = {repo: project.repo, branch: project.defaultBranch, headSha: pull.head.sha, mergeSha, tipSha};
  assert.deepEqual((await read()).defaultBranchMerge, expected);
  assert.deepEqual(comparisons, [`/repos/${project.repo}/compare/${mergeSha}...${tipSha}`]);
  denied = true;
  const unavailable = await read();
  assert.equal(unavailable.defaultBranchMergeError, "GITHUB_FORBIDDEN");
  assert.equal(unavailable.defaultBranchMerge, null);
  denied = false;
  comparison.merge_base_commit.sha = "e".repeat(40);
  assert.equal((await read()).defaultBranchMerge, null);
  pull.base.repo.full_name = "foreign/project";
  assert.equal((await read()).defaultBranchMerge, undefined);
  pull.base.repo.full_name = project.repo;
  pull.base.repo.default_branch = "other";
  assert.equal((await read()).defaultBranchMerge, undefined);
  pull.base.repo.default_branch = project.defaultBranch;
  pull.merge_commit_sha = tipSha;
  assert.deepEqual((await read()).defaultBranchMerge, {...expected, mergeSha: tipSha});
  pull.head.sha = "d".repeat(40);
  const changed = await read();
  assert.deepEqual(changed.checks, []);
  assert.equal(changed.defaultBranchMerge.headSha, pull.head.sha);
});

test("legacy, foreign, or untrusted issue bindings never supply a task room", async (t) => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createSuperagentService } =
    await import("../apps/healing-hub/src/superagent-service.mjs");
  const dataDir = await mkdtemp(join(tmpdir(), "hub-approval-scope-"));
  const service = createSuperagentService({ dataDir });
  t.after(async () => {
    await service.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const input = {
    type: "task",
    name: "Scope fixture",
    issueNumber: 7,
    requirementProject: project,
  };
  await service.createRoom(input, "operator");
  await service.createRoom(input, "operator", {
    ...project,
    id: "other-project",
  });
  await service.createRoom(input, "operator", {
    ...project,
    repo: "fixture/other",
  });
  const { room } = await service.createRoom(input, "operator", project);
  const activity = await service.requirementActivity(project, [7, 8]);
  assert.deepEqual(
    activity.get(7).threads.map((t) => t.id),
    [room.id],
  );
  assert.equal(activity.get(8).threads.length, 0);
  assert.ok(
    (await service.listRooms()).rooms.every(
      (r) => !Object.hasOwn(r, "requirementProject"),
    ),
  );
});

test("requirement pool and inbox scopes isolate sessions and each other without publishing a credential", () => {
  const {state} = workspace();
  state.snapshot.csrfToken = "synthetic-session-a";
  const pool = workbenchScope(state);
  state.view = "approvals";
  state.approvalScope = "requirements";
  const inbox = workbenchScope(state);
  assert.notEqual(inbox,pool);
  state.snapshot.csrfToken = "synthetic-session-b";
  assert.notEqual(inbox,workbenchScope(state));
  state.view = "requirements";
  assert.notEqual(pool,workbenchScope(state));
  assert.doesNotMatch(workbenchScope(state),/synthetic-session/);
});

test("only the current related PR 401 paints authentication", async () => {
  const {createWorkbenchController} = await import("../apps/console/public/workbench-controller.js");
  for (const rotate of [false,true]) {
    const {state,w} = workspace({...item,activity:{...binding,threads:[{id:"t",prNumber:12,runs:[]}]}});
    state.snapshot.csrfToken = "synthetic-session-a";
    w.scope = workbenchScope(state); state.workbench = w;
    const paint = [];
    let rejectRead;
    const controller = createWorkbenchController({state,
      api:{readWorkbench:() => new Promise((_,reject)=>{rejectRead=reject;})},
      requireAuthentication(){state.authRequired=true;controller.reset();},
      render(){paint.push(Boolean(state.authRequired));}});
    controller.handleClick({preventDefault(){}},{dataset:{action:"wb-related-pr",id:"12"}});
    if (rotate) state.snapshot.csrfToken = "synthetic-session-b";
    rejectRead(Object.assign(Error("Expired"),{status:401}));
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(Boolean(state.authRequired),!rotate);
    assert.equal(paint.includes(true),!rotate);
  }
});

test("the inbox requires an explicit authenticated pending request and removes decided or stale versions",async t=>{
  const {createRequirementHub} = await import("./helpers/requirement-lifecycle.mjs");
  const {requestApi,issue,project} = await createRequirementHub(t);
  const inbox = () => requestApi("workbench/requirement-inbox?page=1");
  assert.equal((await inbox()).items.length,0);
  const {item:source} = await requestApi("workbench/github-issue?number=7");
  const record = {kind:"requirement-decision",projectId:project.id,repo:project.repo,expectedVersion:0,
    payload:{issueNumber:7,contractHash:source.contractHash,baselineSha:source.baselineSha,decision:"submit",note:"请求本地评审"}};
  const write = (decision,version) => requestApi("workbench/records",{...record,expectedVersion:version,payload:{...record.payload,decision}});
  await write("submit",0);
  assert.deepEqual((await inbox()).items.map(i=>i.number),[7]);
  await write("return",1);
  assert.equal((await inbox()).items.length,0);
  await write("resubmit",2);
  issue.body += "新正文";
  assert.equal((await inbox()).items.length,0);
});

test("choosing another issue while entering a decision preserves its reason and cancel action", async () => {
  const { createWorkbenchController } = await import("../apps/console/public/workbench-controller.js");
  const { state, w, html } = workspace({ ...item, requirementDecision: null });
  state.snapshot.csrfToken = "synthetic-session";
  state.snapshot.auth = { actor: "fixture-operator" };
  w.scope = workbenchScope(state);
  state.workbench = w;
  const controller = createWorkbenchController({ state, render() {} });
  const click = dataset => controller.handleClick({ preventDefault() {} }, { dataset });
  click({ action: "wb-decision-open", value: "return" });
  controller.handleInput({ target: { id: "wb-decision-note", value: "补充主干验收" } });
  click({ action: "wb-select", id: "8" });
  assert.equal(w.selected, "7");
  assert.match(html(), /补充主干验收/);
  assert.match(html(), /请先保存或取消当前录入/);
  assert.match(html(), /data-action="wb-decision-cancel"/);
  assert.equal(w.error, "");
  click({ action: "wb-decision-cancel" });
  assert.equal(w.decisionDraft, null);
});

test("an optional evidence outage preserves the Issue, explains the missing facts and offers a retry", () => {
  const { w, html } = workspace({ ...item, activity: null, activityError:"unavailable" });
  w.data.requirementStatusError = "forbidden";
  const content = html();
  assert.match(content, /Fixture requirement/);
  assert.match(content, /GitHub 拒绝读取主干基线/);
  assert.match(content, /重读列表证据/);
  assert.match(content, /重读任务记录/);
  assert.doesNotMatch(content, /data-stage="development" aria-current/);
});
