import { escapeHtml as e } from "./model.js";

export function renderApprovalSummary(rows, requirement = false) {
  const count = status => rows.filter(row => row.flow.status === status).length;
  const metrics = requirement
    ? [["本页待办", rows ? rows.length : "未读取"], ["时效未提供", "—"]]
    : [["待处理", rows.filter(row => row.pending).length], ["已授权", count("approved")],
      ["已拒绝", count("rejected")], ["时效未提供", "—"]];
  return `<dl class="af-summary" aria-label="审批摘要">${metrics.map(([label, value]) =>
    `<div><dt>${e(label)}</dt><dd>${e(value)}</dd></div>`).join("")}</dl>
    <p class="af-summary-note">${requirement ? "仅统计当前身份的本页收件箱。" : "按当前快照记录统计。"}服务端未提供 SLA 截止时间，不推算超时或自动批准。</p>`;
}

// The shell replaces the whole page on refresh. Carry local display choices
// only into an immediate replacement in the same project and session.
if (typeof customElements !== "undefined") {
  customElements.define(
    "heal-approval-queue",
    class extends HTMLElement {
      connectedCallback() {
        this.search = this.querySelector("#af-search");
        this.detail = this.parentElement.querySelector(".af-review");
        this.filters = this.querySelector(".af-request-filter");
        this.search.oninput = () => this.apply();
        this.onclick = (event) => {
          const button = event.target.closest("button");
          if (!button) return;
          if (button.dataset.layout) this.setLayout(button.dataset.layout);
          if (button.dataset.filter) {
            if (button.closest(".af-list-empty")) this.search.value = "";
            this.apply(button.dataset.filter);
          }
          if (button.matches(".af-request")) this.openDetail = true;
        };
        this.apply();
      }

      disconnectedCallback() {
        const next = this.ownerDocument.querySelector("heal-approval-queue");
        if (!next || this.dataset.scope !== next.dataset.scope) return;
        queueMicrotask(() => {
          if (!next.isConnected) return;
          const selected = this.querySelector(".is-selected");
          const current = next.querySelector(".is-selected");
          const changed =
            selected.dataset.id === current.dataset.id &&
            selected.dataset.status !== current.dataset.status;
          const previous = this.filters.querySelector('[aria-pressed="true"]')
            .dataset.filter;
          const refine =
            !changed && ["approved", "rejected"].includes(previous);
          next.search.value = this.search.value;
          next.setLayout(this.dataset.layout || "list");
          next.apply(refine ? previous : undefined);
          if (changed && current.hidden && !selected.hidden) {
            next.search.value = "";
            next.apply("all");
          }
          if (this.openDetail) next.detail.scrollIntoView({ block: "start" });
        });
      }

      setLayout(layout) {
        this.dataset.layout = layout;
        for (const button of this.querySelectorAll("button[data-layout]"))
          button.setAttribute(
            "aria-pressed",
            String(button.dataset.layout === layout),
          );
      }

      apply(
        filter = this.filters.querySelector('[aria-pressed="true"]').dataset
          .filter,
      ) {
        const query = this.search.value.trim().toLowerCase();
        let visible = 0;
        let selected = false;
        for (const row of this.querySelectorAll(".af-request")) {
          row.hidden =
            (filter === "pending" ? !row.hasAttribute("data-pending") :
              filter !== "all" && filter !== row.dataset.status) ||
            (query !== "" &&
              !row
                .querySelector(".af-subject")
                .textContent.toLowerCase()
                .includes(query) &&
              !row
                .querySelector(".af-applicant")
                .textContent.toLowerCase()
                .includes(query));
          if (row.hidden) continue;
          visible++;
          if (row.classList.contains("is-selected")) selected = true;
        }
        for (const button of this.filters.children)
          button.setAttribute(
            "aria-pressed",
            String(button.dataset.filter === filter),
          );
        const empty = this.querySelector(".af-list-empty");
        empty.hidden = visible > 0;
        empty.firstElementChild.textContent =
          !query && filter === "pending"
            ? "待办已清空，已处理的请求仍保留在全部记录中。"
            : "没有匹配的审批请求";
        this.detail.hidden = !selected;
      }
    },
  );
}

