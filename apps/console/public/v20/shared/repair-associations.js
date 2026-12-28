import { recordedUtcMs } from "./recorded-utc.js";
export { recordedUtcMs };
const nonblank = (s) => typeof s === "string" && s.trim().length > 0;
const identifier = (s) => typeof s === "string" && s.length <= 160 &&
  /^[A-Za-z0-9]/.test(s) && !/[^A-Za-z0-9._:-]/.test(s) &&
  !/gh[pousr]_|github_pat_/i.test(s);
export const repairStates = Object.freeze({pending:"排队中",running:"运行中",completed:"任务已完成",
  failed:"任务失败",cancelled:"已取消",skipped:"已跳过",unknown:"任务状态未知"});


// Join only explicit records; a successful task does not attest to recovery.
export function repairAssociations(s) {
  const p = s?.project;
  if (!nonblank(p?.id) || !nonblank(p?.repo) || !Array.isArray(s.tasks) || !Array.isArray(s.activity))
    return { available:false, total:null, rows:[] };
  const scope = JSON.stringify([p.id,p.repo]), tasks = new Map(), events = new Map(), grouped = new Map();
  for (const entry of s.tasks) {
    const key = entry?.task?.id;
    if (identifier(key)) tasks.set(key, tasks.has(key) ? null : entry);
  }
  for (const e of s.activity) {
    if (!identifier(e?.id)) continue;
    if (!events.has(e.id)) { events.set(e.id,e); continue; }
    const prev = events.get(e.id);
    if (prev && ["action","taskId","projectScope","at"].some((key) => prev[key] !== e[key])) events.set(e.id,null);
  }
  for (const e of events.values()) {
    if (e?.action !== "monitoring-repair" || e.projectScope !== scope) continue;
    const t = tasks.get(e.taskId);
    if (!t || t.deliveryBinding?.projectScope !== scope) continue;
    const state = t.status?.status;
    const row = grouped.get(e.taskId) ?? {taskId:e.taskId,state:Object.hasOwn(repairStates,state) ? state : "unknown",count:0,at:null};
    row.count++;
    const ms = recordedUtcMs(e.at);
    if (Number.isFinite(ms) && (row.at === null || ms > recordedUtcMs(row.at))) row.at = new Date(ms).toISOString();
    grouped.set(e.taskId,row);
  }
  const rows = [...grouped.values()].sort((a,b) => {
    const am = a.at === null ? -Infinity : recordedUtcMs(a.at), bm = b.at === null ? -Infinity : recordedUtcMs(b.at);
    return am !== bm ? (am > bm ? -1 : 1) : a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0;
  });
  return {available:true,total:rows.length,rows:rows.slice(0,20)};
}
