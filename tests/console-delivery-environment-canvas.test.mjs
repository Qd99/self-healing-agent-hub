import { createDeliveryCanvasController } from "../apps/console/public/v20/app/delivery-canvas-controller.js";
import test from "node:test";
import assert from "node:assert/strict";
import { renderDelivery } from "../apps/console/public/v20/domains/delivery/index.js";

const head = "a".repeat(40), old = "b".repeat(40);
const project = { id: "team", repo: "team/widget" };
const at = "2026-12-28T12:00:00Z";
const task = {
  title: "Fixture candidate", task: { id: "task-a", payload: { repo: project.repo } },
  deliveryBinding: { projectScope: JSON.stringify([project.id, project.repo]) },
  result: { changes: { commit: head, pr: 10 } },
};
const snapshot = { project, generatedAt: at, tasks: [task] };
const observation = {
  projectId: project.id, repo: project.repo, environment: "stage", application: "widget",
  applicationNamespace: "argocd", destinationNamespace: "team", matchesProjectRepo: true, comparisonVerified: true,
  observedAt: at, reconciledAt: at, sync: "Synced", health: "Healthy", revision: head,
  resources: [], history: [],
};
function view(app = observation, data = snapshot) {
  return renderDelivery(data, { taskHref: () => "#tasks", deliveryCanvas: {
    state: "ready", environments: ["stage"], environment: "stage", observation: app,
  } });
}
test("only a current, scoped observation can corroborate the candidate revision", () => {
  assert.match(view(), /data-delivery-revision-state="matched"/);
  assert.match(view(), /采样时同步且健康/);
  for (const [changes, state] of [
    [{ revision: old }, "other"],
    [{ revision: head.slice(0, 12) }, "unknown"],
    [{ matchesProjectRepo: false }, "unknown"],
    [{ reconciledAt: "2026-12-28T11:50:00Z" }, "stale"],
    [{ reconciledAt: "2026-12-28T13:00:00Z" }, "unknown"],
  ]) {
    const html = view({ ...observation, ...changes });
    assert.ok(html.includes('data-delivery-revision-state="' + state + '"'));
    assert.doesNotMatch(html, /采样时同步且健康/);
  }
  assert.doesNotMatch(view(observation, { ...snapshot, tasks: [{ ...task,
    task: { ...task.task, payload: { repo: "other/widget" } },
  }] }), /采样时同步且健康/);
});
test("a late response for another scope cannot display application resources or history", () => {
  for (const changes of [{ projectId: "other" }, { repo: "other/widget" }, { environment: "prod" }]) {
    const html = view({ ...observation, ...changes, application: "foreign-application",
      resources: [{ name: "foreign-resource" }], history: [{ revision: "foreign-revision" }] });
    assert.doesNotMatch(html, /foreign-application|foreign-resource|foreign-revision/);
  }
});
test("only a distinct older deployment in this application history qualifies for a rollback draft", () => {
  const html = view({ ...observation, history: [
    { id: 4, revision: "c".repeat(40), deployedAt: "2026-12-28T12:01:00Z" },
    { id: 3, revision: head, deployedAt: "2026-12-28T11:55:00Z" },
    { id: 2, revision: old, deployedAt: "2026-12-28T10:00:00Z" },
    { id: 1, revision: head, deployedAt: "2026-12-28T09:00:00Z" },
  ] });
  const draft = html.split('id="delivery-rollback"')[1]?.split('</section>')[0];
  assert.ok(draft); assert.match(draft, new RegExp(old));
  assert.doesNotMatch(draft, /c{40}/);
  assert.doesNotMatch(draft, /<form\b|data-command=/);
});

