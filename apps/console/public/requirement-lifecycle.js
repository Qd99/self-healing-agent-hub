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

const stages = [
  ["review", "待评审"],
  ["approved", "已批准"],
  ["development", "开发中"],
  ["pr", "PR待审"],
  ["closed", "已合并/已关闭"],
];

function currentStage(item, activity, pr, decision, reviewKnown) {
  if (item.state === "closed" || pr?.merged === true) return "closed";
  if (pr?.state === "open" && pr.draft === false) return "pr";
  if (
    activity?.threads.some((thread) =>
      thread.runs.some((run) =>
        ["dispatched", "running", "waiting_approval", "blocked"].includes(
          run.status,
        ),
      ),
    )
  )
    return "development";
  if (decision?.payload.decision === "return" || reviewKnown) return "review";
  return "";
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
  const fact = record
    ? `<p>${record.payload.decision === "reject" ? "已拒绝" : "已退回补充"} · ${e(record.actor)} · ${time(record.at)} · ${e(record.payload.note)}</p>`
    : "";
  return `<section class="rw-decision"><h3>需求审批</h3>${fact}<div class="rw-decisions">
    <button class="ui-button" type="button" disabled>批准并派活</button>${button("拒绝", "wb-decision-open", 'data-value="reject"', "default", !allowed)}
    ${button("退回补充", "wb-decision-open", 'data-value="return"', "default", !allowed)}</div>
    ${
      draft
        ? `<form id="wb-decision-form" class="wb-form"><label for="wb-decision-note">${draft.action === "reject" ? "拒绝" : "退回补充"} #${item.number} 的原因</label>
      <textarea id="wb-decision-note" name="note" required maxlength="500" rows="2">${e(draft.note)}</textarea>
      <div class="rw-decisions"><button type="submit" class="ui-button ui-button-primary">确认保存本地决定</button>${button("取消", "wb-decision-cancel")}</div></form>`
        : ""
    }
    ${!allowed && !record ? note(item.state === "closed" ? "已关闭需求只读。" : "完整读取当前版本并取得审批权限后，可记录本地决定。") : ""}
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
    ${t.runs.map((run) => `<p><b>${e(run.agentName || "执行 Agent 待确认")}</b> · ${e(runStatusLabel(run.status))} · ${e(run.model || "模型未记录")}<br><code>${e(run.id)}</code>${run.progress ? " · " + e(run.progress) : ""}</p>`).join("") || note("线程尚无 Run 记录。")}
    ${t.omittedRuns ? note("另有 " + t.omittedRuns + " 条 Run，可在房间日志查阅。") : ""}
    <div class="rw-decisions">${pullLink}</div>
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

export function renderLifecycle(s, w, item, reviewKnown) {
  const project = s.snapshot?.project;
  const activity = boundActivity(item, project),
    decision = decisionOf(item, project);
  const related =
    w.relatedPull?.issue === item.number &&
    activity?.threads.some((t) => t.prNumber === w.relatedPull.number)
      ? w.relatedPull.item
      : null;
  const step = currentStage(item, activity, related, decision, reviewKnown);
  const closed =
    item.state === "closed"
      ? "Issue 已关闭"
      : item.state === "open"
        ? "Issue 开放"
        : "Issue 状态未核验";
  return `<section class="rw-life" aria-label="需求流转"><ol>${stages.map(([id, name]) => `<li data-stage="${id}"${step === id ? ' aria-current="step"' : ""}>${name}</li>`).join("")}</ol>
    <p class="wb-meta">${closed} · ${related?.merged === true ? "PR 已合并" : related?.merged === false ? "PR 未合并" : "PR 合并未核验"} · ${step ? "按已读取证据定位" : "当前步骤待核验"}</p>
    ${decisionPanel(s, w, item)}<section><h3>开发状态</h3>${threadEvidence(w, item, project, activity)}</section></section>`;
}
