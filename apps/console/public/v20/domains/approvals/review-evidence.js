import { e, empty } from "../../shared/view.js";
import { listTable, panel, sourceContent, text } from "../../shared/workspace.js";

const roles = { product: "产品", development: "开发", testing: "测试" };
const verdicts = { pass: "通过", "changes-required": "要求修改", blocked: "阻塞" };
const hex64 = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const hex40 = (value) => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
const integer = (value, min, max) =>
  Number.isSafeInteger(value) && value >= min && value <= max;
const nonempty = (value, max) =>
  typeof value === "string" && value.trim().length > 0 && value.length <= max;
const scopeOf = (project) =>
  nonempty(project?.id, 500) && nonempty(project?.repo, 500)
    ? JSON.stringify([project.id, project.repo])
    : null;

export function reviewBinding(detail, number, project) {
  const item = detail?.item;
  if (
    !scopeOf(project) || !integer(number, 1, 1e9) ||
    detail?.source !== "github" ||
    detail.sync?.sourceInstanceId !== `github:${project.repo}` ||
    item?.number !== number || item.kind !== "issue" || item.state !== "open" ||
    item.bodyTruncated !== false || item.bodyRedacted !== false ||
    !hex64(item.contractHash) || !hex40(item.baselineSha)
  ) return null;
  return { issueNumber: number, contractHash: item.contractHash, baselineSha: item.baselineSha };
}

function matches(row, binding) {
  return binding &&
    row.payload.issueNumber === binding.issueNumber &&
    row.payload.contractHash === binding.contractHash &&
    row.payload.baselineSha === binding.baselineSha;
}

function reviewPage(data, number, project, history) {
  const scope = scopeOf(project);
  if (
    !scope || data?.history !== history || !Array.isArray(data.items) ||
    !integer(data.total, 0, 1000) || !integer(data.pageSize, 1, 50) ||
    data.pageCount !== Math.max(1, Math.ceil(data.total / data.pageSize)) ||
    !integer(data.page, 1, data.pageCount) ||
    data.items.length > Math.min(data.pageSize, data.total - (data.page - 1) * data.pageSize)
  ) return null;
  for (const row of data.items) {
    const p = row?.payload;
    if (
      row?.kind !== "review" || row.project !== scope ||
      p?.issueNumber !== number || typeof p.role !== "string" || !Object.hasOwn(roles, p.role) ||
      typeof p.verdict !== "string" || !Object.hasOwn(verdicts, p.verdict) || !hex64(p.contractHash) ||
      !hex40(p.baselineSha) || !nonempty(p.note, 4000) ||
      row.key !== [number, p.contractHash, p.baselineSha, p.role].join(":") ||
      !hex64(row.digest) || !integer(row.version, 1, 1000) ||
      !nonempty(row.actor, 160) || !nonempty(row.at, 40) || !Number.isFinite(Date.parse(row.at))
    ) return null;
  }
  return {
    data,
    rows: data.items,
    fullPage: data.items.length === Math.min(data.pageSize, data.total - (data.page - 1) * data.pageSize),
  };
}

const failed = () => empty("读取失败", "返回记录的项目、需求或格式不一致，请刷新后核对。");
const partial = () => empty("读取未完整", "尚无法确认全部当前记录，请刷新后核对。");

function currentRecords(source, selected, project, binding) {
  if (source?.state !== "ready" || !binding) return null;
  const result = reviewPage(source.value, selected.number, project, false);
  if (!result || result.rows.some((row) => !matches(row, binding)) ||
      new Set(result.rows.map((row) => row.payload.role)).size !== result.rows.length)
    return { invalid: true };
  return {
    ...result,
    complete: result.fullPage && result.data.page === 1 && result.data.pageCount === 1 &&
      result.data.total === result.rows.length,
    byRole: new Map(result.rows.map((row) => [row.payload.role, row])),
  };
}

function historyLabel(row, binding, current) {
  if (!binding) return "当前绑定未核验";
  if (!matches(row, binding)) return "正文摘要或基线已陈旧";
  if (!current?.complete) return "摘要和基线相符，最新版本未核验";
  const latest = current.byRole.get(row.payload.role);
  if (latest && row.version < latest.version) return "同键旧版本";
  if (latest && row.version === latest.version && row.digest === latest.digest)
    return "本次当前版本相符";
  return "与当前读取不一致，待核对";
}

// All entry points derive present-role coverage from exactly the same bound reads.
export function assessReviews(r, selected, project, fresh) {
  if (!fresh || selected.mode !== "issues" || !integer(selected.number, 1, 1e9))
    return { known: false };
  const binding = r.detail?.state === "ready" ? reviewBinding(r.detail.value, selected.number, project) : null;
  const history = r.reviewHistory?.state === "ready"
    ? reviewPage(r.reviewHistory.value, selected.number, project, true) : null;
  const current = currentRecords(r.reviewCurrent, selected, project, binding);
  const completeHistory = history?.fullPage && history.data.pageCount === 1;
  const conflicting = current?.complete && history && (
    history.rows.some((row) => {
      if (!matches(row, binding)) return false;
      const latest = current.byRole.get(row.payload.role);
      return !latest || row.version > latest.version ||
        (row.version === latest.version && row.digest !== latest.digest);
    }) ||
    // A partial historical page can legitimately omit the current version.
    (completeHistory && current.rows.some((latest) => !history.rows.some((row) =>
      row.key === latest.key && row.version === latest.version && row.digest === latest.digest)))
  );
  const known = Boolean(current?.complete && !conflicting &&
    typeof r.detail?.value?.item?.body === "string" &&
    !(r.reviewHistory?.state === "ready" && !history));
  return { binding, current, history, conflicting, known };
}

