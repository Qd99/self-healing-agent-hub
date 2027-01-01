import { escapeHtml as e } from "./model.js";
import { icon } from "./icons.js";
import { consoleHref } from "./console-route.js";

export function visitShellTab(tabs, view, pages) {
  const kept = [...new Set((tabs || []).filter(id => Object.hasOwn(pages, id)))];
  if (Object.hasOwn(pages, view) && !kept.includes(view)) kept.push(view);
  return kept;
}

export function closeShellTab(tabs, id, active) {
  if (tabs.length <= 1 || !tabs.includes(id)) return { tabs, view: active };
  const index = tabs.indexOf(id);
  const remaining = tabs.filter(value => value !== id);
  return { tabs: remaining, view: active === id ? remaining[Math.min(index, remaining.length - 1)] : active };
}

export function renderShellTabs(s, pages) {
  return `<nav class="prototype-tabs" aria-label="已打开页面">${visitShellTab(s.shellTabs, s.view, pages).map(id => {
    const current = id === s.view;
    return `<span class="prototype-tab${current ? " is-active" : ""}"><a href="${e(consoleHref(current ? s : { view: id }))}"${current ? ' aria-current="page"' : ""}>${icon(pages[id].icon, 14)}${e(pages[id].title)}</a>${(s.shellTabs?.length || 1) > 1 ? `<button type="button" data-action="shell-tab-close" data-id="${e(id)}" aria-label="关闭${e(pages[id].title)}页面">${icon("X", 12)}</button>` : ""}</span>`;
  }).join("")}<button type="button" class="prototype-tab-add" data-action="shell-search" aria-label="打开页面">${icon("Plus", 16)}</button></nav>`;
}

export function shellSearchItems(s, pages, query = "") {
  const needle = query.trim().toLocaleLowerCase();
  const items = Object.entries(pages).map(([id, page]) => ({ id, view: id, kind: "页面", label: page.title }));
  const c = s.collab;
  if (!s.authRequired && !s.authPending && c?.matchesSnapshot(s.snapshot)) {
    for (const agent of c.agents) items.push({ id: agent.id, view: "agents", kind: "Agent", label: agent.name });
    for (const room of c.rooms) items.push({ id: room.id, view: room.type === "dm" ? "dm" : "rooms", kind: "房间", label: room.name });
  }
  return items.filter(item => !needle || `${item.label} ${item.kind}`.toLocaleLowerCase().includes(needle)).slice(0, 30);
}

export function renderShellStatus(s) {
  if (s.reportScreen) return "";
  const c = s.collab;
  const connected = !s.authRequired && !s.authPending && c?.matchesSnapshot(s.snapshot) && c.loaded;
  const stream = connected ? c.stream === "live" ? "SSE 已连接" : c.stream === "polling" ? "轮询同步" : "实时连接未建立" : "";
  const source = s.mode === "demo" ? "演示模式" : s.authRequired ? "等待登录" : s.error ? "读取失败" : s.snapshot ? "已连接管理服务" : "正在连接";
  return `<footer class="prototype-statusbar" aria-label="工作台状态"><span class="prototype-status-dot${s.error || s.authRequired ? " is-waiting" : ""}"></span><span>${e(source)}</span>${stream ? `<span>${e(stream)}</span>` : ""}${connected ? `<span>Agent <b>${c.agents.filter(a => a.status !== "offline").length}/${c.agents.length}</b> 在线</span>` : ""}<span class="prototype-status-project">${!s.authRequired ? e(s.snapshot?.project?.repo || "") : ""}</span>${s.snapshot?.storage?.status === "read-only" ? "<b>存储只读</b>" : ""}</footer>`;
}

export function createPrototypeShell({ state, pages, go, render }) {
  let dialog;
  let origin;
  const track = () => { state.shellTabs = visitShellTab(state.shellTabs, state.view, pages); };
  const close = () => { dialog?.close(); };
  function openSearch() {
    if (dialog?.open) return;
    origin = document.activeElement;
    dialog = document.createElement("dialog");
    dialog.className = "prototype-search";
    dialog.setAttribute("aria-labelledby", "prototype-search-title");
    dialog.innerHTML = `<form method="dialog"><h2 id="prototype-search-title">搜索页面、Agent 和房间</h2><button type="submit" class="ui-icon-button" aria-label="关闭搜索">${icon("X", 17)}</button></form><label class="prototype-search-input">${icon("Search", 18)}<input type="search" aria-label="搜索页面、Agent 和房间" autocomplete="off" placeholder="搜索页面、Agent、房间…"></label><div class="prototype-search-results"></div><p>仅搜索当前会话中已读取的内容</p>`;
    document.body.append(dialog);
    const input = dialog.querySelector("input");
    const results = dialog.querySelector(".prototype-search-results");
    let items = [];
    const update = () => {
      items = shellSearchItems(state, pages, input.value);
      results.innerHTML = items.map((item, index) => `<button type="button" data-result="${index}"><span>${e(item.label)}</span><small>${e(item.kind)}</small></button>`).join("") || "<p>没有匹配结果</p>";
    };
    const select = item => {
      if (!item) return;
      if (item.kind !== "页面") {
        const c = state.collab;
        if (state.authRequired || state.authPending || !c?.matchesSnapshot(state.snapshot)) return close();
        if (item.kind === "Agent") c.selectedAgent = item.id;
        else if (item.view === "dm") c.selectedDm = item.id;
        else c.selectedRoom = item.id;
      }
      close();
      go(item.view);
    };
    input.addEventListener("input", update);
    input.addEventListener("keydown", event => {
      if (event.key === "ArrowDown") { event.preventDefault(); results.querySelector("button")?.focus(); }
      if (event.key === "Enter") { event.preventDefault(); select(items[0]); }
    });
    results.addEventListener("click", event => { const index = event.target.closest("[data-result]")?.dataset.result; if (index !== undefined) select(items[Number(index)]); });
    dialog.addEventListener("click", event => { if (event.target === dialog) close(); });
    dialog.addEventListener("keydown", event => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      close();
    }, true);
    dialog.addEventListener("close", () => { dialog.remove(); dialog = null; origin?.focus?.({ preventScroll: true }); }, { once: true });
    update();
    dialog.showModal();
    input.focus();
  }
  function click(event, button) {
    const action = button?.dataset.action;
    if (action === "shell-search") { openSearch(); return true; }
    if (action === "shell-models") { go("agents"); return true; }
    if (action !== "shell-tab-close") return false;
    event.preventDefault();
    const next = closeShellTab(state.shellTabs || [state.view], button.dataset.id, state.view);
    state.shellTabs = next.tabs;
    if (next.view !== state.view) go(next.view);
    else render();
    return true;
  }
  return { track, click, openSearch, close };
}
