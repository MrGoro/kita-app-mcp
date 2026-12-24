#!/usr/bin/env node
import { parseArgs } from "node:util";
import { readFileSync } from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { PromptAbortedError, TerminalRequiredError } from "kitaplus-client/prompter";
import { KitaPlusError, TransportError } from "kitaplus-client";
import { CliError } from "./errors.js";
import {
  runApprove,
  runAttachmentDownload,
  runEvents,
  runLogin,
  runMessage,
  runMessages,
  runServeHttp,
  runServeStdio,
  runStatus,
  type CommandContext,
} from "./commands.js";
import { serveFixtures } from "./fixture-http.js";
import { createFixtureServer } from "./fixture-server.js";
import { resolveStateDir } from "./state.js";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

const USAGE = `kitaplus-mcp — lokaler KitaPlus-Lesezugriff und MCP-Dienst

Bedienung:
  kitaplus-mcp login                        Interaktive Anmeldung (Passwort und Einmalcode werden versteckt abgefragt)
  kitaplus-mcp status                       Sitzungsstatus ohne Zugangsdaten zeigen
  kitaplus-mcp events --from D --to D       Termine, Schließtage und Feiertage (D = YYYY-MM-DD, optional --type event|closure|holiday)
  kitaplus-mcp messages                     Mitteilungen suchen (--query, --source all|board|inbox, --from, --to, --limit, --cursor, --attachments)
  kitaplus-mcp message --ref REF            Klartext einer Mitteilung aus einem Listentreffer
  kitaplus-mcp attachment download          Anhangoriginal speichern (--message-ref, --attachment-ref, --out PATH)
  kitaplus-mcp approve --ref REF            Lokalen Freigabeauftrag interaktiv freigeben oder ablehnen (nur mit Terminal)
  kitaplus-mcp serve http                   Produktiven MCP-Dienst (Streamable HTTP) starten
  kitaplus-mcp serve stdio                  Produktiven MCP-Dienst (stdio) starten
  kitaplus-mcp fixture serve|stdio          Synthetischen Fixture-Dienst starten (Transportprüfung ohne Konto)

Gemeinsame Optionen:
  --state-dir DIR   Privater Zustandsordner für Sitzung, Installationsschlüssel und Token (Standard plattformüblich; KITAPLUS_STATE_DIR)
  --base-url URL    Nur synthetische Tests: Loopback-Origin der KitaPlus-API

Umgebungsvariablen des Dienstes: KITAPLUS_BIND_HOST, KITAPLUS_PORT, KITAPLUS_STATE_DIR,
KITAPLUS_MCP_HOSTS, KITAPLUS_MCP_TOKEN_FILE, KITAPLUS_INSTALLATION_KEY_FILE,
KITAPLUS_ABSENCE_TOOLS (1, true oder on; schaltet bei serve http/stdio die opt-in-Tools
kita_prepare_absence und kita_submit_absence frei), KITAPLUS_MEAL_BOOKING_TOOLS (1, true oder
on; schaltet die unabhängigen opt-in-Tools kita_prepare_meal_booking und
kita_submit_meal_booking frei) und KITAPLUS_MEAL_CANCELLATION_TOOLS (1, true oder on für
Einzelstornos). Alle nutzen dasselbe Freigaberegister. Ohne Schreiboptionen bleiben sechs
Lese-Tools. Standard-HTTP und stdio verwenden kitaplus-mcp approve. Mit einem separaten
KITAPLUS_MCP_CONFIRMATION_TOKEN_FILE für den vertrauenswürdigen Host stellt serve http
die Freigabe per MCP-Formular unter /mcp/confirmation bereit.
`;

/** Shared option definitions for every local command. */
const COMMON_OPTIONS = {
  "state-dir": { type: "string" as const },
  "base-url": { type: "string" as const },
};

type CommandOptions = Record<string, { type: "string" | "boolean" }>;

function parseOptions(
  command: string,
  args: string[],
  options: CommandOptions,
): { values: Record<string, string | boolean | undefined> } {
  try {
    return parseArgs({
      args,
      options: { ...COMMON_OPTIONS, ...options },
      strict: true,
      allowPositionals: false,
    });
  } catch (error) {
    throw new CliError(
      `Ungültige Argumente für "${command}". ${error instanceof Error ? error.message : ""}`.trim(),
    );
  }
}

function contextFrom(values: { "state-dir"?: string; "base-url"?: string }): CommandContext {
  return {
    stateDir: values["state-dir"] ?? resolveStateDir(),
    ...(values["base-url"] ? { baseUrl: values["base-url"] } : {}),
  };
}

function required(values: Record<string, string | boolean | undefined>, name: string, command: string): string {
  const value = values[name];
  if (typeof value !== "string" || value === "") {
    throw new CliError(`"${command}" braucht --${name}.`);
  }
  return value;
}

function stringOption(values: Record<string, string | boolean | undefined>, name: string): string | undefined {
  const value = values[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new CliError(`--${name} erwartet einen Wert.`);
  }
  return value;
}

/**
 * Own validation, configuration and typed client errors carry safe messages by
 * construction; anything unexpected stays opaque so no internal detail leaks.
 */
