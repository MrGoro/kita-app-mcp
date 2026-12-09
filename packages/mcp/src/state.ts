/**
 * P4 private runtime state: the per-installation directory shared by the CLI
 * and the server processes. It holds the private files below:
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
 * The approval ledger adds `approvals.sqlite` here, but only when the
 * approval CLI or a future write flow opens it; the read-only services never
 * create or touch that file.
 *
 * The directory default follows the platform convention of the client;
 * `KITAPLUS_STATE_DIR` overrides it (the container uses `/data`).
 *
 * Creation is atomic: content is written to a private temporary file in the
 * same directory and published with an exclusive link, so a concurrent reader
 * never sees an empty final file and concurrent startups converge on the first
 * published secret. Valid existing secrets are kept unchanged. Every error is
 * a static `CliError` without paths or content.
 */

import { randomBytes } from "node:crypto";
import { chmod, link, lstat, mkdir, open, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { CliError } from "./errors.js";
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
      throw new CliError("KITAPLUS_STATE_DIR must be an absolute path.");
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
 * Opens the state directory. An existing path must be a real directory owned
 * by this user with owner-only permissions, never a symbolic link and never
 * group/world accessible. A newly created directory is exactly 0700. Shared
 * with the approval ledger (`approvals.ts`), which stores its database here
 * only when it is explicitly opened.
 */
export async function ensurePrivateDirectory(stateDir: string): Promise<void> {
  let existed = true;
  try {
    await lstat(stateDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new CliError("The state directory could not be inspected.");
    }
    existed = false;
    try {
      await mkdir(stateDir, { recursive: true, mode: 0o700 });
    } catch {
      throw new CliError("The state directory could not be created.");
    }
  }
  const info = await lstat(stateDir);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new CliError("The state directory must be a real directory, not a symbolic link.");
  }
  if (info.uid !== process.getuid?.()) {
    throw new CliError("The state directory must be owned by the current user.");
  }
  if (info.mode & 0o077) {
    if (existed) {
      throw new CliError("The state directory must be readable by its owner only.");
    }
    // Defeat the process umask for directories we created ourselves.
    await chmod(stateDir, 0o700);
  }
}

/**
 * Reads a private file that this installation created itself. Symlinks and
 * group/world-readable files are rejected; empty files are rejected.
 */
async function readPrivateFile(path: string): Promise<string> {
  const info = await lstat(path);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new CliError("A state file must be a regular file, not a symbolic link.");
  }
  if (info.uid !== process.getuid?.()) {
    throw new CliError("A state file must be owned by the current user.");
  }
  if (info.mode & 0o077) {
    throw new CliError("A state file must be readable by its owner only.");
  }
  const text = await readFile(path, "utf8");
  if (!text.trim()) {
    throw new CliError("A state file is empty.");
  }
  return text.trim();
}

/**
 * Publishes fresh content atomically: the content is written to a private
 * temporary file in the same directory and moved into place with an
 * exclusive link. A concurrent creator wins; this call then reports that the
 * final file already exists and the caller validates the winner's content.
 */
async function publishPrivateFile(path: string, content: string): Promise<boolean> {
  const temp = join(dirname(path), `.${basename(path)}.${randomBytes(8).toString("hex")}.tmp`);
  const handle = await open(temp, "wx", 0o600);
  try {
    await handle.writeFile(`${content}\n`, "utf8");
  } finally {
    await handle.close();
  }
  try {
    await link(temp, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw new CliError("A state file could not be published.");
    }
    return false;
  } finally {
    await rm(temp, { force: true });
  }
}

/**
 * The installation key as a hex string of at least 32 bytes. Created on first
 * use and then shared unchanged by every process of this installation. An
 * existing valid key is kept; an unusable one stops the start-up.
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
    try {
      new MessageTokenCodec(existing);
    } catch {
      throw new CliError("The installation key file does not contain a usable key.");
    }
    return existing;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const key = randomBytes(32).toString("hex");
  await publishPrivateFile(path, key);
  // The first published file wins; a concurrent creator's file is equally valid.
  const winner = await readPrivateFile(path);
  try {
    new MessageTokenCodec(winner);
  } catch {
    throw new CliError("The installation key file does not contain a usable key.");
  }
  return winner;
}

/**
 * The bearer token for the production HTTP endpoint. A file given through
 * `KITAPLUS_MCP_TOKEN_FILE` is only read and validated (a container secret may
 * be owned by another user); otherwise the token lives in the private state
 * directory and is created on first use. Every path enforces the same valid
 * format; an existing file that is too short or malformed is rejected.
 */
export async function loadOrCreateBearerToken(
  stateDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const configured = env.KITAPLUS_MCP_TOKEN_FILE?.trim();
  if (configured) return readConfiguredBearerToken(configured);
  await ensurePrivateDirectory(stateDir);
  const path = bearerTokenPath(stateDir, env);
  try {
    const existing = await readPrivateFile(path);
    if (!TOKEN_PATTERN.test(existing)) {
      throw new CliError("The token file must contain at least 32 base64url characters.");
    }
    return existing;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await publishPrivateFile(path, randomBytes(32).toString("hex"));
  const winner = await readPrivateFile(path);
  if (!TOKEN_PATTERN.test(winner)) {
    throw new CliError("The token file must contain at least 32 base64url characters.");
  }
  return winner;
}

export async function readConfiguredBearerToken(path: string): Promise<string> {
  let token: string;
  try {
    token = (await readFile(path, "utf8")).trim();
  } catch {
    throw new CliError("The configured token file could not be read.");
  }
  if (!TOKEN_PATTERN.test(token)) {
    throw new CliError("The token file must contain at least 32 base64url characters.");
  }
  return token;
}
