import test from "node:test";
import assert from "node:assert/strict";
import {
  allowsEdit,
  commandDigest,
  validateRepairPolicy,
  workerCommands,
} from "../packages/framework/src/repair-policy.mjs";

const image = "node@sha256:" + "a".repeat(64);
const commands = { "npm run test": ["npm", "run", "test"] };

test("repair permissions bind the image, argument boundaries and preparation independently", () => {
  const config = { checks: { image, commands } };
  const { checks, prepareDigest } = workerCommands(config);
  assert.equal(prepareDigest, null);
  const digest = commandDigest(image, commands["npm run test"]);
  assert.deepEqual(checks, [{ id: "npm run test", digest }]);
  assert.notEqual(digest, commandDigest(image, ["npm run", "test"]));
  assert.notEqual(
    digest,
    commandDigest("other" + image, commands["npm run test"]),
  );
  config.checks.prepare = { image: "other" + image, argv: ["npm", "ci"] };
  assert.equal(
    workerCommands(config).prepareDigest,
    commandDigest("other" + image, ["npm", "ci"]),
  );
});

test("managed check IDs follow the candidate evidence length limit", () => {
  const withId = (length) =>
    validateRepairPolicy({
      revision: 1,
      repo: "owner/repo",
      branch: "main",
      allowPublish: false,
      writePaths: [],
      ...workerCommands({
        checks: {
          image,
          commands: { ["x".repeat(length)]: ["node", "check"] },
        },
      }),
    });
  assert.doesNotThrow(() => withId(300));
  assert.throws(() => withId(301));
});

test("repair paths are literal files or directory descendants, never aliases or globs", () => {
  const policy = {
    revision: 1,
    repo: "owner/repo",
    branch: "main",
    allowPublish: false,
    ...workerCommands({ checks: { image, commands } }),
    writePaths: ["src/", "README.md"],
  };
  assert.deepEqual(validateRepairPolicy(policy), policy);
  for (const path of ["src/lib/file", "README.md"])
    assert.ok(allowsEdit(policy, path));
  for (const path of [
    "src",
    "src2/file",
    "README.md/a",
    "src/../Dockerfile",
    "src/.Git/config",
    "src//a",
    "src/./a",
    "/src/a",
    "src/a\\b",
    "",
    null,
  ])
    assert.equal(allowsEdit(policy, path), false);
  for (const override of [
    { revision: 0 },
    { writePaths: ["src/\ud800"] },
    { checks: [{ ...policy.checks[0], id: "\ud800" }] },
    { repo: "../repo" },
    { branch: "feature/../main" },
    { writePaths: ["/"] },
    { writePaths: ["src/../"] },
    { writePaths: ["src/**"] },
    { checks: [...policy.checks, ...policy.checks] },
    { prepareDigest: "npm ci" },
    { checks: [{ ...policy.checks[0], argv: ["npm"] }] },
    { allowPublish: 1 },
    { extra: true },
  ])
    assert.throws(() => validateRepairPolicy({ ...policy, ...override }));
});
