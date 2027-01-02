import {
  button,
  canWrite,
  e,
  empty,
  label,
  note,
  options,
  pager,
  props,
  prose,
  section,
  status,
  time,
  uiSearch,
  uiSelect,
  uiStatus,
} from "./workbench-view-kit.js";
import { assessReviews, renderCoverage } from "./v20/domains/approvals/index.js";
import { issueListMeta, renderLifecycle, renderLifecyclePanels, renderPrimaryDecisions } from "./requirement-lifecycle.js";
import { renderBatchDecisions } from "./requirement-batch.js";
import { icon } from "./icons.js";
import { renderDocumentMarkdown } from "./workbench-markdown.js";
import {
  githubWorkspace,
  isGithubWorkspaceRepo,
} from "./v20/api/contract.generated.js";
import {
  matchingText,
  requirementPaneKey,
  requirementSections,
  workbenchScope,
  workbenchTabs,
} from "./workbench-model.js";
import {
  renderDiscussion,
  renderDiscussionToggle,
} from "./workbench-discussion.js";
import {
  prCoverage,
  renderPrChecks,
  renderPrFiles,
  renderPrReviews,
} from "./workbench-pr-reading.js";

const sourceErrors = {
  GITHUB_FORBIDDEN: "GitHub 拒绝读取",
  GITHUB_NOT_VISIBLE: "GitHub 资源不可见",
  GITHUB_SOURCE_CHANGED: "GitHub 来源已变化",
  GITHUB_RATE_LIMITED: "GitHub 限流",
  GITHUB_HEAD_CHANGED: "PR 提交正在变化",
  WORKBENCH_UNCONFIGURED: "GitHub 未配置",
};

function githubSync(w) {
  const { data, detail, githubReadError: error, githubSyncOpen: open } = w;
  const detailFailed = error?.part === "detail";
  const observation = detailFailed
    ? (data?.sync ?? detail?.sync)
    : (detail?.sync ?? data?.sync);
  const quota = observation?.rateLimit;
  const failed = error
    ? (sourceErrors[error.code] ??
      (detailFailed ? "详情刷新失败" : "列表刷新失败"))
    : "";
  const stale = Boolean(error && (detailFailed ? detail : data || detail));
  const coverage = prCoverage(w.tab === "github-prs" ? detail?.item : null);
  const limited = Boolean(detail?.sync?.rateLimited);
  const missing = coverage.some((row) => row.missing);
  const partial = coverage.some((row) => row.partial);
  const statusLabel = failed
    ? failed + (stale ? " · 上次数据已陈旧" : "")
    : w.loading
      ? "读取中"
      : limited
        ? "部分读取受限"
        : missing
          ? "部分资源未读取"
          : partial
            ? "PR 仅部分覆盖"
            : observation
              ? "已读取当前页"
              : "未报告同步状态";
  const timestamp = (value) => value?.sync?.observedAt ?? value?.observedAt;
  const pageLabel = (page, more) =>
    page
      ? `第 ${page} 页${more ? (page < githubWorkspace.maxPage ? " · 有下一页" : " · 达到可读页数上限") : ""}`
      : "未读取";
  return {
    action: button(
      "同步状态",
      "wb-github-sync",
      `id="wb-github-sync" aria-expanded="${Boolean(open)}" aria-controls="wb-github-sync-panel"`,
      "default",
    ),
    status: `<div class="wb-read-status" role="status">${uiStatus({ label: statusLabel, tone: failed || limited || missing || partial ? "warning" : "neutral" })}${w.githubPaused ? uiStatus({ label: "自动更新已暂停", tone: "warning" }) : ""}</div>`,
    panel: `<section id="wb-github-sync-panel" class="rw-sync" aria-labelledby="wb-github-sync"${open ? "" : " hidden"}>${
      open
        ? props([
            ["来源实例", observation?.sourceInstanceId],
            [
              "自动更新",
              w.githubPaused
                ? "已暂停；手动刷新可读取一次"
                : "空闲时约 30 秒轮询",
            ],
            ["列表范围", pageLabel(data?.page, data?.hasMore)],
            [
              "详情范围",
              detail
                ? `#${detail.item.number} · 评论${pageLabel(detail.page, detail.hasMore)}`
                : "未读取",
            ],
            ...coverage.map(({ label, value }) => [label, value]),
            ["列表观测（北京时间）", time(timestamp(data))],
            ["详情观测（北京时间）", time(timestamp(detail))],
            ["配额余量", quota?.remaining ?? "未报告"],
            ["配额重置（北京时间）", time(quota?.resetAt)],
          ]) +
          note(
            "只读取当前查询页，不是全仓同步。暂停仅影响本页 GitHub 自动读取，任务快照仍正常更新。",
          ) +
          `<div class="rw-page-actions">${button(w.githubPaused ? "恢复自动更新" : "暂停自动更新", "wb-github-pause", 'id="wb-github-pause"', "default")}${button("刷新", "wb-refresh", 'id="wb-refresh"', "default", w.loading)}</div>`
        : ""
    }</section>`,
  };
}

function repoLink(repo, label, path = "", className = "") {
  if (!isGithubWorkspaceRepo(repo)) return "";
  return `<a class="${className}" href="https://github.com/${e(repo)}${path}" target="_blank" rel="noopener noreferrer">${label}${icon("ArrowUpRight", 12)}</a>`;
}

function tabs(items, active, action, title, className = "") {
  return `<div class="rw-tabs ${className}" role="group" aria-label="${title}">${items
    .map(([id, text]) =>
      button(
        text,
        action,
        `id="${action}-${id}" data-tab="${id}" data-value="${id}" aria-pressed="${id === active}"`,
      ),
    )
    .join("")}</div>`;
}

function matches(row, query) {
  return matchingText(
    [
      `#${row.number}`,
      row.title,
      row.author,
      row.headRef,
      row.baseRef,
      ...(row.labels || []),
    ],
    query,
  );
}

