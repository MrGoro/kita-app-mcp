#!/usr/bin/env node
import { chmod, lstat, mkdir, open } from "node:fs/promises";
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
  type CollectionResult,
  type DownloadedAttachment,
  type PersistedSession,
  type SessionStore,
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
  /** Calendar month to compare locally. Defaults to the current month in Europe/Berlin. */
  calendar?: { year: number; month: number };
  /** Testing seam for the calendar month; defaults to the current time. */
  now?: Date;
  io?: Partial<LiveCheckIO>;
}

export interface LiveCheckResult {
  ok: boolean;
  failures: number;
}

interface AttachmentCandidate {
  attachment: AttachmentRef;
}

interface YearMonth {
  year: number;
  month: number;
}

class TerminalRequiredError extends Error {}

const BERLIN_TIME_ZONE = "Europe/Berlin";

const USAGE = `KitaPlus live check (synthetic test suite never calls the real service)

Usage:
  kitaplus-live-check [--session <file>] [--fresh | --session-only]
                      [--calendar <YYYY-MM>]
                      [--save-attachments <private-directory>]
                      [--base-url <loopback-origin>]

The password and one-time code are read without echo. The check prints only fixed status
lines, counts and redacted error codes. It never prints message titles, texts, filenames or
the session contents. The default calendar month is the current month in Europe/Berlin;
use --calendar 2026-12 and --calendar 2027-01 to compare across a month boundary.

The default session path is outside the repository:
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
  const incomplete = (label: string, detail: string) => {
    failures += 1;
    io.output(`[unvollständig] ${label}: ${detail}`);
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

  const tracker = new TrackingSessionStore(new FileSessionStore(options.sessionPath));
  const client = new KitaPlusClient({ sessionStore: tracker, baseUrl: options.baseUrl });

  try {
    let authenticated = false;
    if (options.sessionOnly) {
      const info = await client.getSessionInfo();
      if (info.state === "missing") {
        failed("Sitzung", new ReauthRequiredError("missing-session"));
      } else {
        try {
          await client.getAccountId();
          ok("Sitzung", "vorhandene Sitzung nutzbar");
          authenticated = true;
        } catch (error) {
          failed("Sitzung", error);
        }
      }
    } else {
      const info = options.fresh ? null : await client.getSessionInfo();
      if (info && ["active", "needs-refresh"].includes(info.state)) {
        try {
          await client.getAccountId();
          ok("Sitzung", "vorhandene Sitzung genutzt");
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
          // No session lock is held here or while a one-time code is entered. The client
          // acquires it only inside each login/refresh request.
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

    const calendarMonth = options.calendar ?? berlinYearMonth(options.now ?? new Date());
    await step("Einrichtungen und Kinder", async () => {
      const data = await client.getFacilitiesAndChildren();
      ok("Einrichtungen und Kinder", `${data.children.length} Kinder`);
    });

    await step("Kalender", async () => {
      const month = await client.getCalendarMonth(calendarMonth.year, calendarMonth.month);
      reportCollection(
        `Kalender ${formatYearMonth(calendarMonth)} (${BERLIN_TIME_ZONE})`,
        month,
        ok,
        incomplete,
        hint,
      );
    });

    let boardItems: Awaited<ReturnType<KitaPlusClient["getBoardPosts"]>>["items"] = [];
    await step("Schwarzes Brett", async () => {
      const board = await client.getBoardPosts({ maxPages: 20 });
      boardItems = board.items;
      reportCollection("Schwarzes Brett", board, ok, incomplete, hint);
    });

    let inboxItems: Awaited<ReturnType<KitaPlusClient["getInboxMessages"]>>["items"] = [];
    await step("Postfach", async () => {
      const inbox = await client.getInboxMessages({ maxPages: 20 });
      inboxItems = inbox.items;
      reportCollection("Postfach", inbox, ok, incomplete, hint);
    });

    await checkAttachment("Schwarzes Brett", firstAttachment(boardItems, (item) => item.attachments), "board");
    await checkAttachment(
      "Postfach",
      firstAttachment(inboxItems, (item) => item.message?.attachments ?? []),
      "inbox",
    );

    // Only a write that changed the refresh token while a refresh was in progress counts
    // as an observed rotation. Reusing a still-valid access token is a valid success.
    if (tracker.rotationObserved) {
      ok("Sitzung", "Tokenrotation beobachtet");
    } else if (tracker.refreshAttempted) {
      hint("Sitzung", "Refresh ohne beobachtete Tokenrotation");
    } else {
      ok("Sitzung", "ohne Refresh genutzt");
    }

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
      hint(label, "kein Prüffall (kein Anhang in den gelesenen Seiten)");
      return;
    }
    await step(label, async () => {
      const download = await client.downloadAttachment(source, candidate.attachment.id);
      if (options.saveAttachmentsDir) await saveDownloaded(options.saveAttachmentsDir, download);
      ok(label, `${download.size} Bytes`);
    });
  }
}

/** A store wrapper that observes refresh attempts and actual refresh-token rotation. */
class TrackingSessionStore implements SessionStore {
  readonly #inner: SessionStore;
  #refreshTokenAtStart: string | null = null;
  #refreshAttempted = false;
  #rotationObserved = false;

  constructor(inner: SessionStore) {
    this.#inner = inner;
  }

  get refreshAttempted(): boolean {
    return this.#refreshAttempted;
  }

  get rotationObserved(): boolean {
    return this.#rotationObserved;
  }

  read(): Promise<PersistedSession | null> {
    return this.#inner.read();
  }

  async write(session: PersistedSession): Promise<void> {
    await this.#inner.write(session);
    if (session.refreshState.kind === "in-progress") {
      this.#refreshAttempted = true;
      this.#refreshTokenAtStart = session.tokens.refreshToken;
      return;
    }
    if (
      session.refreshState.kind === "idle" &&
      this.#refreshTokenAtStart !== null &&
      session.tokens.refreshToken !== this.#refreshTokenAtStart
    ) {
      this.#rotationObserved = true;
    }
    this.#refreshTokenAtStart = null;
  }

  async clear(): Promise<void> {
    await this.#inner.clear();
  }

  async withExclusive<T>(operation: () => Promise<T>): Promise<T> {
    return this.#inner.withExclusive(operation);
  }
}

function reportCollection(
  label: string,
  result: CollectionResult<unknown>,
  ok: (label: string, detail?: string) => void,
  incomplete: (label: string, detail: string) => void,
  hint: (label: string, detail: string) => void,
): void {
  if (result.complete === true) {
    ok(label, `${result.items.length} Einträge, vollständig`);
    return;
  }
  if (result.complete === false || result.truncated) {
    incomplete(
      label,
      `${result.items.length} Einträge, ${result.pages.length} Seiten, Abrufgrenze erreicht`,
    );
    return;
  }
  hint(label, "keine Seite gelesen (kein Prüffall)");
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
  await ensurePrivateDirectory(directory);
  const safeName = basename(download.filename)
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 120);
  const stem = `${download.source}-${download.attachmentId}-${safeName || "attachment"}`;
  for (let attempt = 0; attempt < 1_000; attempt += 1) {
    const path = join(directory, attempt === 0 ? stem : `${stem}.${attempt}`);
    let handle;
    try {
      // O_EXCL: never truncate an existing file and never follow a pre-planted symlink.
      handle = await open(path, "wx", 0o600);
    } catch (error) {
      if (isNodeError(error, "EEXIST")) continue;
      throw error;
    }
    try {
      await handle.writeFile(download.bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(path, 0o600).catch(() => undefined);
    return;
  }
  throw new Error("Could not create a unique attachment file.");
}

async function ensurePrivateDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error("The attachment path must be a real directory.");
  }
  if ((info.mode & 0o077) !== 0) await chmod(directory, 0o700);
}

function isNodeError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === code;
}

function redactedCode(error: unknown): string {
  if (error instanceof TerminalRequiredError) return "terminal-required";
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

export interface TerminalPrompterStreams {
  input?: NodeJS.ReadableStream & { isTTY?: boolean };
  output?: NodeJS.WritableStream & { isTTY?: boolean };
}

/**
 * The actual terminal prompter used by the CLI. Password and one-time-code characters are
 * suppressed through readline's output hook and are never written to the output stream.
 */
export function createTerminalPrompter(streams: TerminalPrompterStreams = {}): LiveCheckIO {
  const input = streams.input ?? process.stdin;
  const output = streams.output ?? process.stdout;
  if (!input.isTTY) {
    const requireTerminal = async (): Promise<string> => { throw new TerminalRequiredError(); };
    return {
      prompt: requireTerminal,
      promptHidden: requireTerminal,
      output: (line) => output.write(`${line}\n`),
    };
  }
  const rl = createInterface({
    input,
    output,
    terminal: true,
  });
  let muted = false;
  const writeOutput = (text: string) => {
    if (!muted) output.write(text);
  };
  // Node's internal readline output hook is verified by the CLI pseudo-terminal test.
  (rl as unknown as { _writeToOutput?: (text: string) => void })._writeToOutput = writeOutput;

  return {
    prompt(label: string): Promise<string> {
      return new Promise((resolve) => {
        rl.question(label, (answer) => resolve(answer));
      });
    },
    promptHidden(label: string): Promise<string> {
      output.write(label);
      muted = true;
      return new Promise((resolve) => {
        rl.question("", (answer) => {
          muted = false;
          output.write("\n");
          resolve(answer);
        });
      });
    },
    output(line: string): void {
      output.write(`${line}\n`);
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
  calendar: YearMonth | undefined;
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
    calendar: undefined,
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
    } else if (argument === "--calendar") {
      const value = argv[++index];
      if (!value) throw new Error("--calendar requires a month in YYYY-MM form.");
      options.calendar = parseYearMonth(value);
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  if (options.fresh && options.sessionOnly) {
    throw new Error("--fresh and --session-only cannot be combined.");
  }
  return options;
}

export function parseYearMonth(value: string): YearMonth {
  const match = /^(\d{4})-(\d{2})$/.exec(value);
  if (!match) throw new Error("--calendar requires a month in YYYY-MM form.");
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (!Number.isInteger(year) || year < 1 || year > 9999) {
    throw new Error("--calendar year must be between 1 and 9999.");
  }
  if (!Number.isInteger(month) || month < 1 || month > 12) {
    throw new Error("--calendar month must be between 1 and 12.");
  }
  return { year, month };
}

export function berlinYearMonth(date: Date): YearMonth {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: BERLIN_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
  }).formatToParts(date);
  const year = Number(parts.find((part) => part.type === "year")?.value);
  const month = Number(parts.find((part) => part.type === "month")?.value);
  if (!Number.isInteger(year) || !Number.isInteger(month)) {
    throw new Error("Could not determine the Europe/Berlin calendar month.");
  }
  return { year, month };
}

function formatYearMonth(value: YearMonth): string {
  return `${String(value.year).padStart(4, "0")}-${String(value.month).padStart(2, "0")}`;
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
    ...(parsed.calendar ? { calendar: parsed.calendar } : {}),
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
