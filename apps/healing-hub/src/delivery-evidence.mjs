import { createHash } from "node:crypto";
import { verificationTarget } from "./github-verification.mjs";
import { isDeliveryBuildRef, isDeliveryName, isDeliveryRevision } from "../../../packages/contract/src/validate.mjs";

const files = ["SHA", "TREE", "PACKAGER_SHA", "behavior.json", "release/deploy.yaml", "release/runtime.tgz"];
const channels = ["builds", "archives", "targets", "observations"];
const maxScopedRows = 64;
const maxRawRows = 4096 + maxScopedRows;
const sha = (s) => typeof s === "string" && /^[0-9a-f]{40}$/i.test(s);
const digest = (s) => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);
const bytes = (v, max) => v instanceof Uint8Array && v.byteLength > 0 && v.byteLength <= max &&
  !(v.buffer instanceof SharedArrayBuffer);
const decode = (v) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(v);
const unknown = (reason) => ({ mode: "fixture", artifacts: [], environments: [], reasons: [reason] });
const refKey = (ref) => isDeliveryBuildRef(ref)
  ? JSON.stringify([ref.sourceFingerprint, ref.jobName, ref.buildNumber]) : null;
const sameFields = (a, b) => !!b && Object.keys(a).every((key) => a[key] === b[key]);

function instant(value) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value)) return NaN;
  const ms = Date.parse(value);
  const day = value.slice(0, 10);
  return Number.isFinite(ms) && new Date(day).toISOString().slice(0, 10) === day ? ms : NaN;
}

function scopedFacts(input, binding) {
  const scoped = {};
  for (const key of channels) {
    const rows = input?.[key];
    if (!Array.isArray(rows) || rows.length > maxRawRows) return null;
    scoped[key] = [];
    const count = rows.length;
    for (let i = 0; i < count; i++) {
      const row = rows[i];
      if (row?.binding?.projectScope !== binding.projectScope || row.binding.taskId !== binding.taskId ||
          !sameFields(binding.target, row.binding.target)) continue;
      if (scoped[key].length === maxScopedRows) return null;
      scoped[key].push(row);
    }
  }
  return scoped;
}

// Checksums describe bytes, while the separate build inventory establishes their origin.
function checkArchive(members, build, target, checkedAt) {
  if (!members || typeof members !== "object" || Reflect.ownKeys(members).length !== 7 ||
      ![...files, "SHA256SUMS"].every((name) => Object.hasOwn(members, name)))
    return "archive-incomplete";
  if (!bytes(members.SHA256SUMS, 1024) ||
      !files.every((name) => bytes(members[name], name.endsWith(".tgz") ? 4 * 1024 * 1024 : 64 * 1024)))
    return "archive-incomplete";
  const sums = new Map();
  let inventory;
  try { inventory = decode(members.SHA256SUMS); } catch { return "checksum-inventory"; }
  for (const line of inventory.replace(/\n$/, "").split("\n")) {
    const match = /^([0-9a-f]{64}) {2}([A-Za-z0-9./_]+)$/.exec(line);
    if (!match || !files.includes(match[2]) || sums.has(match[2])) return "checksum-inventory";
    sums.set(match[2], match[1]);
  }
  if (sums.size !== files.length) return "checksum-inventory";
  for (const name of files) {
    const actual = createHash("sha256").update(members[name]).digest("hex");
    if (actual !== sums.get(name)) return "checksum-mismatch";
    if (name === "release/runtime.tgz" && actual !== build.runtimeSha256) return "build-mismatch";
  }
  const revision = (name) => Buffer.from(members[name]).toString("latin1").replace(/\n$/, "");
  if (revision("SHA") !== target.headCommitSha || revision("TREE") !== target.expectedTreeSha)
    return "candidate-mismatch";
  if (!sha(build.packagerSha) || revision("PACKAGER_SHA") !== build.packagerSha) return "packager-mismatch";
  let behavior;
  try { behavior = JSON.parse(decode(members["behavior.json"])); } catch { return "behavior-invalid"; }
  if (behavior?.mode !== "fixture" || behavior.accepted !== true) return "behavior-invalid";
  const { sourceFingerprint, jobName, buildNumber } = build.ref;
  return { ref: { sourceFingerprint, jobName, buildNumber }, productSha: target.headCommitSha,
    treeSha: target.expectedTreeSha, packagerSha: build.packagerSha,
    runtimeSha256: sums.get("release/runtime.tgz"), checkedAt };
}