function boundDelivery() {
  const sourceFingerprint = "f".repeat(64), buildNumber = 11, digest = "sha256:" + "d".repeat(64);
  const timestampMs = Date.parse("2026-12-28T10:00:00Z");
  const base = "b".repeat(40), tree = "c".repeat(40), build = { number: buildNumber, timestampMs,
    building: false, result: "SUCCESS", stages: [{ id: "test", name: "test" }] };
  const data = { ...snapshot, tasks: [{ ...task, proposal: { candidate: { baseCommitSha: base, treeSha: tree } } }],
    integrations: { jenkins: { configured: true, jobName: "widget/main", sourceFingerprint } } };
  const key = { repo: project.repo, headCommitSha: head, digest, sourceFingerprint, buildNumber, timestampMs };
  const detail = { projectId: project.id, sourceFingerprint, buildNumber, timestampMs, state: "ready" };
  return { data, workspace: { state: "ready", environment: "stage", environments: ["stage"],
    observation: { ...observation, history: [{ id: 1, deployedAt: "2026-12-28T10:55:00Z", revision: head }], receipts: { state: "ready",
      artifact: { ...key, prNumber: 10, baseCommitSha: base, expectedTreeSha: tree, producedAt: "2026-12-28T10:05:00Z" },
      activation: { ...key, revision: head, result: "activated", activatedAt: "2026-12-28T11:00:00Z" },
    } },
    jenkins: { jobName: "widget/main", sourceFingerprint, build, builds: [build], stage: build.stages[0],
      parameters: { ...detail, part: "parameters", metadata: { jobName: "widget/main", commitSha: head } },
      log: { ...detail, part: "logs", stageId: "test", data: { text: "unit log <safe>" } },
    } } };
}
const renderBound = ({data, workspace}) => renderDelivery(data, { taskHref: () => "#tasks", deliveryCanvas: workspace });
test("scoped immutable receipts corroborate output digest and activation independently of Jenkins inputs", () => {
  const html = renderBound(boundDelivery());
  assert.match(html, /制品已核验/); assert.match(html, /已激活/);
  assert.match(html, /sha256:d{64}/);
  assert.match(html, /unit log &lt;safe&gt;/);
});
test("a Hub chart tag cannot establish activation even with a healthy app and matching build receipts", () => {
  for (const matchesProjectRepo of [true, false]) {
    const fixture = boundDelivery();
    const app = fixture.workspace.observation;
    app.matchesProjectRepo = matchesProjectRepo;
    app.history = [];
    assert.match(renderBound(fixture), /已激活/);
    for (const revision of [null, "1.0.17-g84fe2ab2b9b1"]) {
      app.revision = revision;
      const html = renderBound(fixture);
      assert.match(html, /Synced \/ Healthy/);
      assert.match(html, /data-delivery-revision-state="unknown"/);
      assert.match(html, /制品已核验/);
      assert.match(html, /激活未核验/);
      assert.doesNotMatch(html, /已激活|采样时同步且健康/);
    }
  }
});
test("other candidate / build identities or unsafe receipt times never confirm an artifact", () => {
  for (const change of [
    {repo:"other/widget"}, {prNumber:12}, {headCommitSha:old}, {baseCommitSha:head},
    {expectedTreeSha:head}, {sourceFingerprint:"e".repeat(64)}, {buildNumber:12},
    {timestampMs:1}, {digest:"d".repeat(64)}, {producedAt:"2026-12-28T09:59:59Z"},
    {producedAt:"2026-12-29T00:00:00Z"},
  ]) {
    const fixture = boundDelivery();
    Object.assign(fixture.workspace.observation.receipts.artifact, change);
    assert.doesNotMatch(renderBound(fixture), /制品已核验|已激活/);
  }
  for (const change of [{building:true}, {result:"FAILURE"}]) {
    const fixture = boundDelivery();
    Object.assign(fixture.workspace.jenkins.build, change);
    assert.doesNotMatch(renderBound(fixture), /制品已核验|已激活/);
  }
});
test("activation attests the same successful output, build, fresh Argo revision and healthy environment", () => {
  for (const change of [
    {repo:"other/widget"}, {result:"pending"}, {revision:old}, {headCommitSha:old},
    {digest:"sha256:"+"0".repeat(64)}, {sourceFingerprint:"e".repeat(64)}, {buildNumber:12},
    {timestampMs:1}, {activatedAt:"2026-12-28T10:04:59Z"}, {activatedAt:"2026-12-28T12:00:01Z"},
  ]) {
    const fixture = boundDelivery();
    Object.assign(fixture.workspace.observation.receipts.activation, change);
    assert.doesNotMatch(renderBound(fixture), /已激活/);
  }
  for (const change of [{revision:old}, {health:"Degraded"}, {sync:"OutOfSync"}, {reconciledAt:"2026-12-28T10:04:59Z"}]) {
    const fixture = boundDelivery();
    Object.assign(fixture.workspace.observation, change);
    assert.doesNotMatch(renderBound(fixture), /已激活/);
  }
});
test("another project, stage or build cannot donate its log samples or SCM identity", () => {
  for (const change of [{projectId:"other"}, {timestampMs:1}, {sourceFingerprint:"e".repeat(64)}, {buildNumber:42}]) {
    const fixture = boundDelivery();
    Object.assign(fixture.workspace.jenkins.log, change);
    Object.assign(fixture.workspace.jenkins.parameters, change);
    assert.doesNotMatch(renderBound(fixture), /unit log|制品已核验|已激活|本候选构建/);
  }
  const fixture = boundDelivery();
  fixture.workspace.jenkins.log.stageId = "other";
  assert.doesNotMatch(renderBound(fixture), /unit log/);
});
test("a separate GitOps repo requires a trusted activation mapping between candidate and app revisions", () => {
  const fixture = boundDelivery();
  const app = fixture.workspace.observation;
  app.revision = old; app.matchesProjectRepo = false;
  assert.doesNotMatch(renderBound(fixture), /已激活/);
  app.receipts.activation.revision = old;
  app.history[0].revision = old;
  assert.match(renderBound(fixture), /发布回执映射且已激活/);
  assert.match(renderBound(fixture), /data-delivery-revision-state="mapped"/);
  fixture.workspace.asOfMs = Date.parse(at) + 5 * 60_000 + 1;
  assert.doesNotMatch(renderBound(fixture), /已激活/);
  fixture.workspace.asOfMs = Date.parse(at);
  app.revision = "c".repeat(40);
  assert.doesNotMatch(renderBound(fixture), /已激活/);
  app.revision = head; app.receipts.activation = null;
  assert.doesNotMatch(renderBound(fixture), /已激活|采样时同步且健康/);
});
test("reported Argo statuses cannot verify a revision without a current spec comparison", () => {
  for (const verified of [false, undefined]) {
    for (const sameRepo of [true, false]) {
      const fixture = boundDelivery();
      const app = fixture.workspace.observation;
      app.matchesProjectRepo = sameRepo;
      app.comparisonVerified = verified;
      const html = renderBound(fixture);
      assert.match(html, /Synced \/ Healthy/);
      assert.match(html, /比较来源未核验/);
      assert.doesNotMatch(html, /已激活|采样时同步且健康/);
    }
  }
});
test("an activation receipt must cover the current application instance and the most recent deployment", () => {
  const newer = "2026-12-28T11:01:00Z";
  for (const [change, reason] of [
    [{ history: [{ id: 3, revision: head, deployedAt: newer }] }, /激活回执已过期/],
    [{ history: [{ id: 3, revision: old, deployedAt: "2026-12-28T10:58:00Z" }] }, /部署修订不匹配/],
    [{ instanceCreatedAt: newer }, /激活回执已过期/],
    [{ deploymentPending: true }, /部署操作进行中/],
  ]) {
    const fixture = boundDelivery();
    Object.assign(fixture.workspace.observation, change);
    const html = renderBound(fixture);
    assert.doesNotMatch(html, /已激活/);
    assert.match(html, /制品已核验/);
    assert.match(html, reason);
  }
});