export function renderCoverage({ known, current, history, conflicting }) {
  const boundary = "仅表示本次本地记录，不证明独立评审、通过或授权。";
  let content = conflicting ? "当前与历史读取不一致，无法核对。" : "尚无法核对本次岗位记录。";
  if (known) {
    const missing = Object.entries(roles).filter(([role]) => !current.byRole.has(role)).map(([, name]) => name);
    const crossCheck = history?.fullPage ? "已比对本次读取的历史页。" : "历史未交叉核对。";
    content = `本次岗位记录 ${current.byRole.size}/3 · ${missing.length ? "缺少：" + missing.join("、") : "三岗记录齐全"}。${crossCheck}`;
  }
  return `<section data-review-coverage aria-label="岗位记录覆盖"><p class="v-note">${e(content + boundary)}</p></section>`;
}

export function renderReviewEvidence(r, selected, project, href, fresh) {
  if (selected.mode !== "issues" || !integer(selected.number, 1, 1e9)) return "";
  const boundary = "Hub 本地角色记录，只读。摘要仅绑定标题、正文、状态，不包含评论、有效人工决定或依赖；当前接口仅有产品、开发、测试三个角色，不证明独立评审，不代表需求通过或登记、开发、发布授权。";
  const unconfirmed = "当前会话快照未确认，评审记录暂不可核对。";
  if (!fresh) return renderCoverage({ known: false }) + panel("当前本地角色记录", empty(unconfirmed), boundary) +
    panel("历史记录", empty(unconfirmed));

  const assessment = assessReviews(r, selected, project, fresh);
  const { binding, history, current, conflicting } = assessment;
  const labels = binding ? r.detail.value.item.labels : null;
  const observedLabels = Array.isArray(labels)
    ? `<p class="v-note">GitHub 标签（仅观察，不具授权效力）：${text(labels.filter((label) => typeof label === "string").map((label) => label.trim()).filter(Boolean).join("、"), "本次未读到标签")}</p>`
    : "";
  const currentContent = !binding
    ? sourceContent(r.detail, () => empty("当前需求绑定未核验", "来源、编号、状态、完整正文摘要或仓库基线无法确认。"))
    : sourceContent(r.reviewCurrent, () => {
        if (current?.invalid) return failed();
        if (!current?.complete) return partial();
        if (conflicting) return empty("两次读取不一致，刷新后核对", "当前记录与已读取的历史版本无法对齐，当前记录暂不可核对。");
        const sameActor = new Set(current.rows.map((row) => row.actor)).size < current.rows.length;
        return (sameActor ? '<p class="v-note">多个角色使用同一操作者名称，不能证明独立主体。</p>' : "") +
          listTable(["角色", "本地意见", "操作者", "版本", "时间", "备注"], Object.entries(roles).map(([role, label]) => {
            const row = current.byRole.get(role);
            return row ? [text(label), text(verdicts[row.payload.verdict]), text(row.actor), text(row.version), text(row.at), text(row.payload.note)]
              : [text(label), "未记录", "—", "—", "—", "—"];
          }));
      });
  const historyContent = sourceContent(r.reviewHistory, () => {
    if (!history) return failed();
    const { data, rows, fullPage } = history;
    if (!fullPage) return empty("历史读取未完整", "当前页返回的记录不足，请刷新后核对。");
    return listTable(["角色", "本地意见", "关系", "正文摘要", "代码基线", "操作者", "版本", "时间", "备注"],
      rows.map((row) => [
        text(roles[row.payload.role]), text(verdicts[row.payload.verdict]),
        text(historyLabel(row, binding, conflicting ? null : current)),
        text(row.payload.contractHash), text(row.payload.baselineSha),
        text(row.actor), text(row.version), text(row.at), text(row.payload.note),
      ]), "暂无历史记录") +
      `<footer class="v-pagination"><span>第 ${text(data.page)} / ${text(data.pageCount)} 页 · 共 ${text(data.total)} 条历史版本，仅当前页。</span><div class="v-actions">${data.page > 1 ? `<a class="v-button" href="${e(href({ reviewPage: data.page - 1 }))}">上一页历史</a>` : ""}${data.page < data.pageCount ? `<a class="v-button" href="${e(href({ reviewPage: data.page + 1 }))}">下一页历史</a>` : ""}</div></footer>`;
  });
  return renderCoverage(assessment) + panel("当前本地角色记录", observedLabels + currentContent, boundary) +
    panel("历史记录", historyContent, "保留本地意见的历史版本；历史记录既不是当前授权，也不能替代独立评审。");
}