function agreesWithBuild(record, build, artifact) {
  return record.archivedAt === build.archivedAt &&
    (record.packagerSha === undefined || record.packagerSha === artifact.packagerSha) &&
    (record.runtimeSha256 === undefined || record.runtimeSha256 === artifact.runtimeSha256);
}

function selectedManifest(selection, artifact, yaml) {
  if (!isDeliveryRevision(selection.revision)) return "target-unpinned";
  if (!bytes(selection.manifest, 64 * 1024)) return "target-manifest-invalid";
  let doc;
  try {
    doc = yaml.load(decode(selection.manifest), { schema: yaml.JSON_SCHEMA, maxDepth: 32, maxTotalMergeKeys: 0 });
  } catch { return "target-manifest-invalid"; }
  if (doc?.apiVersion !== "apps/v1" || doc.kind !== "Deployment" || !isDeliveryName(doc.metadata?.name))
    return "target-manifest-invalid";
  const annotations = doc.spec?.template?.metadata?.annotations;
  if (annotations?.["hub.source/revision"] !== artifact.productSha) return "target-product-mismatch";
  if (annotations["hub.source/sha256"] !== artifact.runtimeSha256) return "target-digest-mismatch";
}

// Choose by time before interpreting the result. Equal-time competing records are ambiguous.
function latest(rows, field, since, until) {
  let newest;
  let time = -Infinity;
  for (const row of rows) {
    const at = instant(row[field]);
    if (!Number.isFinite(at)) return null;
    if (at < since || at > until || at < time) continue;
    newest = at === time ? null : row;
    time = at;
  }
  return newest;
}

function runtimeFor(selection, build, artifact, observations, until) {
  const latestRun = latest(observations.filter((o) =>
    o.environment === selection.environment && o.application === selection.application),
  "observedAt", instant(selection.selectedAt), until);
  if (!latestRun || latestRun.ready !== true || refKey(latestRun.ref) !== refKey(artifact.ref) ||
      !agreesWithBuild(latestRun, build, artifact) || latestRun.runtimeSha256 !== artifact.runtimeSha256 ||
      !isDeliveryRevision(latestRun.revision) || !sameFields(selection.revision, latestRun.revision))
    return { state: "unverified" };
  return { state: "verified", revision: { ...latestRun.revision }, runtimeSha256: latestRun.runtimeSha256,
    observedAt: latestRun.observedAt };
}

function uniqueInstances(records) {
  const instances = new Map();
  for (const record of records) {
    const key = refKey(record.ref);
    instances.set(key, key && !instances.has(key) ? record : null);
  }
  return instances;
}

