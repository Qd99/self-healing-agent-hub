import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { HealingError } from "./console-store.mjs";

const fail = (status, code, message) => {
  throw new HealingError(status, code, message);
};

const TIERS = Object.freeze([
  { id: "T0", label: "只读", autoApprove: false },
  { id: "T1", label: "改派/重试", autoApprove: false },
  { id: "T2", label: "标签/文档", autoApprove: false },
  { id: "T3", label: "受保护路径", autoApprove: false },
  { id: "T4", label: "合并/部署", autoApprove: false },
]);

const defaultState = () => ({
  revisions: { trust: 0, budget: 0, alerts: 0 },
  trustLadder: {
    enabled: false,
    note: "未启用自动放行策略",
    tiers: TIERS.map((tier) => ({ ...tier })),
  },
  budgetPolicy: {
    dailyLimitUsd: null,
    warnRatio: 0.8,
    tripped: false,
    trippedAt: null,
  },
  alerts: {
    overlays: {},
    silences: [],
    rules: [],
    routes: [],
  },
});

const clone = (value) => structuredClone(value);

function object(value) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    fail(400, "INVALID_REQUEST", "请求体必须是对象。");
}

function revisionOf(value, fallback) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 0)
    fail(400, "INVALID_REQUEST", "配置版本号无效。");
  return value;
}

function checkRevision(expected, actual) {
  if (expected !== actual)
    fail(409, "CONFIG_REVISION_CONFLICT", "配置已被其他会话更新，请刷新后重试。");
}

function text(value, max = 200) {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    fail(400, "INVALID_REQUEST", "文本字段无效。");
  return value.trim();
}

