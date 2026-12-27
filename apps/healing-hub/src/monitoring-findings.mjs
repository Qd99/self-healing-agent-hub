import { randomUUID } from "node:crypto";
import {
  checkConfigRevision,
  conflict,
  fail,
  invalid,
  object,
  UUID,
} from "./console-domain.mjs";
import { projectOf } from "./workbench-records.mjs";
import { defaultStoreBytes } from "./console-store.mjs";
import {
  compareAlertTimes,
  readGrafanaWebhook,
  normalizeAlert,
} from "./grafana-webhook.mjs";
import {
  exportMonitoringConfig,
  normalizeMonitoringConfig,
} from "../../console/public/monitoring-model.js";

const pageSize = 15;
const maxFindings = 1000;
const digest = /^[a-f0-9]{64}$/;
const instant = (value) =>
  typeof value === "string" &&
  Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value;
const capacity = () =>
  fail(503, "FINDINGS_FULL", "告警台账容量不足，请联系管理员归档。");
const denied = () =>
  fail(403, "MONITORING_SCOPE_DENIED", "当前项目或命名空间未授权。");
const seriesKey = (row) =>
  JSON.stringify([row.projectScope, row.namespace, row.fingerprint]);

export function monitoringFor(config, state) {
  return state.monitoring === null
    ? structuredClone(config.monitoring)
    : normalizeMonitoringConfig(state.monitoring);
}

function allowed(config, state, namespace) {
  const monitoring = monitoringFor(config, state);
  if (
    monitoring.status !== "ready" ||
    !monitoring.namespaces.includes(namespace)
  )
    denied();
}

function event(row, kind, at, groupKeyHash) {
  const previous = row.events.at(-1);
  if (
    previous?.kind === kind &&
    previous.groupKeyHash === groupKeyHash &&
    previous.at === at
  ) {
    previous.count++;
  } else {
    row.events.push({ kind, at, count: 1, groupKeyHash });
  }
}

// Keep a closed episode as the tombstone for late firing notifications.
// Only a new start after its end can open another episode of this fingerprint.
function ingest(rows, scope, alert, groupKeyHash, at) {
  const incoming = { ...alert, projectScope: scope };
  const key = seriesKey(incoming);
  const series = rows.filter((item) => seriesKey(item) === key);
  let row = series.find((item) => item.startsAt === alert.startsAt);
  let kind = alert.status;
  if (!row) {
    // A previously unseen closed interval may arrive after a newer incident.
    // Insert it only into a disjoint gap, never relabel the newer incident.
    const newer = series.findLast(
      (item) => compareAlertTimes(item.startsAt, alert.startsAt) > 0,
    );
    const older = series.find(
      (item) => compareAlertTimes(item.startsAt, alert.startsAt) < 0,
    );
    if (older && !older.endsAt)
      conflict("同指纹的上次告警尚未恢复，无法确认新的触发时间。");
    if (
      (older && compareAlertTimes(alert.startsAt, older.endsAt) <= 0) ||
      (newer &&
        (!alert.endsAt || compareAlertTimes(alert.endsAt, newer.startsAt) >= 0))
    ) {
      conflict("告警区间重叠或缺少恢复时间，请核对后重送。");
    }
    if (rows.length >= maxFindings) capacity();
    row = {
      ...incoming,
      id: randomUUID(),
      firstSeenAt: at,
      deliveries: 0,
      events: [],
      link: null,
    };
    rows.splice(newer ? rows.indexOf(newer) + 1 : 0, 0, row);
  } else if (row.status === alert.status) {
    kind = "repeat";
  } else if (row.status === "resolved") {
    kind = "late";
  } else {
    row.status = "resolved";
    row.endsAt = alert.endsAt;
  }
  row.lastSeenAt = at;
  if (kind !== "late") row.groupKeyHash = groupKeyHash;
  row.deliveries++;
  event(row, kind, at, groupKeyHash);
}

