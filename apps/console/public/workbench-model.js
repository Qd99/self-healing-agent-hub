export const workbenchTabs=Object.freeze({
  requirements:[["github-issues","需求工作区"],["github-prs","GitHub"]],
  trace:[["trace","任务链路"],["advanced-trace","持久 Trace / DAG"]],
  tests:[["zentao","禅道用例"],["case-map","用例映射"],["test-plan","测试计划"],["test-run","执行报告"],["advanced-jobs","独立执行"],["advanced-evidence","质量门禁"],["advanced-effects","禅道回写"]],
  metrics:[["metrics","指标"],["alerts","实时告警"],["findings","告警接入"],["advanced-samples","服务性能"],["advanced-alerts","告警历史"]],
  knowledge:[["knowledge","知识库"],["evaluation","评估实验"],["advanced-evaluations","独立评估"]],
  radar:[["radar","技术候选"],["advanced-radar","自动调研"]],
});
export const recordTabs=new Set(["case-map","test-plan","test-run","knowledge","evaluation","radar"]);
export const requirementSections = (tab) => tab === "github-prs"
  ? [["document", "概览"], ["reviews", "审查与讨论"], ["checks", "检查"]]
  : [["document", "需求"], ["reviews", "三方评审"]];
export const requirementPaneKey = (workbench, ...identity) =>
  JSON.stringify([workbench.scope, workbench.tab, ...identity]);
// Scope keys can reach the DOM. Only expose a local serial, never the session credential.
const metricSessions = new WeakMap();
let nextSession = 0;
function metricSession(state) {
  const token = state.snapshot?.csrfToken;
  if (!token) {
    metricSessions.delete(state);
    return null;
  }
  const current = metricSessions.get(state);
  if (current?.token === token) return current.serial;
  const serial = ++nextSession;
  metricSessions.set(state, { token, serial });
  return serial;
}

export function workbenchScope(state) {
  const { project, monitoring } = state.snapshot ?? {};
  const scope = [state.mode, project?.id, project?.repo];
  if (state.view === "metrics") scope.push(monitoring, metricSession(state));
  else scope.push(null);
  return JSON.stringify(scope);
}
export const isAdvanced=tab=>typeof tab==="string"&&tab.startsWith("advanced-");
export const isWorkbench=view=>Object.hasOwn(workbenchTabs,view);
export function initialWorkbench(view){
  return {view,tab:workbenchTabs[view]?.[0]?.[0],page:1,commentPage:1,selected:null,data:null,detail:null,reviews:null,query:"",status:"all",githubState:"open",githubSyncOpen:false,githubReadError:null,githubPaused:false,discussionOpen:false,commentQuery:"",requirementSection:"document",issueDraft:null,issueEditing:false,editorBody:"",editorMode:"source",editorSaved:false,editorBaseHash:"",editorBaseUpdatedAt:"",issueEditEnabled:false,issuePublishConfirm:false,issuePublishIntent:null,editorDraftVersion:0,issuePublishToken:"",issuePublishRequestId:null,issuePublishReceipt:null,namespace:"",metric:"cpu",range:"1h",loading:false,error:"",draft:null,reviewDraft:{role:"product",verdict:"changes-required",note:""},detailPage:1,detailFilter:"all",sampleIndex:null,historyKey:"",loadedAt:0,advancedProfiles:null,advancedDetail:null,advancedDraft:{},advancedUntil:null,advancedAfter:0,advancedWorkflow:"",advancedCasePage:1,advancedRadarIndex:null};
}
export const matchingText=(value,query)=>JSON.stringify(value).toLowerCase().includes(String(query||"").trim().toLowerCase());
export function localPage(rows,page=1,size=10){
  const pageCount=Math.max(1,Math.ceil(rows.length/size)),current=Math.min(pageCount,Math.max(1,Number(page)||1));
  return {items:rows.slice((current-1)*size,current*size),page:current,pageCount,total:rows.length,pageSize:size};
}
export function reportSummary(results=[]){
  const counts={pass:0,fail:0,skip:0,error:0,timeout:0,cancelled:0,unknown:0},byId=new Map();
  for(const row of results){const key=Object.hasOwn(counts,row.result)?row.result:"unknown";counts[key]++;const states=byId.get(row.id)||new Set();states.add(key);byId.set(row.id,states);}
  return {counts,total:results.length,flaky:[...byId.values()].filter(v=>v.has("pass")&&["fail","error","timeout"].some(s=>v.has(s))).length,distinct:byId.size};
}
export function evaluationSummary(samples=[]){
  let baselinePass=0,candidatePass=0,regressions=0,improvements=0,unknown=0,paired=0;
  for(const s of samples){if(s.baseline==="pass")baselinePass++;if(s.candidate==="pass")candidatePass++;if(!["pass","fail"].includes(s.baseline)||!["pass","fail"].includes(s.candidate)){unknown++;continue;}paired++;if(s.baseline==="pass"&&s.candidate==="fail")regressions++;if(s.baseline==="fail"&&s.candidate==="pass")improvements++;}
  return {total:samples.length,baselinePass,candidatePass,regressions,improvements,unknown,paired};
}
export function metricPlot(points,start,end,width=700,height=180){
  const valid=points.filter(p=>Number.isFinite(p[0])&&Number.isFinite(p[1]));
  if(!valid.length||!Number.isFinite(start)||!Number.isFinite(end)||end<=start)return null;
  const min=Math.min(...valid.map(p=>p[1])),max=Math.max(...valid.map(p=>p[1])),spread=max-min||Math.max(1,Math.abs(max)*0.05);
  const segments=[];let segment=[];
  for(const p of points){if(!Number.isFinite(p[0])||!Number.isFinite(p[1])){if(segment.length)segments.push(segment);segment=[];}else segment.push([(p[0]-start)/(end-start)*width,height-10-(p[1]-min)/spread*(height-20)]);}
  if(segment.length)segments.push(segment);
  return {min,max,segments};
}

