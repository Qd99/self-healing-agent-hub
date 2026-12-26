import assert from "node:assert/strict";
import test from "node:test";
import * as browser from "../../apps/console/public/v20/api/contract.generated.js";
import * as registry from "../../packages/contract/src/console-p1.mjs";
import * as validation from "../../packages/contract/src/validate.mjs";

const action = "jenkinsJobsRead";
const projectId = "demo";
const observedAt = "2026-12-25T00:00:00.000Z";
const configured = { jobName: "team/main", sourceFingerprint: "a".repeat(64) };
const other = {
  jobName: "发布组/test build",
  sourceFingerprint: "b".repeat(64),
};
const catalog = {
  projectId,
  sourceFingerprint: configured.sourceFingerprint,
  state: "ready",
  items: [configured, other],
};
const badNames = [
  undefined,
  null,
  1,
  ["main"],
  "",
  " ",
  "/main",
  "team/",
  "team//main",
  "team/.",
  "../main",
  "team/..",
  "team\\main",
  "team/\nmain",
  "team/\0main",
  "https://ci.invalid/main",
  "main?tree=jobs",
  "main#42",
  "%2e",
  "%2e%2e",
  "%252e%252e",
  "a%2F..%2Fb",
  "a/%5cb",
  "x".repeat(2001),
];

for (const [name, definitions, contract] of [
  ["server", registry, validation],
  ["browser", browser, browser],
]) {
  const { validateExisting } = contract;
  test(name + " rejects malformed build event identities", () => {
    function validate(eventId) {
      validateExisting("jenkinsBuildsRead", {
        ...catalog,
        observedAt,
        jobName: configured.jobName,
        items: [{
          number: 9, timestampMs: 100, building: false, result: "FAILURE",
          durationMs: 100, stagesState: "no-data", stages: [], eventId,
        }],
      });
    }
    validate(undefined);
    validate("f".repeat(64));
    for (const id of [null, "x".repeat(64), "0".repeat(63), 9])
      assert.throws(() => validate(id));
  });
  test(name + " registers the catalog as a session-only GET", () => {
    assert.deepEqual(definitions.existingOperations[action], {
      method: "GET",
      route: "/workbench/jenkins-jobs",
      path: "/api/healing/workbench/jenkins-jobs",
      auth: "management-session",
      response: "jenkins-jobs",
    });
    assert.equal(
      definitions.existingPath(action),
      "/api/healing/workbench/jenkins-jobs",
    );
    assert.throws(() => definitions.existingPath(action, "main"), TypeError);
  });

  test(name + " validates explicit job selectors as full names", () => {
    for (const job of [
      "main",
      configured.jobName,
      other.jobName,
      "team/sub/feature%2Ffix",
      "x".repeat(2000),
    ])
      assert.equal(contract.isJenkinsJobName(job), true, job);
    for (const job of badNames)
      assert.equal(contract.isJenkinsJobName(job), false, String(job));
  });

  test(
    name + " keeps the configured binding even on a partial page without it",
    () => {
      for (const value of [
        catalog,
        {
          ...catalog,
          state: "partial",
          items: [other],
          observedAt,
          truncated: true,
        },
        ...["no-data", "forbidden", "upstream-error", "unconfigured"].map(
          (state) => ({ ...catalog, state, items: [] }),
        ),
        {
          projectId,
          sourceFingerprint: null,
          state: "unconfigured",
          items: [],
        },
      ])
        assert.equal(validateExisting(action, value), value);
    },
  );

  test(
    name + " rejects ambiguous, malformed or unavailable catalog rows",
    () => {
      const invalid = [
        { projectId: "" },
        { projectId: " " },
        { state: "unknown" },
        { observedAt: "yesterday" },
        { sourceFingerprint: null },
        { sourceFingerprint: [configured.sourceFingerprint] },
        { sourceFingerprint: "a".repeat(63) },
        { items: {} },
        { items: [null] },
        { state: "no-data" },
        { state: "forbidden" },
        { state: "unconfigured" },
        { items: [configured, { ...other, jobName: configured.jobName }] },
        {
          items: [
            other,
            { ...configured, sourceFingerprint: other.sourceFingerprint },
          ],
        },
        ...[null, undefined, "x".repeat(64), [other.sourceFingerprint]].map(
          (sourceFingerprint) => ({ items: [{ ...other, sourceFingerprint }] }),
        ),
        ...badNames.map((jobName) => ({ items: [{ ...other, jobName }] })),
      ];
      for (const patch of invalid)
        assert.throws(
          () => validateExisting(action, { ...catalog, ...patch }),
          {
            code: "INVALID_RESPONSE",
          },
          JSON.stringify(patch),
        );
    },
  );

  test(
    name +
      " existing reads still accept their original shapes with either binding",
    () => {
      for (const { jobName, sourceFingerprint } of [configured, other]) {
        const binding = { projectId, sourceFingerprint, observedAt };
        for (const [operation, fields] of [
          ["jenkinsBuildsRead", { state: "no-data", jobName, items: [] }],
          [
            "jenkinsBuildDetailRead",
            {
              part: "parameters",
              state: "ready",
              buildNumber: 7,
              timestampMs: 123,
              stageId: null,
              metadata: { jobName, branch: null, commitSha: null },
              data: null,
            },
          ],
          [
            "jenkinsRuntimeRead",
            {
              view: "queue",
              nodes: null,
              queue: { state: "no-data", count: 0, items: [] },
            },
          ],
        ]) {
          const value = { ...binding, ...fields };
          assert.equal(validateExisting(operation, value), value);
          assert.throws(
            () =>
              validateExisting(operation, { ...value, observedAt: undefined }),
            {
              code: "INVALID_RESPONSE",
            },
          );
        }
      }
    },
  );
}
