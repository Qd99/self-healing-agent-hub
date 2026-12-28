// Issue, task-room ownership, Run, PR and local decisions come from separate reads.
import { e, button, note, time } from "./workbench-view-kit.js";
import { isGithubWorkspaceRepo } from "./v20/api/contract.generated.js";
import { runStatusLabel } from "./collab-model.js";
import { renderPrChecks } from "./workbench-pr-reading.js";
import {
  boundActivity,
  decisionBinding,
  decisionOf,
} from "./requirement-lifecycle-model.js";

const decisionNames = {submit:"已提交待审",resubmit:"已重新提交",reject:"已拒绝",return:"已退回补充"};
const decisionPrompts = {submit:"提交说明",resubmit:"重新提交说明",reject:"拒绝原因",return:"需补充的内容"};

function stagesFor(item,activity,pr,decision,reviews) {
  const roles = reviews?.known ? reviews.current.byRole.size : 0;
  const pending = ["submit","resubmit"].includes(decision?.payload.decision);
  const run = activity?.threads.some(thread => thread.runs.some(r => r.id && r.status));
  const pull = Boolean(pr?.kind === "pr" && pr.number && pr.headSha);
  const closed = item.state === "closed" && pr?.merged === true;
  return [
    ["review","待评审",pending,pending,true],
    ["three","三方评审",roles>0,roles===3,roles ? roles+"/3 岗已记录" : ""],
    ["approved","已批准",false,false,""],
    ["development","开发中(Run)",run,run,run && "已有 Run"],
    ["pr","PR/CI",pull,pull,pull && "已读取 PR"],
    ["closed","已合并关单",closed,closed,closed && "合并与关单已核验"]
  ];
}
export function issueListMeta(item, project) {
  const activity = boundActivity(item, project);
  const names = [
    ...new Set(
      activity?.threads
        .flatMap((thread) => thread.runs.map((run) => run.agentName))
        .filter(Boolean) ?? [],
    ),
  ];
  const tag =
    item.state === "closed"
      ? "Issue 已关闭"
      : activity?.threads.some((t) => t.runs.length)
        ? "有关联 Run"
        : "进度待核验";
  return `<span class="rw-issue-meta"><span>${e(tag)}</span>${
    names.length
      ? names
          .slice(0, 3)
          .map(
            (name) =>
              `<span class="rw-owner" aria-label="执行 Agent：${e(name)}" title="${e(name)}">${e([...name][0])}</span>`,
          )
          .join("")
      : "<span>Agent 待确认</span>"
  }</span>`;
}

function decisionPanel(s, w, item) {
  const allowed = decisionBinding(s, w),
    record = decisionOf(item, s.snapshot?.project);
  const key = allowed && JSON.stringify(allowed),
    draft = key && w.decisionDraft?.key === key ? w.decisionDraft : null;
  const action = record?.payload.decision;
  const pending = ["submit","resubmit"].includes(action);
  const fact = record ? `<p class="rw-rationale" data-decision="${e(action)}"><b>${decisionNames[action]}</b> · ${e(record.actor)} · ${time(record.at)}<br>${decisionPrompts[action]}：${e(record.payload.note)}</p>` : "";
  const actionButton = (name,action) => button(name,"wb-decision-open",`data-value="${action}"`,"default",!allowed);
  return `<section class="rw-decision" tabindex="-1"><h3>需求审批</h3>${fact}<div class="rw-decisions">
    <button class="ui-button" type="button" disabled>批准并派活</button>${actionButton("拒绝","reject")}${actionButton("退回补充","return")}
    ${pending ? "" : record ? actionButton("重新提交","resubmit") : actionButton("提交本地待审","submit")}</div>
    ${draft ? `<form id="wb-decision-form" class="wb-form"><label for="wb-decision-note">#${item.number} · ${decisionPrompts[draft.action]}（必填）</label>
      <textarea id="wb-decision-note" name="note" required maxlength="500" rows="2">${e(draft.note)}</textarea>
      ${["submit","resubmit"].includes(draft.action) ? note("提交后由当前管理身份 " + s.snapshot.auth.actor + " 在审批收件箱办理。") : ""}
      <div class="rw-decisions"><button type="submit" class="ui-button ui-button-primary">确认保存本地决定</button>${button("取消","wb-decision-cancel")}</div></form>` : ""}
    ${!allowed ? note(item.state === "closed" ? "已关闭需求只读。" : "需要当前管理身份、审批权限及完整版本，才可记录决定。") : ""}
    <details><summary>派活待接入</summary><div class="rw-decisions">
      <label>执行 Agent <select disabled><option>授权候选未提供</option></select></label>
      <label>模型 <select disabled><option>许可模型未提供</option></select></label>
      <label>分支 <select disabled><option>允许分支未提供</option></select></label></div>${note("需服务端返回该需求允许的 Agent、模型与任务分支，并在同一次幂等确认中校验项目、正文指纹、基线、预算和审批权限，冻结派活参数，回传决定及 Run 标识。")}</details></section>`;
}