function renderList(state, w, pr, controls, inbox) {
  const project = state.snapshot?.project;
  const rows = w.data?.items || [];
  const shown = rows.filter((row) => matches(row, w.query));
  const page = w.data?.page ?? w.page;
  const statusError = {
    forbidden: "GitHub 拒绝读取主干基线",
    "rate-limited": "GitHub 已限制主干基线读取频率",
    unavailable: "主干基线读取失败",
  }[w.data?.requirementStatusError];
  const partial = [
    statusError && statusError + "，本地决定待核验。",
    rows.some(row => row.activityError) && "任务记录服务暂不可用，执行归属待核验。",
  ].filter(Boolean);
  const warning = partial.length ? `<div class="wb-error" role="alert">${e(partial.join(" "))} ${button("重读列表证据","wb-refresh")}</div>` : "";
  return `<header class="rw-list-head"><h2>${inbox ? "待我处理的需求" : pr ? "Pull Requests" : "需求列表"}</h2>${w.data ? `<span class="wb-meta">${shown.length} / ${rows.length}（本页）</span>` : ""}</header>${warning}${inbox ? renderBatchDecisions(state, w) : ""}${pr || inbox ? "" : `<div class="rw-list-filter">${controls}</div>`}
    <div class="rw-result-list" id="rw-result-list" data-requirement-scroll="${e(requirementPaneKey(w, "list", w.githubState, page, w.query))}">${
      shown
        .map((row) => {
          const selected = Number(w.selected) === row.number;
          return `<button type="button" class="rw-row" id="rw-result-${e(row.number)}" data-action="wb-select" data-id="${e(row.number)}" aria-pressed="${selected}"><span class="rw-row-number mono">#${e(row.number)}${row.headRef ? ` · ${e(row.headRef)}` : ""}</span><strong>${e(row.title)}</strong><span class="rw-row-meta">${status(row.draft ? "Draft" : row.state)}${pr ? "" : issueListMeta(row, project)}<span>${icon("MessageCircle", 13)}${e(row.comments ?? "—")}</span></span></button>`;
        })
        .join("") ||
      (w.data
        ? empty(
            inbox ? "本页无已核验的待办" : rows.length ? "本页没有匹配记录" : "本页没有记录",
            !rows.length && !pr && w.data.hasMore
              ? "GitHub 原始页可能包含 PR；可继续翻页。"
              : "",
          )
        : empty(w.loading ? "正在读取 GitHub" : "尚未读取列表"))
    }</div>
    ${w.data ? pager(page, Boolean(w.data.hasMore && page < githubWorkspace.maxPage)) : ""}`;
}

function reviewDifferences(current) {
  const counted = [...current.byRole.values()];
  const verdicts = new Set(counted.map(record => record.payload.verdict));
  const summary = verdicts.size > 1 ? "存在分歧" : counted.length === 3 ? "三岗结论一致" : "记录不足，无法核对全部结论";
  const actors = new Set(counted.map(record => record.actor));
  const attribution = counted.length ? ` · ${actors.size} 个记录身份` : "";
  return note(summary + attribution + (verdicts.size > 1 ? " · " + counted.map(r => label(r.payload.role) + "：" + label(r.payload.verdict)).join("；") : ""));
}

function issueReview(state, w, item) {
  const fresh = state.mode === "live" && !state.authRequired && !state.authPending &&
    !state.error && !state.stale && !state.loading && !state.refreshing && !w.loading &&
    !w.error && !w.githubReadError && w.scope === workbenchScope(state);
  const assessment = assessReviews({
    detail: { state: "ready", value: w.detail },
    reviewCurrent: w.reviews && { state: "ready", value: w.reviews },
  }, { mode: "issues", number: Number(w.selected) }, state.snapshot?.project, fresh);
  const coverage = renderCoverage(assessment);
  if (!w.reviews)
    return section("本地三方评审账本", coverage + note(w.loading ? "正在读取本地评审记录" : "尚未读取本地评审记录"));
  const draft = w.reviewDraft;
  const cards = `<div class="wb-review-grid">${[
    "product",
    "development",
    "testing",
  ]
    .map((role) => {
      const entry = assessment.current?.byRole?.get(role);
      return `<article><h3>${label(role)}</h3>${
        entry
          ? status(entry.payload.verdict) +
            prose(entry.payload.note) +
            note(`${entry.actor} · ${time(entry.at)} · v${entry.version}`)
          : uiStatus({ label: "未记录" })
      }</article>`;
    })
    .join("")}</div>`;
  const form =
    canWrite(state) &&
    item.state === "open" &&
    !item.bodyTruncated &&
    !item.bodyRedacted
      ? `<form id="wb-review-form" class="wb-form"><div class="wb-tools">${uiSelect({ id: "wb-role", label: "评审角色", value: draft.role, options: options(["product", "development", "testing"]) })}${uiSelect({ id: "wb-verdict", label: "结论", value: draft.verdict, options: options(["pass", "changes-required", "blocked"]) })}</div><label for="wb-review-note">评审意见</label><textarea id="wb-review-note" class="ui-textarea" rows="3" maxlength="4000" required>${e(draft.note)}</textarea><div class="row"><button class="ui-button ui-button-primary" type="submit"${w.loading || w.githubReadError ? " disabled" : ""}>保存人工评审记录</button><button type="button" class="ui-button ui-button-ghost" data-action="wb-cancel">清除草稿</button></div></form>`
      : "";
  return section(
    "本地三方评审账本",
    props([
      ["正文指纹", item.contractHash],
      ["仓库基线", item.baselineSha],
    ]) +
      coverage +
      (assessment.known ? cards + reviewDifferences(assessment.current) : "") +
      note(
        "单管理身份的角色记录不证明三位独立审查人。GitHub 标签与本地人工记录均不触发开发授权。",
      ) +
      form,
  );
}

function renderDocument(item, pr, w, state) {
  const baseChanged =
    w.issueEditing &&
    (w.editorBaseHash !== item.contractHash ||
      w.editorBaseUpdatedAt !== item.updatedAt);
  const controls =
    pr || state.mode !== "live" || item.bodyTruncated || item.bodyRedacted
      ? ""
      : `<div class="rw-page-actions">${button(w.issueEditing ? "退出编辑" : w.issueDraft ? "继续编辑草稿" : "编辑正文", w.issueEditing ? "wb-editor-cancel" : "wb-editor-open")}${w.issueDraft && (!w.issueEditing || w.issueDraft.body === w.editorBody) ? uiStatus({ label: "草稿已保存", tone: "neutral" }) : ""}</div>`;
  const editing = !pr && w.issueEditing;
  const editor = editing
    ? `<form id="wb-issue-draft-form" class="rw-editor">
    ${baseChanged ? note("GitHub 原文已变化；保留草稿，发布前必须核对差异并重新绑定版本。") : ""}
    <div class="rw-page-actions">${button("重新读取 GitHub 原文", "wb-editor-refresh")}${baseChanged ? button("重新绑定当前原文（需再保存草稿）", "wb-editor-rebase") : ""}</div>
    <div class="rw-page-actions">${button(w.editorMode === "preview" ? "返回源码" : "预览文档", "wb-editor-preview")}${w.editorSaved ? uiStatus({ label: "草稿已保存" }) : ""}</div>
    ${w.editorMode === "preview" ? renderDocumentMarkdown(w.editorBody) : `<label for="wb-editor-body">Markdown 正文</label><textarea id="wb-editor-body" class="ui-textarea" maxlength="24000" rows="16">${e(w.editorBody)}</textarea>`}
    <div class="rw-page-actions"><button type="submit" class="ui-button ui-button-primary"${w.editorBody.length > 24000 || state.pendingAction ? " disabled" : ""}>保存草稿（不写 GitHub）</button>${button("取消编辑", "wb-editor-cancel")}</div>
  </form>`
    : renderDocumentMarkdown(item.body);
  const ready =
    editing &&
    w.issueEditEnabled &&
    !w.loading &&
    w.issuePublishReceipt?.state !== "unknown" &&
    w.issueDraft &&
    !baseChanged &&
    w.issueDraft.baseHash === item.contractHash &&
    w.issueDraft.baseUpdatedAt === item.updatedAt &&
    w.issueDraft.body === w.editorBody &&
    w.editorBody !== item.body;
  const receipt =
    w.issuePublishReceipt?.state === "unknown"
      ? note(
          "GitHub 更新结果尚未核对。此请求不会重发；输入编辑身份后只读回原 Issue 核对。",
        )
      : w.issuePublishReceipt?.state === "verified"
        ? note("已从 GitHub 读回并核对正文与状态。")
        : w.issuePublishReceipt?.state === "rejected"
          ? note(
              "GitHub 已拒绝本次更新；草稿保留。核对权限后重新保存草稿，再发起新的确认。",
            )
          : w.issuePublishReceipt?.state === "not-sent"
            ? note("发出前核对失败，尚未写 GitHub；请刷新原文并核对差异。")
            : "";
  const intent = w.issuePublishIntent;
  const publish =
    ready && !w.issuePublishConfirm
      ? button("对比并确认发布到 GitHub", "wb-editor-confirm")
      : "";
  const confirmation =
    editing && w.issuePublishConfirm && w.issueDraft
      ? `<form id="wb-issue-publish-form" class="rw-editor-confirm">
    <h3>确认将草稿写入 GitHub Issue #${e(item.number)}</h3>
    ${props([
      ["仓库", state.snapshot?.project?.repo],
      ["原文版本", intent?.baseUpdatedAt ?? item.updatedAt],
      ["草稿版本", intent?.draftVersion ?? w.issueDraft.version],
    ])}
    <div class="rw-editor-diff"><div><h4>当前 GitHub 原文</h4><pre>${e(intent?.original ?? item.body)}</pre></div><div><h4>将提交的正文</h4><pre>${e(intent?.body ?? w.issueDraft.body)}</pre></div></div>
    ${note("正文变化后旧评审不继承通过。GitHub 未提供该接口的原子版本校验；发出前再次核对，但其他编辑仍可能在间隙发生。")}
    <label for="wb-editor-token">独立 Issue 编辑凭据</label><input id="wb-editor-token" class="ui-input" type="password" autocomplete="off" maxlength="256" required>
    ${w.issuePublishReceipt?.state === "unknown" ? button("只读核对结果", "wb-issue-reconcile") : `<label class="rw-editor-check"><input type="checkbox" name="confirm" required> 我已核对仓库、Issue、差异和原文版本</label><button type="submit" class="ui-button ui-button-primary"${state.pendingAction || w.loading ? " disabled" : ""}>确认保存到 GitHub Issue</button>`}
    ${button("返回草稿", "wb-editor-confirm-cancel")}
  </form>`
      : "";
  const body = section(
    pr ? "变更说明" : "正文",
    controls +
      editor +
      publish +
      receipt +
      confirmation +
      (item.bodyTruncated || item.bodyRedacted
        ? note(
            "正文或标题不完整或已脱敏，需在 GitHub 阅读原文，禁止提交当前评审。",
          )
        : ""),
  );
  const facts = pr
    ? [
        ["当前 HEAD", item.headSha],
        ["目标分支", item.baseRef],
      ]
    : [
        ["编号", `#${item.number}`],
        ["Issue 状态", label(item.state)],
        ["标签", item.labels?.join(" · ") || "未提供"],
        ["正文指纹", item.contractHash],
        ["代码基线", item.baselineSha],
      ];
  return `<div class="rw-document-grid"><div class="rw-document">${body}${pr ? renderPrFiles(item) : ""}</div><aside class="rw-properties" aria-label="${pr ? "分支与提交" : "需求属性"}">${section(pr ? "分支与提交" : "需求属性", props(facts))}</aside></div>`;
}

