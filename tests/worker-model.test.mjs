import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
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
