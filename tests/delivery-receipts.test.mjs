import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readDeliveryReceipts } from "../apps/healing-hub/src/delivery-receipts.mjs";

const binding = { projectId: "project", repo: "owner/application", environment: "staging",
  argoProject: "team", sourceRepo: "https://github.com/owner/application", destinationName: "staging",
  application: "preview", applicationNamespace: "controller", destinationNamespace: "preview" };
const build = { repo: binding.repo, headCommitSha: "a".repeat(40), sourceFingerprint: "b".repeat(64),
  digest: "sha256:" + "c".repeat(64), buildNumber: 19, timestampMs: Date.parse("2026-12-27T12:30:00Z") };
const artifact = { ...build, prNumber: 41, baseCommitSha: "d".repeat(40), expectedTreeSha: "e".repeat(40),
  producedAt: "2026-12-27T12:31:00.000Z" };
const activation = { ...build, result: "activated", revision: "9".repeat(40), activatedAt: "2026-12-27T12:32:00.000Z" };
const sample = { schemaVersion: 1, ...binding, artifact, activation };
const now = Date.parse("2026-12-28T00:00:00Z");

test("published file receipts bind both identities, project only typed fields, and may arrive independently", async t => {
  const dir = await mkdtemp(join(tmpdir(), "delivery-publisher-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const file = join(dir, "published.json");
  const read = () => readDeliveryReceipts({ ...binding, receiptFile: file }, now);
  const write = value => writeFile(file, JSON.stringify(value));
  assert.equal((await readDeliveryReceipts(binding, now)).state, "unconfigured");
  assert.equal((await read()).state, "missing");
  await write({ ...sample, privatePath: "/internal", activation: { ...activation, credential: "private" } });
  assert.deepEqual(await read(), { state: "ready", artifact, activation });
  await write({ ...sample, activation: null });
  assert.deepEqual(await read(), { state: "ready", artifact, activation: null });
  await write({ ...sample, artifact: null });
  assert.deepEqual(await read(), { state: "ready", artifact: null, activation });
  for (const change of [
    { projectId: "other" }, { destinationNamespace: "foreign" }, { destinationName: "another-cluster" },
    { artifact: { ...artifact, repo: "other/project" } }, { artifact: { ...artifact, digest: build.headCommitSha } },
    { activation: { ...activation, result: "requested" } }, { activation: { ...activation, activatedAt: "2027-01-01T00:00:00Z" } },
    { activation: { ...activation, activatedAt: "2026-12-27T12:30:30Z" } },
  ]) {
    await write({ ...sample, ...change });
    assert.deepEqual(await read(), { state: "invalid", artifact: null, activation: null });
  }
  await writeFile(file, "a".repeat(16 * 1024 + 1));
  assert.equal((await read()).state, "invalid");
  const link = join(dir, "alias");
  await symlink(file, link);
  assert.equal((await readDeliveryReceipts({ ...binding, receiptFile: link }, now)).state, "invalid");
});
