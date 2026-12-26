/**
 * Workspace path safety, UTF-8 text validation, candidate manifest verification,
 * and symlink-safe workspace integrity snapshots for the Healing Worker.
 */
import { lstat, readdir, readFile, readlink } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { TextDecoder } from "node:util";
import {
  MANDATORY_CONTEXT_PATHS,
  isProtectedEditPath,
  matchesProtectedPath,
  validateCandidatePathV2,
} from "../../../packages/framework/src/candidate.mjs";

export const sha256 = (value) =>
  createHash("sha256").update(value).digest("hex");

export const MAX_PATCH = 512 * 1024;

// Mandatory, case-insensitive path exclusions apply to every path component.
// Deployment-specific secret locations still belong in safety.protectedPaths.
export const CREDENTIAL_PATHS = [
  ".env",
  ".env.*",
  "*.env",
  "*.env.*",
  "credential",
  "credential.*",
  "credentials",
  "credentials.*",
  "secret",
  "secret.*",
  "secrets",
  "secrets.*",
  ".aws",
  ".ssh",
  ".azure",
  ".kube",
  ".gnupg",
  ".docker",
  ".npmrc",
  ".pypirc",
  ".netrc",
  "_netrc",
  ".git-credentials",
  ".boto",
  "id_rsa*",
  "id_dsa*",
  "id_ecdsa*",
  "id_ed25519*",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "*.jks",
  "*.keystore",
  "*.kdbx",
  "*service-account*.json",
  "*service_account*.json",
];

export const GIT_OPTIONS = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.attributesFile=/dev/null",
  "-c",
  "credential.helper=",
  "-c",
  "diff.external=",
  "-c",
  "core.autocrlf=false",
  "-c",
  "core.safecrlf=false",
  "-c",
  "core.fileMode=true",
  "-c",
  "submodule.recurse=false",
  // Paths are compared byte-for-byte with the approved tree. macOS Git defaults to
  // composing Unicode names, which would rename a decomposed file in the diff.
  "-c",
  "core.precomposeunicode=false",
];

export function textFile(buffer) {
  if (buffer.includes(0)) throw new Error("Binary file is unsupported");
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      buffer,
    );
  } catch {
    throw new Error("File must be valid UTF-8");
  }
}

function validateWorkspacePath(path) {
  try {
    validateCandidatePathV2(path);
  } catch {
    throw new Error("Unsafe file path");
  }
  const lowerPath = path.toLowerCase();
  if (
    matchesProtectedPath(lowerPath, CREDENTIAL_PATHS) ||
    /(^|\/)\.config\/gcloud(\/|$)/.test(lowerPath)
  )
    throw new Error("Protected credential file path");
}

export function validateContextPath(path, safety = {}) {
  validateWorkspacePath(path);
  const patterns = (safety.protectedPaths ?? []).filter(
    (pattern) => !safety.editOnlyPaths?.includes(pattern),
  );
  if (matchesProtectedPath(path, [...MANDATORY_CONTEXT_PATHS, ...patterns]))
    throw new Error("Protected file path");
}

export function safePath(path, safety = {}) {
  validateWorkspacePath(path);
  if (isProtectedEditPath(path, safety.protectedPaths ?? []))
    throw new Error("Protected file path");
  return path;
}

export async function regularAncestors(cwd, path) {
  let current = cwd;
  for (const part of path.split("/")) {
    current = join(current, part);
    try {
      const stat = await lstat(current);
      if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory()))
        throw new Error("Only regular files are supported");
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
  }
}

// Snapshot source AND metadata without invoking Git, following no symlinks.
// This must run before host Git is reused after every check, even failed checks.
/**
 * Hashes every path that counts as candidate source: tracked files plus
 * untracked files that are not gitignored. Dependency trees and build caches
 * live in gitignored paths, so populating them is not treated as modifying the
 * candidate, while any change to real source files still fails the comparison.
 *
 * Git metadata stays fully covered except for object contents, which are
 * summarised by path and size: a check must not be able to rewrite a ref,
 * config or hook, but it also must not pay for re-hashing large pack files.
 */
export async function snapshotWorkspace(root, git) {
  const entries = [];
  let bytes = 0;
  const listed = (
    await git(root, [
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
    ])
  )
    .split("\0")
    .filter(Boolean);
  if (listed.length > 50000) throw new Error("Workspace file limit exceeded");
  for (const key of listed.sort()) {
    const path = join(root, key);
    let stat;
    try {
      stat = await lstat(path);
    } catch (error) {
      // A tracked file may legitimately be deleted by the candidate patch.
      if (error.code === "ENOENT") {
        entries.push([key, "missing"]);
        continue;
      }
      throw error;
    }
    if (stat.isSymbolicLink())
      entries.push([key, "link", await readlink(path)]);
    else if (stat.isFile()) {
      bytes += stat.size;
      if (bytes > 256 * 1024 * 1024)
        throw new Error("Workspace size limit exceeded");
      entries.push([key, stat.mode, sha256(await readFile(path))]);
    } else if (stat.isDirectory()) entries.push([key, "dir", stat.mode]);
    else throw new Error("Unsupported workspace file type");
  }
  let count = 0;
  async function visitGit(dir, relative) {
    for (const name of (await readdir(dir)).sort()) {
      const path = join(dir, name),
        key = relative ? `${relative}/${name}` : name;
      if (++count > 50000) throw new Error("Workspace file limit exceeded");
      const stat = await lstat(path);
      if (stat.isSymbolicLink())
        entries.push([".git/" + key, "link", await readlink(path)]);
      else if (stat.isDirectory()) {
        entries.push([".git/" + key, "dir", stat.mode]);
        await visitGit(path, key);
      } else if (stat.isFile()) {
        // Object contents are content-addressed; their presence and size are
        // enough to detect a swap, and hashing packs on every check is not.
        if (key.startsWith("objects/") && !key.startsWith("objects/info/")) {
          entries.push([".git/" + key, stat.size]);
          continue;
        }
        bytes += stat.size;
        if (bytes > 256 * 1024 * 1024)
          throw new Error("Workspace size limit exceeded");
        entries.push([".git/" + key, stat.mode, sha256(await readFile(path))]);
      } else throw new Error("Unsupported workspace file type");
    }
  }
  await visitGit(join(root, ".git"), "");
  const head = await git(root, ["rev-parse", "HEAD"]);
  return sha256(JSON.stringify([head, entries]));
}

export function manifestEqual(a, b) {
  return (
    a &&
    b &&
    ["version", "baseCommitSha", "patchSha256", "treeSha", "artifactId"].every(
      (key) => a[key] === b[key],
    )
  );
}

export function validateManifest(candidate, base) {
  if (
    !candidate ||
    candidate.version !== 2 ||
    candidate.baseCommitSha !== base ||
    !/^[a-f0-9]{40}$/.test(candidate.treeSha) ||
    !/^[a-f0-9]{64}$/.test(candidate.patchSha256) ||
    candidate.artifactId !== candidate.patchSha256
  )
    throw new Error("Invalid or stale candidate identity");
}
