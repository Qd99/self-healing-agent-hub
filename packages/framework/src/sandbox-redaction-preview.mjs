// Parse only plain records and dense bounded arrays of own data properties.
function record(input, keys) {
  if (!input || typeof input !== "object") return null;
  const proto = Object.getPrototypeOf(input);
  if (proto !== null && proto !== Object.prototype) return null;
  if (Reflect.ownKeys(input).length !== keys.length) return null;
  const result = Object.create(null);
  for (const key of keys) {
    const d = Object.getOwnPropertyDescriptor(input, key);
    if (!d?.enumerable || !Object.hasOwn(d, "value")) return null;
    result[key] = d.value;
  }
  return result;
}

function list(input, max) {
  if (!Array.isArray(input) || input.length > max ||
      Reflect.ownKeys(input).length !== input.length + 1) return null;
  const result = [];
  for (let i = 0; i < input.length; ++i) {
    const d = Object.getOwnPropertyDescriptor(input, i);
    if (!d?.enumerable || !Object.hasOwn(d, "value")) return null;
    result.push(d.value);
  }
  return result;
}

const publicTokens = new Set(["ready", "retry", "done", "failed"]);
const services = new Set(["fixture-api", "fixture-assets", "fixture-cache"]);
const methods = new Set(["READ", "WRITE"]);
const report = (verdict, sanitizedText = null, redactedCount = null) => ({
  mode: "advisory-only", verdict, sanitizedText, redactedCount,
});

function tuple(input) {
  const t = record(input, ["service", "method"]);
  return t && services.has(t.service) && methods.has(t.method)
    ? t.service + ":" + t.method : null;
}

// Never return arbitrary input text. Emit only fixed public words and masks.
function redact(text) {
  if (typeof text !== "string" || text.length > 2048) return null;
  const tokens = text ? text.split(" ") : [];
  if (tokens.length > 64) return null;
  const output = [];
  let redacted = 0;
  for (const token of tokens) {
    if (publicTokens.has(token)) { output.push(token); continue; }
    if (!token.startsWith("secret:") && !token.startsWith("private:")) return null;
    const value = token.slice(token.indexOf(":") + 1);
    if (!value.length || value.length > 64 || /[^A-Za-z0-9._-]/.test(value)) return null;
    output.push("[REDACTED]");
    redacted++;
  }
  return { text: output.join(" "), redacted };
}

// Compare fixture labels only. No network rule is installed or enforced here.
export function previewSandboxRedaction(input) {
  const s = record(input, ["text", "request", "rules"]);
  if (!s) return report("invalid");
  const request = tuple(s.request), rules = list(s.rules, 32);
  if (!request || !rules) return report("invalid");
  const allowed = new Set();
  for (const rule of rules) {
    const key = tuple(rule);
    if (!key || allowed.has(key)) return report("invalid");
    allowed.add(key);
  }
  const clean = redact(s.text);
  if (!clean) return report("invalid");
  return report(allowed.has(request) ? "match" : "no-match", clean.text, clean.redacted);
}
