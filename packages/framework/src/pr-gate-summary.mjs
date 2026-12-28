const states = new Set(["pass", "fail", "pending", "skipped", "neutral"]);
const report = (recommendation, reasons, missingIds = []) => ({ mode: "advisory-only", recommendation, reasons, missingIds });
const invalid = () => report("blocked", ["invalid-input"]);

function validId(id) {
  return typeof id === "string" && id.length <= 64 && /^[A-Za-z0-9]/.test(id) && !/[^A-Za-z0-9._-]/.test(id);
}

function exactRecord(value, keys) {
  if (!value || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return (proto === null || proto === Object.prototype) &&
    Reflect.ownKeys(value).length === keys.length && keys.every((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return descriptor?.enumerable && Object.hasOwn(descriptor, "value");
    });
}

function dataList(value, min, max) {
  if (!Array.isArray(value) || value.length < min || value.length > max ||
      Reflect.ownKeys(value).length !== value.length + 1) return false;
  for (let i = 0; i < value.length; i++) {
    const slot = Object.getOwnPropertyDescriptor(value, i);
    if (!slot?.enumerable || !Object.hasOwn(slot, "value")) return false;
  }
  return true;
}

// Summarizes declared records only. Even an all-pass result requires human review.
export function summarizePrGates(input) {
  if (!exactRecord(input, ["headId", "isDraft", "hasConflicts", "unresolvedBlocking", "requiredIds", "checks"])) return invalid();
  const { headId, isDraft, hasConflicts, unresolvedBlocking, requiredIds, checks } = input;
  if (!validId(headId) || typeof isDraft !== "boolean" || typeof hasConflicts !== "boolean" ||
      !Number.isInteger(unresolvedBlocking) || unresolvedBlocking < 0 || unresolvedBlocking > 1_000_000 ||
      !dataList(requiredIds, 1, 32) || !requiredIds.every(validId) || new Set(requiredIds).size !== requiredIds.length ||
      !dataList(checks, 0, 64)) return invalid();

  const seen = new Set();
  const current = new Map();
  for (const check of checks) {
    if (!exactRecord(check, ["id", "headId", "status"]) || !validId(check.id) ||
        !validId(check.headId) || !states.has(check.status)) return invalid();
    const key = check.headId + ":" + check.id; // Colon is not in the ID alphabet.
    if (seen.has(key)) return invalid();
    seen.add(key);
    if (check.headId === headId) current.set(check.id, check.status);
  }

  const missingIds = requiredIds.filter((id) => !current.has(id)).sort();
  const requiredStates = requiredIds.map((id) => current.get(id));
  const reasons = [];
  if (hasConflicts) reasons.push("conflicts");
  if (unresolvedBlocking > 0) reasons.push("blocking-findings");
  if (requiredStates.includes("fail")) reasons.push("required-failed");
  const blocked = reasons.length > 0;
  if (isDraft) reasons.push("draft");
  if (missingIds.length) reasons.push("required-missing");
  if (requiredStates.some((s) => s === "pending" || s === "skipped" || s === "neutral")) reasons.push("required-incomplete");
  return report(blocked ? "blocked" : reasons.length ? "wait" : "human-review", reasons, missingIds);
}