function reportError(error: unknown): string {
  if (error instanceof TerminalRequiredError) {
    return "login und approve brauchen ein interaktives Terminal.";
  }
  if (error instanceof PromptAbortedError) {
    return "Die Eingabe wurde abgebrochen, bevor eine Antwort vollständig war.";
  }
  // Own validation/configuration errors and the typed client errors carry
  // static, safe messages; anything unexpected stays opaque. A transport
  // error may carry a checked OS diagnostic (e.g. ECONNRESET); that code is
  // safe to append because it never contains upstream text.
  if (error instanceof TransportError && error.diagnostic !== undefined) {
    return `${error.message} (${error.diagnostic})`;
  }
  if (error instanceof CliError || error instanceof KitaPlusError) {
    return error.message;
  }
  return "Der Befehl ist fehlgeschlagen.";
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (command === undefined) {
    process.stdout.write(USAGE);
    return;
  }
  if (command === "help" || command === "--help" || command === "-h") {
    process.stdout.write(USAGE);
    return;
  }

  if (command === "login") {
    const { values } = parseOptions(command, rest, {});
    await runLogin(contextFrom(values));
    return;
  }

  if (command === "status") {
    const { values } = parseOptions(command, rest, {});
    await runStatus(contextFrom(values));
    return;
  }

  if (command === "events") {
    const { values } = parseOptions(command, rest, {
      from: { type: "string" },
      to: { type: "string" },
      type: { type: "string" },
    });
    const type = stringOption(values, "type");
    await runEvents(contextFrom(values), {
      from: required(values, "from", command),
      to: required(values, "to", command),
      ...(type === undefined ? {} : { type }),
    });
    return;
  }

  if (command === "messages") {
    const { values } = parseOptions(command, rest, {
      query: { type: "string" },
      source: { type: "string" },
      from: { type: "string" },
      to: { type: "string" },
      limit: { type: "string" },
      cursor: { type: "string" },
      attachments: { type: "boolean" },
    });
    const query = stringOption(values, "query");
    const source = stringOption(values, "source");
    const from = stringOption(values, "from");
    const to = stringOption(values, "to");
    const limit = stringOption(values, "limit");
    const cursor = stringOption(values, "cursor");
    await runMessages(contextFrom(values), {
      ...(query === undefined ? {} : { query }),
      ...(source === undefined ? {} : { source }),
      ...(from === undefined ? {} : { from }),
      ...(to === undefined ? {} : { to }),
      ...(limit === undefined ? {} : { limit }),
      ...(cursor === undefined ? {} : { cursor }),
      ...(values.attachments === undefined ? {} : { attachments: true }),
    });
    return;
  }

  if (command === "message") {
    const { values } = parseOptions(command, rest, { ref: { type: "string" } });
    await runMessage(contextFrom(values), { ref: required(values, "ref", command) });
    return;
  }

  if (command === "attachment") {
    const [action, ...more] = rest;
    if (action !== "download") {
      throw new CliError(`Unbekannter Unterbefehl "${action ?? ""}". Nutzen: kitaplus-mcp attachment download ...`);
    }
    const { values } = parseOptions(command, more, {
      "message-ref": { type: "string" },
      "attachment-ref": { type: "string" },
      out: { type: "string" },
    });
    await runAttachmentDownload(contextFrom(values), {
      messageRef: required(values, "message-ref", command),
      attachmentRef: required(values, "attachment-ref", command),
      out: required(values, "out", command),
    });
    return;
  }

  if (command === "approve") {
    const { values } = parseOptions(command, rest, { ref: { type: "string" } });
    await runApprove(contextFrom(values), { ref: required(values, "ref", command) });
    return;
  }

  if (command === "serve") {
    const [transport, ...more] = rest;
    if (transport === "http") {
      const { values } = parseOptions(command, more, {});
      await runServeHttp(contextFrom(values), version);
      return;
    }
    if (transport === "stdio") {
      const { values } = parseOptions(command, more, {});
      await runServeStdio(contextFrom(values), version);
      return;
    }
    throw new CliError(`Unbekannter Transport "${transport ?? ""}". Nutzen: kitaplus-mcp serve http|stdio.`);
  }

  if (command === "fixture") {
    const [transport, ...extra] = rest;
    if (transport === "serve" && extra.length === 0) {
      const http = await serveFixtures(version);
      const address = http.address();
      console.error(`Fixture server listening on ${JSON.stringify(address)}.`);
      process.once("SIGTERM", () => http.close());
      process.once("SIGINT", () => http.close());
      return;
    }
    if (transport === "stdio" && extra.length === 0) {
      await createFixtureServer(version).connect(new StdioServerTransport());
      return;
    }
    throw new CliError(`Unbekannte Fixture-Bedienung "${transport ?? ""}". Nutzen: kitaplus-mcp fixture serve|stdio.`);
  }

  throw new CliError(`Unbekannter Befehl "${command}".`);
}

try {
  await main();
} catch (error) {
  process.stderr.write(`${reportError(error)}\n`);
  process.exitCode = 1;
}
