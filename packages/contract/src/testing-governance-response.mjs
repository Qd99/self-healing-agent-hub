import { record, text, nonempty, integer, positiveInteger, boundedText, one, check } from "./response-primitives.mjs";

function governanceResponse(v) {
  check(nonempty(v.projectId) && boundedText(v.projectId,160) && nonempty(v.repo) && boundedText(v.repo,300));
  const summary = row => record(row) && text(row.batchId) && /^batch:[0-9a-f]{64}$/.test(row.batchId)
    && positiveInteger(row.revision) && row.revision <= 1000 && (row.requirementRef === null || boundedText(row.requirementRef,300))
    && one(row.readiness,["needs-input","ready"]) && integer(row.gapCount);
  if (Array.isArray(v.items)) {
    check(positiveInteger(v.page) && positiveInteger(v.pageSize) && v.pageSize <= 50 && integer(v.total)
      && v.items.length <= v.pageSize && v.items.every(summary));
    return;
  }
  check(summary(v) && ["sourceDigest","ledgerDigest","knowledgeDigest","planDigest"].every(k=>text(v[k]) && /^[a-f0-9]{64}$/.test(v[k]))
    && Array.isArray(v.steps) && v.steps.length === 8 && Array.isArray(v.gaps) && v.gaps.every(record)
    && Array.isArray(v.cases) && v.cases.every(record) && v.executionReceipt === null && v.cleanupReceipt === null);
  for (const [index,s] of v.steps.entries()) {
    check(record(s) && s.step === index+1 && Array.isArray(s.items) && s.items.every(record));
    for (const k of ["externalSources","adoptions"])
      if (s[k] !== undefined) check(Array.isArray(s[k]) && s[k].every(record));
  }
}

export { governanceResponse };