/**
 * Waterfall spans from real observation events. Each row reports the worker's
 * own durationMs when present; otherwise the gap to the next event *in the same
 * attempt* is shown and labelled as an observation gap. Bars never cross an
 * attempt boundary, and arrival order is not treated as causality.
 */
export function observationSpans(task) {
  const events = (task?.observation?.events ?? [])
    .filter((x) => Number.isFinite(Date.parse(x.observedAt)))
    .slice()
    .sort(
      (a, b) =>
        Date.parse(a.observedAt) - Date.parse(b.observedAt) ||
        (a.sequence ?? 0) - (b.sequence ?? 0),
    );
  if (!events.length) return { spans: [], total: 0, origin: 0, groups: [] };
  const origin = Date.parse(events[0].observedAt);
  const groups = [];
  const groupOf = (attempt) => {
    const key = attempt ?? "";
    let group = groups.find((entry) => entry.attempt === key);
    if (!group) groups.push((group = { attempt: key, workerId: null, spans: [] }));
    return group;
  };
  const spans = events.map((event, index) => {
    const start = Date.parse(event.observedAt) - origin;
    const attempt = event.attempt ?? null;
    const next = events
      .slice(index + 1)
      .find((candidate) => (candidate.attempt ?? null) === attempt);
    const gapMs = next ? Math.max(0, Date.parse(next.observedAt) - origin - start) : null;
    const reported = Number.isFinite(event.durationMs) && event.durationMs >= 0
      ? event.durationMs
      : null;
    const attemptPrefix = attempt ? `${attempt}:` : "";
    const span = {
      id: `${attemptPrefix}${event.stage}:${event.sequence ?? index}`,
      event,
      stage: event.stage,
      state: event.state,
      start,
      duration: reported ?? (gapMs ?? 0),
      reportedDurationMs: reported,
      gapMs,
      durationSource: reported !== null ? "reported" : gapMs !== null ? "gap" : "none",
      at: event.observedAt,
      workerId: event.workerId ?? null,
      attempt,
      sequence: event.sequence ?? null,
      usage: event.usage ?? null,
      resource: event.resource ?? null,
      open: gapMs === null,
    };
    const group = groupOf(attempt);
    group.spans.push(span);
    group.workerId ??= span.workerId;
    return span;
  });
  const ends = spans.map((span) => span.start + span.duration);
  return { spans, origin, total: Math.max(1, ...ends), groups };
}

/** Stage labels follow the worker's own vocabulary. */
export const stageLabels = Object.freeze({
  worker: "Worker",
  "worker-resource": "资源采样",
  "base-check": "基线核对",
  checkout: "检出工作区",
  prepare: "安装依赖",
  "baseline-checks": "基线检查",
  model: "模型调用",
  "model-usage": "模型用量",
  apply: "应用候选",
  "candidate-checks": "候选检查",
  proposal: "提交候选",
  publish: "发布修复 PR",
  cleanup: "资源清理",
  receipt: "完成回执",
});
