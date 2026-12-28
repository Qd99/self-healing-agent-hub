import { isV20 } from "./workspace-model.js";
import { icon } from "./icons.js";
import { escapeHtml as e } from "./model.js";

export const NAV_GROUPS = Object.freeze([
  ["工作区", ["overview", "tasks", "requirements"]],
  ["协作", ["rooms", "agents", "dm"]],
  ["研发", ["trace", "tests", "delivery", "jenkins"]],
  ["运维", ["metrics", "healing", "engines", "activity"]],
  ["其他", ["knowledge", "radar"]],
]);

// The shell replaces the list on each render, including when the drawer opens.
if (typeof customElements !== "undefined") {
  customElements.define(
    "heal-nav-scroll",
    class extends HTMLElement {
      #alignedTop = 0;
      #align = () => {
        const limit = this.scrollHeight - this.clientHeight;
        if (
          !this.clientHeight ||
          Math.abs(this.scrollTop - Math.min(this.#alignedTop, limit)) > 1
        )
          return;
        const current = this.querySelector('[aria-current="page"]');
        if (!current) return;
        const frame = this.getBoundingClientRect();
        const row = current.getBoundingClientRect();
        if (row.bottom > frame.bottom)
          this.scrollTop += Math.ceil(row.bottom - frame.bottom);
        else if (row.top < frame.top)
          this.scrollTop -= Math.ceil(frame.top - row.top);
        this.#alignedTop = this.scrollTop;
      };
      #observer =
        typeof ResizeObserver === "function" ? new ResizeObserver(this.#align) : null;

      connectedCallback() {
        if (this.#observer) this.#observer.observe(this);
        else {
          this.#align();
          window.addEventListener("resize", this.#align);
        }
      }

      disconnectedCallback() {
        if (this.#observer) this.#observer.disconnect();
        else window.removeEventListener("resize", this.#align);
      }
    },
  );
}

export function renderSidebar(s, pages) {
  const navItem = (id) => {
    const page = pages[id];
    if (!page) return "";
    return `<a href="#${id}" class="nav-item ${s.view === id ? "active" : ""}" aria-label="${e(page.title)}" title="${e(page.title)}" ${s.view === id ? 'aria-current="page"' : ""} data-nav="${id}">${icon(page.icon, 18)}<span class="nav-copy">${e(page.title)}</span><span class="nav-tooltip" aria-hidden="true">${e(page.title)}</span></a>`;
  };
  const project = s.snapshot?.project?.repo?.split("/").at(-1) || "Agent Hub";
  const projectLabel = e(`当前项目：${project}`);
  const initial = (s.snapshot?.project?.id || project).slice(0, 1).toUpperCase();
  const collapsed =
    s.sidebarCollapsed ||
    ((s.view === "rooms" || s.view === "dm") && !s.navExpandedInChat);
  const groups = NAV_GROUPS.map(
    ([label, ids]) =>
      `<div class="nav-group-label">${e(label)}</div><nav class="nav-list" aria-label="${e(label)}">${ids.map(navItem).join("")}</nav>`,
  ).join("");
  return `<aside id="primary-navigation" class="sidebar ${s.mobileNav ? "mobile-open" : ""}" aria-label="主导航">
    <div class="brand"><a href="#overview" aria-label="heal 工作台"><span class="brand-mark">${icon("Layers", 19)}</span><span class="brand-copy">heal<span class="brand-dot">.</span></span></a><button class="ui-icon-button icon-button sidebar-close" data-action="close-nav" aria-label="关闭导航">${icon("X", 18)}</button></div>
    <button class="project-switch" type="button" aria-label="${projectLabel}" title="${projectLabel}"><span class="project-avatar">${e(initial)}</span><span class="project-copy"><b>${e(project)}</b><small>工作空间</small></span>${icon("ChevronDown", 15)}</button>
    <heal-nav-scroll class="sidebar-scroll">${groups}</heal-nav-scroll>
    <div class="sidebar-bottom"><nav class="nav-list sidebar-utilities" aria-label="设置">${navItem("settings")}</nav><div class="sidebar-tools"><button class="ui-icon-button icon-button sidebar-theme" data-action="theme" data-theme="${s.theme === "dark" ? "light" : "dark"}" aria-label="切换${s.theme === "dark" ? "浅色" : "深色"}主题" title="切换${s.theme === "dark" ? "浅色" : "深色"}主题">${icon(s.theme === "dark" ? "Moon" : "Sun", 17)}</button><button class="sidebar-collapse ui-icon-button icon-button" data-action="sidebar-toggle" aria-label="${collapsed ? "展开" : "收起"}侧边栏" aria-expanded="${!collapsed}" aria-controls="primary-navigation" title="${collapsed ? "展开" : "收起"}侧边栏">${icon(collapsed ? "PanelLeftOpen" : "PanelLeftClose", 17)}</button></div></div>
    <div class="sidebar-resize" data-sidebar-resize role="separator" aria-orientation="vertical" aria-label="拖拽调整侧边栏宽度" title="拖拽调整宽度，双击折叠"></div>
  </aside><div class="sidebar-backdrop ${s.mobileNav ? "open" : ""}" data-action="close-nav" aria-hidden="true"></div>`;
}

export function renderTopbar(s, pages) {
  const project =
    s.snapshot?.project?.repo?.split("/").at(-1) || "Agent Hub";
  const managementGroup = { approvals: "工作区", monitoring: "运维", settings: "设置", rules: "设置", safety: "设置" };
  const group = NAV_GROUPS.find(([, ids]) => ids.includes(s.view))?.[0] || managementGroup[s.view];
  const requirementRail = ["requirements", "approvals"].includes(s.view)
    ? `<nav class="rw-mobile-rail" aria-label="工作区快捷导航">${["requirements", "approvals", "tasks", "settings"]
        .map((id) => `<a href="#${id}" ${id === "approvals" ? 'data-action="open-requirement-inbox"' : ""} aria-label="${e(pages[id].title)}" title="${e(pages[id].title)}"${s.view === id ? ' aria-current="page"' : ""}>${icon(pages[id].icon, 18)}</a>`)
        .join("")}</nav>`
    : "";
  return `${requirementRail}<header class="topbar"><div class="row grow"><button class="ui-icon-button icon-button mobile-menu" data-action="open-nav" aria-label="打开导航" aria-expanded="${s.mobileNav}" aria-controls="primary-navigation">${icon("Menu", 19)}</button><nav class="breadcrumb" aria-label="面包屑"><a class="project-name truncate" href="#overview" title="${e(project)}">${e(project)}</a><span aria-hidden="true">/</span>${group ? `<span>${e(group)}</span><span aria-hidden="true">/</span>` : ""}<span class="breadcrumb-current" aria-current="page">${e(pages[s.view].title)}</span></nav></div>${isV20(s) ? `<a class="v20-legacy-link" href="./index.html${s.mode === "demo" ? "?demo=1" : ""}#${e(s.view)}" title="返回旧版界面">旧版界面 ${icon("ArrowUpRight", 13)}</a>` : ""}</header>`;
}
