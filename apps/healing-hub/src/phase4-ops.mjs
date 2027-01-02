import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { HealingError } from "./console-store.mjs";

const fail = (status, code, message) => {
  throw new HealingError(status, code, message);
};

const ENVS = Object.freeze(["dev", "sit", "prod"]);
const ACTIONS = Object.freeze(["release", "freeze", "rollback", "unfreeze"]);

const clone = (value) => structuredClone(value);

function object(value) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    fail(400, "INVALID_REQUEST", "请求体必须是对象。");
}

function text(value, max = 200) {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    fail(400, "INVALID_REQUEST", "文本字段无效。");
  return value.trim();
}

function optionalText(value, max = 2000) {
  if (value == null || value === "") return "";
  if (typeof value !== "string" || value.length > max)
    fail(400, "INVALID_REQUEST", "文本字段无效。");
  return value;
}

function envName(value) {
  if (!ENVS.includes(value)) fail(400, "INVALID_REQUEST", "目标环境必须是 dev、sit 或 prod。");
  return value;
}

function requestIdOf(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9._:-]{8,80}$/.test(value))
    fail(400, "INVALID_REQUEST", "写操作必须携带有效 requestId。");
  return value;
}

const emptyEnv = (id) => ({
  id,
  version: null,
  frozen: false,
  freezeReason: "",
  health: "unknown",
  sync: "unknown",
  lastAction: null,
  lastAt: null,
});

const defaultState = () => ({
  evals: { datasets: [], runs: [] },
  deploy: {
    backend: "hub-ledger",
    configured: true,
    environments: Object.fromEntries(ENVS.map((id) => [id, emptyEnv(id)])),
    releases: [],
    audit: [],
    receipts: {},
  },
  knowledge: { docs: [] },
  topology: { source: null, nodes: [], edges: [] },
});

