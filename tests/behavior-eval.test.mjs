import assert from "node:assert/strict";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, writeFile, rm, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { once } from "node:events";
import { runGate } from "../scripts/behavior-eval.mjs";
import { evaluate, evalPolicy } from "../scripts/advanced-research-eval.mjs";

const model = {
  endpoint: "https://internal.example/model",
  model: "before",
  tokenEnv: "QA_KEY",
  inputMicrosPerMillion: 1,
  outputMicrosPerMillion: 1,
};
const visible = { id: "public", input: "visible task", expected: "ok" };
const privateSet = Array.from({ length: 12 }, (_, index) => ({
  id: "private-id-" + index,
  input: "unique-query-" + index,
  expected: "secret-answer-" + index,
}));
const profile = {
  id: "repair",
  baseline: model,
  candidate: { ...model, model: "after" },
  cases: [visible],
};
function fixture() {
  const requests = [];
  function respond(body) {
    requests.push(body);
    const input = body.messages[1].content;
    const content =
      input === visible.input
        ? "ok"
        : body.model === "after"
          ? privateSet.find((item) => item.input === input)?.expected
          : "old reply";
    return {
      model: body.model,
      usage: { prompt_tokens: 3, completion_tokens: 1 },
      choices: [{ finish_reason: "stop", message: { content } }],
    };
  }
  return {
    requests,
    respond,
    env: { QA_KEY: "private-test-credential" },
    fetchImpl: async (_, options) =>
      Response.json(respond(JSON.parse(options.body))),
  };
}

test("same-model controls and single hidden cases never issue calls", async () => {
  const f = fixture();
  await assert.rejects(
    runGate(
      {
        ...profile,
        candidate: { ...model, tokenEnv: "QA_KEY", inputMicrosPerMillion: 5 },
      },
      privateSet,
      f,
    ),
  );
  await assert.rejects(runGate(profile, privateSet.slice(0, 1), f));
  await assert.rejects(runGate({ ...profile, maxCalls: null }, privateSet, f));
  assert.equal(f.requests.length, 0);
});
for (const [name, edit] of [
  ["model mismatch", (r) => (r.model = "unknown")],
  ["ambiguous data", (r) => (r.error = { message: "do not expose" })],
  ["hidden choices", (r) => (r.choices = { 0: r.choices[0] })],
  [
    "zero usage",
    (r) =>
      (r.usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 4 }),
  ],
  ["usage mismatch", (r) => (r.usage.total_tokens = 10)],
  ["output limit", (r) => (r.usage.completion_tokens = 257)],
  ["tool response", (r) => (r.choices[0].message.tool_calls = [{}])],
]) {
  test("invalid gateway evidence blocks acceptance: " + name, async () => {
    const f = fixture();
    const result = await runGate(profile, privateSet, {
      ...f,
      fetchImpl: async (_, options) => {
        const r = f.respond(JSON.parse(options.body));
        edit(r);
        return Response.json(r);
      },
    });
    assert.equal(result.accepted, false);
    assert.ok(result.reasons.includes("unknown"));
    assert.equal(f.requests.length, 1);
  });
}
test("entering through a symlink still runs the CLI and rejects an insufficient budget", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "behavior-entry-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = join(dir, "config.json"),
    hidden = join(dir, "holdout.json"),
    report = join(dir, "result.json"),
    cli = join(dir, "entry");
  await symlink(resolve("scripts/behavior-eval.mjs"), cli);
  await writeFile(config, JSON.stringify({ ...profile, maxCalls: 3 }));
  await writeFile(hidden, JSON.stringify(privateSet), { mode: 0o600 });
  await assert.rejects(
    promisify(execFile)(
      process.execPath,
      [cli, "--config", config, "--report", report],
      { env: { ...fixture().env, HUB_EVAL_HOLDOUT: hidden } },
    ),
    { code: 2 },
  );
  const result = JSON.parse(await readFile(report, "utf8"));
  assert.equal(result.accepted, false);
  assert.deepEqual(result.usage.calls, 0);
});
test("behavior gate measures baseline twice and alternates comparison order without exposing labels", async () => {
  const f = fixture();
  const result = await runGate(profile, privateSet, f);
  assert.equal(result.accepted, true);
  assert.equal(result.usage.calls, 39);
  assert.equal(result.usage.tokens, 156);
  assert.equal(f.requests.length, 39);
  for (const row of [visible, ...privateSet]) {
    const seen = f.requests.filter(
      (call) => call.messages[1].content === row.input,
    );
    assert.deepEqual(seen.map((call) => call.model).sort(), [
      "after",
      "before",
      "before",
    ]);
  }
  assert.ok(
    new Set(
      privateSet.map((row) =>
        f.requests
          .filter((call) => call.messages[1].content === row.input)
          .map((call) => call.model)
          .join(","),
      ),
    ).size > 1,
  );
  assert.doesNotMatch(
    JSON.stringify(f.requests),
    /private-id-|secret-answer-|holdout|expected|private-test-credential/,
  );
  assert.doesNotMatch(
    JSON.stringify(result),
    /private-id-|secret-answer-|unique-query-|private-test-credential|internal\.example|old reply/,
  );
  assert.ok(result.baselineConfig !== result.candidateConfig);
});

