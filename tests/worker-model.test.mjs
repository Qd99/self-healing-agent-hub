import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { text } from "node:stream/consumers";
async function server(t, handler) {
  const s = http.createServer(handler);
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  t.after(() => {
    s.closeAllConnections();
    return new Promise((r) => s.close(r));
  });
  return `http://127.0.0.1:${s.address().port}/chat`;
}
test("bounded HTTP model request sends selected context and parses strict changes", async (t) => {
  const { createModelClient } =
    await import("../apps/healing-worker/src/model-client.mjs");
  let messages;
  const endpoint = await server(t, async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    assert.equal(req.headers.authorization, "Bearer model-only");
    assert.match(data, /broken/);
    messages = JSON.parse(data).messages;
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                summary: "Fix",
                changes: [{ path: "a", content: "good" }],
              }),
            },
          },
        ],
      }),
    );
  });
  const generate = createModelClient({
    endpoint,
    model: "fixture",
    token: "model-only",
  });
  const input = {
    task: { id: "task" },
    hubFindings: [{ ruleId: "jenkins.verified-failure.v1" }],
    findings: [
      {
        ruleId: "worker.baseline-reproduced.v1",
        evidence: { checkId: "test", exitCode: 1 },
      },
    ],
    failures: [{ id: "test", exitCode: 1 }],
    context: [{ path: "a", content: "broken" }],
  };
  assert.deepEqual(await generate(input), {
    summary: "Fix",
    changes: [{ path: "a", content: "good" }],
  });
  assert.equal(messages[0].role, "system");
  assert.match(messages[0].content, /do not change.*classification/i);
  assert.match(messages[0].content, /hubFindings.*findings/);
  assert.deepEqual(JSON.parse(messages[1].content), input);
});

function jenkinsFailureInput() {
  const task = {
    id: "task-53",
    type: "ci-failure",
    repo: "example/repo",
    branch: "main",
    commitSha: "a".repeat(40),
  };
  const failures = ["lint", "test", "build", "typecheck"].map((id, i) => ({
    id,
    exitCode: i + 1,
    stdout: "o".repeat(8000),
    stderr: "e".repeat(8000),
  }));
  return {
    task,
    hubFindings: [
      {
        ruleId: "jenkins.verified-failure.v1",
        type: task.type,
        confidence: "high",
        repairability: "requires-reproduction",
        evidence: {
          eventId: "b".repeat(64),
          commitSha: task.commitSha,
          buildNumber: 27,
          result: "FAILURE",
        },
      },
    ],
    findings: failures.map(({ id, exitCode }) => ({
      ruleId: "worker.baseline-reproduced.v1",
      type: "check-failure",
      confidence: "high",
      repairability: "candidate",
      evidence: { checkId: id, exitCode },
    })),
    failures,
    context: [{ path: "a", content: "x".repeat(128 * 1024) }],
  };
}

