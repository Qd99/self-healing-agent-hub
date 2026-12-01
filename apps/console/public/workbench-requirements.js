import {
  e,
  uiSelect,
  uiStatus,
  note,
  prose,
  empty,
  head,
  section,
  props,
  search,
  canWrite,
  pick,
  pager,
  split,
  status,
  options,
  time,
  label,
  button,
} from "./workbench-view-kit.js";
import {
  githubWorkspace,
  isGithubWorkspaceRepo,
} from "./v20/api/contract.generated.js";
import { matchingText } from "./workbench-model.js";

const checksIncomplete = (item) =>
  item.checksState === "ready" &&
  (item.checksTruncated || item.checksTotal == null);

function prCoverage(item) {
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

function githubSyncPanel(w) {
  const { data, detail, githubReadError: error, githubSyncOpen: open } = w;
  const detailFailed = error?.part === "detail";
  const observation = detailFailed
    ? (data?.sync ?? detail?.sync)
    : (detail?.sync ?? data?.sync);
  const quota = observation?.rateLimit;
  const reasons = {
    GITHUB_FORBIDDEN: "GitHub 拒绝读取",
    GITHUB_NOT_VISIBLE: "GitHub 资源不可见",
    GITHUB_SOURCE_CHANGED: "GitHub 来源已变化",
    GITHUB_RATE_LIMITED: "GitHub 限流",
    GITHUB_HEAD_CHANGED: "PR 提交正在变化",
    WORKBENCH_UNCONFIGURED: "GitHub 未配置",
  };
  const failed = error
    ? (reasons[error.code] ?? (detailFailed ? "详情刷新失败" : "列表刷新失败"))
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
  return (
    '<div class="wb-tools">' +
    button(
      "同步状态",
      "wb-github-sync",
      `id="wb-github-sync" aria-expanded="${Boolean(open)}" aria-controls="wb-github-sync-panel"`,
    ) +
    `<span role="status">${uiStatus({ label: statusLabel, tone: failed || limited || missing || partial ? "warning" : "neutral" })}</span></div>` +
    `<section id="wb-github-sync-panel" class="wb-reading ui-card" aria-labelledby="wb-github-sync"${open ? "" : " hidden"}>` +
    (open
      ? props([
          ["来源实例", observation?.sourceInstanceId],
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
          "配额来自所示快照最近一次报告；只读取当前查询页，不是全仓同步。空闲时约 30 秒轮询，亦可手动刷新。",
        )
      : "") +
    "</section>"
  );
}

function githubOriginal(repo, number, pr) {
  if (
    !isGithubWorkspaceRepo(repo) ||
    !Number.isSafeInteger(number) ||
    number < 1
  )
    return "";
  return `<a class="ui-button ui-button-ghost" href="https://github.com/${e(repo)}/${pr ? "pull" : "issues"}/${number}" target="_blank" rel="noopener noreferrer">GitHub 原文</a>`;
}

export function renderRequirements(s, w) {
  const data = w.data,
    detail = w.detail,
    item = detail?.item,
    pr = w.tab === "github-prs";
  const panel = s.mode === "live" ? githubSyncPanel(w) : "";
  const rows = (data?.items || []).filter((x) => matchingText(x, w.query));
  const page = data?.page ?? w.page;
  const controls =
    '<div class="wb-tools">' +
    search(w) +
    uiSelect({
      id: "wb-github-state",
      label: "GitHub 状态",
      value: w.githubState,
      options: options([
        ["open", "开放"],
        ["closed", "关闭"],
        ["all", "全部"],
      ]),
    }) +
    "</div>";
  const list =
    head(pr ? "Pull Requests" : "需求 Issues") +
    controls +
    '<div class="wb-list-items">' +
    (rows
      .map((x) =>
        pick(
          "#" + x.number + " " + x.title,
          x.number,
          Number(w.selected) === x.number,
          (x.draft ? "Draft" : label(x.state)) +
            " · " +
            (x.author || "未知") +
            " · " +
            (x.comments ?? "—") +
            " 条评论",
        ),
      )
      .join("") ||
      (data
        ? empty(
            "本页没有记录",
            !pr && data.hasMore ? "GitHub 原始页可能包含 PR；可继续翻页。" : "",
          )
        : empty(w.loading ? "正在读取 GitHub" : "尚未读取列表"))) +
    "</div>" +
    (data
      ? pager(page, Boolean(data.hasMore && page < githubWorkspace.maxPage))
      : "");
  if (!item)
    return (
      panel +
      split(list, empty("选择需求或 PR", "查看实际正文、评论及评审记录。"))
    );
  const reviews = w.reviews?.items || [],
    current = reviews.filter(
      (x) =>
        x.payload.contractHash === item.contractHash &&
        x.payload.baselineSha === item.baselineSha,
    );
  const draft = w.reviewDraft;
  let body =
    '<header class="wb-reading-title"><div class="row">' +
    status(item.state) +
    (item.draft ? uiStatus({ label: "Draft" }) : "") +
    githubOriginal(s.snapshot?.project?.repo, item.number, pr) +
    "</div><h2>#" +
    e(item.number) +
    " " +
    e(item.title) +
    '</h2><div class="wb-meta">' +
    e(item.author) +
    " · " +
    time(item.updatedAt) +
    " · " +
    (item.labels || []).map(e).join(" · ") +
    "</div></header>";
  if (pr)
    body += section(
      "分支与提交",
      props([
        ["HEAD", item.headSha],
        ["目标分支", item.baseRef],
      ]),
    );
  if (pr) {
    const verdictLabel = {
      APPROVED: "通过",
      CHANGES_REQUESTED: "请求修改",
      COMMENTED: "评论",
      DISMISSED: "已撤回",
      PENDING: "待提交",
      unknown: "状态未知",
    };
    const conclusionTone = {
      success: "success",
      failure: "error",
      cancelled: "warning",
      timed_out: "error",
      action_required: "warning",
      stale: "warning",
    };
    const undisplayed = (state, noData, failed, unbound = failed) =>
      note(state === "ready" ? noData : state === "unbound" ? unbound : failed);
    const reviews = (item.reviews || [])
      .map(
        (r) =>
          "<article><header><strong>" +
          e(r.author || "未知") +
          "</strong>" +
          status(verdictLabel[r.state] || "状态未知") +
          "<time>" +
          time(r.submittedAt) +
          "</time></header>" +
          (r.body ? prose(r.body) : "") +
          "</article>",
      )
      .join("");
    const files = (item.files || [])
      .map(
        (f) =>
          "<li><code>" +
          e(f.filename) +
          "</code><span>" +
          e(f.status) +
          (f.additions !== null ? " · +" + e(f.additions) : "") +
          (f.deletions !== null ? " · -" + e(f.deletions) : "") +
          "</span></li>",
      )
      .join("");
    const checks = (item.checks || [])
      .map(
        (c) =>
          "<li><span>" +
          e(c.name) +
          "</span>" +
          uiStatus({
            label: c.conclusion || c.status,
            tone: conclusionTone[c.conclusion] || "neutral",
          }) +
          "</li>",
      )
      .join("");
    const incompleteChecks = checksIncomplete(item);
    const emptyChecks = incompleteChecks
      ? "本页没有可展示的检查运行。"
      : "GitHub 未返回此 HEAD 的检查运行。";
    body +=
      section(
        "审查记录（GitHub）",
        note("按 PR 读取首页审查历史，不代表当前 HEAD 或需求审批结论。") +
          (reviews
            ? `<div class="wb-comments">${reviews}</div>`
            : undisplayed(
                item.reviewsState,
                "本页没有审查记录。",
                "未读取审查记录。",
              )) +
          (item.reviewsHasMore
            ? note("GitHub 还有后续审查记录，仅显示首页。")
            : ""),
      ) +
      section(
        "检查（当前 HEAD）",
        (checks
          ? `<ul class="wb-check-list">${checks}</ul>`
          : undisplayed(
              item.checksState,
              emptyChecks,
              "当前 HEAD 的检查未读取，不能据此判断通过。",
              "未确认 PR 的 HEAD，无法读取该提交的检查。",
            )) +
          (incompleteChecks
            ? note("检查覆盖不完整，只显示当前 HEAD 首页可核对的记录。")
            : "") +
          note("仅包含最新 Check Runs，不代表分支保护或交付门禁通过。"),
      ) +
      section(
        `变更文件（前 ${githubWorkspace.pageSize} 个）`,
        (files
          ? `<ul class="wb-file-list">${files}</ul>`
          : undisplayed(
              item.filesState,
              "本页没有变更文件。",
              "未读取变更文件。",
            )) + (item.filesHasMore ? note("还有变更文件，仅显示首页。") : ""),
      );
  }
  body += section(
    "正文",
    prose(item.body) +
      (item.bodyTruncated || item.bodyRedacted
        ? note(
            "正文或标题不完整或已脱敏，需在 GitHub 阅读原文，禁止提交当前评审。",
          )
        : ""),
  );
  if (!pr) {
    const cards =
      '<div class="wb-review-grid">' +
      ["product", "development", "testing"]
        .map((role) => {
          const x = current.find((y) => y.payload.role === role);
          return (
            "<article><h3>" +
            label(role) +
            "</h3>" +
            (x
              ? status(x.payload.verdict) +
                prose(x.payload.note) +
                note(x.actor + " · " + time(x.at) + " · v" + x.version)
              : uiStatus({ label: "未记录" })) +
            "</article>"
          );
        })
        .join("") +
      "</div>";
    let form = "";
    if (
      canWrite(s) &&
      item.state === "open" &&
      !item.bodyTruncated &&
      !item.bodyRedacted &&
      w.reviews
    ) {
      form =
        '<form id="wb-review-form" class="wb-form"><div class="wb-tools">' +
        uiSelect({
          id: "wb-role",
          label: "评审角色",
          value: draft.role,
          options: options(["product", "development", "testing"]),
        }) +
        uiSelect({
          id: "wb-verdict",
          label: "结论",
          value: draft.verdict,
          options: options(["pass", "changes-required", "blocked"]),
        }) +
        '</div><label for="wb-review-note">评审意见</label><textarea id="wb-review-note" class="ui-textarea" rows="3" maxlength="4000" required>' +
        e(draft.note) +
        `</textarea><div class="row"><button class="ui-button ui-button-primary" type="submit"${w.loading || w.githubReadError ? " disabled" : ""}>保存人工评审记录</button><button type="button" class="ui-button ui-button-ghost" data-action="wb-cancel">清除草稿</button></div></form>`;
    }
    body += section(
      "本地三方评审账本",
      props([
        ["正文指纹", item.contractHash],
        ["仓库基线", item.baselineSha],
      ]) +
        cards +
        note(
          "单管理身份的角色记录不证明三位独立审查人。GitHub 标签与本地人工记录均不触发开发授权。",
        ) +
        form,
    );
  }
  const comments = (detail.comments || [])
    .map(
      (c) =>
        "<article><header><strong>" +
        e(c.author || "未知") +
        "</strong><time>" +
        time(c.at) +
        "</time></header>" +
        prose(c.body) +
        "</article>",
    )
    .join("");
  body += section(
    "讨论记录",
    note("普通 Issue/PR 评论，约 30 秒轮询；不含行级审查线程。") +
      '<div class="wb-comments">' +
      (comments || empty("本页没有评论")) +
      "</div>" +
      pager(
        detail.page || 1,
        detail.hasMore && (detail.page || 1) < githubWorkspace.maxPage,
        "wb-comment-page",
      ),
  );
  return panel + split(list, body);
}