test("overlap, normalized duplicate inputs, missing credentials and repeated trials fail before a request", async () => {
  const f = fixture();
  for (const hidden of [
    [],
    [...privateSet, visible],
    [...privateSet.slice(1), { ...privateSet[0], input: "  VISIBLE  task " }],
    [...privateSet.slice(1), { ...privateSet[0], id: "public" }],
    [...privateSet, { ...privateSet[3], id: "alias" }],
    [...privateSet.slice(1), { ...privateSet[0], expected: "" }],
  ]) {
    await assert.rejects(runGate(profile, hidden, f));
  }
  await assert.rejects(runGate({ ...profile, trials: 3 }, privateSet, f));
  await assert.rejects(runGate(profile, privateSet, { ...f, env: {} }));
  assert.equal(f.requests.length, 0);
});

test("partial batches never expose results of a handful of hidden inputs", async () => {
  const f = fixture();
  const result = await runGate(
    { ...profile, maxObservedTokens: 25 },
    privateSet,
    f,
  );
  assert.equal(result.accepted, false);
  assert.ok(result.holdout.unknown > 0);
  assert.deepEqual(Object.keys(result.holdout).sort(), ["total", "unknown"]);
});

test("an overrun on the very last response cannot slip through", async () => {
  const f = fixture();
  const result = await runGate(
    { ...profile, maxObservedTokens: 155 },
    privateSet,
    f,
  );
  assert.equal(f.requests.length, 39);
  assert.equal(result.accepted, false);
  assert.ok(result.reasons.includes("budget"));
});

test("missing usage or exhausted evaluation budget cannot issue a positive decision", async () => {
  for (const limit of [
    { maxCalls: 3 },
    { maxObservedTokens: 5 },
    { maxObservedMicros: 1 },
  ]) {
    const f = fixture();
    const result = await runGate({ ...profile, ...limit }, privateSet, f);
    assert.equal(result.accepted, false);
    assert.ok(f.requests.length <= 3);
  }
  const f = fixture();
  const result = await runGate(profile, privateSet, {
    ...f,
    fetchImpl: async () => Response.json({ choices: [] }),
  });
  assert.equal(result.accepted, false);
  const cancelled = await runGate(profile, privateSet, {
    ...f,
    signal: AbortSignal.abort(),
  });
  assert.equal(cancelled.accepted, false);
  assert.equal(f.requests.length, 0);
});

test("ordinary Hub evaluations still honor their own two-call trial and pinned policy", async () => {
  const f = fixture();
  const job = { policy: evalPolicy(profile) };
  const result = await evaluate(profile, job, new AbortController().signal, f);
  assert.equal(result.complete, true);
  assert.equal(result.samples[0].candidate, "pass");
  assert.equal(f.requests.length, 2);
  await assert.rejects(
    evaluate({ ...profile, trials: 2 }, job, new AbortController().signal, f),
    /policy mismatch/,
  );
});

test("trusted CLI uses a private file and produces one non-overwriting aggregate audit per run", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gate-"));
  const f = fixture();
  const server = createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    res.end(JSON.stringify(f.respond(JSON.parse(data))));
  });
  t.after(async () => {
    server.close();
    await rm(dir, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const endpoint = "http://127.0.0.1:" + server.address().port + "/eval";
  const config = join(dir, "config.json"),
    holdout = join(dir, "holdout.json"),
    report = join(dir, "audit.json");
  await writeFile(
    config,
    JSON.stringify({
      ...profile,
      baseline: { ...model, endpoint },
      candidate: { ...profile.candidate, endpoint },
    }),
  );
  await writeFile(holdout, JSON.stringify(privateSet), { mode: 0o600 });
  const alias = join(dir, "alias");
  await symlink(holdout, alias);
  const invoke = async (path) =>
    promisify(execFile)(
      process.execPath,
      ["scripts/behavior-eval.mjs", "--config", config, "--report", report],
      { timeout: 15000, env: { ...f.env, HUB_EVAL_HOLDOUT: path } },
    );
  for (const path of [resolve("package.json"), alias]) {
    await assert.rejects(invoke(path), (error) => {
      assert.equal(error.code, 1);
      assert.doesNotMatch(
        error.stderr,
        /secret-answer-|private-test-credential|holdout.json/,
      );
      return true;
    });
  }
  assert.equal(f.requests.length, 0);
  const { stdout } = await invoke(holdout);
  const raw = await readFile(report, "utf8");
  assert.doesNotMatch(
    stdout + raw,
    /private-id-|secret-answer-|unique-query-|private-test-credential|127\.0\.0\.1/,
  );
  assert.equal(JSON.parse(raw).accepted, true);
  assert.equal(JSON.parse(raw).mode, "live");
  await assert.rejects(invoke(holdout));
  assert.equal(await readFile(report, "utf8"), raw);
  assert.equal(f.requests.length, 39);
});