/** Persistent Phase 4 ops: evals, deploy ledger, knowledge docs, topology. */
export function createPhase4Ops({ dataDir, clock = Date.now } = {}) {
  const file = join(dataDir, "phase4-ops.json");
  let cache = null;
  let writing = Promise.resolve();

  async function load() {
    if (cache) return cache;
    try {
      const raw = JSON.parse(await readFile(file, "utf8"));
      const base = defaultState();
      cache = {
        evals: { ...base.evals, ...raw.evals, datasets: raw.evals?.datasets ?? [], runs: raw.evals?.runs ?? [] },
        deploy: {
          ...base.deploy,
          ...raw.deploy,
          environments: { ...base.deploy.environments, ...raw.deploy?.environments },
          releases: raw.deploy?.releases ?? [],
          audit: raw.deploy?.audit ?? [],
          receipts: raw.deploy?.receipts ?? {},
        },
        knowledge: { docs: raw.knowledge?.docs ?? [] },
        topology: {
          source: raw.topology?.source ?? null,
          nodes: raw.topology?.nodes ?? [],
          edges: raw.topology?.edges ?? [],
        },
      };
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      cache = defaultState();
    }
    return cache;
  }

  async function save(next) {
    cache = next;
    writing = writing.then(async () => {
      await mkdir(dirname(file), { recursive: true });
      const tmp = `${file}.${randomUUID()}.tmp`;
      await writeFile(tmp, JSON.stringify(next), { mode: 0o600 });
      await rename(tmp, file);
    });
    await writing;
    return cache;
  }

  const stamp = () => new Date(clock()).toISOString();

  return {
    async close() {
      await writing;
    },
    async readEvals() {
      const state = await load();
      const runs = state.evals.runs;
      return {
        datasets: clone(state.evals.datasets),
        runs: clone(runs),
        empty: runs.length === 0,
        note: runs.length === 0 ? "尚未执行评测批次" : "仅展示已记录的真实评测批次。",
      };
    },
    async createEvalRun(body, actor) {
      object(body);
      const requestId = requestIdOf(body.requestId);
      const state = await load();
      const existing = state.evals.runs.find((run) => run.requestId === requestId);
      if (existing) return clone(existing);
      const run = {
        id: randomUUID(),
        requestId,
        datasetId: optionalText(body.datasetId, 80) || "behavior-regression",
        status: "recorded",
        passRate: null,
        note: "已记录评测请求，尚无评分结果。",
        actor,
        at: stamp(),
      };
      state.evals.runs.unshift(run);
      await save(state);
      return clone(run);
    },
    async readDeploy(argo) {
      const state = await load();
      const environments = ENVS.map((id) => {
        const row = { ...emptyEnv(id), ...state.deploy.environments[id] };
        const observed = argo?.environments?.find?.((item) => item.environment === id || item.id === id);
        if (observed) {
          row.health = observed.health ?? row.health;
          row.sync = observed.sync ?? row.sync;
          row.argo = observed;
        }
        return row;
      });
      return {
        configured: state.deploy.configured !== false,
        backend: state.deploy.backend,
        environments,
        releases: clone(state.deploy.releases.slice(0, 50)),
        audit: clone(state.deploy.audit.slice(0, 50)),
        argo: argo ?? { configured: false, note: "Argo CD 只读观测未接入或尚未返回环境。" },
      };
    },
    async mutateDeploy(action, body, actor) {
      if (!ACTIONS.includes(action) && action !== "release")
        fail(400, "INVALID_REQUEST", "不支持的发布动作。");
      object(body);
      const requestId = requestIdOf(body.requestId);
      const environment = envName(body.environment);
      const state = await load();
      if (state.deploy.configured === false)
        fail(422, "DEPLOY_UNCONFIGURED", "发布后端未配置，写操作已禁用。");
      if (state.deploy.receipts[requestId]) return clone(state.deploy.receipts[requestId]);
      const env = { ...emptyEnv(environment), ...state.deploy.environments[environment] };
      const version = optionalText(body.version, 80) || env.version || "unspecified";
      const impact = optionalText(body.impact, 400) || `${environment} · ${action} · ${version}`;
      if (action === "release") {
        if (env.frozen) fail(409, "DEPLOY_FROZEN", `${environment} 已冻结，解除冻结前不能发布。`);
        env.version = version;
        env.lastAction = "release";
      } else if (action === "freeze") {
        env.frozen = true;
        env.freezeReason = optionalText(body.reason, 200) || "操作员冻结";
        env.lastAction = "freeze";
      } else if (action === "unfreeze") {
        env.frozen = false;
        env.freezeReason = "";
        env.lastAction = "unfreeze";
      } else if (action === "rollback") {
        env.version = optionalText(body.version, 80) || env.version;
        env.lastAction = "rollback";
      }
      env.lastAt = stamp();
      state.deploy.environments[environment] = env;
      const receipt = {
        requestId,
        action,
        environment,
        version: env.version,
        impact,
        frozen: env.frozen,
        actor,
        at: env.lastAt,
        note: optionalText(body.note, 400),
      };
      state.deploy.releases.unshift(receipt);
      state.deploy.audit.unshift({
        at: receipt.at,
        actor,
        action: `deploy.${action}`,
        environment,
        requestId,
        impact,
      });
      state.deploy.receipts[requestId] = receipt;
      await save(state);
      return clone(receipt);
    },
    async listKnowledge({ query = "", page = 1 } = {}) {
      const state = await load();
      const q = String(query || "").trim().toLowerCase();
      const docs = state.knowledge.docs.filter((doc) => {
        if (!q) return true;
        return `${doc.title}\n${doc.body}\n${doc.source || ""}`.toLowerCase().includes(q);
      });
      const pageSize = 20;
      const pageCount = Math.max(1, Math.ceil(docs.length / pageSize));
      const current = Math.min(Math.max(1, Number(page) || 1), pageCount);
      return {
        items: clone(docs.slice((current - 1) * pageSize, current * pageSize)),
        total: docs.length,
        page: current,
        pageSize,
        pageCount,
        empty: docs.length === 0,
        note: docs.length === 0 ? "暂无知识文档" : "项目本地知识文档。",
      };
    },
    async saveKnowledge(body, actor) {
      object(body);
      const requestId = body.requestId ? requestIdOf(body.requestId) : randomUUID();
      const state = await load();
      const title = text(body.title, 160);
      const markdown = optionalText(body.body, 20000);
      const source = optionalText(body.source, 400);
      if (source && /^(javascript|data):/i.test(source.trim()))
        fail(400, "INVALID_REQUEST", "来源链接协议无效。");
      const now = stamp();
      if (body.id) {
        const doc = state.knowledge.docs.find((item) => item.id === body.id);
        if (!doc) fail(404, "NOT_FOUND", "知识文档不存在。");
        doc.title = title;
        doc.body = markdown;
        doc.source = source;
        doc.updatedAt = now;
        doc.actor = actor;
        await save(state);
        return clone(doc);
      }
      const doc = {
        id: randomUUID(),
        requestId,
        title,
        body: markdown,
        source,
        actor,
        createdAt: now,
        updatedAt: now,
      };
      state.knowledge.docs.unshift(doc);
      await save(state);
      return clone(doc);
    },
    async readTopology() {
      const state = await load();
      const nodes = state.topology.nodes;
      const edges = state.topology.edges;
      const empty = !nodes.length || !edges.length;
      return {
        source: state.topology.source,
        nodes: clone(nodes),
        edges: clone(edges),
        empty,
        note: empty ? "数据源未上报服务调用关系" : "仅渲染已上报的真实依赖边。",
      };
    },
    async registerTopology(body) {
      object(body);
      const state = await load();
      const nodes = Array.isArray(body.nodes) ? body.nodes : [];
      const edges = Array.isArray(body.edges) ? body.edges : [];
      if (nodes.length > 80 || edges.length > 160)
        fail(400, "INVALID_REQUEST", "拓扑规模超出上限。");
      state.topology = {
        source: optionalText(body.source, 40) || "manual",
        nodes: nodes.map((node) => ({
          id: text(node.id, 80),
          label: text(node.label || node.id, 80),
        })),
        edges: edges.map((edge) => ({
          from: text(edge.from, 80),
          to: text(edge.to, 80),
        })),
      };
      await save(state);
      return this.readTopology();
    },
  };
}
