/**
 * P4 production runtime: the one place that wires the private state (session,
 * installation key, bearer token) into the KitaPlus client, the domain
 * services and the reviewed production server factory. The CLI read commands,
 * the Streamable HTTP endpoint and the stdio surface all build their services
 * through `createProductionServices`, so no second tool layer exists.
 *
 * The HTTP endpoint hardens the fixture pattern for production:
 * - The bearer token is required on every `/mcp` request, including loopback.
 * - `Host` and unexpected `Origin` values are rejected before handling.
 * - `/healthz` and `/readyz` answer without the token and without any private
 *   account data.
 * - The JSON-RPC request body is capped well below the response limits:
 *   requests only carry cursors and opaque references.
 * - Diagnostics stay redacted: no request content, no account data, no
 *   secrets are logged.
 */

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import {
  hostHeaderValidation,
  NodeStreamableHTTPServerTransport,
  originValidation,
  toNodeHandler,
} from "@modelcontextprotocol/node";
import { createMcpHandler, createRequestStateCodec } from "@modelcontextprotocol/server";
import { FileSessionStore, KitaPlusClient } from "kitaplus-client";
import { AbsenceService } from "./absence-service.js";
import { openApprovalLedger, type ApprovalLedger } from "./approvals.js";
import { MealBookingService } from "./meal-booking-service.js";
import { CalendarService } from "./calendar-service.js";
import { createActionCards } from "./action-card.js";
import { createConfirmationCardProbe } from "./confirmation-card-probe.js";
import { createConfirmationProbe } from "./confirmation-probe.js";
import { MealService } from "./meal-service.js";
import { MessageService } from "./message-service.js";
import { CliError } from "./errors.js";
import { createProductionServer, MAX_ORIGINAL_BYTES, type Continuation, type ProductionServerServices } from "./production-server.js";
import {
  loadOrCreateBearerToken,
  loadOrCreateInstallationKey,
  readConfiguredBearerToken,
  resolveStateDir,
  sessionPath,
} from "./state.js";

/**
 * Conservative cap for one JSON-RPC request body. Requests only carry search
 * filters, opaque cursors and references; the original-bytes limit of
 * `MAX_ORIGINAL_BYTES` governs responses, never requests.
 */
export const MAX_MCP_REQUEST_BYTES = 64 * 1024;

/** Accepted values of the opt-in write flags; anything else is a startup error. */
const OPT_IN_FLAG_VALUES = new Set(["1", "true", "on"]);

function optInFlagEnabled(env: NodeJS.ProcessEnv, name: string): boolean {
  const value = env[name]?.trim().toLowerCase();
  if (value === undefined || value === "") return false;
  if (!OPT_IN_FLAG_VALUES.has(value)) {
    throw new CliError(`${name} must be 1, true or on (or unset).`);
  }
  return true;
}

/**
 * The opt-in flag for the two absence tools, read from the environment of the
 * CLI or the container. Unset or empty keeps the default six-read catalog;
 * `1`, `true` or `on` enables `kita_prepare_absence` and `kita_submit_absence`.
 * The flag only registers the tools: a send still requires a previously
 * prepared proposal that the private operator approved with
 * `kitaplus-mcp approve` in the same state directory, so no flag ever grants
 * write access to a read-only invocation.
 */
export function absenceToolsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return optInFlagEnabled(env, "KITAPLUS_ABSENCE_TOOLS");
}

/**
 * The independent opt-in flag for the two meal-booking tools. Unset or empty
 * keeps the default six-read catalog; `1`, `true` or `on` enables
 * `kita_prepare_meal_booking` and `kita_submit_meal_booking`. When both
 * write flags are set, both workflows share the one approval ledger of the
 * same state directory. Like the absence flag, this one only registers the
 * tools: a send still requires a prepared proposal that the private operator
 * approved with `kitaplus-mcp approve`.
 */
export function mealBookingToolsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return optInFlagEnabled(env, "KITAPLUS_MEAL_BOOKING_TOOLS");
}

export function mealCancellationToolsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return optInFlagEnabled(env, "KITAPLUS_MEAL_CANCELLATION_TOOLS");
}

