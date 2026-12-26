import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir } from "node:fs/promises";
import { resolve } from "node:path";

const branch = "refs/heads/main";

function git(dir, args, input) {
  const env = {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    GIT_DIR: dir,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_ALLOW_PROTOCOL: "",
    GIT_TERMINAL_PROMPT: "0",
  };
  return new Promise((accept, reject) => {
    const child = execFile(
      "git",
      ["-c", "core.hooksPath=/dev/null", ...args],
      { cwd: dir, env, timeout: 30000 },
      (error, stdout) => (error ? reject(error) : accept(stdout.trim())),
    );
    child.stdin.on("error", reject);
    child.stdin.end(input);
  });
}

// Length framing keeps multiline UTF-8 text out of fast-import's command stream.
const data = (text) => `data ${Buffer.byteLength(text)}\n${text}\n`;

function approval({ project, key, version, payload: p, actor, at, digest }) {
  if (
    typeof key !== "string" ||
    !/^[a-z0-9][a-z0-9-]{0,79}$/.test(key) ||
    !["lesson", "dead-end"].includes(p.category)
  ) {
    throw new Error("Invalid lesson path");
  }
  const dead = p.category === "dead-end";
  const path = dead ? "dead-ends" : "lessons";
  const old = dead ? "lessons" : "dead-ends";
  const markdown = [
    `# ${p.title}`,
    "",
    p.statement,
    "",
    `- Project: ${project}`,
    `- Category: ${p.category}`,
    `- Source task: ${p.sourceTaskId}`,
    `- Baseline: ${p.baselineSha}`,
    `- Valid: ${p.validFrom} — ${p.validTo ?? "open"}`,
    `- Review: ${p.reviewNote}`,
    `- Digest: ${digest}`,
    "",
    "## Evidence",
    "",
    ...p.sourceRefs.map((ref) => `- ${ref}`),
    "",
  ].join("\n");
  return [
    `commit ${branch}\n`,
    `committer Healing Hub <lessons@localhost> ${Math.floor(Date.parse(at) / 1000)} +0000\n`,
    data(
      `Approve ${p.category} ${key} v${version}\n\nApproved by: ${actor} at ${at}\n`,
    ),
    `D ${old}/${key}.md\n`,
    `M 100644 inline ${path}/${key}.md\n`,
    data(markdown),
    "\n",
  ].join("");
}

export async function syncLessonGit(dataDir, scope, records, target) {
  const approvals = records.filter(
    (r) =>
      r.project === scope &&
      r.kind === "lesson" &&
      r.payload.status === "approved",
  );
  const index = target
    ? approvals.findIndex(
        (r) =>
          r.key === target.key &&
          r.version === target.version &&
          r.digest === target.digest,
      )
    : approvals.length - 1;
  if (target && index < 0) throw new Error("Missing approved lesson");
  const stream = approvals.map(approval).join("");
  const id = createHash("sha256").update(scope).digest("hex");
  const root = resolve(dataDir, "lesson-git");
  const dir = resolve(root, id + ".git");
  for (const path of [root, dir]) {
    if (stream) await mkdir(path, { recursive: true, mode: 0o700 });
    try {
      if (!(await lstat(path)).isDirectory())
        throw new Error("Invalid lesson repository");
    } catch (error) {
      if (!stream && error.code === "ENOENT") return null;
      throw error;
    }
  }
  if (!(await readdir(dir)).length) {
    if (!stream) return null;
    await git(dir, ["init", "--bare", "--template=", "--initial-branch=main"]);
  }
  if ((await git(dir, ["symbolic-ref", "HEAD"])) !== branch) {
    throw new Error("Unexpected lesson branch");
  }
  if (!stream) {
    if (await git(dir, ["for-each-ref", branch]))
      throw new Error("Lesson history diverged");
    return null;
  }
  // Rebuild from the root. Without --force Git only publishes a fast-forward.
  await git(dir, ["fast-import", "--quiet", "--done"], stream + "done\n");
  return git(dir, [
    "rev-parse",
    "--verify",
    `HEAD~${approvals.length - 1 - index}`,
  ]);
}
