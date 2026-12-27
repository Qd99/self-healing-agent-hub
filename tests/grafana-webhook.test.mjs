import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { Readable } from "node:stream";
import test from "node:test";
import { HealingError } from "../apps/healing-hub/src/console-store.mjs";
import { readGrafanaWebhook } from "../apps/healing-hub/src/grafana-webhook.mjs";

const secret = "0123456789abcdef0123456789abcdef";
const now = Date.parse("2026-12-25T01:00:00Z");
const options = { secret, clock: () => now };
const timestamp = "x-grafana-alerting-timestamp";
const signature = "x-grafana-alerting-signature";
const labels = {
  namespace: "demo-app",
  alertname: "High CPU usage",
  severity: "critical",
  pod: "private-needle",
};
const firing = {
  status: "firing",
  fingerprint: "c6eadffa33fcdf37",
  startsAt: "2026-12-25T08:50:01.123456789+08:00",
  endsAt: "0001-01-01T00:00:00Z",
  labels,
  annotations: { summary: "private-needle" },
  generatorURL: "https://example.invalid/private-needle",
};
const resolved = {
  ...firing,
  status: "resolved",
  fingerprint: "fp_2-a",
  endsAt: "2026-12-25T00:59:00Z",
  labels: { ...labels, severity: "private-needle" },
};

const encode = (value) => Buffer.from(JSON.stringify(value));
const body = encode({ alerts: [firing] });

function request(
  bytes = body,
  {
    time = String(now / 1000),
    key = secret,
    headers = {},
    chunks = [bytes],
  } = {},
) {
  const stream = Readable.from(chunks);
  stream.headers = {
    "content-type": "application/json",
    [timestamp]: time,
    [signature]: createHmac("sha256", key)
      .update(Buffer.concat([Buffer.from(time + ":"), bytes]))
      .digest("hex"),
    ...headers,
  };
  stream.rawHeaders = Object.entries(stream.headers).flat();
  return stream;
}

async function rejects(req, status, config = options) {
  await assert.rejects(readGrafanaWebhook(req, config), (error) => {
    assert.ok(error instanceof HealingError);
    assert.equal(error.status, status);
    assert.doesNotMatch(
      error.stack + JSON.stringify(error),
      /private-needle|0123456789abcdef/,
    );
    return true;
  });
}

test("authenticates the exact chunked Grafana bytes and projects only safe fields", async () => {
  const groupKey = '{}:{grafana_folder="监控",alertname="High CPU usage"}';
  const payload = {
    receiver: "private-needle",
    status: "firing",
    alerts: [firing, resolved],
    groupKey,
    groupLabels: labels,
    commonLabels: labels,
    version: "1",
    truncatedAlerts: 0,
    message: "private-needle",
  };
  const bytes = Buffer.from(JSON.stringify(payload, null, 2) + "\n");
  const cut = bytes.indexOf("监") + 1;
  const req = request(bytes, {
    headers: { "content-type": 'Application/JSON; charset="UTF-8"' },
    chunks: [bytes.subarray(0, cut), bytes.subarray(cut)],
  });
  const common = {
    startsAt: "2026-12-25T00:50:01.123456789Z",
    namespace: "demo-app",
    alertName: "High CPU usage",
  };
  assert.deepEqual(await readGrafanaWebhook(req, options), {
    groupKeyHash: createHash("sha256").update(groupKey).digest("hex"),
    alerts: [
      {
        ...common,
        fingerprint: firing.fingerprint,
        status: "firing",
        endsAt: null,
        severity: "critical",
      },
      {
        ...common,
        fingerprint: resolved.fingerprint,
        status: "resolved",
        endsAt: "2026-12-25T00:59:00.000Z",
        severity: "unknown",
      },
    ],
  });
  await rejects(request(bytes, { chunks: [encode(payload)] }), 401);
});

test("keeps known severity values, drops unknown labels and accepts a missing firing end", async () => {
  const alerts = ["info", "warning", undefined].map((severity, i) => ({
    ...firing,
    fingerprint: "rule-" + i,
    endsAt: undefined,
    labels: { ...labels, alertname: "服务错误率", severity },
  }));
  const result = await readGrafanaWebhook(request(encode({ alerts })), options);
  assert.deepEqual(
    result.alerts.map((item) => item.severity),
    ["info", "warning", "unknown"],
  );
  assert.ok(
    result.alerts.every(
      (item) => item.endsAt === null && item.alertName === "服务错误率",
    ),
  );
});

test("disables absent or short secrets and counts UTF-8 key bytes", async () => {
  for (const key of ["", " ".repeat(32), secret.slice(1)]) {
    await rejects(request(body, { key }), 404, { ...options, secret: key });
  }
  await rejects(request(), 404, {});
  const key = "密钥".repeat(5) + "ab";
  const result = await readGrafanaWebhook(request(body, { key }), {
    ...options,
    secret: key,
  });
  assert.equal(
    result.groupKeyHash,
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  );
});

