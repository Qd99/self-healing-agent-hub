/**
 * Bounded adapter for an already-authorized offline snapshot. The only body
 * capability is read(opaqueSourceKey): Uint8Array. Never opens a path or URL.
 */
import { createHash } from "node:crypto";
import { array, digest, hex, identifier, integer, text } from "./advanced-model.mjs";
import {
  MAX_FRAGMENT_BYTES, fragmentMetadata, sourceLineCount, matchesSourceRole,
  pinSourceRequest, orderSourcePlan, isSourcePath, sensitiveSourceText, selectPinnedSource,
} from "./testing-governance-sources.mjs";

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const strings = (xs, validate) => [...new Set(array(xs ?? [], 64).map(validate))].sort();
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const blobId = (bytes) => createHash("sha1").update("blob " + bytes.length + "\0").update(bytes).digest("hex");
const fields = ["projectId", "repo", "baselineSha", "treeSha"];
const samePin = (reader, request) => !!reader && fields.every((k) => reader[k] === request[k]);

function slots(requested) {
  const ordered = orderSourcePlan(requested);
  const extra = new Map(requested.map((p) => [JSON.stringify([p.step, p.key]), {
    sourceKeys: strings(p.sourceKeys, (k) => identifier(k)), keywords: strings(p.keywords, (k) => text(k, 200)),
  }]));
  return ordered.map((s) => ({ ...s, ...extra.get(JSON.stringify([s.step, s.key])) }));
}

function descriptor(row, r) {
  if (fields.some((k) => row[k] != null && row[k] !== r[k])) return null;
  if (!isSourcePath(row.path) || sensitiveSourceText(row.path)
      || !r.allowedPaths.some((p) => p.endsWith("/") ? row.path.startsWith(p) : row.path === p)) return null;
  // Only ordinary approved files, not a symlink, remote reference or private material.
  if (row.approved === false || row.sensitive === true || (row.type != null && !["file", "blob"].includes(row.type))
      || (row.mode != null && !["100644", "100755"].includes(row.mode))) return null;
  const fragment = row.kind === "fragment" ? fragmentMetadata(row) : null;
  if (row.kind === "fragment" && (!fragment || !row.sourceRole)) return null;
  const date = (v) => v == null ? undefined : text(v, 32);
  return {
    sourceKey: identifier(row.sourceKey), path: text(row.path, 512), version: integer(row.version, 1, 1e9),
    ...(fragment ? { ...fragment, byteLength: fragment.fragmentBytes, contentDigest: fragment.fragmentDigest }
      : { byteLength: integer(row.byteLength, 0, Number.MAX_SAFE_INTEGER), blobSha: hex(row.blobSha, 40),
        contentDigest: hex(row.contentDigest, 64) }),
    ...(row.sourceRole == null ? {} : { sourceRole: identifier(row.sourceRole) }), businessKeys: strings(row.businessKeys, (k) => identifier(k)),
    status: identifier(row.status, 60), date: date(row.date), effectiveFrom: date(row.effectiveFrom),
    effectiveTo: date(row.effectiveTo), applicable: row.applicable, supersedes: [...new Set(
      array(row.supersedes ?? [], 128).map((n) => integer(n, 1, 1e9)))].sort((a, b) => a - b),
    metadataOnly: row.metadataOnly === true || (row.contentClass != null && row.contentClass !== "ordinary-business") || /(?:^|\/)(?:\.env(?:\.|$)|tests?(?:\/|$))|\.(?:pem|pfx|p12|key)$/i.test(row.path),
  };
}

function index(reader, r, wanted) {
  const result = new Map();
  for (const row of array(reader.files, 1000)) {
    if (!wanted.has(row?.sourceKey)) continue;
    // A key mapping to more than one descriptor is ambiguous; never read it.
    result.set(row.sourceKey, result.has(row.sourceKey) ? null : descriptor(row, r));
  }
  return result;
}

// Versions compete only within a logical business rule. Overlapping aliases
// link revisions; unrelated records are independent even at the same version.
function ruleFamilies(rows) {
  const groups = [];
  for (const row of rows) {
    const keys = new Set(row.businessKeys), members = [row];
    for (let i = groups.length - 1; i >= 0; i--) {
      if (!groups[i].keys.some((key) => keys.has(key))) continue;
      const [other] = groups.splice(i, 1);
      for (const key of other.keys) keys.add(key);
      members.push(...other.members);
    }
    groups.push({ keys: [...keys], members });
  }
  return groups.map((g) => g.members);
}

function matchesLine(body, words) {
  if (!words.length) return null;
  let n = 0;
  for (const line of body.split("\n")) {
    n++;
    if (words.some((s) => line.includes(s))) return { startLine: n, endLine: n, text: line };
  }
  return null;
}

