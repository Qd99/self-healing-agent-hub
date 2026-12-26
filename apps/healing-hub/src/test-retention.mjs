import { createHash } from "node:crypto";
import { hex, identifier } from "./advanced-model.mjs";
import {
  commandFingerprint,
  integer,
  invalid,
  list,
  object,
  safePath,
  text,
} from "./console-domain.mjs";

export const defaultPolicy = Object.freeze({
  version: 0,
  minNewCoverage: 1,
  minMutationPercent: 80,
  maxAddedMs: 30000,
});
const day = 86400000;
const maxEntries = 20000;
const maxTestBytes = 64 * 1024;

export function exact(value, names) {
  if (
    Object.keys(object(value)).length !== names.length ||
    names.some((key) => !Object.hasOwn(value, key))
  )
    invalid();
}

export function policyFrom(body, version) {
  const minNewCoverage = integer(body.minNewCoverage, maxEntries * 2);
  const minMutationPercent = integer(body.minMutationPercent, 100);
  if (!minNewCoverage || !minMutationPercent) invalid();
  return {
    version,
    minNewCoverage,
    minMutationPercent,
    maxAddedMs: integer(body.maxAddedMs, day),
  };
}

function pathFor(value) {
  const path = safePath(value);
  if (path !== value || /[\r\n]|(^|\/)\./.test(path)) invalid();
  return path;
}

export function checkTest(test, withContent) {
  exact(test, withContent ? ["path", "sha256", "content"] : ["path", "sha256"]);
  const path = pathFor(test.path);
  if (!/^(?:tests?|__tests__)\//.test(path)) invalid();
  hex(test.sha256, 64);
  if (!withContent) return;
  const { content } = test;
  text(content, maxTestBytes);
  if (
    Buffer.byteLength(content) > maxTestBytes ||
    !content.isWellFormed() ||
    createHash("sha256").update(content).digest("hex") !== test.sha256
  )
    invalid();
}

function location(id, branch) {
  const parts = text(id, 540).split(":");
  const path = pathFor(parts.shift());
  if (
    parts.length !== (branch ? 3 : 1) ||
    /(?:^|\/)(?:tests?|__tests__|specs?)\//i.test(path) ||
    /(?:^|\/)test_[^/]+$|[._-](?:test|spec)\.[^/]+$/i.test(path) ||
    id.trim() !== id ||
    parts[0] === "0" ||
    parts.some((n) => !/^(?:0|[1-9]\d{0,8})$/.test(n))
  )
    invalid();
  return id;
}

function unique(values, parse) {
  const seen = new Set(list(values, maxEntries, parse));
  if (seen.size !== values.length) invalid();
  return seen;
}

function run(value) {
  exact(value, [
    "passed",
    "durationMs",
    "coveredLines",
    "coveredBranches",
    "killedMutants",
    "survivedMutants",
  ]);
  if (typeof value.passed !== "boolean") invalid();
  const killed = unique(value.killedMutants, (id) => identifier(id, 160));
  const survived = unique(value.survivedMutants, (id) => identifier(id, 160));
  if (
    killed.size + survived.size > maxEntries ||
    [...killed].some((id) => survived.has(id))
  )
    invalid();
  return {
    passed: value.passed,
    durationMs: integer(value.durationMs, day),
    lines: unique(value.coveredLines, (id) => location(id, false)),
    branches: unique(value.coveredBranches, (id) => location(id, true)),
    killed,
    survived,
  };
}

const difference = (a, b) => [...a].filter((value) => !b.has(value)).length;

export function measure(body) {
  exact(body, [
    "requestId",
    "projectId",
    "repo",
    "policyVersion",
    "baselineSha",
    "test",
    "baseline",
    "candidate",
  ]);
  identifier(body.requestId, 128);
  hex(body.baselineSha, 40);
  integer(body.policyVersion);
  checkTest(body.test, true);
  const before = run(body.baseline),
    after = run(body.candidate);
  const universe = new Set([...before.killed, ...before.survived]);
  if (
    !before.passed ||
    universe.size !== after.killed.size + after.survived.size ||
    [...after.killed, ...after.survived].some((id) => !universe.has(id))
  )
    invalid();
  return {
    fingerprint: commandFingerprint("test-retention.v1", { report: body }),
    metrics: {
      passed: after.passed,
      newLines: difference(after.lines, before.lines),
      newBranches: difference(after.branches, before.branches),
      lostCoverage:
        difference(before.lines, after.lines) +
        difference(before.branches, after.branches),
      survivors: before.survived.size,
      newKills: difference(after.killed, before.killed),
      revived: difference(before.killed, after.killed),
      baselineMs: before.durationMs,
      candidateMs: after.durationMs,
    },
  };
}

export function evaluate(metrics, policy) {
  exact(metrics, [
    "passed",
    "newLines",
    "newBranches",
    "lostCoverage",
    "survivors",
    "newKills",
    "revived",
    "baselineMs",
    "candidateMs",
  ]);
  if (typeof metrics.passed !== "boolean") invalid();
  const gain =
    integer(metrics.newLines, maxEntries) +
    integer(metrics.newBranches, maxEntries);
  const survivors = integer(metrics.survivors, maxEntries);
  const kills = integer(metrics.newKills, survivors);
  const addedMs =
    integer(metrics.candidateMs, day) - integer(metrics.baselineMs, day);
  const reasons = [];
  if (!metrics.passed) reasons.push("TEST_FAILED");
  if (integer(metrics.lostCoverage, maxEntries * 2))
    reasons.push("COVERAGE_REGRESSION");
  if (integer(metrics.revived, maxEntries - survivors))
    reasons.push("MUTATION_REGRESSION");
  if (gain < policy.minNewCoverage)
    reasons.push(gain ? "COVERAGE_BELOW_THRESHOLD" : "NO_COVERAGE_GAIN");
  // Compare exact counts, so rounding cannot turn a near miss into a pass.
  if (!kills) reasons.push("NO_NEW_KILLS");
  else if (kills * 100 < survivors * policy.minMutationPercent)
    reasons.push("MUTATION_BELOW_THRESHOLD");
  return {
    retained: !reasons.length,
    reasons,
    addedMs,
    warning: addedMs > policy.maxAddedMs,
  };
}