test("Jenkins findings only compact oversized failure logs within 192 KiB", async (t) => {
  const { createModelClient } =
    await import("../apps/healing-worker/src/model-client.mjs");
  const requests = [];
  const endpoint = await server(t, async (req, res) => {
    requests.push(await text(req));
    const content = JSON.stringify({
      summary: "Fix",
      changes: [{ path: "a", content: "ok" }],
    });
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  const generate = createModelClient({ endpoint, model: "fixture" });
  const limit = 192 * 1024;
  const input = jenkinsFailureInput();
  const reports = [];
  const audit = { onContextBudget: async (report) => reports.push(report) };
  await generate(input, audit);
  assert.deepEqual(input, jenkinsFailureInput());
  const body = JSON.parse(requests[0]);
  const sent = JSON.parse(body.messages[1].content);
  body.messages[1].content = JSON.stringify(input);
  const fullBytes = Buffer.byteLength(JSON.stringify(body));
  const sentBytes = Buffer.byteLength(requests[0]);
  t.diagnostic(`full=${fullBytes}, sent=${sentBytes}, limit=${limit}`);
  assert.ok(fullBytes > limit && sentBytes <= limit);
  assert.deepEqual({ ...sent, failures: input.failures }, input);
  assert.equal(sent.failures.length, input.failures.length);
  assert.match(body.messages[0].content, /do not change.*classification/i);
  assert.match(requests[0], /\[truncated\]/);
  for (const [i, failure] of sent.failures.entries()) {
    const original = input.failures[i];
    assert.equal(failure.id, original.id);
    assert.equal(failure.exitCode, original.exitCode);
    for (const stream of ["stdout", "stderr"]) {
      if (failure[stream] === original[stream]) continue;
      const [head, tail] = failure[stream].split("[truncated]");
      assert.ok(
        head &&
          tail &&
          original[stream].startsWith(head) &&
          original[stream].endsWith(tail),
      );
      assert.ok(Buffer.byteLength(failure[stream]) < 8000);
    }
  }

  input.context[0].content = "x".repeat(128 * 1024 - (fullBytes - limit));
  await generate(input, audit);
  assert.equal(Buffer.byteLength(requests[1]), limit);
  assert.deepEqual(
    JSON.parse(JSON.parse(requests[1]).messages[1].content),
    input,
  );

  input.context[0].content = "\n".repeat(1024) + "x".repeat(127 * 1024);
  await assert.rejects(
    generate({ ...input, findings: [], hubFindings: [] }, audit),
    { message: "Missing reproduction findings" },
  );
  input.context[0].content = "\n".repeat(128 * 1024);
  await assert.rejects(generate(input, audit), {
    message: "Context budget exceeded",
  });
  assert.deepEqual(
    reports.map((r) => r.phase),
    ["started", "compacted", "started", "compacted", "started", "blocked"],
  );
  assert.equal(requests.length, 2);
});

test("reports gateway usage even when the model returns no candidate", async (t) => {
  const { createModelClient } =
    await import("../apps/healing-worker/src/model-client.mjs");
  const endpoint = await server(t, (_req, res) => {
    res.end(
      JSON.stringify({
        choices: [
          { message: { content: '{"summary":"Needs source","changes":[]}' } },
        ],
        usage: {
          prompt_tokens: 21,
          completion_tokens: 8,
          prompt_tokens_details: { cached_tokens: 0 },
          total_tokens: 29,
          internal: "private",
        },
      }),
    );
  });
  const observations = [];
  const generate = createModelClient({ endpoint, model: "fixture" });
  await assert.rejects(
    generate(
      { context: [], failures: [] },
      { onObserve: (...event) => observations.push(event) },
    ),
    /Model supplied no changes/,
  );
  assert.deepEqual(observations, [
    [
      "model-usage",
      "observed",
      { usage: { input: 21, output: 8, cached: 0, total: 29 } },
    ],
  ]);
});
test("rejects oversized response, unknown model fields, redirects and times out", async (t) => {
  const { createModelClient } =
    await import("../apps/healing-worker/src/model-client.mjs");
  for (const mode of ["large", "claims", "redirect", "timeout"]) {
    const endpoint = await server(t, (req, res) => {
      if (mode === "timeout") return;
      if (mode === "redirect") {
        res.writeHead(302, { location: "http://127.0.0.1:1/secret" });
        res.end();
        return;
      }
      res.end(
        mode === "large"
          ? "x".repeat(300000)
          : JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      summary: "fake",
                      changes: [],
                      checksPass: ["all"],
                    }),
                  },
                },
              ],
            }),
      );
    });
    await assert.rejects(
      createModelClient({
        endpoint,
        model: "fixture",
        token: "secret",
        timeoutMs: 50,
      })({ task: {}, context: [], failures: [] }),
    );
  }
});

test("model output canonicalizes summary before returning any changes", async () => {
  const { validateGeneration } =
    await import("../apps/healing-worker/src/model-client.mjs");
  const value = {
    summary: "\nFix value\n",
    changes: [{ path: "src/value with space.js", content: " exact text\n" }],
  };
  assert.deepEqual(validateGeneration(value), {
    summary: "Fix value",
    changes: [{ path: "src/value with space.js", content: " exact text\n" }],
  });
  assert.equal(value.summary, "\nFix value\n");
});

test("model output rejects every noncanonical path before applying a change", async () => {
  const { validateGeneration } =
    await import("../apps/healing-worker/src/model-client.mjs");
  for (const path of [
    " value.js",
    "value.js ",
    "src/value:copy.js",
    "src/a\tb.js",
    "a".repeat(501),
  ])
    assert.throws(
      () =>
        validateGeneration({
          summary: "Fix value",
          changes: [
            { path: "value.js", content: "fixed\n" },
            { path, content: "other\n" },
          ],
        }),
      /path/i,
    );
});
