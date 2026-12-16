import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const DEFAULT_HEARTBEAT_MS = 2_000;
const DEFAULT_STALE_MS = 30_000;
const DEFAULT_POLL_MS = 80;
const DEFAULT_MAX_WAIT_MS = 10 * 60_000;

const heldLockStore = new AsyncLocalStorage();
let ticketSeq = 0;

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function defaultSleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });
}

function touchHeartbeat(filePath) {
  try {
    const now = new Date();
    utimesSync(filePath, now, now);
  } catch {
    // Ignore transient ENOENT during teardown.
  }
}

function readJsonRecord(filePath) {
  try {
    const st = statSync(filePath, { throwIfNoEntry: false });
    if (!st?.isFile()) return null;
    const raw = readFileSync(filePath, "utf8");
    if (!raw.trim()) return { record: null, mtimeMs: st.mtimeMs };
    return { record: JSON.parse(raw), mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

function isRecordStale(info, nowMs, staleTimeoutMs, checkAlive) {
  if (!info?.record || typeof info.record.pid !== "number") {
    return info ? nowMs - info.mtimeMs > 1_000 : true;
  }
  if (!checkAlive(info.record.pid)) return true;
  return nowMs - info.mtimeMs > staleTimeoutMs;
}

function reclaimStaleFile(filePath) {
  const trashPath = `${filePath}.stale.${randomUUID().slice(0, 8)}`;
  try {
    renameSync(filePath, trashPath);
    rmSync(trashPath, { force: true });
  } catch {
    try {
      rmSync(filePath, { force: true });
    } catch {
      // Another contender already reclaimed it.
    }
  }
}

export async function withFullTestLock(label, fn, options = {}) {
  const lockDir = path.resolve(
    options.lockDir ??
      process.env.MGB_TEST_LOCK_DIR ??
      path.join(tmpdir(), "mini-grokbot-full-test-lock"),
  );
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_MS;
  const staleTimeoutMs = options.staleTimeoutMs ?? DEFAULT_STALE_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_MS;
  const maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  const pid = options.pid ?? process.pid;
  const checkAlive = options.isPidAlive ?? isProcessAlive;
  const sleepFn = options.sleepFn ?? defaultSleep;

  const ticketsDir = path.join(lockDir, "tickets");
  const holderPath = path.join(lockDir, "holder.lock");
  mkdirSync(ticketsDir, { recursive: true });

  const inProcessToken = heldLockStore.getStore()?.get(lockDir);
  const envOwnerPid = Number(process.env.MGB_TEST_LOCK_OWNER_PID);
  const inheritedChildToken =
    Number.isInteger(envOwnerPid) && envOwnerPid > 0 && envOwnerPid !== pid
      ? process.env.MGB_TEST_LOCK_TOKEN?.trim()
      : undefined;
  const reentrantToken = inProcessToken ?? inheritedChildToken;
  if (reentrantToken) {
    const active = readJsonRecord(holderPath);
    if (
      active?.record?.token === reentrantToken &&
      !isRecordStale(active, Date.now(), staleTimeoutMs, checkAlive)
    ) {
      return await fn();
    }
  }

  const token = randomUUID();
  ticketSeq = (ticketSeq + 1) % 1_000_000;
  const paddedNow = String(Date.now()).padStart(15, "0");
  const paddedSeq = String(ticketSeq).padStart(6, "0");
  const ticketName = `${paddedNow}-${paddedSeq}-${pid}-${token.slice(0, 8)}.json`;
  const ticketPath = path.join(ticketsDir, ticketName);
  const ticketTmp = `${ticketPath}.tmp`;
  writeFileSync(ticketTmp, JSON.stringify({ pid, token, label, createdAtMs: Date.now() }), "utf8");
  renameSync(ticketTmp, ticketPath);

  let holderAcquired = false;
  let released = false;

  const heartbeatTimer = setInterval(() => {
    if (released) return;
    touchHeartbeat(ticketPath);
    if (holderAcquired) touchHeartbeat(holderPath);
  }, heartbeatIntervalMs);
  heartbeatTimer.unref();

  const cleanupSync = () => {
    if (released) return;
    released = true;
    clearInterval(heartbeatTimer);
    if (holderAcquired) {
      const current = readJsonRecord(holderPath);
      if (current?.record?.token === token) {
        try {
          rmSync(holderPath, { force: true });
        } catch {
          // Ignore already removed lock file.
        }
      }
    }
    try {
      rmSync(ticketPath, { force: true });
    } catch {
      // Ignore already removed ticket file.
    }
  };

  process.once("exit", cleanupSync);
  const waitStartMs = Date.now();

  try {
    while (!holderAcquired) {
      const nowMs = Date.now();
      if (nowMs - waitStartMs > maxWaitMs) {
        throw new Error(`Timed out after ${maxWaitMs}ms waiting for FIFO test lock (${label})`);
      }

      const entries = readdirSync(ticketsDir)
        .filter((name) => name.endsWith(".json"))
        .sort();
      const liveTickets = [];
      for (const name of entries) {
        const full = path.join(ticketsDir, name);
        if (name === ticketName) {
          touchHeartbeat(full);
          liveTickets.push(name);
          continue;
        }
        const info = readJsonRecord(full);
        if (isRecordStale(info, nowMs, staleTimeoutMs, checkAlive)) {
          reclaimStaleFile(full);
        } else {
          liveTickets.push(name);
        }
      }

      const holderInfo = readJsonRecord(holderPath);
      if (holderInfo && isRecordStale(holderInfo, nowMs, staleTimeoutMs, checkAlive)) {
        reclaimStaleFile(holderPath);
      }

      if (liveTickets[0] === ticketName && !existsSync(holderPath)) {
        try {
          const fd = openSync(holderPath, "wx");
          try {
            writeSync(
              fd,
              JSON.stringify({ pid, token, label, acquiredAtMs: Date.now() }),
              undefined,
              "utf8",
            );
          } finally {
            closeSync(fd);
          }
          holderAcquired = true;
          break;
        } catch (err) {
          if (err?.code !== "EEXIST") throw err;
        }
      }

      await sleepFn(pollIntervalMs);
    }

    const prevToken = process.env.MGB_TEST_LOCK_TOKEN;
    const prevOwnerPid = process.env.MGB_TEST_LOCK_OWNER_PID;
    process.env.MGB_TEST_LOCK_TOKEN = token;
    process.env.MGB_TEST_LOCK_OWNER_PID = String(pid);
    const nextStore = new Map(heldLockStore.getStore() ?? []);
    nextStore.set(lockDir, token);
    try {
      return await heldLockStore.run(nextStore, fn);
    } finally {
      if (prevToken === undefined) delete process.env.MGB_TEST_LOCK_TOKEN;
      else process.env.MGB_TEST_LOCK_TOKEN = prevToken;
      if (prevOwnerPid === undefined) delete process.env.MGB_TEST_LOCK_OWNER_PID;
      else process.env.MGB_TEST_LOCK_OWNER_PID = prevOwnerPid;
    }
  } finally {
    process.off("exit", cleanupSync);
    cleanupSync();
  }
}
