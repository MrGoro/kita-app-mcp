import { randomBytes } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import type { Stats } from "node:fs";
import { basename, dirname, join } from "node:path";
import { SessionStoreError, safeDiagnostic } from "./errors.js";
import type { PersistedSession, RefreshState, SessionStore } from "./types.js";

const LOCK_SUFFIX = ".lock";
const BREAKER_SUFFIX = ".break";
const DEFAULT_LOCK_STALE_MS = 60_000;
const DEFAULT_LOCK_TIMEOUT_MS = 30_000;
const DEFAULT_ATOMIC_WRITER = (path: string, data: string): Promise<void> => writeFileAtomically(path, data);

export interface FileSessionStoreOptions {
  /** A lock whose heartbeat is older than this may be considered abandoned. Defaults to 60 seconds. */
  lockStaleMs?: number;
  /** How long to wait for another process. Defaults to 30 seconds. */
  lockTimeoutMs?: number;
  /**
   * How often the owner refreshes the lock file's mtime. Defaults to a third of `lockStaleMs`
   * (at least one second). Set to `0` to disable the heartbeat.
   */
  lockHeartbeatMs?: number;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  /** Advanced/testing seam for the atomic replacement step. */
  atomicWriter?: (filePath: string, data: string) => Promise<void>;
  /** Advanced/testing seam around abandoned-lock cleanup. */
  onLockCleanup?: (
    phase: "before-rename" | "after-rename",
    lockPath: string,
  ) => Promise<void>;
}

/**
 * Session store for macOS and Linux. The final file is only ever replaced atomically; the
 * read-refresh-write cycle is protected by a lock file shared by all processes on the same
 * host. The owner keeps a heartbeat and a live PID is never evicted, even after the stale age.
 *
 * Abandoned-lock cleanup is serialised by a second, short-lived breaker file. While it is held
 * no cooperating process can create or replace the main lock, so a freshly acquired lock of a
 * different process is never removed. A live owner is protected by PID liveness even when its
 * lock is older than `lockStaleMs`.
 */
export class FileSessionStore implements SessionStore {
  readonly path: string;
  readonly #lockPath: string;
  readonly #breakerPath: string;
  readonly #staleMs: number;
  readonly #timeoutMs: number;
  readonly #heartbeatMs: number;
  readonly #now: () => number;
  readonly #sleep: (milliseconds: number) => Promise<void>;
  readonly #atomicWriter: (filePath: string, data: string) => Promise<void>;
  readonly #onLockCleanup: FileSessionStoreOptions["onLockCleanup"];
  #queue: Promise<unknown> = Promise.resolve();

