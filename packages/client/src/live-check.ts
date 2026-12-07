#!/usr/bin/env node
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  FileSessionStore,
  KitaPlusClient,
  KitaPlusError,
  ReauthRequiredError,
  SessionStateUncertainError,
  type AttachmentRef,
  type DownloadedAttachment,
} from "./index.js";

export interface LiveCheckIO {
  prompt(label: string): Promise<string>;
  promptHidden(label: string): Promise<string>;
  output(line: string): void;
  close?(): void;
}

export interface LiveCheckOptions {
  /** Explicit private session file. Required; the CLI supplies a platform default. */
  sessionPath: string;
  /** Testing/self-hosting override. Production users should leave this at the official origin. */
  baseUrl?: string;
  /** Ignore an existing session and ask for credentials. */
  fresh?: boolean;
  /** Only verify an existing session; never prompt for credentials. */
  sessionOnly?: boolean;
  /** Optional private directory for the two downloaded originals. */
  saveAttachmentsDir?: string;
  io?: Partial<LiveCheckIO>;
}

export interface LiveCheckResult {
  ok: boolean;
  failures: number;
}

interface AttachmentCandidate {
  attachment: AttachmentRef;
}

const USAGE = `KitaPlus live check (synthetic test suite never calls the real service)

Usage:
  kitaplus-live-check [--session <file>] [--fresh | --session-only]
                      [--save-attachments <private-directory>]
                      [--base-url <loopback-origin>]

The password and one-time code are read without echo. The check prints only status
lines and redacted error codes. It never prints message titles, texts, filenames or
the session contents. The default session path is outside the repository:
  macOS:  ~/Library/Application Support/kitaplus/session.json
  Linux:  $XDG_STATE_HOME/kitaplus/session.json (or ~/.local/state/kitaplus/session.json)

--base-url is only for synthetic loopback tests. The real backend origin is fixed.

The real account comparison is performed by the user, not by CI or this repository.`;

