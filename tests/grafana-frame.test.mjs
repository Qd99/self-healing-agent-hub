import assert from "node:assert/strict";
import test from "node:test";
import {
  retainGrafanaFrame,
  paintConsoleWithPanel,
} from "../apps/console/public/grafana-frame.js";

// Minimal DOM for the production update routine. Removing any ancestor counts
// as unloading the embedded document, even if it is immediately reinserted.
class Node {
  constructor(localName, children = [], attributes = {}) {
    this.localName = localName;
    this.attributes = { ...attributes };
    this.childNodes = children;
    for (const child of children) child.parentNode = this;
  }
  querySelector() {
    return this.localName === "iframe"
      ? this
      : this.childNodes.map((c) => c.querySelector()).find(Boolean);
  }
  getAttributeNames() {
    return Object.keys(this.attributes);
  }
  getAttribute(name) {
    return this.attributes[name] ?? null;
  }
  setAttribute(name, value) {
    this.attributes[name] = value;
  }
  hasAttribute(name) {
    return this.getAttribute(name) !== null;
  }
  removeAttribute(name) {
    delete this.attributes[name];
  }
  get index() {
    return this.parentNode.childNodes.indexOf(this);
  }
  get previousSibling() {
    return this.parentNode.childNodes[this.index - 1];
  }
  get nextSibling() {
    return this.parentNode.childNodes[this.index + 1];
  }
  remove() {
    if (this.querySelector()) this.querySelector().unloaded = true;
    this.parentNode.childNodes.splice(this.index, 1);
    this.parentNode = null;
  }
  insert(offset, nodes) {
    for (const node of nodes) node.remove();
    this.parentNode.childNodes.splice(this.index + offset, 0, ...nodes);
    for (const node of nodes) node.parentNode = this.parentNode;
  }
  before(...nodes) {
    this.insert(0, nodes);
  }
  after(...nodes) {
    this.insert(1, nodes);
  }
}
const layout = (source, theme, label) =>
  new Node("div", [
    new Node("nav", [], { title: label }),
    new Node(
      "section",
      [
        new Node("button", [], { title: label }),
        new Node("iframe", [], {
          src: source,
          sandbox: "allow-scripts allow-same-origin",
          title: label,
        }),
        new Node("a", [], { href: label }),
      ],
      { class: theme },
    ),
  ]);

test("catalog updates refresh controls and labels without detaching a selected frame", () => {
  const root = layout("panel1", "light", "old");
  const frame = root.querySelector();
  assert.equal(
    retainGrafanaFrame(root, layout("panel1", "dark", "fresh")),
    true,
  );
  assert.equal(root.querySelector(), frame);
  assert.equal(frame.unloaded, undefined);
  assert.equal(frame.getAttribute("title"), "fresh");
  assert.equal(frame.parentNode.getAttribute("class"), "dark");
  assert.equal(frame.previousSibling.getAttribute("title"), "fresh");
  assert.equal(frame.nextSibling.getAttribute("href"), "fresh");
  assert.equal(root.childNodes[0].getAttribute("title"), "fresh");
  assert.equal(
    retainGrafanaFrame(root, layout("panel2", "light", "other")),
    false,
  );
  assert.equal(retainGrafanaFrame(root, new Node("div")), false);
});
test("a new scope replaces the previous shell even when the same panel was selected", () => {
  const root = layout("panel1", "light", "old");
  let replaced;
  Object.defineProperty(root, "innerHTML", {
    set(value) {
      replaced = value;
    },
  });
  paintConsoleWithPanel(root, "<main>new session</main>", false);
  assert.equal(replaced, "<main>new session</main>");
});
