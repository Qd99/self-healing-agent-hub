// Replacing or even temporarily detaching an iframe destroys its browsing
// context. Retain the selected frame and its ancestors; refresh their siblings.
export function retainGrafanaFrame(root, nextRoot) {
  let current = root.querySelector("iframe.wm-frame");
  let next = nextRoot.querySelector("iframe.wm-frame");
  if (!current || !next) return false;
  const frameAttributes = new Set([
    ...current.getAttributeNames(),
    ...next.getAttributeNames(),
  ]);
  for (const name of frameAttributes)
    if (
      name !== "title" &&
      current.getAttribute(name) !== next.getAttribute(name)
    )
      return false;

  const path = [];
  while (current !== root && next !== nextRoot) {
    if (current.localName !== next.localName) return false;
    path.push([current, next]);
    current = current.parentNode;
    next = next.parentNode;
  }
  if (current !== root || next !== nextRoot) return false;
  for (const [kept, fresh] of path) {
    for (const name of kept.getAttributeNames())
      if (!fresh.hasAttribute(name)) kept.removeAttribute(name);
    for (const name of fresh.getAttributeNames())
      if (kept.getAttribute(name) !== fresh.getAttribute(name))
        kept.setAttribute(name, fresh.getAttribute(name));
    while (kept.previousSibling) kept.previousSibling.remove();
    while (kept.nextSibling) kept.nextSibling.remove();
    const siblings = [...fresh.parentNode.childNodes];
    const index = siblings.indexOf(fresh);
    kept.before(...siblings.slice(0, index));
    kept.after(...siblings.slice(index + 1));
  }
  return true;
}

export function paintConsoleWithPanel(root, html, samePanelScope) {
  if (samePanelScope && root.querySelector("iframe.wm-frame")) {
    const next = root.ownerDocument.createElement("div");
    next.innerHTML = html;
    if (retainGrafanaFrame(root, next)) return;
  }
  root.innerHTML = html;
}
