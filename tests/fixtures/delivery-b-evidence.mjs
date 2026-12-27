import { createHash } from "node:crypto";
import { entryCandidateHash, readResult } from "../../apps/healing-hub/src/console-domain.mjs";
import { normalizeVerificationPolicy, verificationTarget } from "../../apps/healing-hub/src/github-verification.mjs";

export const project = { id: "paper-kite", repo: "fixture/paper-kite", defaultBranch: "main" };
export const sibling = { ...project, id: "paper-boat" };
export const scope = (p) => JSON.stringify([p.id, p.repo]);
export const uuid = (n) => "a2be0000-7472-4011-8b10-" + String(n).padStart(12, "0");
export const createdAt = "2026-05-01T08:00:00.000Z";
export const selectedAt = "2026-05-01T09:01:00.000Z";
export const observedAt = "2026-05-01T09:02:00.000Z";
export const generatedAt = "2026-05-01T09:03:00.000Z";
const archivedAt = "2026-05-01T09:00:00.000Z";
export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
export const packager = "ab".repeat(20);
export const runtimeHash = "81b2e040437bb4ccf76aafe1b9d55f7cb5266ea74928d40dcd9cf6a698fbc28b";
// Independent inventory pins for the two issued fixture packages, before any archive edits.
const repackedHash = "1bccaf4f9e6e3834fe80f0e417ba7f5a6b1dfbd7c0c801bcc5e4d56a00711762";
const repackedRuntimes = new WeakSet();
// USTAR fixture.txt contains only "QA fixture only.\n". Fixed gzip bytes, including NULs.
const runtimeHex = "1f8b08000000000002ffedd2310ac2401404d0ad3dc59e20ec8698de2378040b030151881b88b777d52260af20bed7cc679a69fe302e659e8e4d594af89454f55df7ccea3d536af37a3ffa9c72bf0d31852f98afe530d5f9f09ff6bb38bc5e205ecea75bb309000000000000000000fc823ba9e4adde00280000";
export function runtimeBytes(repack = false) {
  const bytes = Buffer.from(runtimeHex, "hex");
  if (repack) {
    bytes[4] = 1; // Different gzip mtime, identical tar contents.
    repackedRuntimes.add(bytes);
  }
  return bytes;
}

export function task(n = 1, owner = project) {
  const id = uuid(n);
  return {
    projectScope: scope(owner), revision: 1, title: "fixture task " + n, engineId: "fast",
    task: { id, type: "ci-failure", priority: "medium",
      payload: { repo: owner.repo, branch: "main", files: ["fixture.txt"],
        errorDetails: { message: "fixture" }, context: { retryCount: 0 } },
      metadata: { createdAt, triggeredAt: createdAt, triggeredBy: "fixture", source: "manual" } },
    executionPhase: "diagnose", cancellationRequested: false, diff: [], trace: [],
    safety: { protectedPaths: [], requiredChecks: ["fixture"] },
    routingRule: { match: {}, processor: { engine: "fast", action: "create-pr" } },
    status: { taskId: id, status: "pending", progress: 0, message: "fixture" },
  };
}

export function delivered(n = 1, owner = project) {
  const entry = task(n, owner);
  const base = "ba".repeat(20);
  const buildUrl = "https://ci.invalid/job/repair/" + n + "/";
  entry.task.payload.context = { retryCount: 0, commitSha: base, ciJobUrl: buildUrl,
    source: { kind: "jenkins", sourceId: "fixture-ci", generation: "1", jobName: "repair",
      buildNumber: n, buildUrl, repo: owner.repo, branch: "main", eventId: sha256(String(n)),
      commitSha: base, result: "FAILURE", observedAt: createdAt } };
  entry.diff = [{ path: "fixture.txt", additions: 1, deletions: 0, lines: [{ type: "add", content: "fixture" }] }];
  entry.evidence = { beforeState: base, afterState: "passed", testsRun: ["fixture"], checksPass: ["fixture"], checksFail: [] };
  entry.proposal = { version: 2, id: uuid(n + 100), submittedAt: createdAt, summary: "Fixture candidate",
    candidate: { version: 2, baseCommitSha: base, treeSha: "cc".repeat(20),
      patchSha256: "dd".repeat(32), artifactId: "dd".repeat(32) } };
  entry.proposal.contentHash = entryCandidateHash(entry);
  entry.verificationPolicy = normalizeVerificationPolicy({ requiredStatusContexts: ["fixture"], trustedStatusCreators: ["fixture-ci"] });
  entry.executionPhase = "done";
  entry.status = { ...entry.status, status: "completed", progress: 100, completedAt: createdAt };
  entry.result = readResult({ success: true, action: "pr-created", evidence: entry.evidence,
    changes: { files: ["fixture.txt"], pr: 17, commit: "ae".repeat(20) } }, entry, { claimedAt: createdAt }, createdAt);
  return entry;
}

