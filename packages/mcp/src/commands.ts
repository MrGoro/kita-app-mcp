/**
 * P4 CLI commands: local login, session status, the four documented read
 * commands and the production server start. Every read command calls the same
 * domain services and publishes the same projections as the MCP tools, so CLI
 * and MCP agree for identical data by construction.
 *
 * Credentials stay out of arguments, environment and output: `login` reads
 * email, password and one-time code through the shared terminal prompter
 * (`kitaplus-client/prompter`), which hides password and code characters and
 * refuses to run without a terminal.
 */

import { open } from "node:fs/promises";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { createTerminalPrompter, TerminalRequiredError } from "kitaplus-client/prompter";
import {
  FileSessionStore,
  KitaPlusClient,
  ReauthRequiredError,
  SessionStateUncertainError,
  type TwoFactorMethod,
} from "kitaplus-client";
import { CliError } from "./errors.js";
import { openApprovalLedger, renderApprovalSummary } from "./approvals.js";
import {
  createProductionServer,
  projectAttachmentMetadata,
  projectCalendarEvents,
  projectFindMessages,
  projectMessageDetail,
} from "./production-server.js";
import {
  createProductionServices,
  absenceToolsEnabled,
  mealBookingToolsEnabled,
  serveProduction,
} from "./production-runtime.js";
import { sessionPath } from "./state.js";
import type { CalendarEventTypeFilter } from "./calendar-service.js";

export interface CommandContext {
  /** Private state directory shared with the server processes. */
  stateDir: string;
  /** Loopback-only testing override for the API origin. */
  baseUrl?: string;
}

function outputJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

const EVENT_TYPES = new Set(["event", "closure", "holiday"]);
const MESSAGE_SOURCES = new Set(["all", "board", "inbox"]);

function eventType(value: string | undefined): CalendarEventTypeFilter | null {
  if (value === undefined) return null;
  if (!EVENT_TYPES.has(value)) {
    throw new CliError(`--type must be one of event, closure, holiday (got "${value}").`);
  }
  return value as CalendarEventTypeFilter;
}

function messageSource(value: string | undefined): "all" | "board" | "inbox" | null {
  if (value === undefined) return null;
  if (!MESSAGE_SOURCES.has(value)) {
    throw new CliError(`--source must be one of all, board, inbox (got "${value}").`);
  }
  return value as "all" | "board" | "inbox";
}

function pageLimit(value: string | undefined): number | null {
  if (value === undefined) return null;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw new CliError(`--limit must be an integer from 1 to 50 (got "${value}").`);
  }
  return limit;
}

/** Interactive login. Password and one-time code are only ever prompted, never passed in. */
export async function runLogin(context: CommandContext): Promise<void> {
  const io = createTerminalPrompter();
  try {
    const services = await createProductionServices(context);
    const client = services.client;

    const info = await client.getSessionInfo();
    if (["active", "needs-refresh"].includes(info.state)) {
      try {
        await client.getAccountId();
        io.output("Die Sitzung ist bereits nutzbar; eine neue Anmeldung ist nicht nötig.");
        return;
      } catch (error) {
        // Only an explicit re-authentication or an uncertain session state
        // justifies a new prompt. Maintenance, transport problems and rate
        // limits leave the stored session untouched: report and stop.
        if (error instanceof ReauthRequiredError || error instanceof SessionStateUncertainError) {
          io.output("Die gespeicherte Sitzung ist nicht mehr nutzbar; neue Anmeldung erforderlich.");
        } else {
          throw new CliError(
            "KitaPlus hat nicht geantwortet oder die Prüfung ist derzeit nicht möglich; " +
              "die gespeicherte Sitzung bleibt unverändert. Bitte später erneut versuchen.",
          );
        }
      }
    }

    const username = (await io.prompt("E-Mail: ")).trim();
    const password = await io.promptHidden("Passwort: ");
    let result = await client.login({ username, password, rememberMe: true });
    if (result.status === "two-factor-required") {
      io.output(twoFactorHint(result.challenge.method));
      const authCode = await io.promptHidden("Einmalcode: ");
      result = await client.completeTwoFactor({ username, password, authCode, rememberMe: true });
    }
    if (result.status !== "authenticated") {
      throw new CliError("Die Anmeldung wurde nicht abgeschlossen.");
    }
    io.output("Anmeldung erfolgreich. Die Sitzung liegt privat im Zustandsordner.");
  } finally {
    io.close?.();
  }
}

/** Human-readable hint for the second-factor method KitaPlus requires. */
function twoFactorHint(method: TwoFactorMethod): string {
  if (method === "totp") {
    return "Zweiter Faktor erforderlich: Bitte den 6-stelligen Code aus deiner Authenticator-App eingeben.";
  }
  if (method === "email-code") {
    return "Zweiter Faktor erforderlich: KitaPlus hat einen Einmalcode per E-Mail geschickt.";
  }
  return "Zweiter Faktor erforderlich: Bitte den Einmalcode eingeben.";
}

/** Safe session status without tokens; never prompts and never logs credentials. */
export async function runStatus(context: CommandContext): Promise<void> {
  const client = new KitaPlusClient({
    sessionStore: new FileSessionStore(sessionPath(context.stateDir)),
    ...(context.baseUrl ? { baseUrl: context.baseUrl } : {}),
  });
  const session = await client.getSessionInfo();
  outputJson({ state_dir: context.stateDir, session });
}

