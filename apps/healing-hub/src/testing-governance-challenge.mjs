/** Closed, offline requirement-form preview. No issue store, publication or model call. */
import { createHash } from "node:crypto";
import { digest } from "./advanced-model.mjs";
import { canonicalWorkbenchPayload, testingGovernanceRecordsForProject } from "./workbench-records.mjs";
import { selectPinnedSource } from "./testing-governance-sources.mjs";

const fields = [
  ["precondition","用户前置状态","开始此操作前，用户须处于什么状态？"],
  ["expectedResult","可观察预期","操作后，应在哪个页面看到什么可核对的变化？"],
  ["cleanup","临时数据清理","如何清理本次创建的临时数据，并确认没有残留？"],
];
const ids = fields.map(([id]) => id);
const hashText = s => createHash("sha256").update(s,"utf8").digest("hex");
const day = s => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) &&
  Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0,10) === s;
const state = (field,status,reason,line=null) => ({field,status,reason,line});
const unknown = (reason,sourceDecisions=[]) => ({
  mode:"draft-only",fields:ids.map(id => state(id,"unknown",reason)),comments:[],previewText:"",sourceDecisions,
});

function exactDraft(q, records) {
  if (!q?.project?.id || !q.project.repo || !/^batch:[a-f0-9]{64}$/.test(q.batchId ?? "") ||
      !Number.isSafeInteger(q.revision) || q.revision < 1 || !Array.isArray(records) || records.length > 1000) return null;
  const rows = testingGovernanceRecordsForProject(records,q.project).filter(r => r.key === q.batchId && r.version === q.revision);
  if (rows.length !== 1) return null;
  const r = rows[0], normalized = canonicalWorkbenchPayload(r.kind,r.payload);
  const pin = normalized.payload.ledger.steps[0].request;
  if (r.digest !== normalized.digest || pin.projectId !== q.project.id || pin.repo !== q.project.repo ||
      q.batchId !== "batch:" + digest([pin.projectId,pin.repo,pin.requirementRef]) || !day(pin.asOf)) return null;
  return {row:r,...normalized.payload,pin};
}