test("requires exact signed Unix seconds within the inclusive five minute window", async () => {
  for (const delta of [-300, 300]) {
    await readGrafanaWebhook(
      request(body, { time: String(now / 1000 + delta) }),
      options,
    );
  }
  for (const time of [
    "",
    String(now),
    String(now / 1000 - 301),
    String(now / 1000 + 301),
    "0" + now / 1000,
    now / 1000 + ".0",
  ]) {
    await rejects(request(body, { time }), 401);
  }
  await rejects(
    request(body, { headers: { [timestamp]: String(now / 1000 + 1) } }),
    401,
  );
});

test("rejects missing, malformed and duplicate headers even if the first value is valid", async () => {
  for (const name of [timestamp, signature]) {
    const missing = request();
    delete missing.headers[name];
    missing.rawHeaders = Object.entries(missing.headers).flat();
    await rejects(missing, 401);
    const duplicate = request();
    duplicate.rawHeaders.push(name.toUpperCase(), duplicate.headers[name]);
    await rejects(duplicate, 401);
  }
  for (const value of [
    "",
    "f".repeat(63),
    request().headers[signature] + "xx",
    "z".repeat(64),
  ]) {
    await rejects(request(body, { headers: { [signature]: value } }), 401);
  }
  const duplicateType = request();
  duplicateType.rawHeaders.push("Content-Type", "application/json");
  await rejects(duplicateType, 400);
});

test("checks the MAC before decoding and never echoes JSON or stream errors", async () => {
  const broken = Buffer.from('{"private-needle":');
  await rejects(request(broken, { key: secret + "x" }), 401);
  await rejects(request(broken), 400);
  const invalidUtf8 = Buffer.from(body);
  invalidUtf8[body.indexOf("private-needle")] = 0xff;
  await rejects(request(invalidUtf8), 400);
  await rejects(
    request(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body])),
    400,
  );
  await rejects(
    request(body, { headers: { "content-encoding": "gzip" } }),
    400,
  );
  for (const type of [
    "text/plain",
    "application/json; charset=latin1",
    "application/jsonp",
  ]) {
    await rejects(request(body, { headers: { "content-type": type } }), 400);
  }
  async function* interrupted() {
    yield body;
    throw new Error("private-needle");
  }
  await rejects(request(body, { chunks: interrupted() }), 400);
});

test("bounds both declared and streamed bytes and accepts 1–50 alerts", async () => {
  const max = 128 * 1024;
  const padded = Buffer.concat([body, Buffer.alloc(max - body.length, 32)]);
  await readGrafanaWebhook(request(padded), options);
  const extra = Buffer.from(" ");
  await rejects(
    request(Buffer.concat([padded, extra]), { chunks: [padded, extra] }),
    400,
  );
  await rejects(
    request(body, { headers: { "content-length": String(max + 1) } }),
    400,
  );
  await rejects(request(body, { headers: { "content-length": "1" } }), 400);
  const alerts = Array.from({ length: 50 }, (_, i) => ({
    ...firing,
    fingerprint: "id-" + i,
  }));
  assert.equal(
    (await readGrafanaWebhook(request(encode({ alerts })), options)).alerts
      .length,
    50,
  );
  for (const value of [
    null,
    [],
    {},
    { alerts: [] },
    { alerts: [...alerts, firing] },
    { alerts, groupKey: null },
  ]) {
    await rejects(request(encode(value)), 400);
  }
});

test("one invalid alert rejects the batch without borrowing common labels", async () => {
  for (const bad of [
    null,
    [],
    { ...firing, status: "pending" },
    ...[42, "", "../path", "a".repeat(1000)].map((fingerprint) => ({
      ...firing,
      fingerprint,
    })),
    ...[
      null,
      {},
      { alertname: "Busy" },
      { namespace: "demo" },
      { ...labels, namespace: "*" },
      { ...labels, namespace: "a".repeat(64) },
      { ...labels, alertname: "private-needle\nnext" },
      { ...labels, alertname: "<html>" },
      { ...labels, alertname: "a".repeat(1000) },
    ].map((labels) => ({ ...firing, labels })),
    ...[
      null,
      0,
      "2026-01-01",
      "2026-02-29T01:00:00Z",
      "2026-12-25T24:00:00Z",
      "2026-12-25T01:00:00",
      "9999-12-31T23:59:59-01:00",
    ].map((startsAt) => ({ ...firing, startsAt })),
    ...[undefined, null, firing.endsAt, "bad", "2026-12-25T00:50:00Z"].map(
      (endsAt) => ({ ...resolved, endsAt }),
    ),
  ]) {
    await rejects(
      request(encode({ commonLabels: labels, alerts: [firing, bad] })),
      400,
    );
  }
});
