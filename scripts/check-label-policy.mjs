import { readFile } from "node:fs/promises";
import { inspectIssueLabels } from "../packages/contract/src/label-policy.mjs";

const defaultManifest = new URL("../configs/hub-label-policy.proposed.json", import.meta.url);

function argumentsOf(args) {
  const paths = new Map();
  for (let i = 0; i < args.length; i += 2) {
    const [name, path] = args.slice(i, i + 2);
    if (!["--input", "--manifest"].includes(name) || paths.has(name) || !path || path.startsWith("--"))
      throw new TypeError("Invalid arguments");
    paths.set(name, path);
  }
  if (!paths.has("--input")) throw new TypeError("Missing input");
  return { input: paths.get("--input"), manifest: paths.get("--manifest") ?? defaultManifest };
}

const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
try {
  const paths = argumentsOf(process.argv.slice(2));
  const report = inspectIssueLabels(await readJson(paths.manifest), await readJson(paths.input));
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.status === "no-conflict-observed" ? 0 : 1;
} catch {
  console.error("标签检查输入无效或无法读取。用法：node scripts/check-label-policy.mjs --input <本地JSON> [--manifest <本地JSON>]");
  process.exitCode = 2;
}