/** `kitaplus-mcp events` — the CLI counterpart of `kita_list_events`. */
export async function runEvents(
  context: CommandContext,
  args: { from: string; to: string; type?: string },
): Promise<void> {
  const services = await createProductionServices(context);
  const result = await services.calendar.listEvents({
    from: args.from,
    to: args.to,
    type: eventType(args.type),
  });
  outputJson(projectCalendarEvents(result));
}

/** `kitaplus-mcp messages` — the CLI counterpart of `kita_find_messages`. */
export async function runMessages(
  context: CommandContext,
  args: {
    query?: string;
    source?: string;
    from?: string;
    to?: string;
    limit?: string;
    cursor?: string;
    attachments?: boolean;
  },
): Promise<void> {
  const services = await createProductionServices(context);
  const result = await services.messages.findMessages({
    query: args.query ?? null,
    hasAttachments: args.attachments ? true : null,
    source: messageSource(args.source),
    from: args.from ?? null,
    to: args.to ?? null,
    limit: pageLimit(args.limit),
    cursor: args.cursor ?? null,
  });
  outputJson(projectFindMessages(result));
}

/** `kitaplus-mcp message` — the CLI counterpart of `kita_get_message`. */
export async function runMessage(context: CommandContext, args: { ref: string }): Promise<void> {
  const services = await createProductionServices(context);
  const result = await services.messages.getMessage({ messageRef: args.ref });
  outputJson(projectMessageDetail(result));
}

/**
 * `kitaplus-mcp attachment download` — the CLI counterpart of
 * `kita_get_attachment`. The original is written byte-identical to a new
 * user-chosen path; an existing file or symbolic link is never overwritten.
 * Only metadata is published.
 */
export async function runAttachmentDownload(
  context: CommandContext,
  args: { messageRef: string; attachmentRef: string; out: string },
): Promise<void> {
  const services = await createProductionServices(context);
  const result = await services.messages.getAttachment({
    messageRef: args.messageRef,
    attachmentRef: args.attachmentRef,
  });
  const handle = await open(args.out, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EEXIST") {
      throw new CliError("Die Zieldatei existiert bereits; bitte einen neuen Pfad wählen.");
    }
    throw new CliError("Die Zieldatei konnte nicht erstellt werden.");
  });
  try {
    await handle.writeFile(Buffer.from(result.bytes));
  } finally {
    await handle.close();
  }
  outputJson({ ...projectAttachmentMetadata(result), path: args.out });
}

/**
 * `kitaplus-mcp approve` — the only human approval path of F2. It fails closed
 * before the ledger is opened unless interactive stdin and a visible terminal
 * output are present, then shows the complete stable summary of one stored
 * proposal. Only an explicit `Ja` or `Nein` decides; any other answer leaves
 * the proposal pending. After a decision — or a replay of an already decided
 * proposal — only the ref and the status are reported, never the raw effect
 * or internal identifiers. Nothing here approves through a reference, a
 * model boolean or a token, and nothing confirms automatically.
 */
export async function runApprove(context: CommandContext, args: { ref: string }): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new TerminalRequiredError();
  }
  const io = createTerminalPrompter();
  try {
    const ledger = await openApprovalLedger(context.stateDir);
    try {
      const current = ledger.get(args.ref);
      if (!current) {
        throw new CliError("Zu dieser Auftragsreferenz ist kein Freigabeauftrag gespeichert.");
      }
      if (current.status !== "proposed") {
        // The decision is final: report ref and status, never decide again.
        outputJson({ ref: current.ref, status: current.status });
        return;
      }
      io.output(renderApprovalSummary(current));
      const answer = (await io.prompt("Diesen Auftrag genau so ausführen? (Ja/Nein): ")).trim();
      const decision =
        answer === "Ja" || answer === "ja" ? "approve" :
        answer === "Nein" || answer === "nein" ? "deny" :
        null;
      if (decision === null) {
        // Only an explicit Ja or Nein decides; anything else leaves the
        // proposal pending.
        throw new CliError("Als Antwort ist nur Ja oder Nein gültig; der Auftrag bleibt offen.");
      }
      const decided = ledger.decide(current.ref, decision);
      outputJson({ ref: decided.ref, status: decided.status });
    } finally {
      ledger.close();
    }
  } finally {
    io.close?.();
  }
}

/** `kitaplus-mcp serve http` — the production Streamable HTTP endpoint. */
export async function runServeHttp(context: CommandContext, version: string): Promise<void> {
  const http = await serveProduction(version, { ...context, env: process.env });
  const address = http.address();
  console.error(`MCP server listening on ${JSON.stringify(address)}.`);
  const shutdown = () => {
    http.closeAllConnections?.();
    http.close();
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}

/** `kitaplus-mcp serve stdio` — the same tool catalog over stdio. */
export async function runServeStdio(context: CommandContext, version: string): Promise<void> {
  // The opt-in flags are read from the process environment, exactly like the
  // HTTP surface; the default catalog stays the six read tools.
  const services = await createProductionServices({
    ...context,
    absence: absenceToolsEnabled(),
    mealBooking: mealBookingToolsEnabled(),
  });
  const server = createProductionServer(version, {
    calendar: services.calendar,
    messages: services.messages,
    meals: services.meals,
    ...(services.absence
      ? { absence: { service: services.absence, authenticatedAccountId: () => services.authenticatedAccountId!() } }
      : {}),
    ...(services.mealBooking
      ? {
          mealBooking: {
            service: services.mealBooking,
            authenticatedAccountId: () => services.authenticatedAccountId!(),
          },
        }
      : {}),
  });
  await server.connect(new StdioServerTransport());
}
