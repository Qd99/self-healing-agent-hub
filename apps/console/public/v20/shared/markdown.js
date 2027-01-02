import { lexer } from "../../vendor/marked-18.4.0.js";
import { e } from "./view.js";

function safeLink(value) {
  try {
    const url = new URL(value, "https://invalid.local");
    if (url.protocol === "https:" && !url.username && !url.password && url.href.length <= 2048)
      return url.href;
    return null;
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
          return token.tokens ? inline(token.tokens, depth + 1) : e(token.text ?? "");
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
        case "link": {
          const label = inline(token.tokens, depth + 1);
          const href = safeLink(token.href);
          return href
            ? `<a href="${e(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`
            : label;
        }
        case "image":
          return e(token.text ?? "");
        default:
          return e(token.text ?? token.raw ?? "");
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
          const level = Number.isInteger(token.depth) ? Math.min(6, Math.max(1, token.depth)) : 2;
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
            .map((item) => `<li>${blocks((item.tokens || []).filter((part) => part.type !== "checkbox"), depth + 1)}</li>`)
            .join("")}</${token.ordered ? "ol" : "ul"}>`;
        case "html":
          return `<p>${e(token.text ?? token.raw ?? "")}</p>`;
        default:
          return `<p>${e(token.text ?? token.raw ?? "")}</p>`;
      }
    })
    .join("");
}

/** Render untrusted Markdown through marked tokens and an escaped allowlist. */
export function renderSafeMarkdown(raw) {
  if (typeof raw !== "string" || !raw) return "";
  if (raw.length > 65536) return "<p>正文超过阅读上限。</p>";
  return `<div class="p4-markdown">${blocks(lexer(raw, { gfm: true, breaks: false }))}</div>`;
}
