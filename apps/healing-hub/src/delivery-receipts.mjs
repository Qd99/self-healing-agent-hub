import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";

const maxBytes = 16 * 1024;
const empty = (state) => ({ state, artifact: null, activation: null });
const invalid = () => { throw new Error("Invalid delivery receipt"); };
const gitCommit = value => typeof value === "string" && /^[a-f0-9]{40}$/i.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;

export function observedInstant(s) {
  if (typeof s !== "string" || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(s))
    return null;
  const day = s.slice(0, 10), time = Date.parse(s);
  return Number.isFinite(time) && new Date(day).toISOString().startsWith(day) ? new Date(time).toISOString() : null;
}

function receipt(row, repo, kind, now) {
  if (row == null) return null;
  if (row.repo !== repo || !gitCommit(row.headCommitSha) || !positive(row.buildNumber) ||
    !Number.isSafeInteger(row.timestampMs) || row.timestampMs < 0 ||
    typeof row.sourceFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(row.sourceFingerprint) ||
    typeof row.digest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(row.digest)) invalid();
  const time = observedInstant(kind === "artifact" ? row.producedAt : row.activatedAt);
  if (!time || Date.parse(time) < row.timestampMs || Date.parse(time) > now) invalid();
  const build = { repo, headCommitSha: row.headCommitSha.toLowerCase(), buildNumber: row.buildNumber,
    timestampMs: row.timestampMs, sourceFingerprint: row.sourceFingerprint, digest: row.digest };
  if (kind === "artifact") {
    if (!positive(row.prNumber) || !gitCommit(row.baseCommitSha) || !gitCommit(row.expectedTreeSha)) invalid();
    return { ...build, prNumber: row.prNumber, baseCommitSha: row.baseCommitSha.toLowerCase(),
      expectedTreeSha: row.expectedTreeSha.toLowerCase(), producedAt: time };
  }
  if (!gitCommit(row.revision) || row.result !== "activated") invalid();
  return { ...build, revision: row.revision.toLowerCase(), activatedAt: time, result: "activated" };
}

// The operator binds a file on a trusted, read-only publisher mount. Use one
// descriptor so atomic replacement yields one generation of both receipts.
export async function readDeliveryReceipts(binding, now) {
  const path = binding.receiptFile;
  if (path === undefined) return empty("unconfigured");
  if (typeof path !== "string" || !isAbsolute(path)) return empty("invalid");
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = await file.stat();
    if (!before.isFile() || before.size <= 0 || before.size > maxBytes) invalid();
    const chunks = [];
    for await (const chunk of file.createReadStream({ autoClose: false, end: maxBytes }))
      chunks.push(chunk);
    const after = await file.stat();
    const bytes = Buffer.concat(chunks);
    if (before.ctimeMs !== after.ctimeMs || bytes.length !== before.size || bytes.length !== after.size) invalid();
    const data = JSON.parse(bytes.toString("utf8"));
    if (data?.schemaVersion !== 1 ||
      ["projectId", "repo", "environment", "application", "applicationNamespace", "argoProject",
        "sourceRepo", "destinationNamespace", "destinationName", "destinationServer"]
        .some(key => data[key] !== binding[key])) invalid();
    const artifact = receipt(data.artifact, binding.repo, "artifact", now);
    const activation = receipt(data.activation, binding.repo, "activation", now);
    if (!artifact && !activation) return empty("missing");
    if (artifact && activation && ["headCommitSha", "digest", "sourceFingerprint", "buildNumber", "timestampMs"]
      .every(key => artifact[key] === activation[key]) && Date.parse(activation.activatedAt) < Date.parse(artifact.producedAt)) invalid();
    return { state: "ready", artifact, activation };
  } catch (error) {
    return empty(error.code === "ENOENT" ? "missing" : "invalid");
  } finally {
    await file?.close();
  }
}