  constructor(path: string, options: FileSessionStoreOptions = {}) {
    if (!path || path.includes("\u0000")) {
      throw new SessionStoreError("io", "A non-empty session file path is required.");
    }
    this.path = path;
    this.#lockPath = `${path}${LOCK_SUFFIX}`;
    this.#breakerPath = `${path}${BREAKER_SUFFIX}`;
    this.#staleMs = positiveInteger(options.lockStaleMs, DEFAULT_LOCK_STALE_MS);
    this.#timeoutMs = positiveInteger(options.lockTimeoutMs, DEFAULT_LOCK_TIMEOUT_MS);
    this.#heartbeatMs =
      options.lockHeartbeatMs === 0
        ? 0
        : nonNegativeInteger(options.lockHeartbeatMs, Math.max(1_000, Math.floor(this.#staleMs / 3)));
    this.#now = options.now ?? Date.now;
    this.#sleep = options.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
    this.#atomicWriter = options.atomicWriter ?? DEFAULT_ATOMIC_WRITER;
    this.#onLockCleanup = options.onLockCleanup;
  }

  async read(): Promise<PersistedSession | null> {
    let info;
    try {
      info = await lstat(this.path);
    } catch (error) {
      if (isNodeError(error, "ENOENT")) return null;
      throw new SessionStoreError("io", "Could not inspect the session file.", safeDiagnostic(error));
    }
    if (info.isSymbolicLink()) {
      throw new SessionStoreError("permissions", "The session file must not be a symbolic link.");
    }
    if (!info.isFile()) {
      throw new SessionStoreError("permissions", "The session path must be a regular file.");
    }
    await this.#ensureOwnerOnly(this.path, info.mode, info.uid);

    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (error) {
      throw new SessionStoreError("io", "Could not read the session file.", safeDiagnostic(error));
    }
    if (!text.trim()) {
      throw new SessionStoreError("invalid-session", "The session file is empty.");
    }

    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch (error) {
      throw new SessionStoreError("invalid-session", "The session file is not valid JSON.", safeDiagnostic(error));
    }
    return parsePersistedSession(value);
  }

  async write(session: PersistedSession): Promise<void> {
    assertPersistedSession(session);
    const directory = dirname(this.path);
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw new SessionStoreError("io", "Could not create the session directory.", safeDiagnostic(error));
    }
    const data = `${JSON.stringify(session, null, 2)}\n`;
    try {
      await this.#atomicWriter(this.path, data);
    } catch (error) {
      if (error instanceof SessionStoreError) throw error;
      throw new SessionStoreError("io", "Could not save the session file.", safeDiagnostic(error));
    }
    const info = await stat(this.path);
    await this.#ensureOwnerOnly(this.path, info.mode, info.uid);
  }

  async clear(): Promise<void> {
    try {
      await rm(this.path, { force: true });
    } catch (error) {
      throw new SessionStoreError("io", "Could not clear the session file.", safeDiagnostic(error));
    }
  }

  async withExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.#queue;
    let releaseQueue: (() => void) | undefined;
    this.#queue = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    await previous.catch(() => undefined);
    try {
      const release = await this.#acquireLock();
      try {
        return await operation();
      } finally {
        await release();
      }
    } finally {
      releaseQueue?.();
    }
  }

  async #acquireLock(): Promise<() => Promise<void>> {
    try {
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    } catch (error) {
      throw new SessionStoreError("io", "Could not create the session directory.", safeDiagnostic(error));
    }
    const deadline = this.#now() + this.#timeoutMs;
    let delay = 5;
    while (true) {
      let lease: { release: () => Promise<void> } | undefined;
      let gate: Awaited<ReturnType<typeof open>> | undefined;
      try {
        gate = await open(this.#breakerPath, "wx", 0o600);
        try {
          try {
            lease = await this.#createLock();
          } catch (error) {
            if (!isNodeError(error, "EEXIST")) throw error;
            await this.#tryBreakAbandonedLock();
          }
        } finally {
          await gate.close();
          await rm(this.#breakerPath, { force: true });
        }
      } catch (error) {
        if (!isNodeError(error, "EEXIST")) {
          if (error instanceof SessionStoreError) throw error;
          throw new SessionStoreError("io", "Could not acquire the session lock.", safeDiagnostic(error));
        }
      }
      if (lease) return lease.release;

      if (this.#now() >= deadline) {
        throw new SessionStoreError("lock-timeout", "Timed out waiting for the session lock.");
      }
      await this.#sleep(delay);
      delay = Math.min(Math.ceil(delay * 1.5), 100);
    }
  }

  async #createLock(): Promise<{ release: () => Promise<void> }> {
    const token = randomBytes(16).toString("hex");
    const handle = await open(this.#lockPath, "wx", 0o600);
    try {
      await handle.writeFile(
        JSON.stringify({ version: 1, pid: process.pid, token, at: this.#now() }),
        "utf8",
      );
      await handle.sync();
    } catch (error) {
      await handle.close().catch(() => undefined);
      await rm(this.#lockPath, { force: true }).catch(() => undefined);
      throw new SessionStoreError("io", "Could not write the session lock.", safeDiagnostic(error));
    }

    const heartbeat = this.#startHeartbeat(handle);
    let released = false;
    return {
      release: async () => {
        if (released) return;
        released = true;
        if (heartbeat) clearInterval(heartbeat);
        await handle.close().catch(() => undefined);
        await this.#removeLockIfOwned(token);
      },
    };
  }

  #startHeartbeat(handle: Awaited<ReturnType<typeof open>>): NodeJS.Timeout | undefined {
    if (this.#heartbeatMs <= 0) return undefined;
    const timer = setInterval(() => {
      const now = new Date();
      void handle.utimes(now, now).catch(() => undefined);
    }, this.#heartbeatMs);
    timer.unref?.();
    return timer;
  }

  async #tryBreakAbandonedLock(): Promise<boolean> {
    {
      let info: Stats;
      try {
        info = await lstat(this.#lockPath);
      } catch (error) {
        if (isNodeError(error, "ENOENT")) return true;
        return false;
      }
      const lock = await this.#readLockContent();
      if (!this.#isAbandoned(info, lock)) return false;

      await this.#onLockCleanup?.("before-rename", this.#lockPath);
      const quarantine = `${this.#lockPath}.stale.${process.pid}.${randomBytes(6).toString("hex")}`;
      try {
        await rename(this.#lockPath, quarantine);
      } catch (error) {
        return isNodeError(error, "ENOENT");
      }

      await this.#onLockCleanup?.("after-rename", this.#lockPath);
      // Remove only the quarantined file. A new owner may already have created a fresh lock
      // at `lockPath`; that file is never touched by this cleanup path.
      const moved = await readLockFile(quarantine);
      if (sameLock(lock, moved)) {
        await rm(quarantine, { force: true }).catch(() => undefined);
      } else {
        await restoreQuarantinedLock(quarantine, this.#lockPath);
      }
      return true;
    }
  }

  async #readLockContent(): Promise<Record<string, unknown> | null> {
    return readLockFile(this.#lockPath);
  }

  #isAbandoned(info: Stats, lock: Record<string, unknown> | null): boolean {
    const age = this.#now() - info.mtimeMs;
    // A fresh heartbeat always wins. All cooperating processes must share a PID namespace.
    if (age <= this.#staleMs) return false;

    const pid = lock?.pid;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return true;
    // A live writer keeps exclusivity regardless of age. Only a dead or unknown owner is
    // evicted after the heartbeat has gone stale.
    return processState(pid) !== "alive";
  }

  async #removeLockIfOwned(token: string): Promise<void> {
    let content: unknown;
    try {
      content = JSON.parse(await readFile(this.#lockPath, "utf8"));
    } catch {
      return;
    }
    if (!isRecord(content) || content.token !== token) return;

    const quarantine = `${this.#lockPath}.release.${process.pid}.${token}`;
    try {
      await rename(this.#lockPath, quarantine);
    } catch {
      return;
    }
    let moved: unknown;
    try {
      moved = JSON.parse(await readFile(quarantine, "utf8"));
    } catch {
      moved = undefined;
    }
    if (isRecord(moved) && moved.token === token) {
      await rm(quarantine, { force: true }).catch(() => undefined);
      return;
    }
    // Another process replaced the lock between the check and the rename. Restore it rather
    // than deleting a lock that belongs to a different writer.
    try {
      await rename(quarantine, this.#lockPath);
    } catch {
      // The path is occupied again. Leave the quarantined file untouched; it is not ours.
    }
  }

  async #ensureOwnerOnly(path: string, mode: number, uid: number): Promise<void> {
    if (typeof process.getuid === "function" && uid !== process.getuid()) {
      throw new SessionStoreError("permissions", "The session file is owned by another user.");
    }
    if ((mode & 0o077) !== 0) {
      try {
        await chmod(path, 0o600);
      } catch (error) {
        throw new SessionStoreError(
          "permissions",
          "Could not make the session file owner-only.",
          safeDiagnostic(error),
        );
      }
    }
  }
}

/** In-memory store for short-lived processes, tests and callers that manage persistence themselves. */
export class MemorySessionStore implements SessionStore {
  #session: PersistedSession | null;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(session: PersistedSession | null = null) {
    this.#session = session ? cloneSession(session) : null;
  }

  async read(): Promise<PersistedSession | null> {
    return this.#session ? cloneSession(this.#session) : null;
  }

  async write(session: PersistedSession): Promise<void> {
    assertPersistedSession(session);
    this.#session = cloneSession(session);
  }

  async clear(): Promise<void> {
    this.#session = null;
  }

  async withExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.#queue;
    let release: (() => void) | undefined;
    this.#queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release?.();
    }
  }
}

/** Default atomic write: unique temp file in the same directory, fsync, rename. */
async function writeFileAtomically(path: string, data: string): Promise<void> {
  const directory = dirname(path);
  const tempPath = join(directory, `.${basename(path)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  let handle;
  try {
    handle = await open(tempPath, "wx", 0o600);
    await handle.writeFile(data, "utf8");
    await chmod(tempPath, 0o600);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(tempPath, path);
    await syncDirectory(directory);
  } catch (error) {
    if (handle) await handle.close().catch(() => undefined);
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function syncDirectory(directory: string): Promise<void> {
  try {
    const handle = await open(directory, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Some filesystems do not support fsync on directories. The rename is still atomic.
  }
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}

function nonNegativeInteger(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : fallback;
}

function isNodeError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === code;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readLockFile(path: string): Promise<Record<string, unknown> | null> {
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function sameLock(
  inspected: Record<string, unknown> | null,
  moved: Record<string, unknown> | null,
): boolean {
  const left = inspected?.token;
  const right = moved?.token;
  if (typeof left === "string" && typeof right === "string") return left === right;
  return left === undefined && right === undefined;
}

async function restoreQuarantinedLock(quarantine: string, lockPath: string): Promise<void> {
  try {
    await rename(quarantine, lockPath);
  } catch {
    // The path is occupied again. Leave the quarantined file untouched; it is not ours.
  }
}

type ProcessState = "alive" | "dead" | "unknown";

function processState(pid: number): ProcessState {
  if (pid <= 0) return "dead";
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (error) {
    if (isNodeError(error, "ESRCH")) return "dead";
    if (isNodeError(error, "EPERM")) return "alive";
    return "unknown";
  }
}

export function assertPersistedSession(value: unknown): asserts value is PersistedSession {
  parsePersistedSession(value);
}

export function parsePersistedSession(value: unknown): PersistedSession {
  const root = asRecord(value, "session");
  if (root.version !== 1) invalid("Unsupported session version.");
  const tokens = asRecord(root.tokens, "tokens");
  const accessToken = requiredString(tokens.accessToken, "tokens.accessToken");
  const refreshToken = requiredString(tokens.refreshToken, "tokens.refreshToken");
  const accessTokenExpiresAt = expiry(tokens.accessTokenExpiresAt, "tokens.accessTokenExpiresAt");
  const refreshTokenExpiresAt = expiry(tokens.refreshTokenExpiresAt, "tokens.refreshTokenExpiresAt");
  const rememberMe = typeof tokens.rememberMe === "boolean" ? tokens.rememberMe : false;
  const updatedAt = requiredNumber(root.updatedAt, "updatedAt");
  const refreshState = parseRefreshState(root.refreshState);
  return {
    version: 1,
    tokens: {
      accessToken,
      refreshToken,
      accessTokenExpiresAt,
      refreshTokenExpiresAt,
      rememberMe,
    },
    refreshState,
    updatedAt,
  };
}

function parseRefreshState(value: unknown): RefreshState {
  const state = asRecord(value, "refreshState");
  switch (state.kind) {
    case "idle":
      return { kind: "idle" };
    case "in-progress":
      return { kind: "in-progress", startedAt: requiredNumber(state.startedAt, "refreshState.startedAt") };
    case "uncertain": {
      const reason = state.reason;
      if (reason !== "transport" && reason !== "unexpected-response" && reason !== "server-error" && reason !== "interrupted") {
        invalid("Invalid refreshState.reason.");
      }
      return { kind: "uncertain", at: requiredNumber(state.at, "refreshState.at"), reason };
    }
    case "rejected": {
      const reason = state.reason;
      if (reason !== "refresh-rejected" && reason !== "refresh-expired") {
        invalid("Invalid refreshState.reason.");
      }
      return { kind: "rejected", at: requiredNumber(state.at, "refreshState.at"), reason };
    }
    default:
      invalid("Invalid refreshState.kind.");
  }
}

function cloneSession(session: PersistedSession): PersistedSession {
  return {
    version: 1,
    tokens: { ...session.tokens },
    refreshState: { ...session.refreshState },
    updatedAt: session.updatedAt,
  };
}

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid(`${path} must be an object.`);
  return value as Record<string, unknown>;
}

function requiredString(value: unknown, path: string): string {
  if (typeof value !== "string" || value.length === 0) invalid(`${path} must be a non-empty string.`);
  return value;
}

function requiredNumber(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) invalid(`${path} must be a finite number.`);
  return value;
}

function expiry(value: unknown, path: string): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) invalid(`${path} must be a number or null.`);
  return value;
}

function invalid(reason: string): never {
  throw new SessionStoreError("invalid-session", `The session file is invalid: ${reason}`);
}
