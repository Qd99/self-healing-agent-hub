import { createHash } from "node:crypto";
import { validateCandidatePathV2 } from "./candidate.mjs";

export function commandDigest(image, argv) {
  return createHash("sha256")
    .update(JSON.stringify([image, argv]))
    .digest("hex");
}

export function workerCommands({ checks: { image, commands, prepare } }) {
  return {
    checks: Object.entries(commands).map(([id, argv]) => ({
      id,
      digest: commandDigest(image, argv),
    })),
    prepareDigest: prepare
      ? commandDigest(prepare.image ?? image, prepare.argv)
      : null,
  };
}

function fields(value, names) {
  return (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === names.length &&
    names.every((name) => Object.hasOwn(value, name))
  );
}

function digest(value) {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function validPath(path) {
  try {
    validateCandidatePathV2(path);
    return path.isWellFormed();
  } catch {
    return false;
  }
}

function validRule(path) {
  return (
    typeof path === "string" &&
    !/[*?[\]]/.test(path) &&
    validPath(path.endsWith("/") ? path.slice(0, -1) : path)
  );
}

export function validateRepairPolicy(policy) {
  if (
    !fields(policy, [
      "revision",
      "repo",
      "branch",
      "checks",
      "prepareDigest",
      "writePaths",
      "allowPublish",
    ])
  )
    throw new TypeError("Invalid repair policy fields");
  const {
    revision,
    repo,
    branch,
    checks,
    prepareDigest,
    writePaths,
    allowPublish,
  } = policy;
  if (
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    typeof repo !== "string" ||
    repo.length > 200 ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ||
    !validPath(repo) ||
    typeof branch !== "string" ||
    branch.length > 200 ||
    !/^[A-Za-z0-9][A-Za-z0-9_./-]*$/.test(branch) ||
    branch.includes("..") ||
    branch.endsWith(".") ||
    branch
      .split("/")
      .some(
        (part) => !part || part.startsWith(".") || part.endsWith(".lock"),
      ) ||
    !Array.isArray(checks) ||
    !checks.length ||
    checks.length > 100 ||
    checks.some(
      (check) =>
        !fields(check, ["id", "digest"]) ||
        typeof check.id !== "string" ||
        !check.id.isWellFormed() ||
        !check.id ||
        check.id.trim() !== check.id ||
        check.id.length > 200 ||
        /[\r\n\t]/.test(check.id) ||
        !digest(check.digest),
    ) ||
    new Set(checks.map(({ id }) => id)).size !== checks.length ||
    !(prepareDigest === null || digest(prepareDigest)) ||
    !Array.isArray(writePaths) ||
    writePaths.length > 200 ||
    !writePaths.every(validRule) ||
    new Set(writePaths).size !== writePaths.length ||
    typeof allowPublish !== "boolean"
  )
    throw new TypeError("Invalid repair policy");
  return policy;
}

export function allowsEdit(policy, path) {
  return (
    validPath(path) &&
    policy.writePaths.some((rule) =>
      rule.endsWith("/") ? path.startsWith(rule) : path === rule,
    )
  );
}
