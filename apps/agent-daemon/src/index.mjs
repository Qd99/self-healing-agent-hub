#!/usr/bin/env node
/**
 * heal-agent daemon (HUB-SUPER-002): pair a machine into the Hub, then
 * heartbeat + pull dispatched runs + report progress. No dependencies;
 * Node built-in fetch only. The node credential lives in a local config
 * file with 0600 permissions and is never printed.
 */
import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { hostname, homedir, platform } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
export const DAEMON_VERSION = "0.1.0";
const KNOWN_CLIS = ["codex", "claude", "deepseek", "opencode", "gemini", "cursor"];

export function configPath(env = process.env) {
  return env.HEAL_AGENT_CONFIG || join(homedir(), ".config", "heal-agent", "config.json");
}

export async function saveConfig(config, path = configPath()) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
  await chmod(path, 0o600);
  return path;
}

export async function loadConfig(path = configPath()) {
  return JSON.parse(await readFile(path, "utf8"));
}

/** Detect known agent CLIs on PATH and best-effort versions. */
export async function detectClis(run = execFileAsync) {
  const found = [];
  for (const name of KNOWN_CLIS) {
    try {
      const { stdout } = await run(name, ["--version"], { timeout: 3000 });
      found.push({ name, version: String(stdout).trim().split("\n")[0].slice(0, 64) || null });
    } catch {
      // not installed (or no --version): skip silently
    }
  }
  return found;
}

/**
 * Pull this node's own model config (the sole plaintext exit for its API
 * key, node-credential authenticated) and persist it into the local 0600
 * config for injection into child processes. The key is never printed.
 */
export async function syncModelConfig(config, path = configPath()) {
  const response = await fetch(new URL("/api/healing/superagent/node/model-config", config.hubUrl), {
    headers: { Authorization: `Bearer ${config.nodeCredential}` },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok)
    throw new Error(data?.error?.message || `Hub 返回 ${response.status}`);
  const next = { ...config, modelConfig: data.config };
  await saveConfig(next, path);
  return next;
}

async function api(hubUrl, route, body) {
  const response = await fetch(new URL(route, hubUrl), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok)
    throw new Error(data?.error?.message || `Hub 返回 ${response.status}`);
  return data;
}

export async function pair({ hubUrl, pairingCode, agentName }) {
  const clis = await detectClis();
  const result = await api(hubUrl, "/api/healing/superagent/register", {
    pairingCode,
    machineName: hostname(),
    os: platform(),
    daemonVersion: DAEMON_VERSION,
    agentName: agentName || hostname(),
    clis,
    capabilities: { tools: clis.map((cli) => cli.name) },
  });
  const config = {
    hubUrl,
    runtimeId: result.runtime.id,
    agentId: result.agent.id,
    agentName: result.agent.name,
    nodeCredential: result.nodeCredential,
  };
  await saveConfig(config);
  return config;
}

/**
 * One poll cycle: heartbeat, claim queued runs, execute each with the
 * placeholder executor (echo), report running -> completed. Real CLI
 * execution lands with the dispatch slice; the wire protocol is final.
 */
export async function pollOnce(config, { execute } = {}) {
  const runTask =
    execute ||
    (async (run) => {
      console.log(`[heal-agent] 执行任务 ${run.id}: ${run.task}`);
      return `已回显执行：${run.task}`;
    });
  await syncModelConfig(config).catch((error) =>
    console.error(`[heal-agent] 模型配置同步失败：${error.message}`));
  await api(config.hubUrl, "/api/healing/superagent/heartbeat", {
    nodeCredential: config.nodeCredential,
  });
  const { runs } = await api(config.hubUrl, "/api/healing/superagent/node/claim", {
    nodeCredential: config.nodeCredential,
  });
  for (const run of runs) {
    const report = (body) =>
      api(config.hubUrl, `/api/healing/superagent/node/runs/${run.id}/report`, {
        nodeCredential: config.nodeCredential,
        ...body,
      });
    try {
      await report({ status: "running", progress: "开始执行" });
      const output = await runTask(run);
      await report({ status: "completed", progress: String(output).slice(0, 2000) });
    } catch (error) {
      await report({ status: "blocked", progress: `执行失败：${error.message}` }).catch(() => {});
    }
  }
  return runs.length;
}

async function main(argv) {
  const [command, ...rest] = argv;
  const flag = (name) => {
    const index = rest.indexOf(`--${name}`);
    return index >= 0 ? rest[index + 1] : undefined;
  };
  if (command === "pair") {
    const hubUrl = flag("hub") || process.env.HEAL_HUB_URL;
    const pairingCode = flag("code") || rest.find((arg) => !arg.startsWith("--"));
    if (!hubUrl || !pairingCode)
      throw new Error("用法：heal-agent pair --hub <Hub地址> --code <配对码> [--name <Agent名>]");
    const config = await pair({ hubUrl, pairingCode, agentName: flag("name") });
    console.log(`已配对：${config.agentName}（runtime ${config.runtimeId}），凭据已存 ${configPath()}`);
    return;
  }
  if (command === "config") {
    const config = await syncModelConfig(await loadConfig());
    const model = config.modelConfig;
    console.log(model
      ? `模型配置已同步：${model.provider}/${model.model}（Key 状态 ${model.keyStatus}，已存本地配置）`
      : "Hub 尚未为该 Agent 配置模型。");
    return;
  }
  if (command === "status") {
    const config = await loadConfig();
    console.log(`Agent ${config.agentName} @ ${config.hubUrl}（runtime ${config.runtimeId}）`);
    console.log("本机 CLI：", (await detectClis()).map((cli) => cli.name).join(", ") || "无");
    return;
  }
  if (command === "run") {
    const config = await loadConfig();
    const intervalMs = Number(flag("interval") || 5000);
    console.log(`[heal-agent] ${config.agentName} 开始轮询 ${config.hubUrl}`);
    for (;;) {
      try {
        await pollOnce(config);
      } catch (error) {
        console.error(`[heal-agent] 轮询失败：${error.message}`);
      }
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }
  console.log("用法：heal-agent <pair|run|status|config>");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