function threadEvidence(w, item, project, activity) {
  if (!activity) return note("任务线程读取不可用或项目绑定无法核验。");
  if (!activity.threads.length)
    return note(
      "尚无绑定到此项目、仓库和 Issue 的任务线程。执行 Agent、Run、PR 和 CI 待核验。",
    );
  return (
    activity.threads
      .map((t) => {
        const n = t.prNumber,
          pr =
            w.relatedPull?.issue === item.number && w.relatedPull.number === n
              ? w.relatedPull
              : null;
        const pullLink =
          Number.isSafeInteger(n) &&
          n > 0 &&
          isGithubWorkspaceRepo(project.repo)
            ? `<a href="https://github.com/${e(project.repo)}/pull/${n}" target="_blank" rel="noopener noreferrer">PR #${n}</a> ${button("读取 PR 与 CI", "wb-related-pr", `data-id="${n}"`)}`
            : "暂无绑定 PR";
        return `<article class="rw-run"><div class="rw-decisions"><b>${e(t.name)}</b>${button("实时进展日志", "wb-thread-log", `data-id="${e(t.id)}"`)}</div>
    ${t.runs.map((run) => `<p><b>${e(run.agentName || "执行 Agent 待确认")}</b> · ${e(runStatusLabel(run.status))} · ${e(run.model || "模型未记录")}<br><code>${e(run.id)}</code> · ${e(run.progress || "进度未上报")} · 分支未记录</p>`).join("") || note("线程尚无 Run 记录。")}
    ${t.omittedRuns ? note("另有 " + t.omittedRuns + " 条 Run，可在房间日志查阅。") : ""}
    <div class="rw-decisions">${pullLink}${pr?.item?.headSha && isGithubWorkspaceRepo(project.repo) ? `<a href="https://github.com/${e(project.repo)}/pull/${n}/checks" target="_blank" rel="noopener noreferrer">查看 CI</a>` : ""}
    ${button("取消 Run","wb-unavailable","","default",true)} ${button("合并并关单","wb-unavailable","","default",true)}</div>${note("取消需管理端对指定 Run 的撤销权限与回执。合并、关单需分别授权。")}
    ${pr?.item ? `<p>${pr.item.merged === true ? "PR 已合并" : pr.item.merged === false ? "PR 未合并" : "PR 合并未核验"} · ${e(pr.item.headSha || "HEAD 未确认")} · 读取于 ${time(pr.observedAt)}</p>${renderPrChecks(pr.item)}` : note(pr?.error || (pr?.loading ? "正在读取 PR 与 CI…" : "PR 合并未核验 · CI 未核验"))}</article>`;
      })
      .join("") +
    (activity.omittedThreads
      ? note(
          "另有 " +
            activity.omittedThreads +
            " 个关联线程，当前仅显示最近六个。",
        )
      : "")
  );
}

export function renderLifecycle(s, w, item, reviews, withPanels = true) {
  const project = s.snapshot?.project;
  const activity = boundActivity(item, project),
    decision = decisionOf(item, project);
  const related =
    w.relatedPull?.issue === item.number &&
    activity?.threads.some((t) => t.prNumber === w.relatedPull.number)
      ? w.relatedPull.item
      : null;
  const stages = stagesFor(item,activity,related,decision,reviews);
  const step = stages.findLast(row => row[2])?.[0];
  const closed =
    item.state === "closed"
      ? "Issue 已关闭"
      : item.state === "open"
        ? "Issue 开放"
        : "Issue 状态未核验";
  return `<section class="rw-life" aria-label="需求流转"><ol>${stages.map(([id,name,seen,complete,detail]) =>
    `<li data-stage="${id}"${step===id ? ' aria-current="step"' : ""} data-evidence="${seen ? "seen" : "missing"}"><strong>${name}</strong><small>${seen ? (complete && (id!=="review" || id!==step) ? "✓ " : "") + (detail === true ? "已登记" : detail) : "待证据"}</small></li>`).join("")}</ol>
    <p class="wb-meta">${closed} · ${related?.merged === true ? "PR 已合并" : related?.merged === false ? "PR 未合并" : "PR 合并未核验"} · ${step ? "按已读取证据定位" : "当前步骤待核验"}</p>
    ${withPanels ? decisionPanel(s,w,item) + `<section><h3>开发状态</h3>${threadEvidence(w,item,project,activity)}</section>` : ""}</section>`;
}
