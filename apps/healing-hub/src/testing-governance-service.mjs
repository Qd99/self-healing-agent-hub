/** Internal draft writer and read-only management projection. No external writer or Runner. */
import { array, bad, integer, one, text } from "./advanced-model.mjs";
import { HealingError } from "./console-store.mjs";
import { appendTestingGovernanceDraft, assertWorkbenchHeadroom, testingGovernanceRecordsForProject } from "./workbench-records.mjs";
import { deriveDraft } from "./testing-governance-model.mjs";
import { buildSourceLedger, isSourcePath, sensitiveSourceText } from "./testing-governance-sources.mjs";

export function createTestingGovernanceService({ store, loadInputs, now = () => new Date() }) {
  if (!store || typeof loadInputs !== "function") throw new TypeError("Trusted governance input loader and store required");
  // The existing store enforces its hard limit. Reuse its fixed configured limit
  // for the shared workbench headroom check without peeking at store internals.
  let storeLimit;
  return {
    async createOrResumeDraft(project, requirementRef, expectedVersion, trigger) {
      const scope = Object.freeze({ id: text(project?.id, 160), repo: text(project?.repo, 300) });
      const ref = text(requirementRef, 300);
      integer(expectedVersion, 0, 1000);
      one(trigger, ["manual", "scan"]);

      // Only the server-injected loader supplies the pinned requirement and
      // bounded catalogue. Never take knowledge or execution claims from it.
      const input = await loadInputs(scope, ref);
      const r = input?.requirementSnapshot;
      if (r?.projectId !== scope.id || r.repo !== scope.repo || r.requirementRef !== ref) {
        bad("需求快照与请求范围不一致。");
      }
      const ledger = buildSourceLedger(r, input.sourcePlan, input.availableSources);
      const requirement = ledger.steps[0].request;
      const selected = [...new Set(array(input.relationKeys, 30).map((k) => text(k, 120)))].sort();
      const knowledgeBudgetBytes = integer(input.budgetBytes ?? 6000, 0, 6000);
      storeLimit ??= (await store.inspect()).storage.bytes.limit;

      // Build against approved knowledge in the same stored revision as the
      // compare-and-append. The store persists its cloned state only on success.
      const saved = await store.transact((state) => {
        const draft = deriveDraft(requirement, selected, {
          records: state.workbenchRecords ?? [], budgetBytes: knowledgeBudgetBytes,
        });
        const at = now().toISOString();
        const outcome = appendTestingGovernanceDraft(state, scope, { ledger, draft, knowledgeBudgetBytes },
          expectedVersion, trigger, at);
        if (outcome.changed) assertWorkbenchHeadroom(state, storeLimit);
        return outcome;
      });
      const { record, duplicate } = saved.value;
      const { ledger: l, draft: d } = record.payload;
      return {
        batchId: record.key, revision: record.version, duplicate,
        readiness: readiness(l, d),
        sourceDigest: l.sourceDigest, ledgerDigest: l.ledgerDigest,
        knowledgeDigest: d.knowledgeDigest, planDigest: d.planDigest,
      };
    },
  };
}

// Public evidence is a projection of a saved, validated record. Do not expose
// the payload, requirement body, knowledge statements, query inputs or receipts
// for real execution/cleanup (not produced by the drafting pipeline).
const label = (v) => typeof v === "string" && v.length > 0 && v.length <= 512
  && !/[\r\n\t\\/]/.test(v) && !sensitiveSourceText(v) ? v : null;
const count = (v) => Number.isSafeInteger(v) && v >= 0 ? v : null;
const hexRef = (v, len) => typeof v === "string" && v.length === len && /^[0-9a-f]+$/.test(v) ? v : null;
const relative = (v) => isSourcePath(v) && !sensitiveSourceText(v) ? v : null;
const reference = (v) => label(v) ?? (typeof v === "string" && !/\s/.test(v) ? relative(v) : null);
const readiness = (ledger, draft) => ledger.readiness === "ready" && draft.cases.length && !draft.gaps.length ? "ready" : "needs-input";