function source(step,role,f,sources) {
  const section = f.ledger.steps[step-1];
  const items = section.items.filter(i => i.template === "requirement-challenge" &&
    (step === 2 || i.sourceRole === role || i.key === role));
  const chosen = items.filter(i => i.decision === "adopted");
  const item = chosen.length === 1 ? chosen[0] : items.length === 1 ? items[0] : null;
  const ref = {step,key:item?.key ?? role,path:item?.path ?? null,version:item?.version ?? null,date:item?.date ?? null,
    contentDigest:item?.contentDigest ?? null,readState:item?.readState ?? "unknown",
    readBytes:item?.readBytes ?? null,injectedBytes:item?.injectedBytes ?? null,contextDigest:item?.contextDigest ?? null};
  const no = (reason,decision="unknown") => ({ref:{...ref,decision,reason}});
  if (chosen.length !== 1 || !item) return no("冻结台账没有唯一采纳的适用来源。",items.length && items.every(x=>x.decision==="rejected")?"rejected":"unknown");
  const adopted = f.ledger.steps[7].adoptions?.filter(a => a.step === step && a.key === item.key && a.version === item.version);
  if (adopted?.length !== 1 || adopted[0].decision !== "adopted") return no("采纳清单与该来源不一致。");
  if (item.status !== "approved" || !day(item.date) || item.date > f.pin.asOf ||
      item.applicable !== true || (item.effectiveFrom && item.effectiveFrom > f.pin.asOf) ||
      (item.effectiveTo && item.effectiveTo < f.pin.asOf)) return no("该版本没有适用于参考日期的批准记录。","rejected");
  if (item.readState !== "full" || item.kind === "fragment" || item.metadataOnly ||
      item.observedDigest !== item.contentDigest || item.readBytes !== item.byteLength ||
      !Number.isSafeInteger(item.injectedBytes) || item.injectedBytes < 0 || item.injectedBytes > item.readBytes)
    return no("缺少可核对的完整正文；片段或元数据不作缺项依据。");
  if (step === 3 && (item.sourceRole !== role || String(item.version) !== String(f.pin.revision)))
    return no("批准的需求来源与所选需求修订不一致。","rejected");

  // Consult only bytes corresponding to the frozen source/version, never a later/latest body.
  const matches = sources.filter(x => x && x.projectId === f.pin.projectId && x.repo === f.pin.repo &&
    x.baselineSha === f.pin.baselineSha && x.treeSha === f.pin.treeSha && x.key === item.key &&
    x.version === item.version && (x.step == null || x.step === step));
  const s = matches.length === 1 && matches[0];
  if (!s || s.path !== item.path || s.date !== item.date || s.status !== "approved" ||
      (s.effectiveFrom ?? null) !== item.effectiveFrom || (s.effectiveTo ?? null) !== item.effectiveTo ||
      s.kind === "fragment" || s.metadataOnly || s.sensitive || s.contentDigest !== item.contentDigest ||
      s.byteLength !== item.byteLength || s.byteLength > f.pin.budget.perFileBytes ||
      selectPinnedSource(f.pin,{step,key:item.key,...(step === 3 ? {sourceRole:role} : {})},[s]).selected !== s)
    return no("没有与冻结版本及适用范围完全一致的本地来源。");
  const body = s.content;
  if (typeof body !== "string" || body.length > s.byteLength || !body.isWellFormed() || Buffer.byteLength(body) !== s.byteLength)
    return no("提供的正文与全文读取回执不一致。");
  const bytes = Buffer.from(body,"utf8");
  // The original reader digested the entire source and, separately, its injected byte prefix.
  if (hashText(bytes) !== item.observedDigest || hashText(bytes.subarray(0,item.injectedBytes)) !== item.contextDigest)
    return no("提供的正文与全文或上下文片段的读取回执不一致。");
  return {body,ref:{...ref,decision:"adopted",reason:"同一冻结修订的已批准全文与摘要一致。"}};
}

function approvedTemplate(f,template,records) {
  if (!template.body) return null;
  const ref = template.ref;
  const used = f.draft.cases.map(c=>c.knowledgeRef).filter(k=>k?.key===ref.key);
  if (used.length !== 1 || used[0].version !== ref.version || !used[0].sourceRefs?.includes(ref.path)) return null;
  const kb = records.filter(r => r?.kind==="knowledge" && r.project === f.row.project && r.key === ref.key && r.version === ref.version);
  if (kb.length !== 1) return null;
  const k = kb[0], normalized = canonicalWorkbenchPayload("knowledge",k.payload), p = normalized.payload;
  if (k.digest !== normalized.digest || k.digest !== used[0].contentDigest || p.status !== "approved" ||
      p.baselineSha !== f.pin.baselineSha || !p.sourceRefs.includes(ref.path) || p.statement !== template.body ||
      !day(k.at?.slice(0,10)) || k.at.slice(0,10) > f.pin.asOf) return null;
  let schema;
  try { schema = JSON.parse(template.body); } catch { return null; }
  if (schema?.kind !== "requirement-challenge/v1" || typeof schema.createsTemporaryData !== "boolean" ||
      !Array.isArray(schema.fields) || !schema.fields.length || schema.fields.length > ids.length ||
      !schema.fields.every(id => ids.includes(id)) || new Set(schema.fields).size !== schema.fields.length ||
      Object.keys(schema).length !== 3) return null;
  // JSON.parse alone accepts repeated names. In this closed flat schema all
  // three property tokens must be unique (arrays contain field IDs only).
  const tokens = template.body.match(/"(?:\\.|[^"\\])*"|[^\s"]/gu) ?? [];
  if (tokens.filter((tok,i) => tok.startsWith('"') && tokens[i+1] === ":").length !== 3) return null;
  return {schema,knowledgeDigest:k.digest,knowledgeVersion:k.version};
}

