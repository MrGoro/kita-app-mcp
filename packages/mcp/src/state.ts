/**
 * P4 private runtime state: the per-installation directory shared by the CLI
 * and the server processes. It holds exactly three private files and nothing
 * else:
 *
 * - `session.json` — the KitaPlus session, written only through
 *   `FileSessionStore` (owner-only mode and cross-process locking).
 * - `installation-key` — the 32-byte key behind the message cursors and
 *   references. It is created once and read by every process that shares the
 *   directory, so references stay usable across CLI and server processes. It
 *   is never part of the session file and never the MCP bearer token.
 * - `mcp-token` — the bearer token for the production HTTP endpoint. In a
 *   container it is usually provided externally through
 *   `KITAPLUS_MCP_TOKEN_FILE` instead.
 *
 * The directory default follows the platform convention of the client;
 * `KITAPLUS_STATE_DIR` overrides it (the container uses `/data`).
 */

import { randomBytes } from "node:crypto";
import { lstat, mkdir, open, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { MessageTokenCodec } from "./message-tokens.js";

export const SESSION_FILE_NAME = "session.json";
export const INSTALLATION_KEY_FILE_NAME = "installation-key";
export const MCP_TOKEN_FILE_NAME = "mcp-token";

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,}$/;

/** Platform default state directory; `KITAPLUS_STATE_DIR` always wins. */
export function resolveStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.KITAPLUS_STATE_DIR?.trim();
  if (configured) {
    if (!isAbsolute(configured)) {
      throw new Error("KITAPLUS_STATE_DIR must be an absolute path.");
    }
    return configured;
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "kitaplus-mcp");
  }
  const stateHome = env.XDG_STATE_HOME?.trim() || join(homedir(), ".local", "state");
  return join(stateHome, "kitaplus-mcp");
}

export function sessionPath(stateDir: string): string {
  return join(stateDir, SESSION_FILE_NAME);
}

export function installationKeyPath(stateDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.KITAPLUS_INSTALLATION_KEY_FILE?.trim();
  return configured || join(stateDir, INSTALLATION_KEY_FILE_NAME);
}

export function bearerTokenPath(stateDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.KITAPLUS_MCP_TOKEN_FILE?.trim();
  return configured || join(stateDir, MCP_TOKEN_FILE_NAME);
}

/**
 * Creates the state directory owner-only if needed. An existing path must be
 * a real directory owned by this user, never a symbolic link.
 */
async function ensurePrivateDirectory(stateDir: string): Promise<void> {
  try {
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
  } catch {
    throw new Error("The state directory could not be created.");
  }
  const info = await lstat(stateDir);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error("The state directory must be a real directory, not a symbolic link.");
  }
  if (info.uid !== process.getuid?.()) {
    throw new Error("The state directory must be owned by the current user.");
  }
}

/**
 * Reads a private file that this installation created itself. Symlinks and
 * group/world-readable files are rejected; the mode is tightened to 0600.
 */
async function readPrivateFile(path: string): Promise<string> {
  const info = await lstat(path);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(`The file ${path} must be a regular file, not a symbolic link.`);
  }
  if (info.uid !== process.getuid?.()) {
    throw new Error(`The file ${path} must be owned by the current user.`);
  }
  if (info.mode & 0o077) {
    throw new Error(`The file ${path} must be readable by its owner only.`);
  }
  const text = await readFile(path, "utf8");
  if (!text.trim()) {
    throw new Error(`The file ${path} is empty.`);
  }
  return text.trim();
}

/**
 * Creates a private file with fresh random content. A concurrent creator wins
 * the race; the loser re-reads and validates the winner's file.
 */
async function createPrivateFile(path: string, content: string): Promise<void> {
  const handle = await open(path, "wx", 0o600).catch(async (error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw new Error(`The file ${path} could not be created.`);
    return undefined;
  });
  if (!handle) return;
  try {
    await handle.writeFile(`${content}\n`, "utf8");
  } finally {
    await handle.close();
  }
}

/**
 * The installation key as a hex string of at least 32 bytes. Created on first
 * use and then shared unchanged by every process of this installation.
 */
export async function loadOrCreateInstallationKey(
  stateDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  await ensurePrivateDirectory(stateDir);
  const path = installationKeyPath(stateDir, env);
  try {
    const existing = await readPrivateFile(path);
    // The codec accepts the same formats; constructing it proves the key is usable.
    new MessageTokenCodec(existing);
    return existing;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw error;
  }
  const key = randomBytes(32).toString("hex");
  await createPrivateFile(path, key);
  return readPrivateFile(path);
}

/**
 * The bearer token for the production HTTP endpoint. A file given through
 * `KITAPLUS_MCP_TOKEN_FILE` is only read and validated (a container secret may
 * be owned by another user); otherwise the token lives in the private state
 * directory and is created on first use.
 */
export async function loadOrCreateBearerToken(
  stateDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const configured = env.KITAPLUS_MCP_TOKEN_FILE?.trim();
  if (configured) {
    const token = (await readFile(configured, "utf8")).trim();
    if (!TOKEN_PATTERN.test(token)) {
      throw new Error("The token file must contain at least 32 base64url characters.");
    }
    return token;
  }
  await ensurePrivateDirectory(stateDir);
  const path = bearerTokenPath(stateDir, env);
  try {
    return await readPrivateFile(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw error;
  }
  await createPrivateFile(path, randomBytes(32).toString("hex"));
  const token = await readPrivateFile(path);
  if (!TOKEN_PATTERN.test(token)) {
    throw new Error(`The file ${path} does not contain a usable bearer token.`);
  }
  return token;
}
