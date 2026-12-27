import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export class HealingError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const failure = (code, message) => new HealingError(503, code, message);

async function statIfPresent(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

export const defaultStoreBytes = 32 * 1024 * 1024;

/** By default the lock lasts until close(); shared stores lock each operation. */
export function createConsoleStore({
  dataDir,
  sharedState = false,
  initialState,
  validate,
  migrate = () => {},
  assertWritable = () => {},
  maxBytes = defaultStoreBytes,
}) {
  const directory = resolve(dataDir);
  const filename = join(directory, "console-state.json");
  const markerPath = join(directory, "console-state.initialized");
  const lockPath = join(directory, "console-state.lock");
  let lock;
  let state;
  let initialization;
  let queue = Promise.resolve();
  let closing = false;
  let closePromise;
  let bytes = 0;
  let writeFailure = null;
  let releaseFailure = null;

  function storageStatus() {
    const fault = releaseFailure ?? writeFailure;
    return {
      bytes: { used: bytes, limit: maxBytes },
      failure: fault && { ...fault },
    };
  }

  async function acquireLock() {
    const deadline = performance.now() + 2000;
    for (;;) {
      try {
        lock = { handle: await open(lockPath, "wx", 0o600) };
        break;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        if (!sharedState || performance.now() >= deadline)
          throw failure(
            "STORE_LOCKED",
            "状态目录已被其他服务锁定。若上次进程异常退出，请确认其已停止后再移除锁文件。",
          );
        await delay(10);
      }
    }
    const owner = randomUUID();
    await lock.handle.writeFile(JSON.stringify({ owner, pid: process.pid }));
    lock.owner = owner;
    await lock.handle.sync();
  }

  async function assertLock() {
    try {
      const held = await lock.handle.stat({ bigint: true });
      const current = await lstat(lockPath, { bigint: true });
      if (held.dev === current.dev && held.ino === current.ino) {
        // A failed metadata write can only be cleaned up by file identity.
        if (lock.owner === undefined) return;
        const metadata = JSON.parse(await readFile(lockPath, "utf8"));
        if (metadata?.owner === lock.owner) return;
      }
    } catch (error) {
      if (
        error.code !== "ENOENT" &&
        !(sharedState && error instanceof SyntaxError)
      )
        throw error;
    }
    throw failure("STORE_LOCK_LOST", "状态文件锁已丢失或被替换。");
  }

  async function releaseLock() {
    if (!lock) return;
    try {
      try {
        await assertLock();
        await unlink(lockPath);
      } finally {
        const { handle } = lock;
        lock = undefined;
        await handle.close();
      }
    } catch (error) {
      if (error.code === "STORE_LOCK_LOST") {
        if (sharedState) throw error;
        return;
      }
      throw failure("STORE_CLOSE_ERROR", "无法释放状态文件锁。");
    }
  }

  async function finishOperation() {
    try {
      await releaseLock();
    } catch (error) {
      releaseFailure = { code: error.code, message: error.message };
      return error;
    }
  }

  async function createMarker() {
    if (sharedState) await assertLock();
    return open(markerPath, "wx", 0o600);
  }

  async function initialize() {
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await acquireLock();
      const info = await statIfPresent(filename);
      const marker = await statIfPresent(markerPath);
      if (!info && (marker || bytes > 0))
        throw failure("STORE_READ_ERROR", "持久状态文件丢失，请恢复后再试。");
      if (info && !info.isFile())
        throw failure("STORE_INVALID", "持久状态无效。");
      const contents = info ? await readFile(filename, "utf8") : undefined;
      try {
        const loaded =
          contents === undefined
            ? structuredClone(initialState)
            : JSON.parse(contents);
        migrate(loaded);
        validate(loaded);
        if (state && loaded.revision > state.revision) writeFailure = null;
        state = loaded;
        bytes = contents === undefined ? 0 : Buffer.byteLength(contents);
      } catch {
        throw failure(
          "STORE_INVALID",
          "持久状态无效，请恢复或修复后再启动服务。",
        );
      }
      if (info && !marker) {
        const created = await createMarker();
        await created.close();
      }
    } catch (error) {
      await finishOperation();
      if (error instanceof HealingError) throw error;
      throw failure("STORE_READ_ERROR", "无法打开持久状态文件。");
    }
  }

  async function persist(next) {
    let temporary;
    let file;
    try {
      validate(next);
      const body = JSON.stringify(next);
      if (Buffer.byteLength(body) > maxBytes)
        throw failure("STORE_FULL", "持久状态已达到大小上限。");
      temporary = join(directory, `.console-state-${randomUUID()}.tmp`);
      file = await open(temporary, "wx", 0o600);
      await file.writeFile(body, "utf8");
      await file.sync();
      await file.close();
      file = undefined;
      // Mark before the first rename so a committed file can never look like a new store.
      const marker = bytes === 0 ? await createMarker() : undefined;
      try {
        if (marker) await marker.close();
        if (sharedState) await assertLock();
        await rename(temporary, filename);
      } catch (error) {
        if (marker) {
          await assertLock();
          await unlink(markerPath);
        }
        throw error;
      }
      temporary = undefined;
      // Rename is the commit point. A later directory-sync failure must never
      // make memory disagree with the document that was already committed.
      state = next;
      bytes = Buffer.byteLength(body);
      writeFailure = null;
      let directoryHandle;
      try {
        directoryHandle = await open(directory, "r");
        await directoryHandle.sync();
      } catch {
        // Some supported filesystems do not permit syncing directory handles.
      } finally {
        await directoryHandle?.close().catch(() => {});
      }
    } catch (error) {
      await file?.close().catch(() => {});
      if (temporary) await unlink(temporary).catch(() => {});
      if (error instanceof HealingError) throw error;
      throw failure("STORE_WRITE_ERROR", "无法保存此次变更，原有状态已保留。");
    }
  }

  function enqueue(operation) {
    if (closing)
      return Promise.reject(failure("STORE_CLOSED", "管理服务已关闭。"));
    const pending = queue.then(operation);
    queue = pending.catch(() => {});
    return pending;
  }

  function serialize(kind, operation) {
    return enqueue(async () => {
      if (!sharedState) {
        initialization ||= initialize();
        await initialization;
        return operation();
      }
      if (kind === "transact" && releaseFailure)
        throw failure(
          "STORE_WRITE_ERROR",
          "状态锁释放异常，请检查锁并重启服务。",
        );
      await initialize();
      const before = state;
      let result;
      try {
        result = await operation();
      } catch (error) {
        await finishOperation();
        throw error;
      }
      const releaseError = await finishOperation();
      if (releaseError) {
        // Only a successful rename replaces state during the operation.
        if (state === before) throw releaseError;
        result.storage = storageStatus();
      }
      return result;
    });
  }

  async function persistedPresence() {
    if (await statIfPresent(filename)) return true;
    return bytes > 0 || await statIfPresent(markerPath) ? null : false;
  }

  async function hasPersistedState() {
    let present = await persistedPresence();
    if (sharedState && present === null && await statIfPresent(directory)) {
      // A shared first save marks initialization before renaming the state.
      // Resolve that ambiguous window under the writer's existing lock.
      try {
        await acquireLock();
        present = await persistedPresence();
      } catch (error) {
        await finishOperation();
        throw error;
      }
      const releaseError = await finishOperation();
      if (releaseError) throw releaseError;
    }
    if (present === null)
      throw failure("STORE_READ_ERROR", "持久状态文件丢失，请恢复后再试。");
    return present;
  }

  return {
    // Writers publish by rename. An open descriptor pins one committed version,
    // including in shared mode, without initializing the store or taking its lock.
    async readCommitted() {
      let file;
      try {
        file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const info = await file.stat();
        if (!info.isFile() || info.size > maxBytes) throw new Error();
        const loaded = JSON.parse(await file.readFile("utf8"));
        migrate(loaded);
        validate(loaded);
        return loaded;
      } catch (error) {
        if (error.code === "ENOENT" && !bytes && !await statIfPresent(markerPath))
          return structuredClone(initialState);
        throw failure("STORE_READ_ERROR", "无法读取已提交的任务状态。");
      } finally {
        await file?.close();
      }
    },
    hasPersistedState: () => enqueue(hasPersistedState),
    read: () => serialize("read", () => structuredClone(state)),
    inspect: () =>
      serialize("inspect", () => ({
        state: structuredClone(state),
        storage: storageStatus(),
      })),
    transact: (operation) =>
      serialize("transact", async () => {
        try {
          const next = structuredClone(state);
          const outcome = await operation(next);
          if (outcome?.changed) {
            if (bytes >= maxBytes)
              throw failure("STORE_FULL", "持久状态已达到大小上限。");
            assertWritable(state);
            next.revision = state.revision + 1;
            await persist(next);
          }
          return {
            state: structuredClone(state),
            value: outcome?.value,
            storage: storageStatus(),
          };
        } catch (error) {
          if (["STORE_FULL", "STORE_WRITE_ERROR"].includes(error.code))
            writeFailure = { code: error.code, message: error.message };
          throw error;
        }
      }),
    close() {
      if (closePromise) return closePromise;
      closing = true;
      closePromise = queue.then(releaseLock);
      return closePromise;
    },
  };
}
