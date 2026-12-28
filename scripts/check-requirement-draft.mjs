import { readFile } from "node:fs/promises";
import { inspectRequirementDraft } from "../packages/contract/src/requirement-draft.mjs";

try {
  const [flag, file, ...rest] = process.argv.slice(2);
  if (flag !== "--input" || !file || file.startsWith("--") || rest.length)
    throw new TypeError("Invalid arguments");
  const report = inspectRequirementDraft(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await readFile(file))));
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.status === "fields-present" ? 0 : 1;
} catch {
  console.error("需求草稿输入无效或无法读取。用法：node scripts/check-requirement-draft.mjs --input <本地JSON>");
  process.exitCode = 2;
}