export interface ProductionServices {
  client: KitaPlusClient;
  calendar: CalendarService;
  messages: MessageService;
  meals: MealService;
  /**
   * The approval ledger and the enabled write workflows, present only for an
   * explicitly enabled installation. Both opt-ins share the one ledger of the
   * state directory, and the read-only services never open the ledger storage.
   */
  ledger?: ApprovalLedger;
  absence?: AbsenceService;
  /** The isolated meal-booking workflow, present only when its own flag is enabled. */
  mealBooking?: MealBookingService;
  mealCancellation?: MealBookingService;
  /** The authenticated parent account id of the current session. */
  authenticatedAccountId?: () => Promise<number>;
}

export interface ProductionServicesOptions {
  /** Explicit state directory; defaults to `KITAPLUS_STATE_DIR` or the platform default. */
  stateDir?: string;
  /** Testing override for the API origin. The client still only accepts the official origin or loopback HTTP. */
  baseUrl?: string;
  /** Injectable clock for deterministic service tests. */
  now?: () => number;
  /** Build the approval ledger and the absence service; only for an explicitly enabled installation. */
  absence?: boolean;
  /** Build the meal-booking service on the same shared ledger; an independent opt-in. */
  mealBooking?: boolean;
  mealCancellation?: boolean;
}

/**
 * Builds the client, calendar service and message service of one installation.
 * The session is read through the locked file store; the installation key is
 * provisioned in the private state directory once and then shared by every
 * process of that directory, so cursors and references stay usable across CLI
 * and server processes. The key is never part of the session file and never
 * the bearer token.
 */