function renderReader(state, w, pr, repo) {
  const item = w.detail?.item;
  if (!item)
    return w.loading && w.selected
      ? empty("正在读取详情", "可继续浏览或选择列表中的记录。")
      : empty("选择需求或 PR", "查看实际正文、评论及评审记录。");
  const sections = requirementSections(w.tab);
  const active = sections.some(([id]) => id === w.requirementSection)
    ? w.requirementSection
    : "document";
  const listItem = w.data?.items.find(
    (row) =>
      row.number === item.number &&
      row.headSha?.toLowerCase() === item.headSha?.toLowerCase(),
  );
  const original =
    Number.isSafeInteger(item.number) && item.number > 0
      ? repoLink(
          repo,
          "GitHub 原文",
          `/${pr ? "pull" : "issues"}/${item.number}`,
          "rw-original",
        )
      : "";
  const knownReview = !pr && assessReviews({
    detail: { state:"ready", value:w.detail }, reviewCurrent:w.reviews && {state:"ready",value:w.reviews},
  }, {mode:"issues",number:Number(w.selected)}, state.snapshot?.project,
    state.mode === "live" && !state.authRequired && !state.stale && !state.error && !w.loading && !w.githubReadError);
  const lifecycle = pr ? "" : renderLifecycle(state, w, item, knownReview, false);
  const panels = !pr && active === "document" ? renderLifecyclePanels(state, w, item) : "";
  const content =
    active === "reviews"
      ? pr
        ? renderPrReviews(item)
        : issueReview(state, w, item)
      : active === "checks"
        ? renderPrChecks(item)
        : renderDocument(item, pr, w, state);
  const reading = state.view === "approvals" ? panels + content : content + panels;
  return `<header class="rw-reader-heading"><div class="rw-reader-kicker"><span class="mono">${pr ? "Pull request" : "Issue"} #${e(item.number)}</span>${status(item.draft ? "Draft" : item.state)}</div>
    <h2>${e(item.title)}</h2><div class="rw-reader-meta">${e(item.author || "未知")} · ${time(item.updatedAt)}（北京时间） ${original}</div>
    ${pr ? `<div class="rw-branches"><code>${e(listItem?.headRef || "未提供")}</code>${icon("ArrowRight", 13)}<code>${e(item.baseRef || "未提供")}</code></div>` : ""}</header>
    ${tabs(sections, active, "wb-requirement-section", "阅读内容", "rw-reader-tabs")}
    <div class="rw-reader-body" id="rw-reader-body" role="region" aria-label="阅读内容" tabindex="0" data-requirement-scroll="${e(requirementPaneKey(w, "reader", item.number, active))}">${lifecycle}${reading}</div>`;
}