// An issue shorthand is a requirement identifier, not a path or URL.
function requirementReference(v) {
  const issue = typeof v === "string" && v.length <= 300
    && /^([A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+)#[1-9][0-9]*$/.exec(v);
  return issue && relative(issue[1]) ? v : reference(v);
}

function summary(r) {
  const { ledger: l, draft: d } = r.payload;
  return { batchId: r.key, revision: r.version, requirementRef: requirementReference(d.requirement.requirementRef),
    readiness: readiness(l, d), gapCount: l.gaps.length + d.gaps.length };
}

function sourceItem(i) {
  const dto = { key: label(i.key), version: count(i.version), sourceKey: label(i.sourceKey), path: relative(i.path),
    decision: label(i.decision), reason: label(i.reason), readState: label(i.readState),
    readBytes: count(i.readBytes), injectedBytes: count(i.injectedBytes), startLine: count(i.startLine), endLine: count(i.endLine) };
  for (const k of ["kind", "sourceRole", "date", "template", "executionState"]) if (k in i) dto[k] = label(i[k]);
  for (const k of ["originSizeBytes", "byteLength", "fragmentBytes", "reservedThrough"]) if (k in i) dto[k] = count(i[k]);
  for (const k of ["blobSha", "originBlobRef"]) if (k in i) dto[k] = hexRef(i[k], 40);
  for (const k of ["contentDigest", "observedDigest", "contextDigest", "fragmentDigest"]) if (k in i) dto[k] = hexRef(i[k], 64);
  return dto;
}
function detail(r, currentProject) {
  const { ledger: l, draft: d } = r.payload, pin = l.steps[0].request;
  const steps = l.steps.map((s) => {
    const out = { step: s.step, items: s.items.map(sourceItem) };
    if (s.step === 7 && Array.isArray(s.externalSources)) out.externalSources = s.externalSources.map((e) =>
      ({ key: label(e.key), status: label(e.status) }));
    if (s.step === 8 && Array.isArray(s.adoptions)) out.adoptions = s.adoptions.map((e) =>
      ({ step: count(e.step), key: label(e.key), version: count(e.version), decision: label(e.decision), reason: label(e.reason) }));
    return out;
  });
  return { ...summary(r), ...currentProject, baselineSha: hexRef(pin.baselineSha, 40),
    treeSha: hexRef(pin.treeSha, 40), requirementRevision: count(pin.revision) ?? label(pin.revision),
    contractHash: hexRef(pin.contractHash, 64), ruleVersion: label(pin.ruleVersion), asOf: label(pin.asOf),
    sourceDigest: l.sourceDigest, ledgerDigest: l.ledgerDigest, knowledgeDigest: d.knowledgeDigest, planDigest: d.planDigest,
    steps, gaps: [
      ...l.gaps.map((g) => ({ step: count(g.step), key: label(g.key), required: g.required, reason: label(g.reason) })),
      ...d.gaps.map((g) => ({ relationKey: label(g.relationKey), reason: label(g.reason) })),
    ],
    cases: d.cases.map((c) => ({ caseId: label(c.caseId), caseVersion: count(c.caseVersion), relationKey: label(c.relationKey),
      semanticDigest: hexRef(c.semanticDigest, 64), knowledgeRef: c.knowledgeRef ? { key: label(c.knowledgeRef.key),
        version: count(c.knowledgeRef.version), contentDigest: hexRef(c.knowledgeRef.contentDigest, 64) } : null })),
    executionReceipt: null, cleanupReceipt: null };
}

// The management service supplies project from configuration, never from URL
// data. The read path receives no writer, input loader, fetcher or runner.
export function readTestingGovernance(records, project, params) {
  const exact = params.has("batchId") || params.has("revision"), fields = exact ? ["batchId", "revision"] : ["page", "pageSize"];
  if (params.size > fields.length || [...params.keys()].some(k => !fields.includes(k) || params.getAll(k).length !== 1)) bad("只读查询参数无效。");
  const number = (k, fallback, max) => {
    if (!params.has(k) && fallback != null) return fallback;
    const v = params.get(k);
    if (!/^[1-9]\d*$/.test(v ?? "")) bad("只读查询参数无效。");
    return integer(Number(v), 1, max);
  };
  const currentProject = { projectId: label(project.id), repo: reference(project.repo) };
  const rows = testingGovernanceRecordsForProject(records, project);
  if (exact) {
    const id = params.get("batchId"), rev = number("revision", null, 1000);
    if (!/^batch:[a-f0-9]{64}$/.test(id ?? "")) bad("批次引用无效。");
    const found = rows.find(r => r.key === id && r.version === rev);
    if (!found) throw new HealingError(404, "GOVERNANCE_NOT_FOUND", "没有该批次修订的记录。");
    return detail(found, currentProject);
  }
  const requestedPage = number("page", 1, 100000), pageSize = number("pageSize", 20, 50);
  const latest = new Map();
  for (const r of rows) if (!latest.has(r.key) || latest.get(r.key).version < r.version) latest.set(r.key, r);
  const ordered = [...latest.values()].sort((a,b) => b.at.localeCompare(a.at) || a.key.localeCompare(b.key));
  const total = ordered.length, page = Math.min(requestedPage, Math.max(1, Math.ceil(total / pageSize)));
  return { ...currentProject, items: ordered.slice((page-1)*pageSize, page*pageSize).map(summary), total, page, pageSize };
}
