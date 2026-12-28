import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectLine, projectError, collect } from "./diagnostic.mjs";

test("a long launch line cannot evict the tail or invent errno/exit facts", () => {
  const error = new Error(
    "browserType.launch: Target page, context or browser has been closed\n<launching> " +
      "--unused ".repeat(350) +
      "\n[pid=32][err] Failed to move to new namespace: Operation not permitted (1)\n[pid=32] <process did exit: exitCode=null, signal=SIGABRT>",
  );
  const r = projectError(error);
  assert.equal(r.message.length, 4);
  assert.equal(r.message[1].event, "launch");
  assert(r.message[2].facts.includes("operation-not-permitted"));
  assert(r.message[2].facts.includes("namespace-creation-failed"));
  assert.equal(r.message[3].exitCode, null);
  assert.equal(r.message[3].signal, "SIGABRT");
  assert.equal(r.stack.length, error.stack.split("\n").length);
  assert.equal(r.errno, "unknown");
  assert.equal(projectLine("Target closed").signal, "unknown");
});
test("no raw credentials, environment, command arguments, private path or workflow command survives", () => {
  const secret = "ONLY_IN_SYNTHETIC_FIXTURE";
  const x = [
    "<launching> /" + secret + "/bin --arg=" + secret,
    "[pid=4][err] Authorization: Bearer " + secret,
    "[pid=4][err] COOKIE=" + secret,
    "::add-mask::" + secret,
    "at f (/tmp/" + secret + "/main:1:3)",
    "[pid=1][err] " + secret + " error",
    secret + "@example.invalid",
  ];
  const y = JSON.stringify(x.map(projectLine));
  assert(!y.includes(secret));
  assert(!y.includes("add-mask"));
  assert(!y.includes("example.invalid"));
  assert(!y.includes("/tmp/"));
  assert(!y.includes("Authorization"));
  assert.equal(projectLine("exitCode=17 signal=SIGTERM").exitCode, "unknown");
  assert(
    !JSON.stringify(
      projectError(
        Object.assign(new Error(secret), {
          name: secret,
          code: secret,
          errno: "17" + secret,
          signal: "SIGKILL" + secret,
        }),
      ),
    ).includes(secret),
  );
});
test("preserves observed machine errno/codes; absence is unknown, not a successful exit", () => {
  const r = projectError(
    Object.assign(new TypeError("Permission denied"), {
      code: "EACCES",
      errno: -13,
    }),
  );
  assert.equal(r.kind, "TypeError");
  assert.equal(r.code, "EACCES");
  assert.equal(r.errno, -13);
  assert.equal(r.exitCode, "unknown");
  assert.equal(r.signal, "unknown");
});
test("actual child streams are drained to EOF including no-final-newline tail; no raw secret or fake success", async () => {
  const d = mkdtempSync(join(tmpdir(), "visual-diag-fixture-"));
  try {
    const secret = "SYNTHETIC_SUPPRESSED_VALUE";
    const records = [];
    const res = await collect(
      [
        "-e",
        "process.stdout.write('::warning::" +
          secret +
          "\\n');process.stderr.write('<launching> '+'--secret=xx '.repeat(1400)+'\\n[pid=6][err] No usable sandbox!\\n[pid=6] <process did exit: exitCode=19, signal=null>');process.exitCode=7",
      ],
      d,
      (rec) => records.push(rec),
    );
    const content = readFileSync(join(d, "diagnostics.jsonl"), "utf8");
    assert(!content.includes(secret));
    assert.deepEqual(
      content
        .trim()
        .split("\n")
        .map((x) => JSON.parse(x)),
      records,
    );
    assert.equal(res.code, 7);
    assert.equal(res.signal, null);
    assert.equal(records.filter((x) => x.channel === "stderr").length, 3);
    assert(records.some((x) => x.facts?.includes("no-usable-sandbox")));
    assert(
      records.some(
        (x) =>
          x.event === "browser-exit" && x.exitCode === 19 && x.signal === null,
      ),
    );
    assert.equal(records.at(-1).event, "worker-exit");
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("an unclassified safe diagnostic remains readable beyond 150 lines, whereas arbitrary text never passes through", () => {
  const msg = Array(177)
    .fill("ordinary startup")
    .concat(
      "[pid=9][err] compositor buffer budget was exhausted during renderer initialization",
    )
    .join("\n");
  const x = projectError(new Error(msg));
  assert.equal(x.message.length, 178);
  assert.deepEqual(x.message.at(-1).facts, []);
  assert.equal(
    x.message.at(-1).text,
    "compositor buffer budget was exhausted during renderer initialization",
  );
  assert(
    !JSON.stringify(
      projectLine("[pid=9][err] Credential: buffer budget was exhausted"),
    ).includes("budget was exhausted"),
  );
});

test("a new resource fault survives exactly only on no-data Chromium stderr", () => {
  const msg = "shared-memory backing descriptor: memfd seals rejected";
  const source = "[pid=8][err] " + msg;
  assert.equal(projectLine(source, true).text, msg);
  assert.notEqual(projectLine(source, false).text, msg);
  const other =
    "EGL framebuffer initialization failed: libdrm.so.2 not present";
  assert.equal(projectLine("[pid=8][err] " + other, true).text, other);
  for (const value of [
    "Authorization: Bearer SYNTHETIC_SECRET",
    "FILE_KEY=only-for-this-test",
    "private file:///synthetic/FIXTURE_VALUE",
    "synthetic-user@example.invalid",
    "sk-not-a-credential-placeholder",
    "192.0.2.123:8443",
    "2001:db8::1",
  ]) {
    const x = projectLine("[pid=8][err] " + value, true).text;
    assert(!x.includes(value));
    assert(!x.includes("FIXTURE_VALUE"));
    assert(!x.includes("example.invalid"));
  }
});
test("an acknowledged boundary ends free text before any data, under real subprocess IO and >150 records", async () => {
  const d = mkdtempSync(join(tmpdir(), "visual-boundary-"));
  try {
    const rows = [];
    const msg = "shared-memory backing descriptor: memfd seals rejected";
    const js =
      "const p='[pid=8][err] ';process.stderr.write((p+'cache update\\n').repeat(161)+p+'" +
      msg +
      "\\n',()=>{process.once('message',()=>{process.stderr.write(p+'" +
      msg +
      "');process.disconnect()});process.send({event:'no-more-boot-logs'})})";
    const res = await collect(["-e", js], d, (x) => rows.push(x));
    assert.equal(res.code, 0);
    assert.equal(rows.filter((x) => x.channel === "stderr").length, 163);
    assert(rows.some((x) => x.text === msg));
    assert.equal(rows.at(-3).event, "fixture-boundary");
    assert.notEqual(rows.at(-2).text, msg);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("sensitive blocks and private multiword path contexts are not partially disclosed", () => {
  const e = new Error(
    "[pid=1][err] -----BEGIN " +
      "TEST BLOCK-----\n[pid=1][err] plainwords that should never be displayed\n[pid=1][err] -----END TEST BLOCK-----\n[pid=1][err] file /synthetic/a secret section/name\n[pid=1][err] safe buffer stalled",
  );
  const r = projectError(e, true);
  const j = JSON.stringify(r);
  assert(!j.includes("plainwords"));
  assert(!j.includes("section/name"));
  assert.equal(r.message.at(-1).text, "safe buffer stalled");
});
test("a signal-only worker exit is distinct from a numeric code and unspecified browser exit", async () => {
  const d = mkdtempSync(join(tmpdir(), "visual-signal-"));
  try {
    const rows = [];
    const res = await collect(
      ["-e", "process.kill(process.pid,'SIGTERM')"],
      d,
      (x) => rows.push(x),
    );
    assert.equal(res.code, null);
    assert.equal(res.signal, "SIGTERM");
    assert.equal(rows.at(-1).exitCode, null);
    assert.equal(rows.at(-1).browserExit, "unknown");
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});