export async function createProductionServices(
  options: ProductionServicesOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<ProductionServices> {
  const stateDir = options.stateDir ?? resolveStateDir(env);
  const installationKey = await loadOrCreateInstallationKey(stateDir, env);
  const client = new KitaPlusClient({
    sessionStore: new FileSessionStore(sessionPath(stateDir)),
    ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
    // Originals are decoded against the documented handover limit before the
    // bytes leave the client, independent of any HTTP request cap here.
    maxAttachmentBytes: MAX_ORIGINAL_BYTES,
    ...(options.now ? { now: options.now } : {}),
  });
  const services: ProductionServices = {
    client,
    calendar: new CalendarService(client, options.now ? { now: options.now } : {}),
    messages: new MessageService(client, {
      ...(options.now ? { now: options.now } : {}),
      installationKey,
    }),
    meals: new MealService(client, {
      ...(options.now ? { now: options.now } : {}),
      installationKey,
    }),
  };
  if (options.absence || options.mealBooking || options.mealCancellation) {
    // Only the explicitly enabled path opens the ledger storage, and every
    // enabled workflow of this state directory shares the one ledger.
    const ledger = await openApprovalLedger(stateDir, options.now ? { now: options.now } : {});
    services.ledger = ledger;
    if (options.absence) {
      services.absence = new AbsenceService(client, ledger, {
        installationKey,
        ...(options.now ? { now: options.now } : {}),
      });
    }
    if (options.mealBooking || options.mealCancellation) {
      const meals = new MealBookingService(client, ledger, {
        installationKey,
        ...(options.now ? { now: options.now } : {}),
      });
      if (options.mealBooking) services.mealBooking = meals;
      if (options.mealCancellation) services.mealCancellation = meals;
    }
    services.authenticatedAccountId = async () => (await client.getAccountId()).id;
  }
  return services;
}

export function productionToolServices(services: ProductionServices): ProductionServerServices {
  const { calendar, messages, meals, absence, mealBooking, mealCancellation, authenticatedAccountId } = services;
  return {
    calendar, messages, meals,
    ...(absence && authenticatedAccountId ? { absence: { service: absence, authenticatedAccountId } } : {}),
    ...(mealBooking && authenticatedAccountId ? { mealBooking: { service: mealBooking, authenticatedAccountId } } : {}),
    ...(mealCancellation && authenticatedAccountId
      ? { mealCancellation: { service: mealCancellation, authenticatedAccountId } } : {}),
  };
}

export interface ServeProductionOptions extends ProductionServicesOptions {
  env?: NodeJS.ProcessEnv;
}

/**
 * Starts the production MCP endpoint. The returned server is listening; the
 * bearer token is created in the private state directory on first use unless
 * `KITAPLUS_MCP_TOKEN_FILE` provides it.
 */
export async function serveProduction(
  version: string,
  options: ServeProductionOptions = {},
): Promise<Server> {
  const env = options.env ?? process.env;
  const stateDir = options.stateDir ?? resolveStateDir(env);
  const bindHost = env.KITAPLUS_BIND_HOST ?? "127.0.0.1";
  const port = Number(env.KITAPLUS_PORT ?? "3000");
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new CliError("KITAPLUS_PORT must be an integer from 0 to 65535.");
  }

  // Production always requires the bearer token, even on loopback.
  const token = await loadOrCreateBearerToken(stateDir, env);
  const expectedAuthorization = Buffer.from(`Bearer ${token}`);
  const hostTokenFile = env.KITAPLUS_MCP_CONFIRMATION_TOKEN_FILE?.trim();
  const hostToken = hostTokenFile ? await readConfiguredBearerToken(hostTokenFile) : null;
  if (hostToken !== null && (hostToken.length < 43 || hostToken === token)) {
    throw new CliError("Chat confirmation requires a separate private host token of at least 43 base64url characters.");
  }

  const services = await createProductionServices(
    {
      ...options,
      absence: absenceToolsEnabled(env),
      mealBooking: mealBookingToolsEnabled(env),
      mealCancellation: mealCancellationToolsEnabled(env),
    },
    env,
  );
  const toolServices = productionToolServices(services);
  const expectedHostAuthorization = hostToken ? Buffer.from(`Bearer ${hostToken}`) : null;
  let nativeHandler: ReturnType<typeof toNodeHandler> | undefined;
  if (hostToken) {
    const ledger = services.ledger;
    if (!ledger) throw new CliError("Chat confirmation requires at least one enabled write workflow.");
    const installationKey = await loadOrCreateInstallationKey(stateDir, env);
    const key = createHmac("sha256", installationKey).update("kitaplus-native-confirmation/v1\0").update(hostToken).digest();
    const codec = createRequestStateCodec<Continuation>({ key, ttlSeconds: 300 });
    const hostId = createHash("sha256").update(hostToken).digest("hex");
    const registerForm = createConfirmationProbe(codec);
    const registerCard = createConfirmationCardProbe();
    const cards = createActionCards();
    nativeHandler = toNodeHandler(createMcpHandler(
      () => createProductionServer(version, {
        ...toolServices,
        trustedConfirmation: {
          hostId, codec, ledger, cards,
          registerProbe(server) {
            registerForm(server);
            registerCard(server);
          },
        },
      }),
      { legacy: "reject", maxRequestBodySize: MAX_MCP_REQUEST_BYTES },
    ), { onerror: () => {} });
  }
  const extraHosts = env.KITAPLUS_MCP_HOSTS?.split(",").map((host) => host.trim()).filter(Boolean) ?? [];
  const validateHost = hostHeaderValidation(["localhost", "127.0.0.1", "[::1]", ...extraHosts]);
  // The endpoint is server-to-server and does not accept browser origins.
  const validateOrigin = originValidation([]);

  const http = createServer(async (req, res) => {
    if (!validateHost(req, res) || !validateOrigin(req, res)) return;
    res.setHeader("Cache-Control", "no-store");

    // Health stays reachable without the token and answers no private data.
    if (req.method === "GET" && (req.url === "/healthz" || req.url === "/readyz")) {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ status: "ok", mode: "production" }));
      return;
    }

    const native = req.url === "/mcp/confirmation";
    if (native ? !nativeHandler : req.url !== "/mcp") {
      res.writeHead(404).end();
      return;
    }

    const supplied = Buffer.from(req.headers.authorization ?? "");
    const expected = native ? expectedHostAuthorization : expectedAuthorization;
    if (!expected || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      res.writeHead(401, { "WWW-Authenticate": "Bearer" }).end();
      return;
    }

    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST" }).end();
      return;
    }

    if (native && nativeHandler) {
      try {
        await nativeHandler(req, res);
      } catch {
        if (res.headersSent) res.destroy();
        else res.writeHead(500).end();
      }
      return;
    }

    const mcp = createProductionServer(version, toolServices);
    const transport = new NodeStreamableHTTPServerTransport({
      enableJsonResponse: true,
      maxRequestBodySize: MAX_MCP_REQUEST_BYTES,
    });
    const closeMcp = () => {
      void mcp.close().catch(() => console.error("Could not close the MCP request."));
    };
    res.once("close", closeMcp);
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
    } catch {
      // Redacted diagnostics: request content and account data stay inside the server.
      if (res.headersSent) res.destroy();
      else res.writeHead(500).end();
    }
  });

  const listening = once(http, "listening");
  http.listen(port, bindHost);
  await listening;
  // The enabled installation owns the ledger for the lifetime of the endpoint.
  http.once("close", () => services.ledger?.close());
  return http;
}
