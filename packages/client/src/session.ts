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
import { basename, dirname, join } from "node:path";
import { SessionStoreError } from "./errors.js";
import type { PersistedSession, RefreshState, SessionStore } from "./types.js";

const LOCK_SUFFIX = ".lock";
const DEFAULT_LOCK_STALE_MS = 60_000;
const DEFAULT_LOCK_TIMEOUT_MS = 30_000;
const DEFAULT_ATOMIC_WRITER = (path: string, data: string): Promise<void> => writeFileAtomically(path, data);

export interface FileSessionStoreOptions {
  /** A lock older than this is considered abandoned. Defaults to 60 seconds. */
  lockStaleMs?: number;
  /** How long to wait for another process. Defaults to 30 seconds. */
  lockTimeoutMs?: number;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  /** Advanced/testing seam for the atomic replacement step. */
  atomicWriter?: (filePath: string, data: string) => Promise<void>;
}

/**
 * Session store for macOS and Linux. The final file is only ever replaced atomically; the
 * read-refresh-write cycle is protected by a lock file shared by all processes.
 */
export class FileSessionStore implements SessionStore {
  readonly path: string;
  readonly #lockPath: string;
  readonly #staleMs: number;
  readonly #timeoutMs: number;
  readonly #now: () => number;
  readonly #sleep: (milliseconds: number) => Promise<void>;
  readonly #atomicWriter: (filePath: string, data: string) => Promise<void>;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(path: string, options: FileSessionStoreOptions = {}) {
    if (!path || path.includes("\u0000")) {
      throw new SessionStoreError("io", "A non-empty session file path is required.");
    }
    this.path = path;
    this.#lockPath = `${path}${LOCK_SUFFIX}`;
    this.#staleMs = positiveInteger(options.lockStaleMs, DEFAULT_LOCK_STALE_MS);
    this.#timeoutMs = positiveInteger(options.lockTimeoutMs, DEFAULT_LOCK_TIMEOUT_MS);
    this.#now = options.now ?? Date.now;
    this.#sleep = options.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
    this.#atomicWriter = options.atomicWriter ?? DEFAULT_ATOMIC_WRITER;
  }

  async read(): Promise<PersistedSession | null> {
    let info;
    try {
      info = await lstat(this.path);
    } catch (error) {
      if (isNodeError(error, "ENOENT")) return null;
      throw new SessionStoreError("io", "Could not inspect the session file.", { cause: error });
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
      throw new SessionStoreError("io", "Could not read the session file.", { cause: error });
    }
    if (!text.trim()) {
      throw new SessionStoreError("invalid-session", "The session file is empty.");
    }

    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch (error) {
      throw new SessionStoreError("invalid-session", "The session file is not valid JSON.", { cause: error });
    }
    return parsePersistedSession(value);
  }

  async write(session: PersistedSession): Promise<void> {
    assertPersistedSession(session);
    const directory = dirname(this.path);
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw new SessionStoreError("io", "Could not create the session directory.", { cause: error });
    }
    const data = `${JSON.stringify(session, null, 2)}\n`;
    try {
      await this.#atomicWriter(this.path, data);
    } catch (error) {
      if (error instanceof SessionStoreError) throw error;
      throw new SessionStoreError("io", "Could not save the session file.", { cause: error });
    }
    const info = await stat(this.path);
    await this.#ensureOwnerOnly(this.path, info.mode, info.uid);
  }

  async clear(): Promise<void> {
    try {
      await rm(this.path, { force: true });
    } catch (error) {
      throw new SessionStoreError("io", "Could not clear the session file.", { cause: error });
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
      throw new SessionStoreError("io", "Could not create the session directory.", { cause: error });
    }
    const deadline = this.#now() + this.#timeoutMs;
    let delay = 5;
    while (true) {
      try {
        const handle = await open(this.#lockPath, "wx", 0o600);
        try {
          await handle.writeFile(JSON.stringify({ pid: process.pid, at: this.#now() }));
          await handle.sync();
        } catch (error) {
          await handle.close().catch(() => undefined);
          await rm(this.#lockPath, { force: true }).catch(() => undefined);
          throw new SessionStoreError("io", "Could not write the session lock.", { cause: error });
        }
        return async () => {
          await handle.close().catch(() => undefined);
          await rm(this.#lockPath, { force: true }).catch(() => undefined);
        };
      } catch (error) {
        if (error instanceof SessionStoreError) throw error;
        if (!isNodeError(error, "EEXIST")) {
          throw new SessionStoreError("io", "Could not acquire the session lock.", { cause: error });
        }
        if (await this.#breakAbandonedLock()) continue;
        if (this.#now() >= deadline) {
          throw new SessionStoreError("lock-timeout", "Timed out waiting for the session lock.");
        }
        await this.#sleep(delay);
        delay = Math.min(Math.ceil(delay * 1.5), 100);
      }
    }
  }

  async #breakAbandonedLock(): Promise<boolean> {
    let info;
    try {
      info = await lstat(this.#lockPath);
    } catch (error) {
      if (isNodeError(error, "ENOENT")) return true;
      return false;
    }
    const age = this.#now() - info.mtimeMs;
    let abandoned = age > this.#staleMs;
    if (!abandoned) {
      try {
        const lock = JSON.parse(await readFile(this.#lockPath, "utf8")) as { pid?: unknown };
        if (Number.isInteger(lock.pid) && typeof lock.pid === "number") {
          abandoned = !isProcessAlive(lock.pid);
        }
      } catch {
        abandoned = age > 1_000;
      }
    }
    if (!abandoned) return false;

    // Move the stale lock out of the way atomically. If another process wins the race,
    // rename fails with ENOENT and we simply try to acquire again.
    const stalePath = `${this.#lockPath}.stale.${process.pid}.${randomBytes(6).toString("hex")}`;
    try {
      await rename(this.#lockPath, stalePath);
      await rm(stalePath, { force: true });
      return true;
    } catch (error) {
      return isNodeError(error, "ENOENT");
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
        throw new SessionStoreError("permissions", "Could not make the session file owner-only.", {
          cause: error,
        });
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

function isNodeError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === code;
}

function isProcessAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !isNodeError(error, "ESRCH");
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
