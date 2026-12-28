import { lexer } from "./vendor/marked-18.4.0.js";
import { escapeHtml as e } from "./model.js";

// GitHub content is untrusted. Tokens are parsed by a pinned GFM implementation;
// only these tags are emitted and all text and attributes are escaped here.
function safeLink(value) {
  try {
    const u = new URL(value);
    return u.protocol === "https:" &&
      !u.username &&
      !u.password &&
      u.href.length <= 2048
      ? u.href
      : null;
  } catch {
    return null;
  }
}
function inline(tokens = [], depth = 0) {
  if (depth > 24) return "";
  return tokens
    .map((token) => {
      switch (token.type) {
        case "text":
          return token.tokens
            ? inline(token.tokens, depth + 1)
            : e(token.text ?? "");
        case "escape":
          return e(token.text ?? "");
        case "strong":
        case "em":
        case "del":
          return `<${token.type}>${inline(token.tokens, depth + 1)}</${token.type}>`;
        case "codespan":
          return `<code>${e(token.text ?? "")}</code>`;
        case "br":
          return "<br>";
        case "checkbox":
          return `<input type="checkbox" disabled${token.checked ? " checked" : ""}>`;
        case "link": {
          const text = inline(token.tokens, depth + 1);
          const href = safeLink(token.href);
          return href
            ? `<a href="${e(href)}" target="_blank" rel="noopener noreferrer">${text}</a>`
            : text;
        }
        case "image":
          return e(token.text ?? ""); // No automatic external requests.
        default:
          return e(token.text ?? token.raw ?? ""); // Raw HTML remains text.
      }
    })
    .join("");
}
function blocks(tokens = [], depth = 0) {
  if (depth > 24) return "";
  return tokens
    .map((token) => {
      switch (token.type) {
        case "space":
          return "";
        case "heading": {
          const level = Number.isInteger(token.depth)
            ? Math.min(6, Math.max(1, token.depth))
            : 2;
          return `<h${level}>${inline(token.tokens)}</h${level}>`;
        }
        case "paragraph":
          return `<p>${inline(token.tokens)}</p>`;
        case "text":
          return token.tokens ? inline(token.tokens) : e(token.text ?? "");
        case "code":
          return `<pre><code>${e(token.text ?? "")}</code></pre>`;
        case "hr":
          return "<hr>";
        case "blockquote":
          return `<blockquote>${blocks(token.tokens, depth + 1)}</blockquote>`;
        case "list":
          return `<${token.ordered ? "ol" : "ul"}>${(token.items || [])
            .map(
              (item) =>
                `<li>${item.task ? `<input type="checkbox" disabled${item.checked ? " checked" : ""}>` : ""}${blocks(
                  (item.tokens || []).filter(
                    (part) => part.type !== "checkbox",
                  ),
                  depth + 1,
                )}</li>`,
            )
            .join("")}</${token.ordered ? "ol" : "ul"}>`;
        case "table": {
          const cells = (row, tag) => row.map((cell, column) => {
            const heading = token.header[column]?.text ?? "";
            const label = tag === "td" ? ` data-label="${e(heading.length > 120 ? heading.slice(0, 120) + "…" : heading)}"` : ' scope="col"';
            return `<${tag}${label}>${inline(cell.tokens)}</${tag}>`;
          }).join("");
          return `<div class="rw-markdown-table"><table><thead><tr>${cells(token.header || [], "th")}</tr></thead><tbody>${(
            token.rows || []
          )
            .map((row) => `<tr>${cells(row, "td")}</tr>`)
            .join("")}</tbody></table></div>`;
        }
        case "html":
          return `<p>${e(token.text ?? token.raw ?? "")}</p>`;
        default:
          return `<p>${e(token.text ?? token.raw ?? "")}</p>`;
      }
    })
    .join("");
}
export function renderDocumentMarkdown(raw) {
  if (typeof raw !== "string") return "";
  // The existing Issue read contract already caps visible text at 24k; editing
  // previews are bounded separately, before they reach the renderer.
  if (raw.length > 65536)
    return "<p>正文超过阅读上限，请打开 GitHub 原文。</p>";
  return `<div class="rw-markdown">${blocks(lexer(raw, { gfm: true, breaks: false }))}</div>`;
}
