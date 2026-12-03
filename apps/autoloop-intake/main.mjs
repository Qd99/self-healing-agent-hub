import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { openIntakeSource } from "./source.mjs";
import { listenIntake } from "./server.mjs";

async function readConfig(file) {
  if (process.argv.length !== 3 || !file || !isAbsolute(file))
    throw new Error("Invalid configuration path");
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.size > 2 * 1024 * 1024 ||
      stat.mode & 0o027 ||
      (stat.uid !== 0 && stat.uid !== process.getuid())
    )
      throw new Error("Invalid configuration file");
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== stat.size)
      throw new Error("Configuration changed during read");
    return JSON.parse(bytes.subarray(0, bytesRead).toString("utf8"));
  } finally {
    await handle.close();
  }
}

let source;
try {
  const config = await readConfig(process.argv[2]);
  source = openIntakeSource(config);
  const server = await listenIntake(source, config.socketPath);
  const stop = async () => {
    try {
      await server.close();
    } catch {
      process.exitCode = 1;
    } finally {
      source.close();
    }
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  console.log("只读接单服务就绪。");
} catch {
  source?.close();
  console.error("只读接单服务未启动；请核对配置、投影兼容性和 socket 权限。");
  process.exitCode = 1;
}
