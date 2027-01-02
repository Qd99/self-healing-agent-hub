import { e, formatTime } from "../../shared/view.js";
import { choices, field, listTable, notConnected, panel, properties, sourceContent, submit, text } from "../../shared/workspace.js";
import { renderReviewEvidence } from "./review-evidence.js";
export { assessReviews, renderCoverage, renderReviewEvidence, reviewBinding } from "./review-evidence.js";
export {
  collectApprovals,
  filterApprovals,
  pendingApprovals,
  approvalKpis,
  slaView,
  latestHandler,
  pathMatchesProtectedPattern,
  SLA_DEFAULT_PILL,
  SLA_UNCONFIGURED,
  CONFLICT_MESSAGE,
} from "./model.js";
export { approvalWriteState, decisionBody, pendingCount } from "./controller.js";
export {
  renderApprovalsPage,
  renderApprovalModal,
  renderInspector,
  inspectorEmptyCopy,
  renderCandidateEvidence,
} from "./views.js";

const when = (at) => e(formatTime(at));
export const requirementRecord = ({
  mode,
  state,
  page,
  number,
  commentsPage,
  reviewPage = 1,
}) =>
  `${mode}:${state}:${page}${number ? `:${number}:${commentsPage ?? 1}${mode === "issues" && reviewPage > 1 ? `:${reviewPage}` : ""}` : ""}`;
export function renderRequirements(r, selected, s, taskHref, fresh = true) {
  const { mode, state, page, number, commentsPage } = selected;
  const href = (updated) =>
    `#requirements?record=${encodeURIComponent(requirementRecord({ ...selected, ...updated }))}`;
  const controls = `<form class="v-inline" data-local="requirements">${choices("mode", "类型", { issues: "Issues", prs: "Pull requests" }, mode)}${choices("state", "状态", { open: "开放", closed: "已关闭", all: "全部" }, state)}${field("page", "页码", page, { type: "number", required: true })}${submit("查看")}</form>`;
  const list = sourceContent(
    r.items,
    (data) =>
      listTable(
        ["编号", "标题", "状态", "作者", "更新"],
        data.items.map((row) => [
          `<a href="${e(href({ number: row.number, commentsPage: 1, reviewPage: 1 }))}">#${text(row.number)}</a>`,
          text(row.title),
          text(row.draft ? "草稿" : row.state),
          text(row.author),
          when(row.updatedAt),
        ]),
        "此页没有结果",
      ) +
      `<footer class="v-pagination"><span>第 ${text(data.page, page)} 页 · 仅当前页，不推断全仓总数</span><div class="v-actions">${page > 1 ? `<a class="v-button" href="${e(href({ page: page - 1, number: null }))}">上一页</a>` : ""}${data.hasMore && page < 100 ? `<a class="v-button" href="${e(href({ page: page + 1, number: null }))}">下一页</a>` : ""}</div></footer>`,
  );
  const detail = number
    ? panel(
        `#${number} 详情`,
        sourceContent(
          r.detail,
          (data) =>
            `<h3>${text(data.item.title)}</h3>${properties([
              ["状态", text(data.item.state)],
              ["作者", text(data.item.author)],
              [
                "基线或 PR Head",
                text(data.item.baselineSha || data.item.headSha),
              ],
              ["契约摘要", text(data.item.contractHash)],
            ])}<pre class="v-code">${e(data.item.body)}</pre>${data.item.bodyTruncated || data.item.bodyRedacted ? '<p class="v-note">正文存在截断或脱敏，不可当作完整评审原文。</p>' : ""}<h4>评论 · 第 ${text(data.page, 1)} 页</h4>${listTable(
              ["作者", "时间", "内容"],
              data.comments.map((row) => [
                text(row.author),
                when(row.at),
                text(row.body),
              ]),
              "此页没有评论",
            )}<div class="v-actions">${commentsPage > 1 ? `<a class="v-button" href="${e(href({ commentsPage: commentsPage - 1 }))}">上一页评论</a>` : ""}${data.hasMore && commentsPage < 100 ? `<a class="v-button" href="${e(href({ commentsPage: commentsPage + 1 }))}">下一页评论</a>` : ""}</div>`,
        ),
        "来源：GitHub 项目读取连接器。",
        `<a href="${e(href({ number: null }))}">收起详情</a>`,
      )
    : "";
  const approvals = s.tasks.filter((entry) => entry.approvalFlow);
  return (
    panel(
      "任务审批",
      listTable(
        ["任务", "轮次", "审批状态"],
        approvals.map((entry) => [
          `<a href="${e(taskHref(entry.task.id))}">${text(entry.title)}</a>`,
          text(entry.approvalFlow.round),
          text(entry.approvalFlow.status),
        ]),
        "没有已登记的任务审批",
      ),
      "点击任务查看代码审阅与执行授权。与需求评审独立。",
    ) +
    panel(
      "GitHub 需求与 Pull Requests",
      controls + list,
      "现有 GitHub 项目范围 · 只读。",
    ) +
    detail +
    renderReviewEvidence(r, selected, s.project, href, fresh) +
    notConnected(
      "独立需求评审、可信授权、Reviews／Checks、REQ–AC–TC 关联尚无完整接口。本页不替 GitHub 写入。",
    )
  );
}