export function validateMonitoringFindings({
  grafanaFindings: rows,
  tasks,
  activity,
}) {
  if (rows === undefined) return;
  if (!Array.isArray(rows) || rows.length > maxFindings) invalid();
  const ids = new Set();
  const nextStart = new Map();
  const byTask = new Map(tasks.map((t) => [t.task.id, t]));
  for (const row of rows) {
    object(row);
    if (
      !UUID.test(row.id) ||
      ids.has(row.id) ||
      typeof row.projectScope !== "string" ||
      !Array.isArray(row.events) ||
      !row.events.length ||
      !instant(row.firstSeenAt) ||
      !instant(row.lastSeenAt) ||
      !digest.test(row.groupKeyHash)
    )
      invalid();
    ids.add(row.id);
    const normalized = normalizeAlert({
      ...row,
      labels: {
        namespace: row.namespace,
        alertname: row.alertName,
        severity: row.severity,
      },
    });
    if (
      normalized.startsAt !== row.startsAt ||
      normalized.endsAt !== row.endsAt ||
      normalized.severity !== row.severity
    )
      invalid();
    const key = seriesKey(row);
    if (
      nextStart.has(key) &&
      (!row.endsAt || compareAlertTimes(row.endsAt, nextStart.get(key)) >= 0)
    )
      invalid();
    nextStart.set(key, row.startsAt);
    let deliveries = 0,
      closed = false,
      linked = false;
    let lastDelivery, currentGroup;
    for (const e of row.events) {
      if (
        !instant(e.at) ||
        !digest.test(e.groupKeyHash) ||
        !Number.isSafeInteger(e.count) ||
        e.count < 1
      )
        invalid();
      if (e.kind === "linked") {
        if (linked || closed || e.count !== 1 || !deliveries) invalid();
        linked = true;
        continue;
      }
      if (e.kind === "resolved") {
        if (closed || e.count !== 1) invalid();
        closed = true;
      } else if (e.kind === "firing") {
        if (deliveries || e.count !== 1) invalid();
      } else if (!deliveries || !["repeat", "late"].includes(e.kind)) invalid();
      deliveries += e.count;
      lastDelivery = e;
      if (e.kind !== "late") currentGroup = e.groupKeyHash;
    }
    if (
      !Number.isSafeInteger(deliveries) ||
      row.events[0].at !== row.firstSeenAt ||
      lastDelivery?.at !== row.lastSeenAt ||
      currentGroup !== row.groupKeyHash ||
      deliveries !== row.deliveries ||
      closed !== (row.status === "resolved") ||
      linked !== (row.link !== null)
    )
      invalid();
    if (linked) {
      const task = byTask.get(row.link.taskId);
      const source = task?.task.payload.context.source;
      if (
        task?.projectScope !== row.projectScope ||
        source?.kind !== "jenkins" ||
        source.buildNumber !== row.link.buildNumber ||
        source.eventId !== row.link.eventId ||
        !digest.test(row.link.sourceFingerprint)
      )
        invalid();
    }
  }
  for (const item of activity) {
    if (
      item.action === "monitoring-repair" &&
      (!item.projectScope ||
        item.projectScope !== byTask.get(item.taskId)?.projectScope)
    )
      invalid();
  }
}

function projectRow(row, tasks) {
  const { link } = row;
  const task = link && tasks.find((t) => t.task.id === link.taskId);
  return {
    id: row.id,
    namespace: row.namespace,
    fingerprint: row.fingerprint,
    alertName: row.alertName,
    severity: row.severity,
    status: row.status,
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    firstSeenAt: row.firstSeenAt,
    lastSeenAt: row.lastSeenAt,
    groupKeyHash: row.groupKeyHash,
    deliveries: row.deliveries,
    events: row.events.map(({ kind, at, count, groupKeyHash }) => ({
      kind,
      at,
      count,
      groupKeyHash,
    })),
    taskId: link?.taskId ?? null,
    buildNumber: link?.buildNumber ?? null,
    taskStatus: task?.status.status ?? null,
  };
}

function currentFinding(state, config, id, body) {
  const row = state.grafanaFindings?.find(
    (item) => item.id === id && item.projectScope === projectOf(config.project),
  );
  if (!row) fail(404, "FINDING_NOT_FOUND", "找不到该告警记录。");
  allowed(config, state, row.namespace);
  if (row.link) {
    if (
      row.link.buildNumber !== body.buildNumber ||
      row.link.sourceFingerprint !== body.sourceFingerprint
    )
      conflict("该告警已关联其他构建。");
  } else if (row.status !== "firing") conflict("告警已恢复，无法转修复。");
  return row;
}

const replay = (row) => ({
  taskId: row.link.taskId,
  outcome: "duplicate",
  message: "该告警已有修复任务。",
});

