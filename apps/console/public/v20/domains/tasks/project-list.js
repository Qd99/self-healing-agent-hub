import { empty } from "../../shared/view.js";
import { choices, field, listTable, panel, submit, text } from "../../shared/workspace.js";

const nonblank = (s) => typeof s === "string" && s.trim().length > 0;
const states = { all:"全部", pending:"排队中", running:"运行中", completed:"已完成", failed:"失败", cancelled:"已取消", skipped:"已跳过" };
const sources = { "same-repo":"同仓来源", "cross-source":"跨来源", unknown:"来源未提供" };
const unknown = () => ({available:false,currentTotal:null,historyCount:null,matched:null,page:1,pageCount:1,rows:[]});

// A read-only projection. A repository match alone never proves project identity.
export function projectTaskList(snapshot, { query = "", state = "all", page = 1 } = {}) {
  const p = snapshot?.project;
  if (!nonblank(p?.id) || !nonblank(p?.repo) || !Array.isArray(snapshot.tasks)) return unknown();
  const scope = JSON.stringify([p.id,p.repo]), unique = new Map();
  for (const entry of snapshot.tasks) {
    const id = entry?.task?.id;
    if (nonblank(id)) unique.set(id, unique.has(id) ? null : entry);
  }
  const term = typeof query === "string" ? query.trim().slice(0,200).toLowerCase() : "";
  let currentTotal = 0, historyCount = 0;
  const filtered = [];
  for (const [id, entry] of unique) {
    if (!entry) continue;
    const receipt = entry.deliveryBinding;
    if (receipt != null && (typeof receipt !== "object" || Array.isArray(receipt))) continue;
    const binding = receipt?.projectScope, repo = entry.task.payload?.repo;
    if (binding == null) { if (repo === p.repo) historyCount++; continue; }
    if (binding !== scope) continue;
    currentTotal++;
    const title = nonblank(entry.title) ? entry.title : id;
    const status = Object.hasOwn(states,entry.status?.status) && entry.status.status !== "all"
      ? entry.status.status : "unknown";
    if ((state !== "all" && state !== status) || (term && ![id,title].some(s => s.toLowerCase().includes(term)))) continue;
    filtered.push({ id,title,state:status,source:repo === p.repo ? "same-repo" : nonblank(repo) ? "cross-source" : "unknown" });
  }
  const matched = filtered.length, pageCount = Math.max(1, Math.ceil(matched / 20));
  const current = Number.isSafeInteger(page) ? Math.min(pageCount,Math.max(1,page)) : 1;
  return { available:true,currentTotal,historyCount,matched,page:current,pageCount,rows:filtered.slice((current-1)*20,current*20) };
}

export function renderProjectTasks(snapshot, filters, fresh) {
  const m = projectTaskList(fresh ? snapshot : null, filters);
  const controls = `<form class="v-inline" data-local="project-task-filter">${field("q","搜索标题或 ID",filters.query,{max:200})}${choices("state","任务状态",states,filters.state)}${submit("筛选")}</form>`;
  const records = m.available ? controls +
    listTable(["任务","状态","来源"], m.rows.map(r => [
      `<details class="v-disclosure"><summary>${text(r.title)}</summary><p class="v-id">ID：${text(r.id)}</p></details>`,
      text(states[r.state] ?? "状态未知"), text(sources[r.source]),
    ]), m.currentTotal ? "此筛选没有匹配任务" : "当前项目没有已绑定任务") +
    `<p class="v-note">同仓历史、归属未核验：${m.historyCount} 项（仅计数）。</p>
    <div class="v-pagination"><span>第 ${m.page} / ${m.pageCount} 页 · 共匹配 ${m.matched} 项</span>
    <div class="v-actions"><button type="button" class="v-button" data-action="project-task-prev" ${m.page<=1?"disabled":""}>上一页</button>
    <button type="button" class="v-button" data-action="project-task-next" ${m.page>=m.pageCount?"disabled":""}>下一页</button></div></div>`
    : empty("本次未能核实项目范围", "未把缺少快照算作零项。");
  return panel("当前项目任务（只读）",records,"只显示有明确项目绑定的任务。",
    '<a href="#tasks">返回管理快照</a>');
}