/** Run the optional live check against the public client interface. */
export async function runLiveCheck(options: LiveCheckOptions): Promise<LiveCheckResult> {
  const ownedPrompt =
    options.io?.prompt && options.io?.promptHidden ? undefined : createTerminalPrompter();
  const io: LiveCheckIO = {
    prompt: ownedPrompt?.prompt ?? options.io?.prompt ?? (() => Promise.reject(new Error("No prompt available."))),
    promptHidden:
      ownedPrompt?.promptHidden ?? options.io?.promptHidden ?? (() => Promise.reject(new Error("No hidden prompt available."))),
    output: options.io?.output ?? ((line) => process.stdout.write(`${line}\n`)),
    close: options.io?.close ?? (() => ownedPrompt?.close?.()),
  };

  let failures = 0;
  const ok = (label: string, detail?: string) => {
    io.output(`[ok] ${label}${detail ? `: ${detail}` : ""}`);
  };
  const hint = (label: string, detail: string) => {
    io.output(`[hinweis] ${label}: ${detail}`);
  };
  const failed = (label: string, error: unknown) => {
    failures += 1;
    io.output(`[fehler] ${label}: ${redactedCode(error)}`);
  };
  const step = async (label: string, action: () => Promise<void>) => {
    try {
      await action();
    } catch (error) {
      failed(label, error);
    }
  };

  const store = new FileSessionStore(options.sessionPath);
  const client = new KitaPlusClient({ sessionStore: store, baseUrl: options.baseUrl });

  try {
    let authenticated = false;
    if (options.sessionOnly) {
      const info = await client.getSessionInfo();
      if (info.state === "missing") {
        failed("Sitzung", new ReauthRequiredError("missing-session"));
      } else {
        try {
          await client.getAccountId();
          ok("Sitzung", info.state === "active" ? "wiederverwendbar" : "erneuert");
          authenticated = true;
        } catch (error) {
          failed("Sitzung", error);
        }
      }
    } else {
      const info = await client.getSessionInfo();
      if (!options.fresh && ["active", "needs-refresh"].includes(info.state)) {
        try {
          await client.getAccountId();
          ok("Sitzung", "wiederverwendet");
          authenticated = true;
        } catch (error) {
          if (error instanceof ReauthRequiredError || error instanceof SessionStateUncertainError) {
            hint("Sitzung", "gespeicherte Sitzung nicht nutzbar, neue Anmeldung erforderlich");
          } else {
            failed("Sitzung", error);
          }
        }
      }

      if (!authenticated) {
        try {
          const username = (await io.prompt("E-Mail: ")).trim();
          const password = await io.promptHidden("Passwort: ");
          let result = await client.login({ username, password, rememberMe: true });
          if (result.status === "two-factor-required") {
            ok("Anmeldung", `zweiter Faktor erforderlich (${result.challenge.method})`);
            const authCode = await io.promptHidden("Einmalcode: ");
            result = await client.completeTwoFactor({ username, password, authCode, rememberMe: true });
          }
          if (result.status !== "authenticated") {
            throw new ReauthRequiredError("missing-session");
          }
          ok("Anmeldung");
          authenticated = true;
        } catch (error) {
          failed("Anmeldung", error);
        }
      }
    }

    if (!authenticated) {
      return { ok: false, failures: Math.max(failures, 1) };
    }

    const now = new Date();
    await step("Einrichtungen und Kinder", async () => {
      const data = await client.getFacilitiesAndChildren();
      ok("Einrichtungen und Kinder", `${data.children.length} Kinder`);
    });

    await step("Kalender", async () => {
      const month = await client.getCalendarMonth(now.getFullYear(), now.getMonth() + 1);
      ok("Kalender", `${month.items.length} Einträge`);
    });

    let boardItems: Awaited<ReturnType<KitaPlusClient["getBoardPosts"]>>["items"] = [];
    await step("Schwarzes Brett", async () => {
      const board = await client.getBoardPosts({ maxPages: 20 });
      boardItems = board.items;
      ok("Schwarzes Brett", `${board.items.length} Einträge`);
    });

    let inboxItems: Awaited<ReturnType<KitaPlusClient["getInboxMessages"]>>["items"] = [];
    await step("Postfach", async () => {
      const inbox = await client.getInboxMessages({ maxPages: 20 });
      inboxItems = inbox.items;
      ok("Postfach", `${inbox.items.length} Einträge`);
    });

    await checkAttachment("Schwarzes Brett", firstAttachment(boardItems, (item) => item.attachments), "board");
    await checkAttachment(
      "Postfach",
      firstAttachment(inboxItems, (item) => item.message?.attachments ?? []),
      "inbox",
    );

    return { ok: failures === 0, failures };
  } finally {
    io.close?.();
  }

  async function checkAttachment(
    label: string,
    candidate: AttachmentCandidate | null,
    source: "board" | "inbox",
  ): Promise<void> {
    if (!candidate) {
      hint(label, "nicht live prüfbar (kein Anhang in den gelesenen Seiten)");
      return;
    }
    await step(label, async () => {
      const download = await client.downloadAttachment(source, candidate.attachment.id);
      if (options.saveAttachmentsDir) await saveDownloaded(options.saveAttachmentsDir, download);
      ok(label, `${download.size} Bytes, ${download.mimeType}`);
    });
  }
}

function firstAttachment<T>(
  items: T[],
  attachmentsOf: (item: T) => readonly AttachmentRef[],
): AttachmentCandidate | null {
  for (const item of items) {
    const attachment = attachmentsOf(item).find((entry) => entry.isAvailable !== false);
    if (attachment) return { attachment };
  }
  return null;
}

async function saveDownloaded(directory: string, download: DownloadedAttachment): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const safeName = basename(download.filename)
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 120);
  const path = join(directory, `${download.source}-${download.attachmentId}-${safeName || "attachment"}`);
  await writeFile(path, download.bytes, { mode: 0o600 });
  await chmod(path, 0o600);
}