/** Persistent Phase 3 ops: trust ladder, budget breaker, alert overlays. */
export function createPhase3Ops({ dataDir, clock = Date.now } = {}) {
  const file = join(dataDir, "phase3-ops.json");
  let cache = null;
  let writing = Promise.resolve();

  async function load() {
    if (cache) return cache;
    try {
      const raw = JSON.parse(await readFile(file, "utf8"));
      cache = { ...defaultState(), ...raw, revisions: { ...defaultState().revisions, ...raw.revisions } };
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      cache = defaultState();
    }
    return cache;
  }

  async function save(next) {
    cache = next;
    const pending = writing.then(async () => {
      await mkdir(dirname(file), { recursive: true });
      const tmp = `${file}.${randomUUID()}.tmp`;
      await writeFile(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
      await rename(tmp, file);
    });
    writing = pending.catch(() => {});
    await pending;
    return next;
  }

  async function transact(mutator) {
    const current = clone(await load());
    const result = await mutator(current);
    await save(current);
    return result;
  }

  const iso = () => new Date(clock()).toISOString();

  return {
    async readTrustLadder() {
      const state = await load();
      return {
        ...clone(state.trustLadder),
        configRevision: state.revisions.trust,
        configured: state.trustLadder.enabled === true,
      };
    },
    async saveTrustLadder(body) {
      object(body);
      return transact((state) => {
        checkRevision(revisionOf(body.expectedConfigRevision, -1), state.revisions.trust);
        const enabled = body.enabled === true;
        const tiers = Array.isArray(body.tiers) ? body.tiers : state.trustLadder.tiers;
        if (tiers.length !== 5) fail(400, "INVALID_REQUEST", "信任阶梯必须包含 T0–T4。");
        state.trustLadder = {
          enabled,
          note: enabled ? "已保存信任阶梯；未勾选的级别仍需人工审批。" : "未启用自动放行策略",
          tiers: TIERS.map((tier, index) => ({
            id: tier.id,
            label: typeof tiers[index]?.label === "string" ? tiers[index].label.slice(0, 40) : tier.label,
            autoApprove: enabled && tiers[index]?.autoApprove === true && tier.id !== "T3" && tier.id !== "T4",
          })),
        };
        state.revisions.trust += 1;
        return {
          message: "信任阶梯已保存。",
          trustLadder: { ...clone(state.trustLadder), configRevision: state.revisions.trust },
        };
      });
    },
    async readBudgetPolicy(usage = null) {
      const state = await load();
      const spent = Number(usage?.costTotal);
      const limit = state.budgetPolicy.dailyLimitUsd;
      const hasUsage = Number.isFinite(spent);
      const tripped =
        state.budgetPolicy.tripped === true ||
        (hasUsage && Number.isFinite(limit) && limit >= 0 && spent >= limit);
      return {
        ...clone(state.budgetPolicy),
        tripped,
        spentUsd: hasUsage ? spent : null,
        usageAvailable: hasUsage,
        configRevision: state.revisions.budget,
        note: hasUsage
          ? tripped
            ? "日预算已熔断，停止新的派活。"
            : "日预算策略已接入真实用量。"
          : "未接入真实用量指标，熔断器保持观察，不复制演示状态。",
      };
    },
    async saveBudgetPolicy(body) {
      object(body);
      return transact((state) => {
        checkRevision(revisionOf(body.expectedConfigRevision, -1), state.revisions.budget);
        const limit = body.dailyLimitUsd;
        if (limit !== null && limit !== undefined && (!Number.isFinite(Number(limit)) || Number(limit) < 0))
          fail(400, "INVALID_REQUEST", "日预算上限无效。");
        state.budgetPolicy.dailyLimitUsd = limit === null || limit === undefined ? null : Number(limit);
        if (body.warnRatio !== undefined) {
          const ratio = Number(body.warnRatio);
          if (!Number.isFinite(ratio) || ratio <= 0 || ratio > 1)
            fail(400, "INVALID_REQUEST", "预警比例无效。");
          state.budgetPolicy.warnRatio = ratio;
        }
        state.revisions.budget += 1;
        return {
          message: "日预算熔断策略已保存。",
          budgetPolicy: { ...clone(state.budgetPolicy), configRevision: state.revisions.budget },
        };
      });
    },
    async listBreakers(usage = null) {
      const policy = await this.readBudgetPolicy(usage);
      return {
        configured: policy.usageAvailable === true && policy.dailyLimitUsd != null,
        items: [
          {
            id: "daily-budget",
            name: "日预算熔断",
            state: policy.tripped ? "tripped" : policy.usageAvailable ? "closed" : "unconfigured",
            note: policy.note,
            spentUsd: policy.spentUsd,
            dailyLimitUsd: policy.dailyLimitUsd,
          },
        ],
        configRevision: policy.configRevision,
      };
    },
    async resetBreaker(id) {
      if (id !== "daily-budget") fail(404, "BREAKER_NOT_FOUND", "找不到指定熔断器。");
      return transact((state) => {
        state.budgetPolicy.tripped = false;
        state.budgetPolicy.trippedAt = null;
        state.revisions.budget += 1;
        return { message: "日预算熔断已复位。", id, configRevision: state.revisions.budget };
      });
    },
    simulate(rules, body) {
      object(body);
      const taskType = typeof body.taskType === "string" ? body.taskType : "";
      const path = typeof body.path === "string" ? body.path : "";
      const enabled = (Array.isArray(rules) ? rules : []).filter((rule) => rule?.enabled === true);
      const matched = enabled.find((rule) => {
        if (rule.match?.taskType && rule.match.taskType !== taskType) return false;
        if (path && Array.isArray(rule.match?.paths) && !rule.match.paths.includes(path)) return false;
        return Boolean(taskType) && (!rule.match?.taskType || rule.match.taskType === taskType);
      });
      if (!matched)
        return {
          matched: false,
          message: "未命中任何规则（fallback 默认策略）",
          rule: null,
          dryRun: true,
        };
      return {
        matched: true,
        message: `命中规则 ${matched.name || matched.id}`,
        rule: { id: matched.id, name: matched.name, processor: matched.processor ?? null },
        dryRun: true,
      };
    },
    async listAlertState() {
      const state = await load();
      return {
        overlays: clone(state.alerts.overlays),
        silences: clone(state.alerts.silences),
        rules: clone(state.alerts.rules),
        routes: clone(state.alerts.routes),
        configRevision: state.revisions.alerts,
      };
    },
    async mutateAlert(id, action, actor) {
      const allowed = new Set(["ack", "resolve", "escalate"]);
      if (!allowed.has(action)) fail(400, "INVALID_REQUEST", "不支持的告警操作。");
      const key = text(id, 180);
      return transact((state) => {
        const current = state.alerts.overlays[key] ?? { id: key, status: "firing" };
        if (action === "ack") current.status = "acked";
        if (action === "resolve") current.status = "resolved";
        if (action === "escalate") {
          current.status = "escalated";
          current.escalatedAt = iso();
        }
        current.actor = actor ?? null;
        current.updatedAt = iso();
        state.alerts.overlays[key] = current;
        state.revisions.alerts += 1;
        return { message: "告警状态已更新。", instance: clone(current) };
      });
    },
    async createSilence(body, actor) {
      object(body);
      return transact((state) => {
        const silence = {
          id: randomUUID(),
          match: text(body.match || body.alertId || "all", 180),
          reason: typeof body.reason === "string" ? body.reason.slice(0, 200) : "",
          actor: actor ?? null,
          createdAt: iso(),
        };
        state.alerts.silences.push(silence);
        if (body.alertId) {
          const key = text(String(body.alertId), 180);
          state.alerts.overlays[key] = {
            ...(state.alerts.overlays[key] ?? { id: key }),
            status: "silenced",
            updatedAt: iso(),
            actor: actor ?? null,
          };
        }
        state.revisions.alerts += 1;
        return { message: "告警已静默。", silence };
      });
    },
    async deleteSilence(id) {
      const key = text(id, 80);
      return transact((state) => {
        const before = state.alerts.silences.length;
        state.alerts.silences = state.alerts.silences.filter((row) => row.id !== key);
        if (state.alerts.silences.length === before)
          fail(404, "SILENCE_NOT_FOUND", "找不到指定静默规则。");
        state.revisions.alerts += 1;
        return { message: "静默已取消。" };
      });
    },
    async saveAlertRules(body) {
      object(body);
      return transact((state) => {
        checkRevision(revisionOf(body.expectedConfigRevision, state.revisions.alerts), state.revisions.alerts);
        state.alerts.rules = Array.isArray(body.rules) ? body.rules.slice(0, 100) : [];
        state.revisions.alerts += 1;
        return { message: "告警规则已保存。", rules: clone(state.alerts.rules), configRevision: state.revisions.alerts };
      });
    },
    async saveAlertRoutes(body) {
      object(body);
      return transact((state) => {
        checkRevision(revisionOf(body.expectedConfigRevision, state.revisions.alerts), state.revisions.alerts);
        state.alerts.routes = Array.isArray(body.routes) ? body.routes.slice(0, 50) : [];
        state.revisions.alerts += 1;
        return { message: "通知路由已保存。", routes: clone(state.alerts.routes), configRevision: state.revisions.alerts };
      });
    },
    async close() {
      await writing;
    },
  };
}

export function aggregateAiMetrics(agents = [], usageById = {}) {
  const rows = [];
  let costTotal = 0;
  let runCount = 0;
  let tokenTotal = 0;
  for (const agent of agents) {
    const usage = usageById[agent.id] ?? {};
    const cost = Number(usage.costTotal) || 0;
    const runs = Number(usage.runCount) || 0;
    const tokens = Number(usage.tokenTotal) || 0;
    costTotal += cost;
    runCount += runs;
    tokenTotal += tokens;
    rows.push({
      agentId: agent.id,
      name: agent.name,
      model: usage.model ?? agent.model ?? null,
      costTotal: cost,
      runCount: runs,
      tokenTotal: tokens,
    });
  }
  return {
    window: "24h",
    costTotal,
    runCount,
    tokenTotal,
    agents: rows,
    empty: runCount === 0 && costTotal === 0,
    note: runCount === 0 ? "暂无模型调用遥测" : "按已配对 Agent 的真实用量聚合。",
  };
}
