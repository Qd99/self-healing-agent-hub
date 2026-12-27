import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { HealingError } from "./console-store.mjs";

const TIMESTAMP = "x-grafana-alerting-timestamp";
const SIGNATURE = "x-grafana-alerting-signature";
const MAX_BYTES = 128 * 1024;
const JSON_TYPE =
  /^application\/json(?:[ \t]*;[ \t]*charset=(?:utf-8|"utf-8"))?$/i;
const NAMESPACE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ALERT_NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._:-]{0,127}$/u;
const FINGERPRINT = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const SEVERITIES = new Set(["critical", "warning", "info"]);
const INSTANT =
  /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

function invalid() {
  throw new HealingError(
    400,
    "INVALID_GRAFANA_WEBHOOK",
    "Grafana 告警请求格式无效。",
  );
}

function unauthorized() {
  throw new HealingError(
    401,
    "GRAFANA_SIGNATURE_INVALID",
    "Grafana 告警验签失败。",
  );
}

function readHeaders(request) {
  // Node may discard or join repeated headers in request.headers.
  const raw = request.rawHeaders ?? Object.entries(request.headers).flat();
  const headers = Object.create(null);
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i].toLowerCase();
    if (Object.hasOwn(headers, name) || typeof raw[i + 1] !== "string") {
      if (name === TIMESTAMP || name === SIGNATURE) unauthorized();
      invalid();
    }
    headers[name] = raw[i + 1];
  }
  return headers;
}

async function readBytes(request, length) {
  if (
    length !== undefined &&
    (!/^\d+$/.test(length) || Number(length) > MAX_BYTES)
  )
    invalid();
  const chunks = [];
  let size = 0;
  try {
    // Keep the socket writable for a 400 response on a chunked overflow.
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      size += chunk.byteLength;
      if (!(chunk instanceof Uint8Array) || size > MAX_BYTES) invalid();
      chunks.push(chunk);
    }
  } catch {
    invalid();
  }
  if (length !== undefined && size !== Number(length)) invalid();
  return Buffer.concat(chunks, size);
}

function parseJson(bytes) {
  try {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    );
  } catch {
    invalid();
  }
}

function instant(value) {
  const match = typeof value === "string" && INSTANT.exec(value);
  if (!match) invalid();
  const date = new Date(value);
  // Date accepts overflowing days such as February 30 and rolls into March.
  const day = new Date(match[1]);
  if (
    !Number.isFinite(date.getTime()) ||
    !Number.isFinite(day.getTime()) ||
    day.toISOString().slice(0, 10) !== match[1] ||
    date.getUTCFullYear() <= 1 ||
    date.getUTCFullYear() > 9999
  )
    invalid();
  // Date converts offsets to UTC but discards everything after milliseconds.
  const suffix = (value.match(/\.(\d+)/)?.[1] ?? "").slice(3).padEnd(6, "0");
  const iso = date.toISOString();
  return suffix === "000000" ? iso : iso.slice(0, -1) + suffix + "Z";
}

export function compareAlertTimes(a, b) {
  const left = a.slice(0, -1).padEnd(29, "0");
  const right = b.slice(0, -1).padEnd(29, "0");
  return left === right ? 0 : left < right ? -1 : 1;
}

export function normalizeAlert(alert) {
  const { fingerprint, status, labels } = alert ?? {};
  const { namespace, alertname: alertName, severity } = labels ?? {};
  if (
    typeof fingerprint !== "string" ||
    !FINGERPRINT.test(fingerprint) ||
    (status !== "firing" && status !== "resolved") ||
    typeof namespace !== "string" ||
    !NAMESPACE.test(namespace) ||
    typeof alertName !== "string" ||
    !ALERT_NAME.test(alertName) ||
    alertName !== alertName.trim()
  )
    invalid();
  const startsAt = instant(alert.startsAt);
  const endsAt = status === "resolved" ? instant(alert.endsAt) : null;
  if (endsAt !== null && compareAlertTimes(endsAt, startsAt) < 0) invalid();
  return {
    fingerprint,
    status,
    startsAt,
    endsAt,
    namespace,
    alertName,
    severity: SEVERITIES.has(severity) ? severity : "unknown",
  };
}

export async function readGrafanaWebhook(
  request,
  { secret, clock = Date.now } = {},
) {
  if (typeof secret !== "string" || Buffer.byteLength(secret.trim()) < 32)
    throw new HealingError(404, "NOT_FOUND", "API route not found.");

  const headers = readHeaders(request);
  const timestamp = headers[TIMESTAMP];
  const signature = headers[SIGNATURE];
  if (
    !/^(?:0|[1-9]\d{0,11})$/.test(timestamp) ||
    !/^[a-f0-9]{64}$/i.test(signature)
  )
    unauthorized();

  const bytes = await readBytes(request, headers["content-length"]);
  const now = Math.floor(clock() / 1000);
  if (!Number.isSafeInteger(now) || Math.abs(now - Number(timestamp)) > 300)
    unauthorized();
  const expected = createHmac("sha256", secret)
    .update(timestamp + ":")
    .update(bytes)
    .digest();
  if (!timingSafeEqual(expected, Buffer.from(signature, "hex"))) unauthorized();

  if (
    !JSON_TYPE.test(headers["content-type"]) ||
    (headers["content-encoding"] &&
      headers["content-encoding"].toLowerCase() !== "identity")
  )
    invalid();
  const { alerts, groupKey = "" } = parseJson(bytes) ?? {};
  if (
    typeof groupKey !== "string" ||
    !Array.isArray(alerts) ||
    !alerts.length ||
    alerts.length > 50
  )
    invalid();
  return {
    groupKeyHash: createHash("sha256").update(groupKey).digest("hex"),
    alerts: alerts.map(normalizeAlert),
  };
}