const fenceMarker = /^ {0,3}(\x60{3,}|~{3,})(.*)$/u;
// A code span ends at the next run of exactly as many backticks in the paragraph.
// Index once so an unmatched literal backtick neither consumes later fields nor rescans the document.
function codeSpanEnds(lines) {
  const ends = [], next = new Map();
  for (let i=lines.length-1;i>=0;i--) {
    if (!lines[i].trim() || fenceMarker.test(lines[i])) { next.clear(); continue; }
    for (const run of [...lines[i].matchAll(/\x60+/gu)].reverse()) {
      const n = run[0].length;
      if (next.has(n)) (ends[i] ??= new Map()).set(run.index,next.get(n));
      next.set(n,{line:i,end:run.index+n});
    }
  }
  return ends;
}

function markedFields(body) {
  const found = new Map(ids.map(id => [id,[]])), lines = body.split(/\r\n|\n|\r/);
  const ends = codeSpanEnds(lines), token = /<!--|\\[\\<\x60]|\x60+/gu;
  let fence = null, current = null, inComment = false, code = null;
  for (const [i,raw] of lines.entries()) {
    const marker = fenceMarker.exec(raw);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
      continue;
    }
    if (!inComment && marker) { fence = marker[1]; if (current) current.continued = true; continue; }
    // Remove non-rendered example text, scanning each original line so citations do not shift.
    let line = "", pos = 0;
    while (pos < raw.length) {
      if (inComment) {
        const end = raw.indexOf("-->",pos);
        if (end < 0) break;
        pos = end+3; inComment = false; continue;
      }
      if (code) {
        const end = code.line === i ? code.end : raw.length;
        // A continuation inside inline code cannot itself start a form row.
        line += (pos === 0 ? "\x60" : "") + raw.slice(pos,end);
        if (code.line === i) code = null;
        pos = end; continue;
      }
      token.lastIndex = pos;
      const m = token.exec(raw);
      if (!m) { line += raw.slice(pos); break; }
      inComment = m[0] === "<!--";
      line += raw.slice(pos,inComment ? m.index : token.lastIndex);
      if (!inComment) code = ends[i]?.get(m.index) ?? null;
      pos = token.lastIndex;
    }
    // Only explicit form rows, not quoted text, code examples or prose mentioning a field.
    const m = /^ {0,3}(用户前置状态|可观察预期|临时数据清理)[ \t]*[:：](.*)$/u.exec(line);
    if (m) {
      const [id] = fields.find(([,label]) => label === m[1]);
      current = {line:i+1,value:m[2].trim(),continued:false}; found.get(id).push(current);
    } else if (line.trim() && current) current.continued = true;
  }
  return found;
}
const placeholder = v => /^(?:|TBD|待定|待补|待填写)$/iu.test(v);
function fieldState(id,rows,schema) {
  if (!schema.fields.includes(id)) return state(id,"unknown","该模板版本没有声明此字段。");
  if (id === "cleanup" && !schema.createsTemporaryData)
    return state(id,"not-applicable","已批准的模板明确不创建临时数据。");
  if (rows.length !== 1 || rows[0].continued) return state(id,"unknown","未发现唯一且无歧义的结构化字段。");
  const {line,value} = rows[0];
  if (placeholder(value)) return state(id,"missing","已批准模板中的明确字段为空或标记待补。",line);
  const na = /^(?:不适用|N\/A)\s*[（(]\s*(?:原因|reason)\s*[:：]\s*(.+?)\s*[）)]$/iu.exec(value);
  if (na && /[\p{L}\p{N}]/u.test(na[1]) && !placeholder(na[1].trim()) && !/^(?:不适用|N\/A|无)$/iu.test(na[1].trim()))
    return state(id,"not-applicable","该字段明确标注不适用且附有理由。",line);
  if (/^(?:不适用|N\/A)/iu.test(value) || !/[\p{L}\p{N}]/u.test(value))
    return state(id,"unknown","字段标记不明确，请人工核对。",line);
  return state(id,"present","该结构化字段已填写；不评判内容是否充分。",line);
}