export function renderRequirements(state, w) {
  const inbox = state.view === "approvals";
  if (w.scope && w.scope !== workbenchScope(state)) return empty("管理会话已切换","正在读取当前项目。");
  const repo = state.snapshot?.project?.repo;
  const pr = w.tab === "github-prs";
  const sync =
    state.mode === "live"
      ? githubSync(w)
      : { action: "", status: "", panel: "" };
  const controls =
    uiSearch({
      id: "wb-search",
      value: w.query,
      label: "搜索当前页",
      placeholder: pr ? "搜索 PR / 分支…" : "搜索需求 / ID…",
      className: "rw-search",
    }) +
    uiSelect({
      id: "wb-github-state",
      label: "GitHub 状态",
      value: w.githubState,
      options: options([
        ["open", "开放"],
        ["closed", "关闭"],
        ["all", "全部"],
      ]),
    });
  const retryDetail =
    w.githubReadError?.part === "detail" && w.data && w.selected &&
    !w.issueEditing && !w.reviewDraft.note;
  const warnings =
    state.mode === "demo"
      ? note("开发模式不读取外部系统或保存记录。")
      : w.error
        ? `<div class="wb-error"><span role="alert">${e(w.error)}${retryDetail ? " · 已保留当前列表。" : w.data ? " · 保留最近读取记录，不保证新鲜度。" : ""}</span>
            ${retryDetail ? button("重试详情", "wb-retry-github-detail", 'id="wb-retry-github-detail"') : button("重新读取","wb-refresh")}</div>`
        : "";
  return `<section class="rw-workspace" data-mobile-detail="${Boolean(w.mobileDetail)}" aria-label="完整需求工作区"><header class="rw-page-head"><div><h1>${inbox ? "待我审批" : "需求与审批"}</h1><p class="wb-meta">${e(repo || "未提供仓库")}</p></div>
    <div class="rw-page-actions">${inbox ? "" : button("待我审批", "open-requirement-inbox", "", "default")}${sync.action}${repoLink(repo, "GitHub 仓库", "", "ui-button ui-button-default rw-repo-link")}${renderDiscussionToggle(w)}</div></header>
    <div class="rw-toolbar"><div class="rw-navigation">${inbox ? "" : tabs(workbenchTabs.requirements, w.tab, "wb-tab", "业务工作区")}${sync.status}</div>${pr ? `<div class="rw-pr-filters">${controls}</div>` : ""}</div>
    ${sync.panel}${warnings || (!state.snapshot?.capabilities?.approve && state.mode==="live" ? `<div class="wb-error" role="alert">当前身份缺少审批权限。${button("刷新权限","wb-permission-refresh")}</div>` : "")}<div class="rw-surface"${w.detail && w.discussionOpen ? ' data-discussion-open="true"' : ""}><aside class="rw-rail" aria-label="记录列表">${renderList(state, w, pr, controls, inbox)}</aside><article class="rw-reader" aria-label="阅读区"><div class="rw-mobile-controls">${button("返回列表", "wb-mobile-back", 'id="wb-mobile-back"')}${button("讨论", "wb-discussion-toggle", 'id="wb-mobile-discussion" aria-controls="wb-discussion-content"', "ghost", !w.detail)}</div>${renderReader(state,w,pr,repo)}
    ${!pr && w.detail && !w.decisionDraft ? `<div class="rw-mobile-primary" aria-label="需求审批操作">${renderPrimaryDecisions(state, w, w.detail.item)}</div>` : ""}</article>${renderDiscussion(state, w)}</div></section>`;
}
