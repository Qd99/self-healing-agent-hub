import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { renderDocumentMarkdown } from "../apps/console/public/workbench-markdown.js";

const needles = [
  "<img src=x onerror=alert(1)>",
  "<script>alert(1)</script>",
  "[evil](javascript:alert(1))",
  "[data](data:text/html,evil)",
  "![remote](https://example.invalid/tracker.png)",
  '[quote](https://example.invalid/a" onmouseover="alert(1))',
];
test("the offline parser and license match the reviewed upstream distribution", async () => {
  for (const [name, digest] of [
    [
      "marked-18.4.0.js",
      "bf0068ef0cdeb934b4326fb2aa4fa76ef590537d967b24b9a9dd3bac38420371",
    ],
    [
      "marked-LICENSE.txt",
      "8e3a3f82f59a60958f56ca08f445647c32a4733dc7ca6c2c46f6eb898471ab9c",
    ],
  ])
    assert.equal(
      createHash("sha256")
        .update(
          await readFile(
            new URL(`../apps/console/public/vendor/${name}`, import.meta.url),
          ),
        )
        .digest("hex"),
      digest,
    );
});

test("GitHub Markdown renders document headings, lists, task boxes, tables, quotes and fenced code", () => {
  const html = renderDocumentMarkdown(
    "# 标题\n\n正文 **加粗** 与 *强调*。\n\n- [x] 完成\n- [ ] 待办\n\n| REQ | AC |\n| --- | --- |\n| A | B |\n\n> 引用\n\n```js\nconst x = 1;\n```",
  );
  assert.match(html, /<h1[^>]*>标题<\/h1>/);
  assert.match(html, /<strong>加粗<\/strong>/);
  assert.match(html, /<em>强调<\/em>/);
  assert.match(html, /type="checkbox"[^>]*checked/);
  assert.match(html, /<table>/);
  assert.match(html, /<blockquote>/);
  assert.match(html, /<pre><code/);
});

test("GitHub authored HTML, remote media and unsafe links remain inert", () => {
  for (const needle of needles) {
    const html = renderDocumentMarkdown(needle);
    assert.doesNotMatch(
      html,
      /<script\b|<img\b|<iframe\b|<[^>]+\bon(?:error|mouseover)\s*=|href="(?:javascript:|data:)/i,
    );
    assert.doesNotMatch(html, /src="https?:/i);
  }
  const safe = renderDocumentMarkdown(
    "[relative](docs/a.md) and [source](https://github.com/example/test)",
  );
  assert.match(
    safe,
    /href="https:\/\/github\.com\/example\/test"[^>]*rel="noopener noreferrer"/,
  );
  assert.doesNotMatch(safe, /href="docs\/a.md"/);
});

test("Markdown preview and saved reading share the exact same rendering function", async () => {
  const raw = "## 写入前预览\n\n- [ ] 验收";
  const first = renderDocumentMarkdown(raw);
  const again = renderDocumentMarkdown(raw);
  assert.equal(first, again);
  const reading = await readFile(
    new URL(
      "../apps/console/public/workbench-requirements.js",
      import.meta.url,
    ),
    "utf8",
  );
  assert.match(reading, /from "\.\/workbench-markdown\.js"/);
});
