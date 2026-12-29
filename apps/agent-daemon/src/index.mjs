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
import { pathToFileURL } from "node:url";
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

/** Progress is persisted in Hub events. Keep placeholder and failure text independent of inputs. */
export async function pollOnce(config, { execute = () => "占位执行完成" } = {}) {
  await syncModelConfig(config).catch(() =>
    console.error("[heal-agent] 模型配置同步失败"));
  await api(config.hubUrl, "/api/healing/superagent/heartbeat", {
    nodeCredential: config.nodeCredential,
  });
  const { runs } = await api(config.hubUrl, "/api/healing/superagent/node/claim", {
    nodeCredential: config.nodeCredential,
  });
  for (const run of runs) {
    const report = async (status, progress) => {
      await api(config.hubUrl, `/api/healing/superagent/node/runs/${run.id}/report`, {
        nodeCredential: config.nodeCredential,
        status,
        progress,
      });
      console.log(`[heal-agent] 任务 ${run.id} ${status}`);
    };
    try {
      await report("running", "开始执行");
      const output = await execute(run);
      await report("completed", String(output).slice(0, 2000));
    } catch {
      await report("blocked", "执行或上报失败").catch(() =>
        console.error(`[heal-agent] 任务 ${run.id} 状态上报失败`));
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
    if (!hubUrl || !pairingCode) {
      console.error("用法：heal-agent pair --hub <Hub地址> --code <配对码> [--name <Agent名>]");
      process.exitCode = 1;
      return;
    }
    const config = await pair({ hubUrl, pairingCode, agentName: flag("name") });
    console.log(`已配对：${config.agentName}（runtime ${config.runtimeId}），凭据已存 ${configPath()}`);
    return;
  }
  if (command === "config") {
    const config = await syncModelConfig(await loadConfig());
    const status = config.modelConfig?.keyStatus;
    const keyStatus = ["active", "revoked", "none"].includes(status) ? status : "未知";
    console.log(config.modelConfig
      ? `模型配置已同步（Key 状态 ${keyStatus}，已存本地配置）`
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
      } catch {
        console.error("[heal-agent] 轮询失败");
      }
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }
  console.log("用法：heal-agent <pair|run|status|config>");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(() => {
    console.error("[heal-agent] 命令执行失败，请检查本地配置和 Hub 连接。");
    process.exitCode = 1;
  });
}