// Provider.read(binding) receives only this server-derived key for a current, scoped candidate.
export function bindingFor(entry) {
  return { projectScope: entry.projectScope, taskId: entry.task.id,
    target: verificationTarget({ ...entry, policy: entry.verificationPolicy }) };
}

export function manifest(productSha, runtimeSha256) {
  return Buffer.from([
    "apiVersion: apps/v1", "kind: Deployment", "metadata:", "  name: paper-app", "spec:",
    "  selector:", "    matchLabels:", "      app: paper-app", "  template:", "    metadata:",
    "      labels:", "        app: paper-app", "      annotations:",
    '        hub.source/revision: "' + productSha + '"', '        hub.source/sha256: "' + runtimeSha256 + '"',
    "    spec:", "      containers:", "      - name: fixture", "        image: registry.invalid/paper:fixture", "",
  ].join("\n"));
}

export function sums(members) {
  const lines = Object.entries(members).filter(([name]) => name !== "SHA256SUMS")
    .map(([name, bytes]) => sha256(bytes) + "  " + name);
  return Buffer.from(lines.join("\n") + "\n");
}

// builds[] is the independent fixture build inventory. Archive metadata and its own sums
// cannot attest its job, build instance, candidate or packager. Bytes stay inside read().
export function buildPair(binding, { buildNumber = 41, packagerSha = packager, runtime = runtimeBytes() } = {}) {
  const ref = { sourceFingerprint: sha256("fixture/archive-source"), jobName: "archive-only", buildNumber };
  const { headCommitSha, expectedTreeSha } = binding.target;
  const members = { SHA: Buffer.from(headCommitSha + "\n"), TREE: Buffer.from(expectedTreeSha + "\n"),
    PACKAGER_SHA: Buffer.from(packagerSha + "\n"), "behavior.json": Buffer.from('{"mode":"fixture","accepted":true}\n'),
    "release/deploy.yaml": manifest(headCommitSha, sha256(runtime)), "release/runtime.tgz": runtime };
  members.SHA256SUMS = sums(members);
  const repacked = repackedRuntimes.has(runtime);
  return {
    // The synthetic runtime observer samples its own issued package.
    observedRuntime: runtimeBytes(repacked),
    build: { binding: structuredClone(binding), ref: { ...ref }, packagerSha, archivedAt,
      runtimeSha256: repacked ? repackedHash : runtimeHash },
    archive: { binding: structuredClone(binding), ref: { ...ref }, archivedAt, members, privateNote: "unpublished-fixture-archive" },
  };
}

export const git = { gitRevision: "ed".repeat(20) };
export const chart = { chartVersion: "1.0.7", chartSha256: "ef".repeat(32) };
export function selection(pair, environment = "paper-east", revision = git) {
  return { binding: structuredClone(pair.build.binding), ref: { ...pair.build.ref },
    archivedAt: pair.build.archivedAt,
    environment, application: "paper-app", selectedAt, revision: { ...revision },
    manifest: Buffer.from(pair.archive.members["release/deploy.yaml"]) };
}
// Separate input channel. Expected annotations are never evidence of an observed digest.
export function observation(pair, environment = "paper-east", revision = git) {
  return { binding: structuredClone(pair.build.binding), ref: { ...pair.build.ref }, environment,
    archivedAt: pair.build.archivedAt,
    application: "paper-app", revision: { ...revision }, runtimeSha256: sha256(pair.observedRuntime),
    ready: true, observedAt };
}
export function facts(...pairs) {
  return { builds: pairs.map((p) => p.build), archives: pairs.map((p) => p.archive), targets: [], observations: [] };
}
