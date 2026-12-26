import { isDeepStrictEqual } from "node:util";
import {
  allowsEdit,
  commandDigest,
  validateRepairPolicy,
} from "../../../packages/framework/src/repair-policy.mjs";

export function denyRepairScope() {
  const code = "REPAIR_SCOPE_DENIED";
  throw Object.assign(new Error(code), { code });
}

export function assertSamePolicy(expected, actual) {
  if (!isDeepStrictEqual(expected, actual)) denyRepairScope();
}

export function assertEdit(policy, path) {
  if (policy !== undefined && !allowsEdit(policy, path)) denyRepairScope();
}

export function assertFiles(policy, files) {
  if (policy === undefined) return;
  if (!Array.isArray(files)) denyRepairScope();
  for (const file of files) assertEdit(policy, file?.path);
}

// Hash and deliver the same argv snapshot, including across async Docker setup.
function command(policy, digest, image, argv) {
  if (policy !== undefined && (!Array.isArray(argv) || !argv.length))
    denyRepairScope();
  const args = [...argv];
  if (policy !== undefined && commandDigest(image, args) !== digest)
    denyRepairScope();
  return { image, argv: args };
}

export function checkCommand(config, policy, id) {
  const { image, commands } = config.checks;
  const digest = policy?.checks.find((check) => check.id === id)?.digest;
  if (policy !== undefined && (!digest || !Object.hasOwn(commands, id)))
    denyRepairScope();
  return command(policy, digest, image, commands[id]);
}

export function prepareCommand(config, policy) {
  const { prepare, image } = config.checks;
  if (!prepare) {
    if (policy !== undefined && policy.prepareDigest !== null)
      denyRepairScope();
    return null;
  }
  return {
    ...command(
      policy,
      policy?.prepareDigest,
      prepare.image ?? image,
      prepare.argv,
    ),
    timeoutMs: prepare.timeoutMs,
  };
}

export function assertRepairScope(
  config,
  claim,
  { publish = false, artifact, prepared } = {},
) {
  const safety = claim.context?.safety;
  const policy = safety?.repairPolicy;
  if (policy === undefined) return;
  try {
    validateRepairPolicy(policy);
  } catch {
    denyRepairScope();
  }
  const payload = claim.task?.task?.payload;
  const ids = safety.requiredChecks;
  if (
    policy.repo !== config.repository.fullName ||
    policy.branch !== config.repository.branch ||
    policy.repo !== payload?.repo ||
    policy.branch !== payload?.branch ||
    !Array.isArray(ids) ||
    !ids.length ||
    new Set(ids).size !== ids.length ||
    !config.checks?.commands ||
    (publish && !policy.allowPublish)
  )
    denyRepairScope();
  for (const id of ids) checkCommand(config, policy, id);
  prepareCommand(config, policy);
  if (publish) {
    if (payload.files !== undefined) {
      if (!Array.isArray(payload.files)) denyRepairScope();
      for (const path of payload.files) assertEdit(policy, path);
    }
    if (claim.task.diff !== undefined) assertFiles(policy, claim.task.diff);
  }
  if (artifact) {
    assertFiles(policy, artifact.diff);
    assertFiles(policy, artifact.files);
  }
  if (prepared) assertFiles(policy, prepared.files);
}