export function createMonitoringService({
  store,
  loadConfig,
  integrations,
  mutate,
  registerBuild,
  audit,
  env,
  now,
  secret,
  maxBytes = defaultStoreBytes,
}) {
  const namespaces = new Set(
    (env.HUB_GRAFANA_WEBHOOK_NAMESPACES || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const enabled = (project, ns) =>
    Buffer.byteLength(secret) >= 32 &&
    namespaces.has(ns) &&
    project.id === env.HUB_GRAFANA_WEBHOOK_PROJECT_ID &&
    project.repo === env.HUB_GRAFANA_WEBHOOK_REPO;

  async function receive(request) {
    const { alerts, groupKeyHash } = await readGrafanaWebhook(request, {
      secret,
      clock: now,
    });
    const config = await loadConfig();
    await store.transact((state) => {
      const at = now().toISOString();
      for (const item of alerts) {
        if (!enabled(config.project, item.namespace)) denied();
        allowed(config, state, item.namespace);
      }
      const rows = (state.grafanaFindings ??= []);
      for (const alert of alerts.sort(
        (a, b) =>
          compareAlertTimes(a.startsAt, b.startsAt) ||
          a.status.localeCompare(b.status),
      ))
        ingest(rows, projectOf(config.project), alert, groupKeyHash, at);
      // Reject before persist: alert overload must not put the task store in read-only mode.
      if (
        Buffer.byteLength(JSON.stringify(rows)) > 2 * 1024 * 1024 ||
        Buffer.byteLength(JSON.stringify(state)) > maxBytes * 0.9
      )
        capacity();
      return { changed: true };
    });
    return { accepted: alerts.length };
  }

  async function list(params) {
    const namespace = params.get("namespace");
    const page = params.get("page") ?? "1";
    if (
      !namespace ||
      params.getAll("namespace").length !== 1 ||
      params.getAll("page").length > 1 ||
      !/^[1-9]\d{0,5}$/.test(page) ||
      [...params.keys()].some((k) => !["namespace", "page"].includes(k))
    )
      invalid();
    const config = await loadConfig();
    const state = await store.read();
    allowed(config, state, namespace);
    const scope = projectOf(config.project);
    const rows = (state.grafanaFindings ?? []).filter(
      (row) => row.projectScope === scope && row.namespace === namespace,
    );
    const start = (Number(page) - 1) * pageSize;
    return {
      projectId: config.project.id,
      namespace,
      enabled: enabled(config.project, namespace),
      page: Number(page),
      pageSize,
      total: rows.length,
      items: rows
        .slice(start, start + pageSize)
        .map((row) => projectRow(row, state.tasks)),
    };
  }

  // Only a manager supplies a build number. No webhook field is trusted as a
  // repository, a command, a build URL or evidence of a reproducible failure.
  async function repair(id, body, actor) {
    object(body);
    if (
      Object.keys(body).some(
        (k) => !["sourceId", "sourceFingerprint", "buildNumber"].includes(k),
      ) ||
      typeof body.sourceFingerprint !== "string" ||
      !digest.test(body.sourceFingerprint)
    )
      invalid();
    const config = await loadConfig();
    const { jenkins } = await integrations();
    const binding = jenkins.workspaceConnection(config.project);
    if (!binding.scope || body.sourceFingerprint !== jenkins.sourceFingerprint)
      conflict("Jenkins 来源已变化，请刷新后重试。");
    jenkins.validateImport(body);
    const initial = currentFinding(await store.read(), config, id, body);
    if (initial.link) return replay(initial);
    const read = await jenkins.readBuild(body);
    return mutate(
      actor,
      (state, current, identity, time) => {
        const row = currentFinding(state, current, id, body);
        const client = current.integrations.jenkins;
        if (
          binding.scope !== client.workspaceConnection(current.project).scope ||
          jenkins.scmScope !== client.scmScope
        )
          conflict("Jenkins 来源已变化，请刷新后重试。");
        if (row.link) return { changed: false, value: replay(row) };
        const result = registerBuild(
          state,
          current,
          identity,
          time,
          body.buildNumber,
          read,
        );
        const { taskId, outcome, message } = result.value;
        if (!taskId)
          return {
            changed: result.changed,
            value: { taskId: null, outcome, message },
          };
        const task = state.tasks.find((t) => t.task.id === taskId);
        if (task.projectScope !== row.projectScope)
          conflict("构建所属项目已变化。");
        row.link = {
          taskId,
          buildNumber: body.buildNumber,
          sourceFingerprint: body.sourceFingerprint,
          eventId: read.source.eventId,
        };
        const at = time.toISOString();
        event(row, "linked", at, row.groupKeyHash);
        audit(
          state,
          "monitoring-repair",
          "告警 " + row.id + " 已关联 Jenkins 修复任务。",
          identity,
          at,
          taskId,
        );
        state.activity[0].projectScope = row.projectScope;
        return { changed: true, value: { taskId, outcome, message } };
      },
      false,
    );
  }

  return {
    monitoringFindings: { receive, list, repair },
    saveMonitoring(body, actor) {
      return mutate(actor, (state, config, identity, time) => {
        object(body);
        checkConfigRevision(body, state, "monitoring");
        const exported = exportMonitoringConfig(body.monitoring);
        if (!exported)
          fail(422, "MONITORING_INVALID", "监控配置不完整或格式无效。");
        state.monitoring = exported.monitoring;
        state.configRevisions.monitoring += 1;
        audit(
          state,
          "update-monitoring",
          "监控配置已保存，远端连接尚未验证。",
          identity,
          time.toISOString(),
        );
        return {
          changed: true,
          value: { message: "监控配置已保存。" },
        };
      });
    },
  };
}