function evaluate(facts, binding, since, generatedAt, yaml) {
  const reasons = new Set();
  const verified = new Map();
  const until = instant(generatedAt);
  const builds = uniqueInstances(facts.builds);
  let size = 0;
  for (const [key, archive] of uniqueInstances(facts.archives)) {
    const build = builds.get(key);
    if (!build || !archive) {
      reasons.add("build-mismatch");
      continue;
    }
    const archived = instant(build.archivedAt);
    if (!(archived >= since && archived <= until)) {
      reasons.add("build-time-invalid");
      continue;
    }
    for (const name of [...files, "SHA256SUMS"]) {
      const member = archive.members?.[name];
      if (member instanceof Uint8Array) size += member.byteLength;
    }
    if (size > 8 * 1024 * 1024) return unknown("evidence-limit");
    const artifact = checkArchive(archive.members, build, binding.target, generatedAt);
    if (typeof artifact === "string") reasons.add(artifact);
    else if (!agreesWithBuild(archive, build, artifact)) reasons.add("build-mismatch");
    else verified.set(key, { artifact, build });
  }

  const groups = new Map();
  for (const s of facts.targets) {
    if (!isDeliveryName(s.environment) || !isDeliveryName(s.application)) {
      reasons.add("target-unconfirmed");
      continue;
    }
    const key = JSON.stringify([s.environment, s.application]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }
  const environments = [];
  for (const selections of groups.values()) {
    const s = latest(selections, "selectedAt", since, until);
    if (!s) { reasons.add("target-unconfirmed"); continue; }
    const match = verified.get(refKey(s.ref));
    if (!match) { reasons.add("artifact-ambiguous"); continue; }
    const { artifact, build } = match;
    if (instant(s.selectedAt) < instant(build.archivedAt) || !agreesWithBuild(s, build, artifact)) {
      reasons.add("target-unconfirmed");
      continue;
    }
    const reason = selectedManifest(s, artifact, yaml);
    if (reason) { reasons.add(reason); continue; }
    const runtime = runtimeFor(s, build, artifact, facts.observations, until);
    environments.push({ environment: s.environment, application: s.application,
      target: { state: "selected", ref: artifact.ref, revision: { ...s.revision }, selectedAt: s.selectedAt }, runtime });
  }
  if (!verified.size && !reasons.size) reasons.add("archive-missing");
  if (verified.size && !environments.length) reasons.add("target-unconfirmed");
  return { mode: "fixture", artifacts: [...verified.values()].map(({ artifact }) => artifact),
    environments, reasons: [...reasons] };
}

// The fixture provider queries each channel by the supplied binding before returning a bounded batch.
export function createDeliveryEvidenceReader(provider, generatedAt) {
  let calls = 0;
  const deadline = performance.now() + 3000;
  return async (entry, publicRow) => {
    if (entry.proposal?.version !== 2 || entry.proposal.candidate?.version !== 2 ||
        !entry.result?.changes || !publicRow.deliveryBinding.policyHash) return unknown("candidate-unbound");
    const target = verificationTarget({ ...entry, policy: publicRow.deliveryBinding });
    if (!target.proposalId || !Number.isSafeInteger(target.prNumber) || target.prNumber < 1 ||
        ![target.headCommitSha, target.baseCommitSha, target.expectedTreeSha].every(sha) ||
        ![target.proposalHash, target.policyHash].every(digest)) return unknown("candidate-unbound");
    const created = instant(entry.task.metadata.createdAt);
    const submitted = instant(entry.proposal.submittedAt);
    const completed = instant(entry.result.timings?.completedAt);
    if (!(created <= submitted && submitted <= completed && completed <= instant(generatedAt)))
      return unknown("build-time-invalid");
    if (!provider) return unknown("archive-missing");
    if (++calls > 32 || performance.now() >= deadline) return unknown("evidence-limit");
    const binding = { projectScope: entry.projectScope, taskId: entry.task.id, target };
    let timer;
    try {
      const yaml = await import("js-yaml");
      const start = performance.now();
      const readDeadline = Math.min(deadline, start + 1000);
      if (start >= readDeadline) return unknown("evidence-limit");
      const timeout = new Promise((_, reject) => { timer = setTimeout(reject, Math.ceil(readDeadline - start)); });
      const input = await Promise.race([timeout, provider.read(structuredClone(binding))]);
      if (performance.now() >= readDeadline) return unknown("evidence-limit");
      const facts = scopedFacts(input, binding);
      if (!facts) return unknown("evidence-invalid");
      const evidence = evaluate(facts, binding, completed, generatedAt, yaml);
      return performance.now() < readDeadline ? evidence : unknown("evidence-limit");
    } catch { return unknown("evidence-unavailable"); }
    finally { clearTimeout(timer); }
  };
}
