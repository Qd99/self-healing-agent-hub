/**
 * P0.2a: deterministic adoption ledger over a bounded, trusted in-memory
 * catalogue. No traversal, fetcher, tool dispatch, storage or model call.
 */
import { createHash } from "node:crypto";
import { array, bad, digest, hex, identifier, integer, obj, one, text } from "./advanced-model.mjs";

const limit = 4 * 1024 * 1024;
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const rawDigest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const day = (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)
  && Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v;
function hasAsciiControl(value) {
  for (const char of value) {
    const code = char.codePointAt(0);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}
const validPath = (v) => typeof v === "string" && v.length > 0 && v.length <= 512 && v.isWellFormed()
  && !/[\\:%?#]/u.test(v) && !hasAsciiControl(v)
  && v.split("/").every((p) => p && ![".", "..", ".git", ".ssh"].includes(p.toLowerCase()));
const versions = (v) => [...new Set(array(v ?? [], 128).map((n) => integer(n, 1, 1e9)))].sort((a, b) => a - b);

function pin(r) {
  obj(r);
  if (!day(r.asOf)) bad("需冻结有效的参考日期。");
  const allowedPaths = [...new Set(array(r.allowedPaths, 128).map((v) => {
    if (typeof v !== "string" || !validPath(v.endsWith("/") ? v.slice(0, -1) : v)) bad("无效的来源范围。");
    return text(v, 512);
  }))].sort();
  const b = obj(r.budget);
  return {
    projectId: text(r.projectId, 160), repo: text(r.repo, 300),
    requirementRef: text(r.requirementRef, 300),
    revision: typeof r.revision === "number" ? integer(r.revision, 1, 1e9) : text(r.revision, 160),
    contractHash: hex(r.contractHash, 64), baselineSha: hex(r.baselineSha, 40), treeSha: hex(r.treeSha, 40),
    title: text(r.title, 300), asOf: r.asOf, ruleVersion: identifier(r.ruleVersion, 120), allowedPaths,
    budget: { perFileBytes: integer(b.perFileBytes, 0, limit), totalReadBytes: integer(b.totalReadBytes, 0, 8 * limit),
      contextBytes: integer(b.contextBytes, 0, limit) },
  };
}

// The locator describes the origin only. Its digest/length describe the
// independently supplied UTF-8 excerpt, never the entire origin Git blob.
export const MAX_FRAGMENT_BYTES = 512;
export const sourceLineCount = (s) => s.replace(/\n$/, "").split("\n").length;
export function fragmentMetadata(row) {
  const { originBlobRef, originSizeBytes, lineStart, lineEnd, fragmentDigest, fragmentBytes } = row;
  if (row.kind !== "fragment" || typeof originBlobRef !== "string" || !/^[a-f0-9]{40}$/.test(originBlobRef)
    || /^0+$/.test(originBlobRef) || typeof fragmentDigest !== "string" || !/^[a-f0-9]{64}$/.test(fragmentDigest)
    || /^0+$/.test(fragmentDigest) || ![originSizeBytes, lineStart, lineEnd, fragmentBytes].every(Number.isSafeInteger)
    || fragmentBytes < 1 || lineStart < 1 || lineEnd < lineStart || lineEnd - lineStart >= fragmentBytes
    || originSizeBytes - fragmentBytes < lineStart - 1) return null;
  return { kind: "fragment", originBlobRef, originSizeBytes, lineStart, lineEnd, fragmentDigest, fragmentBytes };
}
export const matchesSourceRole = (slot, row) => !slot.sourceRole || (slot.sourceRole === row.sourceRole
  && (slot.sourceRole !== "approved-requirement" || row.status === "approved"));

function orderPlan(rows) {
  const seen = new Set();
  return array(rows, 256).map((row) => {
    const p = obj(row), step = integer(p.step, 2, 7), key = identifier(p.key), id = JSON.stringify([step, key]);
    if (seen.has(id) || typeof p.required !== "boolean") bad("来源计划项无效或重复。");
    seen.add(id);
    return { step, key, required: p.required, priority: integer(p.priority, 0, 1e6),
      mode: one(p.mode, ["full", "section", "metadata"]), template: identifier(p.template),
      ...(p.sourceRole == null ? {} : { sourceRole: identifier(p.sourceRole) }) };
  }).sort((a, b) => a.step - b.step || a.priority - b.priority || compare(a.key, b.key));
}

function catalogue(request, sources, wanted) {
  const byKey = new Map();
  for (const row of array(sources, 1000)) {
    if (!row || row.projectId !== request.projectId || row.repo !== request.repo
      || row.baselineSha !== request.baselineSha || row.treeSha !== request.treeSha
      || !wanted.has(row.key) || !validPath(row.path) || sensitive(row.path)
      || !request.allowedPaths.some((p) => p.endsWith("/") ? row.path.startsWith(p) : row.path === p)) continue;
    // No body (including a section) is consulted when forming or sorting descriptors.
    const fragment = row.kind === "fragment" ? fragmentMetadata(row) : null;
    if (row.kind === "fragment" && !fragment) continue;
    const meta = {
      ...(fragment ?? {}), ...(row.sourceRole == null ? {} : { sourceRole: identifier(row.sourceRole) }),
      key: row.key, path: text(row.path, 512), version: integer(row.version, 1, 1e9),
      ...(row.step === undefined ? {} : { step: integer(row.step, 2, 7) }),
      contentDigest: fragment?.fragmentDigest ?? hex(row.contentDigest, 64),
      byteLength: fragment?.fragmentBytes ?? integer(row.byteLength, 0, Number.MAX_SAFE_INTEGER),
      status: identifier(row.status, 60), date: day(row.date) ? row.date : "unknown",
      effectiveFrom: row.effectiveFrom == null ? null : day(row.effectiveFrom) ? row.effectiveFrom : "unknown",
      effectiveTo: row.effectiveTo == null ? null : day(row.effectiveTo) ? row.effectiveTo : "unknown",
      applicable: row.applicable === undefined || row.applicable === true ? true : row.applicable === false ? false : null,
      supersedes: versions(row.supersedes),
      location: row.section && Number.isSafeInteger(row.section.startLine) && Number.isSafeInteger(row.section.endLine)
        && row.section.startLine > 0 && row.section.endLine >= row.section.startLine
        ? [row.section.startLine, row.section.endLine] : null,
      metadataOnly: row.metadataOnly === true || row.sensitive === true || /(?:^|\/)\.env(?:\.|$)|\.(?:pem|p12|pfx|key)$/i.test(row.path),
    };
    const entries = byKey.get(row.key) ?? [];
    entries.push({ meta, row });
    byKey.set(row.key, entries);
  }
  for (const entries of byKey.values()) {
    entries.sort((a, b) => a.meta.version - b.meta.version || compare(digest(a.meta), digest(b.meta)));
  }
  return byKey;
}

function startsAt(m) {
  const date = m.date === "unknown" ? "" : m.date;
  return m.effectiveFrom && m.effectiveFrom > date ? m.effectiveFrom : date;
}

function notStarted(m, step, asOf) {
  if (m.applicable !== true) return "不适用或适用范围未明确";
  if (!(step === 5 ? m.status === "approved" : ["approved", "available"].includes(m.status))) return "来源状态未生效或未批准";
  if (m.effectiveFrom === "unknown" || m.effectiveTo === "unknown" || (step === 5 && m.date === "unknown")) return "生效日期不确定";
  const start = startsAt(m);
  if (m.effectiveTo && m.effectiveTo < start) return "有效区间不成立";
  if (start > asOf) return "参考日期尚未生效";
  return null;
}

function decide(entries, step, asOf) {
  const why = new Map(), eligible = [], effectiveDecisions = [];
  for (const entry of entries) {
    const { meta } = entry;
    const whyNot = notStarted(meta, step, asOf);
    if (whyNot) {
      why.set(entry, whyNot);
      continue;
    }
    // An approved decision can retire a version permanently, even after its
    // own effective interval ends. Its expiry is not a reinstatement.
    if (step === 5) effectiveDecisions.push(entry);
    if (meta.effectiveTo && meta.effectiveTo < asOf) why.set(entry, "适用期已结束");
    else eligible.push(entry);
  }
  const seen = new Set();
  for (const { meta } of entries) {
    if (seen.has(meta.version)) return { why, selected: null, reason: "同一来源版本不唯一" };
    seen.add(meta.version);
  }
  const successors = step === 5 ? effectiveDecisions : eligible;
  const candidates = eligible.filter((entry) => {
    const { meta } = entry;
    const retired = successors.some(({ meta: next }) => next.version > meta.version
      && next.supersedes.includes(meta.version) && startsAt(next) >= startsAt(meta));
    if (retired) why.set(entry, "已由生效的后继版本明确替代");
    return !retired;
  });
  if (candidates.length === 1) return { why, selected: candidates[0] };
  if (candidates.length > 1 && candidates.every((c) => c.meta.contentDigest === candidates[0].meta.contentDigest)) {
    return { why, selected: candidates.at(-1) };
  }
  return { why, selected: null, reason: candidates.length ? "适用来源冲突且无明确承继关系" : "无可采纳的有效来源" };
}

// Older trusted catalogues describe a key across all steps. An adapter can
// instead supply different materializations of that key for individual steps.
function slotChoice(byKey, slot, asOf) {
  const entries = (byKey.get(slot.key) ?? []).filter(({ meta }) => (meta.step === undefined || meta.step === slot.step)
    && matchesSourceRole(slot, meta));
  const choice = decide(entries, slot.step, asOf);
  if (!entries.length && slot.sourceRole) choice.reason = "缺少所需角色的已授权来源：" + slot.sourceRole;
  return { entries, choice };
}

// Perform the very same metadata verdict before an adapter spends read budget.
export function selectPinnedSource(request, slot, descriptors) {
  const byKey = catalogue(request, descriptors, new Set([slot.key]));
  const { entries, choice } = slotChoice(byKey, slot, request.asOf);
  return { selected: choice.selected?.row ?? null, reason: choice.reason,
    contenders: choice.selected ? [] : entries.filter((e) => !choice.why.has(e)).map((e) => e.row) };
}

const emptyRead = () => ({ readState: "unread", readBytes: 0, injectedBytes: 0, executionState: "not-run" });
const failure = (reason, readBytes = 0) => ({ ...emptyRead(), readState: "unavailable", readBytes, decision: "unknown", reason });
const sensitive = (value) => /(?:-----BEGIN [^\n]*PRIVATE KEY-----|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|bearer\s+\S+|(?:password|secret|token|api[_-]?key)\s*[:=]\s*\S+)/i.test(value);

// Only an actual verified file or registered fragment from the trusted loader
// gets a shareable physical budget identity. Legacy in-memory rows retain
// their original per-view accounting (including independently supplied excerpts).
function physicalRead(row, meta) {
  const a = row.acquisition;
  if (!a || !["projectId", "repo", "baselineSha", "treeSha", "sourceKey", "path", "contentDigest"]
    .every((k) => typeof a[k] === "string" && a[k] === row[k]) || a.contentDigest !== meta.contentDigest
    || a.readBytes !== meta.byteLength || !Number.isSafeInteger(a.reservedThrough) || a.reservedThrough < a.readBytes) return null;
  const fragment = meta.kind === "fragment";
  if (fragment ? !Object.entries(fragmentMetadata(meta)).every(([k, v]) => a[k] === v)
    : a.kind === "fragment" || typeof a.blobSha !== "string" || a.blobSha !== row.blobSha || !/^[0-9a-f]{40}$/.test(a.blobSha)) return null;
  const identity = fragment ? [a.kind, a.originBlobRef, a.lineStart, a.lineEnd] : a.blobSha;
  return { key: JSON.stringify([a.sourceKey, a.path, identity, a.contentDigest, a.readBytes]), through: a.reservedThrough };
}

function receipt({ meta, row }, plan, budget, used) {
  if (plan.step === 6 && plan.mode !== "metadata") return failure("既有测试仅登记元数据");
  if (plan.mode === "metadata") return { ...emptyRead(), readState: "metadata", decision: "adopted", reason: "仅记录来源元数据，未执行" };
  if (meta.metadataOnly) return failure("此来源只允许读取元数据");
  const physical = physicalRead(row, meta);
  const fragment = meta.kind === "fragment";
  if (fragment && (plan.mode !== "section" || !physical || meta.fragmentBytes > MAX_FRAGMENT_BYTES)) {
    return failure("只允许使用限额内、已核对的固定片段，不能作为整份文件");
  }
  if (row.acquisition != null && !physical) return failure("物理读取回执与冻结来源不一致");
  const additional = physical && !used.files.has(physical.key) ? meta.byteLength : 0;
  const spent = Math.max(used.unique + additional, used.through, physical?.through ?? 0);
  const remaining = budget.totalReadBytes - spent - used.read;
  const max = physical ? Math.min(meta.byteLength, budget.perFileBytes) : Math.min(budget.perFileBytes, remaining);
  const over = () => ({ ...failure("读取超过单项或累计字节预算"), readState: plan.required ? "required-unread" : "unread" });
  if (physical && (remaining < 0 || meta.byteLength > budget.perFileBytes)) return over();
  const section = plan.mode === "section";
  if (!section && meta.byteLength > max) return over();
  const part = section ? row.section : null;
  if (section && (!part || !Number.isSafeInteger(part.startLine) || !Number.isSafeInteger(part.endLine)
    || part.startLine < 1 || part.endLine < part.startLine)) return failure("片段缺少有效行号");
  const value = section ? part.text : row.content;
  if (typeof value !== "string" || !value.length) return failure("未提供所需的文本字节");
  if (value.length > max) return over();
  const size = Buffer.byteLength(value, "utf8");
  if (size > max) return over();
  if (physical) {
    used.files.add(physical.key); used.unique += additional; used.through = Math.max(used.through, physical.through);
  } else used.read += size;
  if (!value.isWellFormed() || value.includes("\0") || sensitive(value)) return failure("内容不可作为可公开引用的 UTF-8 文本", size);
  const bytes = Buffer.from(value, "utf8");
  const observedDigest = rawDigest(bytes);
  if (!section && (size !== meta.byteLength || observedDigest !== meta.contentDigest)) return failure("全文与冻结清单不一致", size);
  if (section && (size > meta.byteLength || (part.contentDigest != null && part.contentDigest !== observedDigest)
    || sourceLineCount(value) !== part.endLine - part.startLine + 1
    || (fragment && (size !== meta.fragmentBytes || observedDigest !== meta.fragmentDigest
      || part.startLine !== meta.lineStart || part.endLine !== meta.lineEnd)))) {
    return failure("片段与来源位置不一致", size);
  }
  let count = Math.min(size, budget.contextBytes - used.context);
  // Digest the selected UTF-8 context prefix, without retaining its text in the ledger.
  while (count > 0 && count < size && (bytes[count] & 0xc0) === 0x80) count--;
  used.context += count;
  return { readState: plan.mode, readBytes: size, injectedBytes: count, executionState: "not-run",
    ...(physical ? { sourceKey: row.sourceKey, ...(fragment ? {} : { blobSha: row.blobSha }), reservedThrough: physical.through } : {}),
    observedDigest, contextDigest: rawDigest(bytes.subarray(0, count)),
    ...(section ? { startLine: part.startLine, endLine: part.endLine } : {}),
    decision: "adopted", reason: section ? "已读取指定片段，非全文" : "已读取并核对全文" };
}

/** The returned receipts are local plan data, not live source or execution attestations. */
export function buildSourceLedger(request, sourcePlan, availableSources) {
  const frozen = pin(request), plan = orderPlan(sourcePlan), byKey = catalogue(frozen, availableSources, new Set(plan.map((p) => p.key)));
  const steps = Array.from({ length: 8 }, (_, i) => ({ step: i + 1, items: [] }));
  steps[0].request = frozen;
  steps[6].externalSources = ["zentao-closed-bugs", "github-pr-issues", "grafana"].map((key) => ({ key, status: "not-configured" }));
  const gaps = [], used = { read: 0, context: 0, unique: 0, through: 0, files: new Set() };
  for (let step = 2; step <= 7; step++) {
    const slots = plan.filter((p) => p.step === step), items = steps[step - 1].items;
    if (!slots.length) gaps.push({ step, key: null, required: true, reason: "缺少本步骤检索计划" });
    for (const slot of slots) {
      const { entries, choice } = slotChoice(byKey, slot, frozen.asOf);
      let gapReason = choice.reason;
      if (!entries.length) items.push({ key: slot.key, version: null, path: null, date: "unknown", template: slot.template,
        ...emptyRead(), readState: slot.required ? "required-unread" : "unread", decision: "unknown", reason: gapReason });
      for (const entry of entries) {
        const read = entry === choice.selected ? receipt(entry, slot, frozen.budget, used) : {
          ...emptyRead(), decision: choice.why.has(entry) || choice.selected ? "rejected" : "unknown",
          reason: choice.why.get(entry) ?? (choice.selected ? "非当前适用版本" : choice.reason),
        };
        items.push({ ...entry.meta, template: slot.template, ...read });
        if (entry === choice.selected && read.decision !== "adopted") gapReason = read.reason;
      }
      if (gapReason) gaps.push({ step, key: slot.key, required: slot.required, reason: gapReason });
    }
  }
  const sources = [...byKey.keys()].sort().flatMap((k) => byKey.get(k).map(({ meta }) => meta));
  const sourceDigest = digest({ projectId: frozen.projectId, repo: frozen.repo, baselineSha: frozen.baselineSha, treeSha: frozen.treeSha,
    sources, sections: steps.flatMap((s) => s.items.filter((i) => i.readState === "section")
      .map((i) => [i.key, i.version, i.startLine, i.endLine, i.observedDigest, ...(i.step === undefined ? [] : [i.step])])) });
  steps[7].asOf = frozen.asOf;
  steps[7].adoptions = steps.flatMap((s) => s.items.map(({ key, version, decision, reason }) => ({ step: s.step, key, version, decision, reason })));
  const readiness = gaps.some((g) => g.required) ? "needs-input" : "ready";
  return { steps, gaps, readiness, sourceDigest, ledgerDigest: digest({ request: frozen, plan, sourceDigest, steps, gaps, readiness }) };
}

export { pin as pinSourceRequest, orderPlan as orderSourcePlan, validPath as isSourcePath, sensitive as sensitiveSourceText };
