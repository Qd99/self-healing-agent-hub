import {
  e,
  note,
  prose,
  section,
  status,
  time,
  uiStatus,
} from "./workbench-view-kit.js";
import { githubWorkspace } from "./v20/api/contract.generated.js";

const checksIncomplete = (item) =>
  item.checksState === "ready" &&
  (item.checksTruncated || item.checksTotal == null);
const undisplayed = (state, empty, failed, unbound = failed) =>
  note(state === "ready" ? empty : state === "unbound" ? unbound : failed);

export function prCoverage(item) {
  if (!item) return [];
  return [
    ["审查记录", "reviews", item.reviewsHasMore],
    ["HEAD 检查", "checks", checksIncomplete(item)],
    ["变更文件", "files", item.filesHasMore],
  ].map(([label, key, partial]) => {
    const state = item[`${key}State`];
    const rows = item[key];
    if (state !== "ready" || !Array.isArray(rows))
      return {
        label,
        value: state === "unbound" ? "未确认 HEAD" : "未读取",
        missing: true,
      };
    const count = rows.length;
    const total = key === "checks" ? item.checksTotal : null;
    const countLabel =
      Number.isSafeInteger(total) && total !== count
        ? `${count} / ${total}`
        : count;
    const unknownTotal = key === "checks" && total == null;
    return {
      label,
      value: `${countLabel} 条${partial ? " · 仅首页" : ""}${unknownTotal ? " · 总数未知" : ""}`,
      partial,
    };
  });
}

export function renderPrReviews(item) {
  const labels = {
    APPROVED: "通过",
    CHANGES_REQUESTED: "请求修改",
    COMMENTED: "评论",
    DISMISSED: "已撤回",
    PENDING: "待提交",
  };
  const rows = (item.reviews || [])
    .map(
      (review) =>
        `<article><header><strong>${e(review.author || "未知")}</strong>${status(labels[review.state] || "状态未知")}<time>${time(review.submittedAt)}</time></header>${review.body ? prose(review.body) : ""}</article>`,
    )
    .join("");
  return section(
    "审查记录（GitHub）",
    note("按 PR 读取首页审查历史，不代表当前 HEAD 或需求审批结论。") +
      (rows
        ? `<div class="wb-comments">${rows}</div>`
        : undisplayed(
            item.reviewsState,
            "本页没有审查记录。",
            "未读取审查记录。",
          )) +
      (item.reviewsHasMore
        ? note("GitHub 还有后续审查记录，仅显示首页。")
        : ""),
  );
}

export function renderPrChecks(item) {
  const tones = {
    success: "success",
    failure: "error",
    cancelled: "warning",
    timed_out: "error",
    action_required: "warning",
    stale: "warning",
  };
  const rows = (item.checks || [])
    .map(
      (check) =>
        `<li><span>${e(check.name)}</span>${uiStatus({ label: check.conclusion || check.status, tone: tones[check.conclusion] || "neutral" })}</li>`,
    )
    .join("");
  const partial = checksIncomplete(item);
  return section(
    "检查（当前 HEAD）",
    (rows
      ? `<ul class="wb-check-list">${rows}</ul>`
      : undisplayed(
          item.checksState,
          partial
            ? "本页没有可展示的检查运行。"
            : "GitHub 未返回此 HEAD 的检查运行。",
          "当前 HEAD 的检查未读取，不能据此判断通过。",
          "未确认 PR 的 HEAD，无法读取该提交的检查。",
        )) +
      (partial
        ? note("检查覆盖不完整，只显示当前 HEAD 首页可核对的记录。")
        : "") +
      note("仅包含最新 Check Runs，不代表分支保护或交付门禁通过。"),
  );
}

export function renderPrFiles(item) {
  const rows = (item.files || [])
    .map(
      (file) =>
        `<li><code>${e(file.filename)}</code><span>${e(file.status)}${file.additions != null ? ` · +${e(file.additions)}` : ""}${file.deletions != null ? ` · -${e(file.deletions)}` : ""}</span></li>`,
    )
    .join("");
  return section(
    `变更文件（前 ${githubWorkspace.pageSize} 个）`,
    (rows
      ? `<ul class="wb-file-list">${rows}</ul>`
      : undisplayed(
          item.filesState,
          "本页没有变更文件。",
          "未读取变更文件。",
        )) + (item.filesHasMore ? note("还有变更文件，仅显示首页。") : ""),
  );
}
