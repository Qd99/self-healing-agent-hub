export const jenkinsWorkspace = Object.freeze({
  parts: Object.freeze(["logs", "report", "artifacts", "parameters"]),
  views: Object.freeze(["summary", "queue", "nodes"]),
  limits: Object.freeze({ builds: 6, parameters: 50, logPages: 1000, artifacts: 100, queue: 50, nodes: 20, slots: 50 }),
  sourceFingerprint: /^[a-f0-9]{64}$/,
  stageId: /^[A-Za-z0-9_-]{1,80}$/,
});

export const isJenkinsArtifactName = (value) =>
  typeof value === "string" && value === value.trim() && value !== "." && value !== ".." &&
  /^[\p{L}\p{N}._-][\p{L}\p{N} ._()+-]{0,199}$/u.test(value);

export function isJenkinsJobName(value) {
  if (typeof value !== "string" || value.length > 2000 || /[\\?#:\p{Cc}\p{Cs}]/u.test(value)) return false;
  // Inspect encoded traversal without changing literal %2F in multibranch job identities.
  const path = value.replace(/%(?:25)+/g, "%").replace(/%2e/gi, ".");
  return !/%5c/i.test(path) && path.split(/\/|%2f/i).every((part) =>
    part.length > 0 && part === part.trim() && part !== "." && part !== "..");
}

export function isJenkinsPublicOrigin(value) {
  if (typeof value !== "string" || !/^https:\/\/[a-z0-9.-]{1,253}$/.test(value)) return false;
  try {
    return new URL(value).origin === value;
  } catch {
    return false;
  }
}

export function isJenkinsInput(name, value) {
  if (["EMERGENCY", "MANUAL_DAYTIME", "FORCE_REBUILD"].includes(name)) return typeof value === "boolean";
  if (typeof value !== "string") return false;
  if (name === "BUNDLE_SHA") return /^[a-f0-9]{64}$/i.test(value);
  if (name === "CANDIDATE_SHA" && value === "") return true;
  return ["CANDIDATE_SHA", "SOURCE_SHA", "TREE_SHA"].includes(name) && /^[a-f0-9]{40}$/i.test(value);
}

export function validEvidenceFields(detail) {
  const { part, state, data, page, pages, publicOrigin } = detail;
  if (detail.stageFinished !== undefined && (part !== "logs" || typeof detail.stageFinished !== "boolean" ||
      !["ready", "partial", "not-collected"].includes(state))) return false;
  if (publicOrigin !== undefined && !isJenkinsPublicOrigin(publicOrigin)) return false;
  if (page !== undefined || pages !== undefined) {
    if (part !== "logs" || !["ready", "partial", "not-collected"].includes(state) ||
        !Number.isSafeInteger(page) || !Number.isSafeInteger(pages) ||
        page < 1 || page > pages || pages < 2 || pages > jenkinsWorkspace.limits.logPages) return false;
  }
  if (part !== "parameters" || state !== "ready" || data === null) return true;
  if (!Array.isArray(data?.items) || Object.keys(data).length !== 2) return false;
  if (data.hidden === null) return data.items.length === 0;
  return Number.isSafeInteger(data.hidden) && data.hidden >= 0 &&
    data.items.length + data.hidden <= jenkinsWorkspace.limits.parameters &&
    data.items.every((entry) => entry && Object.keys(entry).length === 2 && isJenkinsInput(entry.name, entry.value)) &&
    new Set(data.items.map((entry) => entry.name)).size === data.items.length;
}