export function previewRequirementChallenge(selection,trusted) {
  let f, template, requirement, rule;
  try {
    f = exactDraft(selection,trusted?.records);
    if (!f || !Array.isArray(trusted.sources) || trusted.sources.length > 1000)
      return unknown("缺少精确的本地需求修订或冻结来源。");
    template = source(2,"template",f,trusted.sources);
    requirement = source(3,"approved-requirement",f,trusted.sources);
    rule = approvedTemplate(f,template,trusted.records);
  } catch (error) {
    if (!["INVALID_WORKBENCH_RECORD","ADVANCED_INVALID"].includes(error.code)) throw error;
    return unknown("冻结记录或来源契约无法核实。");
  }
  if (!rule && template.ref.decision === "adopted")
    template.ref = {...template.ref,decision:"unknown",reason:"无法核实同版本已批准知识与结构化模板的绑定。"};
  const original = trusted.original;
  const matches = original && typeof original.title === "string" && original.title.length <= 1024 &&
    typeof original.body === "string" && original.body === requirement.body && ["open","closed"].includes(original.state) &&
    digest([original.title,original.body,original.state]) === f.pin.contractHash;
  if (!matches && requirement.ref.decision === "adopted")
    requirement.ref = {...requirement.ref,decision:"unknown",reason:"需求全文与所选原始需求契约无法核实。"};
  const sourceDecisions = [template.ref,requirement.ref];
  const binding = {batchId:f.row.key,revision:f.row.version,requirementRevision:f.pin.revision,
    contractHash:f.pin.contractHash,baselineSha:f.pin.baselineSha,treeSha:f.pin.treeSha,asOf:f.pin.asOf,
    ledgerDigest:f.ledger.ledgerDigest,knowledgeDigest:f.draft.knowledgeDigest};
  // Optional pointer only. Never persist, copy a draft body, or invoke a publisher.
  const d = trusted.draftRef;
  if (d?.projectId === f.pin.projectId && d.repo === f.pin.repo && Number.isSafeInteger(d.number) && d.number > 0 &&
      Number.isSafeInteger(d.version) && d.version > 0 && f.pin.requirementRef === f.pin.repo + "#" + d.number &&
      d.baseHash === f.pin.contractHash) binding.draftRef = {number:d.number,version:d.version,baseHash:d.baseHash};
  if (!matches || !rule || template.ref.decision !== "adopted" || requirement.ref.decision !== "adopted")
    return {...unknown("证据不足，请人工核对；不据此判定字段缺失。",sourceDecisions),...binding};

  const located = markedFields(original.body);
  const reviewed = fields.map(([id]) => fieldState(id,located.get(id),rule.schema));
  const comments = fields.flatMap(([id,,question],i) => {
    const field = reviewed[i];
    if (field.status !== "missing") return [];
    const commentId = "draft:" + digest(["requirement-challenge/v1",f.row.key,f.row.version,f.pin.contractHash,f.pin.asOf,f.ledger.ledgerDigest,rule.knowledgeDigest,
      template.ref.contentDigest,requirement.ref.contentDigest,id,field.line]);
    return [{commentId,field:id,line:field.line,question,reason:field.reason,
      sourceRefs:sourceDecisions.map(({step,key,version,date,contentDigest}) => ({step,key,version,date,contentDigest}))}];
  });
  return {mode:"draft-only",...binding,fields:reviewed,comments,previewText:comments.map(c => c.question).join("\n"),sourceDecisions,
    templateKnowledge:{key:template.ref.key,version:rule.knowledgeVersion,contentDigest:rule.knowledgeDigest}};
}