/** Returns transient full/excerpt inputs for buildSourceLedger, plus separate
 * acquisition receipts. Its injectedBytes are decided downstream, not here.
 */
export async function resolvePinnedSources(request, sourcePlan, snapshotReader) {
  const r = pinSourceRequest(request), plan = slots(sourcePlan);
  const gaps = [], readReceipts = [], availableSources = [];
  const gap = (p, reason) => ({ step: p.step, key: p.key, required: p.required, reason });
  const unavailable = () => ({ availableSources: [], readReceipts, gaps: plan.map((p) => gap(p, "固定快照不可用或已变化")) });
  if (!samePin(snapshotReader, r) || !Array.isArray(snapshotReader.files)) return unavailable();
  const wanted = new Set(plan.flatMap((p) => p.sourceKeys));
  const catalogue = index(snapshotReader, r, wanted);
  // The signed hierarchy trusts this bounded, pinned manifest, not links in its text.
  const pin = Object.fromEntries(fields.map((k) => [k, r[k]]));
  const cache = new Map();
  let charged = 0, drift = false;
  function record(slot, d) {
    const row = { step: slot.step, key: slot.key, sourceKey: d.sourceKey, ...pin, path: d.path, version: d.version,
      ...(d.kind === "fragment" ? { ...fragmentMetadata(d), upstreamReadBytes: null } : { blobSha: d.blobSha }),
      ...(d.sourceRole ? { sourceRole: d.sourceRole } : {}),
      contentDigest: d.contentDigest, byteLength: d.byteLength, date: d.date ?? "unknown",
      mode: slot.mode, readBytes: 0, selectedBytes: 0, readState: "metadata", contextState: "not-injected", executionState: "not-run" };
    readReceipts.push(row);
    return row;
  }
  async function acquire(d, log) {
    if (cache.has(d.sourceKey)) {
      const previous = cache.get(d.sourceKey);
      log.readState = previous === null ? "unavailable" : "cached";
      return previous?.body ?? null;
    }
    if (drift || !samePin(snapshotReader, r)) { drift = true; log.readState = "unavailable"; return null; }
    if (d.metadataOnly || typeof snapshotReader.read !== "function" || !d.byteLength) {
      log.readState = "unavailable"; return null;
    }
    const fragment = d.kind === "fragment";
    if ((fragment && d.byteLength > MAX_FRAGMENT_BYTES) || d.byteLength > r.budget.perFileBytes || d.byteLength > r.budget.totalReadBytes - charged) {
      log.readState = "over-budget"; return null;
    }
    // The reader receives one catalogue ID. Reserve the complete registered
    // object: a whole blob for scans, only the supplied bytes for a fragment.
    charged += d.byteLength;
    cache.set(d.sourceKey, null);
    log.readState = "unavailable";
    let value;
    try { value = await snapshotReader.read(d.sourceKey); }
    catch { log.readBytes = null; return null; } // No receipt proves an actual byte count.
    if (!(value instanceof Uint8Array)) { log.readBytes = null; return null; }
    log.readBytes = value.byteLength;
    charged += Math.max(0, value.byteLength - d.byteLength);
    if (!samePin(snapshotReader, r)) { drift = true; return null; }
    if (value.byteLength !== d.byteLength) return null;
    const bytes = Buffer.from(value);
    if (sha256(bytes) !== d.contentDigest || (!fragment && blobId(bytes) !== d.blobSha)) return null;
    let body;
    try { body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { return null; }
    if (!body.length || body.includes("\0") || sensitiveSourceText(body)
      || (fragment && sourceLineCount(body) !== d.lineEnd - d.lineStart + 1)) return null;
    // A single bounded acquisition can supply several logical views. The
    // high-water mark includes work spent scanning earlier non-matches too.
    cache.set(d.sourceKey, { body, acquisition: { ...pin, sourceKey: d.sourceKey, path: d.path,
      ...(fragment ? fragmentMetadata(d) : { blobSha: d.blobSha }),
      contentDigest: d.contentDigest, readBytes: d.byteLength, reservedThrough: charged } });
    log.readState = fragment ? "section" : "verified-full";
    return body;
  }

  for (const slot of plan) {
    if (drift) break;
    if (slot.sourceKeys.some((k) => catalogue.has(k) && catalogue.get(k) === null)) {
      gaps.push(gap(slot, "来源标识不唯一或不属于许可范围")); continue;
    }
    const registered = slot.sourceKeys.map((k) => catalogue.get(k)).filter(Boolean);
    const choices = registered.filter((d) => matchesSourceRole(slot, d)).sort((a, b) => cmp(a.sourceKey, b.sourceKey) || cmp(a.path, b.path));
    if (registered.length && !choices.length && slot.sourceRole) {
      gaps.push(gap(slot, "已登记文档不能替代所需来源角色：" + slot.sourceRole)); continue;
    }
    const explicit = choices.filter((d) => d.businessKeys.includes(slot.key) || d.sourceKey === slot.key);
    // A missing/unread explicit match is not replaced by a superficially similar document.
    const candidates = explicit.length ? explicit : (slot.keywords.length && slot.mode !== "metadata" ? choices : []);
    let matched = false;
    const chosen = [];
    const projectSource = (d) => {
      const { businessKeys, ...ref } = d;
      void businessKeys;
      return { ...ref, ...pin, key: slot.key, step: slot.step };
    };
    const families = explicit.length ? [explicit] : slot.step === 5 ? ruleFamilies(candidates) : candidates.map((d) => [d]);
    const authority = new Map();
    for (const family of families) {
      const verdict = selectPinnedSource(r, slot, family.map(projectSource));
      for (const d of family) authority.set(d, { family, ...verdict });
    }
    for (const d of candidates) {
      const { family, selected, contenders, reason } = authority.get(d);
      const log = record(slot, d);
      const source = projectSource(d);
      if (!selected && explicit.length) { gaps.push(gap(slot, reason)); break; }
      if (selected ? selected.sourceKey !== d.sourceKey : !contenders.some((s) => s.sourceKey === d.sourceKey)) {
        if (explicit.length) chosen.push(source);
        continue;
      }
      if (slot.mode === "metadata") { chosen.push(source); matched = true; continue; }
      if (d.kind === "fragment" && slot.mode !== "section") {
        gaps.push(gap(slot, "登记内容仅为定位片段，不能满足全文要求")); break;
      }
      if (slot.step === 6 || d.metadataOnly) {
        log.readState = "metadata-only";
        gaps.push(gap(slot, "来源仅允许元数据，无法提供所需正文"));
        if (explicit.length) chosen.push(source);
        break;
      }
      const body = await acquire(d, log);
      if (body === null) {
        gaps.push(gap(slot, log.readState === "over-budget" ? "读取整份来源超过冻结预算" : "未取得与冻结清单一致的普通文本"));
        if (explicit.length) chosen.push(source);
        break;
      }
      // A registered piece already has a locator. An explicit business key
      // needs no generated search/range; any supplied keywords still must match.
      const needMatch = !explicit.length || (slot.mode === "section" && (d.kind !== "fragment" || slot.keywords.length > 0));
      const line = needMatch ? matchesLine(body, slot.keywords) : null;
      if (needMatch && !line) {
        if (!explicit.length) continue;
        gaps.push(gap(slot, "业务键命中但未定位到所需片段"));
        break;
      }
      // A keyword match identifies the rule, not its authority. An ambiguous
      // matching family cannot be resolved by choosing whichever body came first.
      if (!selected) { gaps.push(gap(slot, reason)); break; }
      if (!explicit.length) chosen.push(...family.filter((v) => v !== d).map(projectSource));
      source.acquisition = cache.get(d.sourceKey).acquisition;
      if (slot.mode === "section") {
        source.section = d.kind === "fragment"
          ? { text: body, startLine: d.lineStart, endLine: d.lineEnd, contentDigest: d.fragmentDigest }
          : { ...line, contentDigest: sha256(Buffer.from(line.text, "utf8")) };
        log.selectedBytes = Buffer.byteLength(source.section.text, "utf8");
        log.startLine = source.section.startLine; log.endLine = source.section.endLine;
      } else {
        source.content = body; log.selectedBytes = d.byteLength;
      }
      log.match = explicit.length ? "business-key" : "literal";
      chosen.push(source);
      matched = true;
      if (!explicit.length) break; // First literal hit in deterministic document/line order.
    }
    if (!matched && !gaps.some((g) => g.step === slot.step && g.key === slot.key)) {
      gaps.push(gap(slot, "已批准的有限清单中未找到所需来源或片段"));
    }
    // Preserve version/retirement metadata, but never let a partially read set of
    // explicit candidates yield a successful slot in the downstream ledger.
    const blocked = gaps.some((g) => g.step === slot.step && g.key === slot.key);
    availableSources.push(...(blocked ? (explicit.length ? explicit.map(projectSource) : []) : chosen));
  }
  if (drift || !samePin(snapshotReader, r) || !Array.isArray(snapshotReader.files)) return unavailable();
  // Check the manifest after asynchronous reads too, even if the top-level Git
  // ref did not move. Ordering of equivalent entries has no significance.
  const after = index(snapshotReader, r, wanted);
  if ([...wanted].some((k) => digest(catalogue.get(k) ?? null) !== digest(after.get(k) ?? null))) return unavailable();
  return { availableSources, readReceipts, gaps };
}
