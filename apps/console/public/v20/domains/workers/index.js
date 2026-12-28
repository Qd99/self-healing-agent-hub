import { e, empty, formatTime } from "../../shared/view.js";
import { recordedUtcMs } from "../../shared/recorded-utc.js";
import { renderWorkers } from "./views.js";
import { workerReading } from "./reading.js";
export { renderWorkers } from "./views.js";

const states = { unconfigured: "未配置", forbidden: "无权读取", loading: "加载中", error: "读取未核验", missing: "未提供" };
function stateLabel(src) {
  return src && Object.hasOwn(states, src.state) ? states[src.state] : "未读取";
}
const safeTime = at => Number.isFinite(recordedUtcMs(at)) ? formatTime(at) + " 北京时间" : "未提供";

function samplesFor(snapshot, source, page) {
  if (source?.state !== "ready") return source;
  const p = snapshot?.project, data = source.value, scope = JSON.stringify([p?.id, p?.repo]);
  if (typeof p?.id !== "string" || !p.id.trim() || typeof p?.repo !== "string" || !p.repo.trim() ||
      source.requestedSamplePage !== page || !data || !Array.isArray(data.items) || data.page !== page ||
      data.pageSize !== 20 || !Number.isSafeInteger(data.total) || data.total < 0 || data.total > 720 ||
      data.pageCount !== Math.max(1, Math.ceil(data.total / 20)) ||
      data.items.length !== Math.max(0, Math.min(20, data.total - (page - 1) * 20)) ||
      data.items.some(row => !row || row.project !== scope)) return { state: "error" };
  return source;
}

function observations(row, sampledAt) {
  if (!Array.isArray(row.workers) || row.workers.length > 12000) return null;
  return Array.from(row.workers, w => workerReading(w, sampledAt));
}

function sampleSummary(source) {
  if (source?.state !== "ready") return stateLabel(source);
  const rows = source.value.items;
  if (!rows.length) return "本页未返回采样记录，资源未核验。";
  const timed = rows.map(row => ({ row, ms: recordedUtcMs(row.at) })).filter(x => Number.isFinite(x.ms));
  if (!timed.length) return "本页没有可核的 Hub 采样时间。";
  const latest = Math.max(...timed.map(x => x.ms)), tied = timed.filter(x => x.ms === latest);
  const workers = observations(tied[0].row, latest);
  if (tied.length > 1) {
    // Compare observations only within equal-time samples in this project.
    // Order and unrelated fields are not evidence of a different reading.
    const key = list => list === null ? null : JSON.stringify(list.map(item => JSON.stringify(item)).sort());
    const first = key(workers);
    if (tied.slice(1).some(x => key(observations(x.row, latest)) !== first)) return "本页同一采样时刻的观察冲突，资源未核验。";
  }
  const time = `本页有效时刻内最近的 Hub 采样：${safeTime(tied[0].row.at)}`;
  if (workers === null) return time + " · Worker 资源观察未提供或超出可核范围。";
  if (!workers.length) return time + " · 0 条资源观察，本次未采到 Worker 读数。";
  const range = (i, unit) => {
    const valid = workers.map(w => w[i]).filter(v => v !== null);
    if (!valid.length) return `未提供（0/${workers.length}）`;
    const min = Math.min(...valid), max = Math.max(...valid);
    return `${min === max ? min : min + "–" + max} ${unit}（${valid.length}/${workers.length}）`;
  };
  return `${time} · ${workers.length} 条资源观察 · RSS：${range("rss","字节")} · 进程累计 CPU：${range("cpu","毫秒")}。`;
}

export function renderWorkerObservations(snapshot, r = {}, fresh = false, legacy = false) {
  const count = fresh && Array.isArray(snapshot?.engines) ? `${snapshot.engines.length} 条引擎登记` : "登记未核验";
  const entry = (key, label, value) => `<div data-worker-source="${key}"><dt>${label}</dt><dd>${e(value)}</dd></div>`;
  const autoloop = fresh ? r.autoloop : null, runner = fresh ? r.runner : null;
  const data = autoloop?.state === "ready" && autoloop.value?.source === "autoloop" ? autoloop.value : null;
  let heartbeat = stateLabel(autoloop);
  if (Array.isArray(data?.agents)) {
    const marked = data.agents.filter(a => a?.online === true).length;
    const known = data.agents.filter(a => typeof a?.online === "boolean").length;
    heartbeat = `本次返回 ${data.agents.length} 条名册；已观测心跳 ${marked}（${known} 条有状态）。来源时间：${recordedUtcMs(data.observedAt) === 0 ? "未提供" : safeTime(data.observedAt)}`;
  }
  const ready = { ready: "来源报告已就绪", blocked: "来源报告受阻", unknown: "就绪状态未知", unconfigured: "未配置" };
  const status = runner?.state === "ready" ? ready[Object.hasOwn(ready, runner.value?.state) ? runner.value.state : "unknown"] : stateLabel(runner);
  return `<section data-worker-observations aria-label="执行器观测来源" class="${legacy ? "ui-card" : "v-plane"}"><dl class="${legacy ? "ui-config-grid" : "v-properties"}">
    ${entry("hub","Hub 登记",count)}${entry("heartbeat","Autoloop 心跳",heartbeat)}
    ${entry("runner","Runner 就绪",status)}${entry("sample","本地资源采样",sampleSummary(fresh ? r.samples : null))}
    </dl><p class="${legacy ? "muted" : "v-note"}">分源观察，不按名称合并。采样条数不是节点数量，不能据此推断资源槽或在线容量。</p></section>`;
}

export function renderWorkersPage(snapshot, resources, views, page, fresh) {
  const checked = { ...resources, samples: samplesFor(snapshot, resources.samples, page) };
  const summary = renderWorkerObservations(snapshot, checked, fresh);
  return summary + (fresh ? renderWorkers(snapshot, checked, views) : empty("当前快照未确认，明细暂不可核对。"));
}
