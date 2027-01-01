import { consoleHref } from "./console-route.js";
import { isV20 } from "./workspace-model.js";
import { icon } from "./icons.js";
import { escapeHtml as e } from "./model.js";
import { renderShellTabs } from "./prototype-shell.js";
import { renderCollabSidebar } from "./collab-views.js";

export const NAV_GROUPS = Object.freeze([
  ["工作区", ["overview", "tasks", "requirements", "approvals"]],
  ["协作", ["rooms", "agents", "dm"]],
  ["研发", ["trace", "tests", "ai-evaluations", "delivery", "jenkins"]],
  ["运维", ["metrics", "ai-metrics", "healing", "autoloop", "engines", "activity"]],
  ["其他", ["knowledge", "radar"]],
]);

export const expandedWidth = 232;
export const railWidth = 58;

export function renderMobileGroups(s, pages) {
  const links = NAV_GROUPS.map(([label, ids]) => {
    const first = ids[0];
    const current = ids.includes(s.view) ? ' aria-current="location"' : "";
    return `<a href="${consoleHref({ view: first })}"${current}>${icon(pages[first].icon, 19)}${e(label)}</a>`;
  });
  return `<nav class="mobile-groups" aria-label="模块导航">${links.join("")}</nav>`;
}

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
    return `<a href="${consoleHref({view: id})}" class="nav-item ${s.view === id ? "active" : ""}" aria-label="${e(page.title)}" title="${e(page.title)}" ${s.view === id ? 'aria-current="page"' : ""} data-nav="${id}">${icon(page.icon, 18)}<span class="nav-copy">${e(page.title)}</span><span class="nav-tooltip" aria-hidden="true">${e(page.title)}</span></a>${id === s.view ? renderCollabSidebar(s, id) : ""}`;
  };
  const project = s.snapshot?.project?.repo?.split("/").at(-1) || "Agent Hub";
  const projectLabel = e(`当前项目：${project}`);
  const initial = (s.snapshot?.project?.id || project).slice(0, 1).toUpperCase();
  const collapsed = s.sidebarCollapsed;
  const groups = NAV_GROUPS.map(
    ([label, ids]) =>
      `<div class="nav-group-label">${e(label)}</div><nav class="nav-list" aria-label="${e(label)}">${ids.map(navItem).join("")}</nav>`,
  ).join("");
  return `<aside id="primary-navigation" class="sidebar ${s.mobileNav ? "mobile-open" : ""}" aria-label="主导航">
    <div class="brand"><a href="#overview" aria-label="heal 工作台"><span class="brand-mark">${icon("Layers", 19)}</span><span class="brand-copy">heal<span class="brand-dot">.</span></span></a><button class="ui-icon-button icon-button sidebar-close" data-action="close-nav" aria-label="关闭导航">${icon("X", 18)}</button></div>
    <div class="prototype-side-search"><button type="button" data-action="shell-search" aria-label="搜索页面、Agent 和房间">${icon("Search", 14)}<span>搜索</span><kbd>⌘K</kbd></button><button type="button" data-action="new-task" aria-label="新建任务"${!s.snapshot?.capabilities?.trigger || s.authRequired || s.authPending || s.pendingAction ? " disabled" : ""}>${icon("Plus", 16)}</button></div>
    <heal-nav-scroll class="sidebar-scroll">${groups}</heal-nav-scroll>
    <div class="sidebar-bottom"><div class="prototype-identity" aria-label="${projectLabel}" title="${projectLabel}"><span class="project-avatar">${e(initial)}</span><span class="prototype-actor">${e(s.authRequired ? "等待登录" : s.snapshot?.auth?.actor || project)}</span><nav class="nav-list sidebar-utilities" aria-label="设置">${navItem("settings")}</nav></div><div class="sidebar-tools"><button class="sidebar-collapse ui-icon-button icon-button" data-action="sidebar-toggle" aria-label="${collapsed ? "展开" : "收起"}侧边栏" aria-expanded="${!collapsed}" aria-controls="primary-navigation" title="${collapsed ? "展开" : "收起"}侧边栏">${icon(collapsed ? "PanelLeftOpen" : "PanelLeftClose", 15)}</button></div></div>
    <div class="sidebar-resize" id="sidebar-resize" data-sidebar-resize role="separator" tabindex="0" aria-controls="primary-navigation" aria-valuemin="${railWidth}" aria-valuemax="360" aria-valuenow="${collapsed ? railWidth : s.sidebarWidth ?? expandedWidth}" aria-orientation="vertical" aria-label="拖拽调整侧边栏宽度" title="拖拽或按左右方向键调整宽度，Home 收起，End 展开"></div>
    ${s.mobileNav ? renderMobileGroups(s, pages) : ""}
  </aside>`;
}

export function renderTopbar(s, pages, actions = "") {
  const project =
    s.snapshot?.project?.repo?.split("/").at(-1) || "Agent Hub";
  const managementGroup = { monitoring: "运维", settings: "设置", rules: "设置", safety: "设置" };
  const group = NAV_GROUPS.find(([, ids]) => ids.includes(s.view))?.[0] || managementGroup[s.view];
  const branch = !s.authRequired && s.snapshot?.project?.defaultBranch;
  const title = e(pages[s.view].title);
  return `<div class="mobile-head">
    <a href="#overview" aria-label="heal 工作台">${icon("Layers", 21)}heal<span class="brand-dot">.</span></a>
    <button type="button" class="mobile-menu" data-action="open-nav" aria-haspopup="dialog" aria-expanded="${Boolean(s.mobileNav)}" aria-controls="primary-navigation">${icon("Menu", 17)}全部模块</button>
  </div>
  <header class="topbar page-heading">
    ${renderShellTabs(s, pages)}
    <div class="page-identity">
      <nav class="breadcrumb" aria-label="面包屑">
        <a class="project-name truncate" href="#overview" title="${e(project)}">${e(project)}</a><span aria-hidden="true">/</span>
        ${group ? `<span>${e(group)}</span><span aria-hidden="true">/</span>` : ""}
        <span class="breadcrumb-current" aria-current="page">${title}</span>
      </nav>
      <h1>${title}</h1>
      ${branch ? `<div class="branch-name truncate">默认分支 · ${e(branch)}</div>` : ""}
    </div>
    <div class="row page-heading-actions">
      <button type="button" class="btn prototype-search-trigger" data-action="shell-search" aria-label="搜索页面、Agent 和房间">${icon("Search", 14)}搜索 <kbd>⌘K</kbd></button>
      <button type="button" class="btn" data-action="shell-models">模型 / Key 配置</button>
      <button type="button" class="btn sidebar-theme" data-action="theme" data-theme="${s.theme === "dark" ? "light" : "dark"}" aria-label="切换${s.theme === "dark" ? "浅色" : "深色"}主题">${icon(s.theme === "dark" ? "Sun" : "Moon", 14)}${s.theme === "dark" ? "浅色" : "深色"}</button>
      <button type="button" class="btn" data-action="nav-report" aria-label="打开概览大屏"${s.snapshot && !s.authRequired ? "" : " disabled"}>${icon("Maximize2", 15)}大屏</button>
      ${actions}
      <a class="topbar-settings" href="#settings" aria-label="连接设置" title="连接设置">${icon("Settings2", 17)}</a>
      ${isV20(s) ? `<a class="v20-legacy-link" href="./index.html${s.mode === "demo" ? "?demo=1" : ""}${e(consoleHref(s))}" title="返回旧版界面">旧版界面 ${icon("ArrowUpRight", 13)}</a>` : ""}
    </div>
  </header>`;
}
