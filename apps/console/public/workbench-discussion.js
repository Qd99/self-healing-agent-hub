import {
  button,
  e,
  empty,
  note,
  pager,
  prose,
  time,
  uiSearch,
} from "./workbench-view-kit.js";
import { githubWorkspace } from "./v20/api/contract.generated.js";
import { requirementPaneKey } from "./workbench-model.js";

export function renderDiscussionToggle({ detail, discussionOpen }) {
  const open = Boolean(detail && discussionOpen);
  return button(
    `${open ? "收起" : ""}讨论${detail ? ` · 本页 ${detail.comments.length} 条` : ""}`,
    "wb-discussion-toggle",
    `id="wb-discussion-toggle" aria-expanded="${open}" aria-controls="wb-discussion-content"`,
    "default",
    !detail,
  );
}

/** Comments are one observed page, not a whole-issue count or review verdict. */
export function renderDiscussion(state, workbench) {
  const { detail, discussionOpen, commentQuery = "" } = workbench;
  const open = Boolean(detail && discussionOpen);
  return `<aside id="wb-discussion-content" class="rw-discussion" aria-label="讨论记录"${open ? "" : " hidden"}>${open ? `<header class="rw-discussion-heading"><h2>讨论 · #${e(detail.item.number)}</h2>${button("收起", "wb-discussion-toggle", 'id="wb-discussion-close" aria-label="收起讨论侧栏"')}</header><div class="rw-discussion-body" id="rw-discussion-body" data-requirement-scroll="${e(requirementPaneKey(workbench, "discussion", detail.item.number, detail.page, commentQuery))}">${renderComments(state, workbench, detail.comments, commentQuery)}</div>` : ""}</aside>`;
}

function renderComments(state, workbench, comments, commentQuery) {
  const { detail } = workbench;
  const query = commentQuery.trim().toLowerCase();
  const matching = query
    ? comments.filter(({ author, body }) =>
        [author, body].some((value) =>
          String(value ?? "")
            .toLowerCase()
            .includes(query),
        ),
      )
    : comments;
  const observedAt = detail.sync?.observedAt ?? detail.observedAt;
  const page = detail.page || 1;
  return (
    note(
      `GitHub ${state.snapshot?.project?.repo || "未提供仓库"} · ${workbench.tab === "github-prs" ? "PR" : "Issue"} #${detail.item.number} · 评论第 ${page} 页`,
    ) +
    note(
      `观测于 ${time(observedAt)}（北京时间）。仅搜索当前评论页，不含行级审查线程。`,
    ) +
    '<div class="wb-tools">' +
    uiSearch({
      id: "wb-comment-search",
      value: commentQuery,
      label: "搜索当前评论页",
      placeholder: "搜索作者或正文…",
      className: "wb-search",
    }) +
    button(
      "清除搜索",
      "wb-comment-clear",
      'id="wb-comment-clear"',
      "ghost",
      !commentQuery,
    ) +
    `<span class="wb-note" role="status">本页匹配 ${matching.length} / ${comments.length} 条</span></div>` +
    '<div class="wb-comments">' +
    (matching
      .map(
        (comment) =>
          `<article><header><strong>${e(comment.author || "未知")}</strong><time>${time(comment.at)}</time></header>${prose(comment.body)}</article>`,
      )
      .join("") ||
      empty(comments.length ? "本页没有匹配评论" : "本页没有评论")) +
    "</div>" +
    pager(
      page,
      detail.hasMore && page < githubWorkspace.maxPage,
      "wb-comment-page",
    )
  );
}