function redactedCode(error: unknown): string {
  if (error instanceof KitaPlusError) {
    const status =
      "status" in error && typeof (error as { status?: unknown }).status === "number"
        ? ` (HTTP ${(error as { status: number }).status})`
        : "";
    const reason =
      "reason" in error && typeof (error as { reason?: unknown }).reason === "string"
        ? `/${(error as { reason: string }).reason}`
        : "";
    return `${error.code}${reason}${status}`;
  }
  return "unexpected";
}

function createTerminalPrompter(): LiveCheckIO {
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: Boolean(process.stdin.isTTY && process.stdout.isTTY),
  });
  let muted = false;
  const writeOutput = (text: string) => {
    if (!muted) process.stdout.write(text);
  };
  // `_writeToOutput` is the stable readline hook used to suppress the echo of typed characters.
  (rl as unknown as { _writeToOutput?: (text: string) => void })._writeToOutput = writeOutput;

  return {
    prompt(label: string): Promise<string> {
      return new Promise((resolve) => {
        rl.question(label, (answer) => resolve(answer));
      });
    },
    promptHidden(label: string): Promise<string> {
      process.stdout.write(label);
      muted = true;
      return new Promise((resolve) => {
        rl.question("", (answer) => {
          muted = false;
          process.stdout.write("\n");
          resolve(answer);
        });
      });
    },
    output(line: string): void {
      process.stdout.write(`${line}\n`);
    },
    close(): void {
      rl.close();
    },
  };
}

function defaultSessionPath(): string {
  const configured = process.env.KITAPLUS_SESSION_FILE?.trim();
  if (configured) return configured;
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "kitaplus", "session.json");
  }
  const stateHome = process.env.XDG_STATE_HOME?.trim() || join(homedir(), ".local", "state");
  return join(stateHome, "kitaplus", "session.json");
}

export interface LiveCheckCliOptions {
  help: boolean;
  sessionPath: string;
  baseUrl: string | undefined;
  fresh: boolean;
  sessionOnly: boolean;
  saveAttachmentsDir: string | undefined;
}

/** Parse the CLI flags without touching the terminal or the network. */
export function parseLiveCheckArgs(argv: string[], defaultSession = defaultSessionPath()): LiveCheckCliOptions {
  const options: LiveCheckCliOptions = {
    help: false,
    sessionPath: defaultSession,
    baseUrl: undefined,
    fresh: false,
    sessionOnly: false,
    saveAttachmentsDir: undefined,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") {
      options.help = true;
    } else if (argument === "--fresh") {
      options.fresh = true;
    } else if (argument === "--session-only") {
      options.sessionOnly = true;
    } else if (argument === "--session") {
      const value = argv[++index];
      if (!value) throw new Error("--session requires a path.");
      options.sessionPath = value;
    } else if (argument === "--base-url") {
      const value = argv[++index];
      if (!value) throw new Error("--base-url requires an origin.");
      options.baseUrl = value;
    } else if (argument === "--save-attachments") {
      const value = argv[++index];
      if (!value) throw new Error("--save-attachments requires a directory.");
      options.saveAttachmentsDir = value;
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  if (options.fresh && options.sessionOnly) {
    throw new Error("--fresh and --session-only cannot be combined.");
  }
  return options;
}

async function main(): Promise<void> {
  let parsed: LiveCheckCliOptions;
  try {
    parsed = parseLiveCheckArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : "Invalid arguments."}\n\n${USAGE}\n`);
    process.exitCode = 2;
    return;
  }
  if (parsed.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  const result = await runLiveCheck({
    sessionPath: parsed.sessionPath,
    ...(parsed.baseUrl ? { baseUrl: parsed.baseUrl } : {}),
    fresh: parsed.fresh,
    sessionOnly: parsed.sessionOnly,
    ...(parsed.saveAttachmentsDir ? { saveAttachmentsDir: parsed.saveAttachmentsDir } : {}),
  });
  if (!result.ok) process.exitCode = 1;
}

function isEntryPoint(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main().catch((error) => {
    process.stderr.write(`[fehler] Live-Check: ${redactedCode(error)}\n`);
    process.exitCode = 1;
  });
}
