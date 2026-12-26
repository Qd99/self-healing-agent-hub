/**
 * Failure-context collection, candidate change application, canonical diff/tree
 * measurement, and check evidence construction for the Healing Worker.
 */
import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { assertEdit, assertFiles } from "./repair-scope.mjs";
import { createHash } from "node:crypto";
import {
  MAX_PATCH,
  regularAncestors,
  safePath,
  sha256,
  textFile,
  validateContextPath,
} from "./workspace-safety.mjs";

export function extractFailurePaths(failures) {
  const candidates = [];
  const seen = new Set();
  for (const record of failures ?? []) {
    if (record.exitCode === 0) continue;
    const text = `${record.stdout ?? ""}\n${record.stderr ?? ""}`;
    for (const match of text.matchAll(
      /(?:\/workspace\/|\.\/)?([A-Za-z0-9_.\-[\]/]+\.[A-Za-z0-9_-]+)/g,
    )) {
      const cleaned = match[1].replace(/^\.\//, "");
      if (!cleaned || seen.has(cleaned)) continue;
      seen.add(cleaned);
      candidates.push(cleaned);
    }
  }
  return candidates;
}

export async function collectContext(
  cwd,
  { configPaths = [], safety, failures = [], git, signal },
) {
  if (!Array.isArray(configPaths) || configPaths.length > 20)
    throw new Error("Model context path limit exceeded");
  const result = [];
  const included = new Set();
  let size = 0;
  for (const path of configPaths) {
    validateContextPath(path, safety);
    await regularAncestors(cwd, path);
    const value = await readFile(join(cwd, path));
    size += value.length;
    if (size > 128 * 1024) throw new Error("Model context byte limit exceeded");
    included.add(path);
    result.push({ path, content: textFile(value) });
  }
  const inferred = extractFailurePaths(failures);
  if (inferred.length && result.length < 20) {
    const tracked = new Set(
      (await git(cwd, ["ls-files", "-z"], signal)).split("\0").filter(Boolean),
    );
    for (const path of inferred) {
      if (result.length >= 20) break;
      if (included.has(path) || !tracked.has(path)) continue;
      try {
        validateContextPath(path, safety);
        await regularAncestors(cwd, path);
        const value = await readFile(join(cwd, path));
        if (size + value.length > 128 * 1024) continue;
        const content = textFile(value);
        size += value.length;
        included.add(path);
        result.push({ path, content });
      } catch {
        // Best-effort inferred context never bypasses safety or crashes diagnosis.
      }
    }
  }
  return result;
}

export async function applyChanges(cwd, changes, safety) {
  if (
    !changes.length ||
    changes.length > (safety.maxFilesPerFix ?? 5) ||
    new Set(changes.map((c) => c.path)).size !== changes.length
  )
    throw new Error("Invalid change count or duplicate paths");
  assertFiles(safety.repairPolicy, changes);
  for (const { path, content } of changes) {
    safePath(path, safety);
    await regularAncestors(cwd, path);
    if (content === null) {
      const stat = await lstat(join(cwd, path));
      if (!stat.isFile())
        throw new Error("Only regular file deletion is supported");
      textFile(await readFile(join(cwd, path)));
      await rm(join(cwd, path));
    } else {
      if (content !== textFile(Buffer.from(content)))
        throw new Error("Invalid UTF-8");
      try {
        textFile(await readFile(join(cwd, path)));
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
      await mkdir(dirname(join(cwd, path)), { recursive: true });
      await writeFile(join(cwd, path), content);
    }
  }
}

export async function measureCandidate(cwd, base, safety, git, signal) {
  await git(cwd, ["add", "--all", "--", "."], signal);
  const renameParts = (
    await git(
      cwd,
      ["diff", "--cached", "--find-renames", "--name-status", "-z", base, "--"],
      signal,
    )
  ).split("\0");
  for (let i = 0; i < renameParts.length - 1; i += 2)
    if (/^[RC]/.test(renameParts[i]))
      throw new Error("Candidate renames are unsupported");
  const status = await git(
    cwd,
    ["diff", "--cached", "--no-renames", "--name-status", "-z", base, "--"],
    signal,
  );
  const parts = status.split("\0");
  const changed = [];
  for (let i = 0; i < parts.length - 1; i += 2) {
    if (!["A", "M", "D"].includes(parts[i]))
      throw new Error("Unsupported change type");
    assertEdit(safety.repairPolicy, parts[i + 1]);
    changed.push({ status: parts[i], path: safePath(parts[i + 1], safety) });
  }
  if (!changed.length || changed.length > (safety.maxFilesPerFix ?? 5))
    throw new Error("Candidate file count exceeded or empty");
  const patch = await git(
    cwd,
    [
      "diff",
      "--cached",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--full-index",
      "--binary",
      base,
      "--",
    ],
    signal,
  );
  if (Buffer.byteLength(patch) > MAX_PATCH)
    throw new Error("Candidate patch exceeds limit");
  const files = [],
    diff = [];
  for (const change of changed) {
    const old = await git(
      cwd,
      ["--literal-pathspecs", "ls-tree", base, "--", change.path],
      signal,
    );
    const next = await git(
      cwd,
      ["--literal-pathspecs", "ls-files", "--stage", "--", change.path],
      signal,
    );
    const oldMode = old.slice(0, 6),
      mode = change.status === "D" ? oldMode : next.slice(0, 6);
    if (
      !["100644", "100755"].includes(mode) ||
      (old && change.status !== "D" && mode !== oldMode)
    )
      throw new Error("Mode changes are unsupported");
    let content = null;
    if (change.status !== "D") {
      const bytes = await readFile(join(cwd, change.path));
      const blobSha = createHash("sha1")
        .update(`blob ${bytes.length}\0`)
        .update(bytes)
        .digest("hex");
      const stagedSha = next.match(/^[0-7]{6} ([a-f0-9]{40}) 0\t/)?.[1];
      // Git attributes may normalize line endings, encoding or ident markers
      // while staging. The bytes checked and published must be the exact blob
      // named by the approved tree, not merely a repeatable checkout form.
      if (blobSha !== stagedSha)
        throw new Error(
          "Working-tree bytes differ from staged blob; Git transformations are unsupported",
        );
      content = textFile(bytes);
    }
    if (old)
      textFile(
        Buffer.from(await git(cwd, ["show", `${base}:${change.path}`], signal)),
      );
    files.push({ path: change.path, mode, content });
    const perFile = await git(
      cwd,
      [
        "--literal-pathspecs",
        "diff",
        "--cached",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        // Both sides were validated as text; Git attributes can't hide them.
        "--text",
        "--unified=3",
        base,
        "--",
        change.path,
      ],
      signal,
    );
    let hunk = false;
    const lines = [];
    for (const line of perFile.split("\n")) {
      if (line.startsWith("@@")) {
        hunk = true;
        continue;
      }
      if (!hunk || ![" ", "+", "-"].includes(line[0])) continue;
      const content = line.slice(1);
      if (content.length > 20000) throw new Error("Diff line exceeds limit");
      lines.push({
        type: { " ": "context", "+": "add", "-": "remove" }[line[0]],
        content,
      });
    }
    if (lines.length > 5000) throw new Error("Diff lines exceed limit");
    diff.push({
      path: change.path,
      additions: lines.filter((l) => l.type === "add").length,
      deletions: lines.filter((l) => l.type === "remove").length,
      lines,
    });
  }
  const treeSha = (await git(cwd, ["write-tree"], signal)).trim(),
    patchSha256 = sha256(patch);
  return {
    patch,
    files,
    diff,
    candidate: {
      version: 2,
      baseCommitSha: base,
      patchSha256,
      treeSha,
      artifactId: patchSha256,
    },
  };
}

export function buildEvidence(before, after, commitSha) {
  return {
    beforeState: {
      ...(commitSha ? { commitSha } : {}),
      summary: JSON.stringify(
        before.map(({ id, exitCode }) => ({ id, exitCode })),
      ),
    },
    afterState: {
      summary: JSON.stringify(
        after.map(({ id, exitCode }) => ({ id, exitCode })),
      ),
    },
    testsRun: after.map((r) => r.id),
    checksPass: after.filter((r) => r.exitCode === 0).map((r) => r.id),
    checksFail: after.filter((r) => r.exitCode !== 0).map((r) => r.id),
  };
}
