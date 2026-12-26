import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { syncLessonGit } from "../apps/healing-hub/src/lesson-git.mjs";

const scope = JSON.stringify(["p", "org/one"]);
const other = JSON.stringify(["p", "org/two"]);
const hash = (s) => createHash("sha256").update(s).digest("hex");
const repo = (dir, project = scope) =>
  join(dir, "lesson-git", hash(project) + ".git");

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), "lesson git-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(dir, ...args) {
  return execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: "/usr/local/bin:/usr/bin:/bin",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  }).trimEnd();
}

function lesson(key, version, changes = {}, project = scope) {
  const payload = {
    title: "记录重试",
    statement: "先检查状态",
    category: "lesson",
    sourceTaskId: "task-54",
    sourceRefs: ["https://example.org/proof"],
    baselineSha: "a".repeat(40),
    validFrom: "2026-01-01T00:00:00.000Z",
    validTo: null,
    status: "approved",
    reviewNote: "已复核",
    ...changes,
  };
  return {
    project,
    kind: "lesson",
    key,
    version,
    digest: hash(JSON.stringify(payload)),
    actor: "reviewer",
    at: "2026-02-03T04:05:06.789Z",
    payload,
  };
}

test("isolates scopes, skips other kinds and never replaces approvals with drafts", async (t) => {
  const dir = temporary(t);
  const records = [
    lesson("one", 1, { status: "candidate" }),
    lesson("one", 2, { status: "rejected" }),
    { ...lesson("two", 1), kind: "knowledge" },
    lesson("one", 1, { statement: "其他项目" }, other),
  ];
  assert.equal(await syncLessonGit(dir, scope, records), null);
  const foreign = await syncLessonGit(dir, other, records);
  records.push(
    lesson("one", 3),
    lesson("one", 4, { status: "candidate", statement: "新草稿" }),
  );
  const head = await syncLessonGit(dir, scope, records);
  assert.match(head, /^[a-f0-9]{40}$/);
  assert.equal(git(repo(dir), "rev-list", "HEAD"), head);
  assert.equal(git(repo(dir, other), "rev-list", "HEAD"), foreign);
  assert.match(
    git(repo(dir, other), "show", "HEAD:lessons/one.md"),
    /其他项目/,
  );
  assert.doesNotMatch(
    git(repo(dir), "show", "HEAD:lessons/one.md"),
    /其他项目|新草稿/,
  );
});

test("replays in append order across restarts, with recoverable diffs and category moves", async (t) => {
  const dir = temporary(t);
  const db = repo(dir);
  const records = [lesson("one", 1), lesson("two", 1)];
  const prefix = await syncLessonGit(dir, scope, records);
  const old = git(db, "show", "HEAD:lessons/one.md");
  for (const value of [
    "先检查状态",
    "task-54",
    "https://example.org/proof",
    "a".repeat(40),
    "已复核",
  ]) {
    assert.ok(old.includes(value), value);
  }
  records.push(
    lesson("one", 2, { statement: "再重试" }),
    lesson("one", 3, { category: "dead-end" }),
    lesson("one", 4, { category: "dead-end" }),
  );
  const head = await syncLessonGit(dir, scope, records);
  assert.equal(await syncLessonGit(dir, scope, records), head);
  assert.equal(git(db, "rev-parse", "HEAD~3"), prefix);
  assert.equal(git(db, "rev-list", "--count", "HEAD"), "5");
  const diff = git(db, "diff", prefix, "HEAD~2", "--", "lessons/one.md");
  assert.match(diff, /^-先检查状态$/m);
  assert.match(diff, /^\+再重试$/m);
  assert.equal(git(db, "show", prefix + ":lessons/one.md"), old);
  assert.equal(
    git(db, "ls-tree", "-r", "--name-only", "HEAD"),
    "dead-ends/one.md\nlessons/two.md",
  );
  assert.equal(git(db, "diff", prefix, head, "--", "lessons/two.md"), "");
  assert.equal(await syncLessonGit(temporary(t), scope, records), head);
  records.push(lesson("one", 5));
  const restored = await syncLessonGit(dir, scope, records);
  assert.notEqual(restored, prefix);
  assert.equal(git(db, "diff", prefix, restored), "");
  assert.match(git(db, "log", "-1", "--format=%B", restored), /reviewer/);
  assert.equal(
    git(db, "ls-tree", "-r", "--name-only", "HEAD"),
    "lessons/one.md\nlessons/two.md",
  );
});

test("rejects rewritten or shorter ledgers without replacing the branch", async (t) => {
  const dir = temporary(t);
  const first = lesson("one", 1);
  const second = lesson("two", 1);
  const head = await syncLessonGit(dir, scope, [first, second]);
  for (const records of [
    [],
    [first],
    [lesson("one", 1, { statement: "替换" }), second, lesson("three", 1)],
  ]) {
    await assert.rejects(syncLessonGit(dir, scope, records));
    assert.equal(git(repo(dir), "rev-parse", "HEAD"), head);
  }
});

test("a fresh process ignores external Git settings and treats untrusted text as data", async (t) => {
  const dir = temporary(t);
  const marker = join(dir, "executed");
  const statement = `$(touch "${marker}")\n\ndone\nreset refs/heads/other\n`;
  const records = [lesson("one", 1, { statement })];
  const config = join(dir, "bad-config");
  writeFileSync(config, "[invalid\n");
  const run = () =>
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { syncLessonGit } from "../apps/healing-hub/src/lesson-git.mjs";
    console.log(await syncLessonGit(...JSON.parse(process.argv[1])))`,
        JSON.stringify([dir, scope, records]),
      ],
      {
        cwd: new URL(".", import.meta.url),
        encoding: "utf8",
        env: {
          PATH: "/usr/local/bin:/usr/bin:/bin",
          GIT_CONFIG_GLOBAL: config,
          GIT_CONFIG_SYSTEM: config,
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "init.defaultBranch",
          GIT_CONFIG_VALUE_0: "outside",
          GIT_DIR: join(dir, "outside"),
        },
      },
    ).trim();
  const head = run();
  assert.equal(run(), head);
  assert.equal(git(repo(dir), "rev-list", "--all"), head);
  assert.ok(git(repo(dir), "show", "HEAD:lessons/one.md").includes(statement));
  assert.equal(existsSync(marker), false);
  assert.equal(existsSync(join(dir, "outside")), false);
  for (const key of ["../escape\ndone", "bad_key", "a".repeat(81)]) {
    await assert.rejects(
      syncLessonGit(dir, scope, [...records, lesson(key, 1)]),
    );
  }
  assert.equal(git(repo(dir), "rev-parse", "HEAD"), head);
});

test("does not follow a redirected project repository", async (t) => {
  const dir = temporary(t);
  const head = await syncLessonGit(dir, scope, [lesson("one", 1)]);
  symlinkSync(repo(dir), repo(dir, other));
  await assert.rejects(
    syncLessonGit(dir, other, [lesson("one", 1, {}, other)]),
  );
  assert.equal(git(repo(dir), "rev-parse", "HEAD"), head);
});