test("an optional empty history adds no deployment proof and permits an otherwise fully bound receipt", () => {
  const fixture = boundDelivery();
  fixture.workspace.observation.history = [];
  assert.match(renderBound(fixture), /已激活/);
});

test("each linked Run, PR and CI opens its own local object, with an independent stage status and return path", () => {
  const fixture = boundDelivery();
  const row = fixture.data.tasks[0];
  const proposalHash = "d".repeat(64), policyHash = "3".repeat(64);
  row.proposal = { ...row.proposal, version: 2, id: "proposal-a", contentHash: proposalHash,
    candidate: { ...row.proposal.candidate, version: 2 } };
  row.deliveryBinding = { ...row.deliveryBinding, policyHash };
  row.verification = { schemaVersion: 1, provider: "github", status: "passed", checkedAt: at,
    target: { repo: project.repo, prNumber: 10, headCommitSha: head, baseCommitSha: old,
      expectedTreeSha: "c".repeat(40), proposalId: row.proposal.id, proposalHash, policyHash },
    checks: { pullRequest: "pass", commit: "pass", files: "pass", ci: "pass" },
    statuses: [{ context: "fixture/check", state: "success", updatedAt: at, id: 771 }] };
  const html = renderBound(fixture);
  for (const [kind, detail] of [["run", "widget/main"], ["pr", "team/widget #10"], ["ci", "fixture/check"]]) {
    assert.match(html, new RegExp('data-delivery-entry="' + kind + '"[^>]*popovertarget="delivery-' + kind + '"'));
    const fragment = html.split('id="delivery-' + kind + '"')[1]?.split("</section>")[0];
    assert.ok(fragment?.includes(detail));
    assert.ok(fragment.includes('id="back-delivery-' + kind + '"'));
    assert.doesNotMatch(fragment, /href="https?:|data-command=/);
  }
  row.verification.target = { ...row.verification.target, headCommitSha: old };
  const ci = renderBound(fixture).split('id="delivery-ci"')[1].split("</section>")[0];
  assert.match(ci, /回执已过期/); assert.doesNotMatch(ci, /fixture\/check/);
});
test("unlinked records keep labeled disabled controls and other-repo PRs cannot navigate", () => {
  const html = renderDelivery({ ...snapshot, tasks: [] }, { taskHref: () => "#tasks" });
  for (const kind of ["run", "pr", "ci"]) assert.match(html, new RegExp('data-delivery-entry="' + kind + '"[^>]*disabled'));
  const fixture = boundDelivery();
  fixture.data.tasks[0].task = { ...task.task, payload: { repo: "other/widget" } };
  assert.match(renderBound(fixture), /data-delivery-entry="pr"[^>]*disabled/);
  fixture.data.tasks[0].task = { ...task.task, payload: { repo: project.repo } };
  fixture.workspace.jenkins.parameters.metadata.commitSha = old;
  const run = renderBound(fixture).split('id="delivery-run"')[1].split("</section>")[0];
  assert.match(run, /其他版本构建/);
});

for (const delay of [0, 750, 1000, 2000]) {
  test(`activation includes the ${delay} ms environment request in its five-minute window`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { data, workspace } = boundDelivery();
    const { jenkins, observation } = workspace;
    observation.reconciledAt = "2026-12-28T11:55:01Z";
    let elapsed = 100, reads = 0, renders = 0;
    const controller = createDeliveryCanvasController({
      elapsed: () => elapsed,
      render() { renders++; },
      async read(action, { query }) {
        if (action === "jenkinsBuildsRead") return {
          projectId: project.id, jobName: jenkins.jobName, sourceFingerprint: jenkins.sourceFingerprint,
          state: "ready", items: jenkins.builds,
        };
        if (query.part) return {
          ...jenkins.parameters, part: query.part, stageId: query.stageId ?? null,
          state: query.part === "parameters" ? "ready" : "no-data",
        };
        reads++;
        if (!query.environment) return { projectId: project.id, repo: project.repo, environments: ["stage"] };
        elapsed += delay;
        return observation;
      },
    });
    controller.bind(data);
    t.after(() => controller.bind(null));
    await controller.refresh();
    const page = () => renderBound({ data, workspace: controller.state() });
    assert.equal(page().includes("已激活"), delay <= 1000);
    const before = renders;
    if (delay <= 1000) {
      const left = 1000 - delay;
      elapsed += left;
      t.mock.timers.tick(left);
      assert.match(page(), /已激活/);
      elapsed += 2;
      t.mock.timers.tick(2);
      assert.equal(renders, before + 1);
    }
    assert.doesNotMatch(page(), /已激活/);
    assert.match(page(), /对账已过期/);
    assert.equal(reads, 2);
  });
}
