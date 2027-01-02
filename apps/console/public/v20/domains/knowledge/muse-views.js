import { e } from "../../shared/view.js";
import { can } from "../../shared/can.js";
import { renderSafeMarkdown } from "../../shared/markdown.js";

export function renderKnowledgeMusePage(snapshot, resources = {}, ui = {}) {
  const writable = can(snapshot, null);
  const docs = resources.docs?.items ?? [];
  const selected = docs.find((doc) => doc.id === ui.selectedId) || null;
  const error =
    resources.docs?.state === "error"
      ? `<div class="muse-banner is-error" role="alert">${e(resources.docs.error)} <button class="muse-btn" data-action="refresh">重试</button></div>`
      : "";
  const list = !docs.length
    ? `<div class="muse-empty"><strong>暂无知识文档</strong><p>没有真实记录，不填充示例文章。</p>
        <button class="muse-btn primary" data-action="knowledge-create" ${writable ? "" : "disabled"}>新建文档</button></div>`
    : `<div class="p3-table-wrap"><table class="p3-table"><thead><tr><th>标题</th><th>更新</th></tr></thead><tbody>${docs
        .map(
          (doc) =>
            `<tr><td><button class="muse-btn" data-action="knowledge-open" data-id="${e(doc.id)}">${e(doc.title)}</button></td><td>${e(doc.updatedAt || "")}</td></tr>`,
        )
        .join("")}</tbody></table></div>
      <div class="p3-cards">${docs
        .map((doc) => `<article class="p3-card"><button class="muse-btn" data-action="knowledge-open" data-id="${e(doc.id)}">${e(doc.title)}</button></article>`)
        .join("")}</div>`;
  const detail = selected
    ? `<section class="p3-panel"><h2>${e(selected.title)}</h2>${renderSafeMarkdown(selected.body || "")}<p class="p3-note">${e(selected.source || "无来源链接")}</p></section>`
    : "";
  const records = resources.records?.state === "ready" ? resources.records.value?.items ?? [] : [];
  return `<section class="p3-page p4-page" data-page="knowledge">
    <header class="p2-head"><div><h1>知识库</h1><p class="p3-lede">检索真实知识文档与账本记录。Markdown 经 marked 解析并做 XSS 清洗。</p></div>
      <button class="muse-btn primary" data-action="knowledge-create" ${writable ? "" : "disabled"}>新建文档</button></header>
    ${error}
    <form id="v20-knowledge-search" class="p3-form"><label>搜索<input name="query" value="${e(ui.query || "")}"></label><button class="muse-btn" type="submit">筛选</button></form>
    <section class="p3-panel"><h2>文档</h2>${list}</section>
    ${detail}
    <section class="p3-panel"><h2>知识账本</h2>
      ${
        records.length
          ? `<ul>${records.map((row) => `<li>${e(row.key)} · v${e(row.version)}</li>`).join("")}</ul>`
          : `<div class="muse-empty"><strong>没有已登记知识账本</strong></div>`
      }
    </section>
    ${
      ui.editing
        ? `<form id="v20-knowledge-form" class="p3-form p3-panel"><h2>编写文档</h2>
            <label>标题<input name="title" required maxlength="160"></label>
            <label>正文<textarea name="body" rows="8"></textarea></label>
            <label>来源<input name="source" maxlength="400"></label>
            <button class="muse-btn primary" type="submit" ${writable ? "" : "disabled"}>保存</button></form>`
        : ""
    }
  </section>`;
}
