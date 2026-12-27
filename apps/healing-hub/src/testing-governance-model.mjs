/** Pure P0.1 draft for the synthetic application-config pilot. No executor or I/O. */
import { array, digest, hex, integer, obj, text } from "./advanced-model.mjs";
import { canonicalWorkbenchPayload, projectOf } from "./workbench-records.mjs";

// Recipes supply the observation procedure, not the verdict. Expected behavior
// must come from the selected, approved rule. Never execute these descriptions.
const procedures = new Map([
  ["copy", {
    given: "合成原应用的配置开关已开启，记下原应用标识。",
    steps: ["复制原应用，比较原应用和副本的开关值。", "关闭副本开关，分别重新读取副本和原应用的值。"],
    evidence: "原应用与副本的前后状态快照",
  }],
  ["roundtrip", {
    given: "合成应用有已记录的开关值和固定调试输入。",
    steps: ["导出配置，在隔离空间导入为新应用。", "分别读取原应用与导入应用的值，对相同输入观察配置行为。"],
    evidence: "往返前后的配置与行为对照",
  }],
  ["publish", {
    given: "合成应用有可区分标识的草稿版本和模拟发布目标。",
    steps: ["在模拟目标发布指定草稿。", "记录发布版本标识，在该版本观察开关值和行为。"],
    evidence: "模拟发布版本及其配置快照",
  }],
  ["debug", {
    given: "合成应用有可区分的草稿和已发布快照。",
    steps: ["记录两个版本的值，以固定输入调试指定草稿。", "记录调试所用的版本和开关值，再读已发布快照。"],
    evidence: "调试版本与已发布快照对照",
  }],
  ["template", {
    given: "合成应用有已记录的开关值及可用的本地模板空间。",
    steps: ["将配置保存为模板，创建合成实例。", "比较两者的开关值；改变实例设置后重新读取模板。"],
    evidence: "模板与实例的前后状态快照",
  }],
  ["audit", {
    given: "已知合成操作主体、目标和需求约定要记录的动作。",
    steps: ["在隔离数据中执行约定的配置变更。", "按主体和目标定位对应的审计记录，核对动作及记录对象。"],
    evidence: "约定动作及对应审计记录",
  }],
]);

function pinRequirement(snapshot) {
  obj(snapshot);
  return {
    projectId: text(snapshot.projectId, 160),
    repo: text(snapshot.repo, 300),
    requirementRef: text(snapshot.requirementRef, 300),
    revision: typeof snapshot.revision === "number"
      ? integer(snapshot.revision, 1, Number.MAX_SAFE_INTEGER)
      : text(snapshot.revision, 160),
    contractHash: hex(snapshot.contractHash, 64),
    baselineSha: hex(snapshot.baselineSha, 40),
    treeSha: hex(snapshot.treeSha, 40),
    title: text(snapshot.title, 300),
  };
}

// Select the latest version *in scope* before checking its status. An old
// approval cannot become current simply because a newer revision is ineligible.
function resolveRule(records, scope, sha, key) {
  let latest = null;
  let ambiguous = false;
  for (const row of records) {
    if (row?.kind !== "knowledge" || row.project !== scope || row.key !== key) continue;
    if (!Number.isSafeInteger(row.version) || row.version < 1 || row.version > 1000) {
      return { reason: "知识版本无效" };
    }
    if (!latest || row.version > latest.version) {
      latest = row;
      ambiguous = false;
    } else if (row.version === latest.version) {
      ambiguous = true;
    }
  }
  if (!latest) return { reason: "本项目没有对应知识" };
  if (ambiguous) return { reason: "知识版本不唯一" };
  const raw = latest.payload;
  if (raw?.status !== "approved") return { reason: "当前知识未获审批" };
  if (raw.baselineSha !== sha) return { reason: "知识与源码基线不一致" };
  if (!Array.isArray(raw.sourceRefs) || !raw.sourceRefs.length) return { reason: "知识缺少来源" };
  let canonical;
  try {
    canonical = canonicalWorkbenchPayload("knowledge", raw);
  } catch {
    return { reason: "知识记录不完整" };
  }
  if (canonical.digest !== latest.digest) return { reason: "知识内容与记录摘要不符" };
  const { payload } = canonical;
  return { item: {
    key, version: latest.version, title: payload.title, statement: payload.statement,
    sourceRefs: [...payload.sourceRefs], contentDigest: latest.digest,
  } };
}

function createCase(requirement, key, procedure, item) {
  const semantics = {
    required: true,
    preconditions: [procedure.given],
    steps: [...procedure.steps],
    expected: [item.statement],
    evidenceType: procedure.evidence,
  };
  // The pure draft has no revision counter. The full semantics digest is the
  // equality witness; its safe-integer prefix is a compact version token.
  const semanticDigest = digest(semantics);
  return {
    relationKey: key,
    caseId: "case:" + digest([requirement.projectId, requirement.repo, requirement.requirementRef, key]),
    caseVersion: Number.parseInt(semanticDigest.slice(0, 12), 16) + 1,
    semanticDigest,
    ...semantics,
    knowledgeRef: {
      key, version: item.version, contentDigest: item.contentDigest,
      sourceRefs: [...item.sourceRefs],
    },
  };
}

/** PM-selected keys plus trusted workbench records; draft only, never a pass. */
export function deriveDraft(requirementSnapshot, relationKeys, approvedEvidence) {
  const requirement = pinRequirement(requirementSnapshot);
  const keys = [...new Set(array(relationKeys, 30).map((k) => text(k, 120)))].sort();
  const evidence = obj(approvedEvidence);
  const records = array(evidence.records, 1000);
  const budget = integer(evidence.budgetBytes ?? 6000, 0, 6000);
  const scope = projectOf({ id: requirement.projectId, repo: requirement.repo });
  const items = [], cases = [], gaps = [];
  let used = 0;
  for (const key of keys) {
    const procedure = procedures.get(key);
    if (!procedure) {
      gaps.push({ relationKey: key, reason: "该关联尚无已配置的试点观察步骤" });
      continue;
    }
    const { item, reason } = resolveRule(records, scope, requirement.baselineSha, key);
    if (!item) {
      gaps.push({ relationKey: key, reason });
      continue;
    }
    const bytes = Buffer.byteLength(JSON.stringify(item));
    if (used + bytes > budget) {
      gaps.push({ relationKey: key, reason: "知识包字节预算不足" });
      continue;
    }
    used += bytes;
    items.push(item);
    cases.push(createCase(requirement, key, procedure, item));
  }
  const knowledgeDigest = digest(items);
  const draft = { status: "draft", requirement, knowledgeDigest, cases, gaps };
  return { ...draft, planDigest: digest(draft) };
}
