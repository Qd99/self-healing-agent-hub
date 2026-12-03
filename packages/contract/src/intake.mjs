import { createHash } from "node:crypto";
import { intakeSpec } from "./console-p1.mjs";

export const {
  path: intakePath,
  maxBytes: intakeMaxBytes,
  maxFacts: intakeMaxFacts,
  maxPage: intakeMaxPage,
  id: intakeId,
  hash: intakeHash,
  cursor: intakeCursor,
  states: intakeRunStates,
} = intakeSpec;
export const intakePositive = (value) =>
  Number.isSafeInteger(value) && value > 0;

export const intakeSha256 = (text) =>
  createHash("sha256").update(text).digest("hex");

/** Corroborate a build without exporting its URL, revision, or Hub source metadata. */
export function intakeBuildDigest({
  jobName,
  buildNumber,
  commitSha,
  buildUrl,
}) {
  if (
    typeof jobName !== "string" ||
    jobName.length > 150 ||
    !intakeSpec.job.test(jobName) ||
    !intakePositive(buildNumber) ||
    typeof commitSha !== "string" ||
    !/^[a-f0-9]{40}$/.test(commitSha) ||
    typeof buildUrl !== "string" ||
    buildUrl.length > 512
  )
    return null;
  let url;
  try {
    url = new URL(buildUrl);
  } catch {
    return null;
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    return null;
  const suffix =
    "/" +
    jobName
      .split("/")
      .map((part) => `job/${part}/`)
      .join("") +
    `${buildNumber}/`;
  // Use the Jenkins URL as observed. Different hosts or job paths require
  // independent proof; a matching revision alone does not identify a build.
  if (!url.pathname.endsWith(suffix)) return null;
  return intakeSha256(
    JSON.stringify([url.href, jobName, buildNumber, commitSha]),
  );
}

export function badIntakeQuery() {
  return Object.assign(new Error("接单查询参数无效或游标已失效。"), {
    code: "INTAKE_BAD_QUERY",
  });
}

export function parseIntakeQuery(params) {
  const seen = new Set();
  const query = { limit: 30 };
  for (const [key, raw] of params) {
    if (seen.has(key)) throw badIntakeQuery();
    seen.add(key);
    if (key === "cursor" && intakeCursor.test(raw)) query.cursor = raw;
    else if (
      ["issueNumber", "limit"].includes(key) &&
      /^[1-9]\d{0,15}$/.test(raw) &&
      intakePositive(Number(raw))
    ) {
      if (key === "limit" && Number(raw) > intakeMaxPage)
        throw badIntakeQuery();
      query[key] = Number(raw);
    } else throw badIntakeQuery();
  }
  return query;
}
