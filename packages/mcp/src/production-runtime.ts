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

import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import {
  hostHeaderValidation,
  NodeStreamableHTTPServerTransport,
  originValidation,
} from "@modelcontextprotocol/node";
import { FileSessionStore, KitaPlusClient } from "kitaplus-client";
import { CalendarService } from "./calendar-service.js";
import { MealService } from "./meal-service.js";
import { MessageService } from "./message-service.js";
import { CliError } from "./errors.js";
import { createProductionServer, MAX_ORIGINAL_BYTES } from "./production-server.js";
import {
  loadOrCreateBearerToken,
  loadOrCreateInstallationKey,
  resolveStateDir,
  sessionPath,
} from "./state.js";

/**
 * Conservative cap for one JSON-RPC request body. Requests only carry search
 * filters, opaque cursors and references; the original-bytes limit of
 * `MAX_ORIGINAL_BYTES` governs responses, never requests.
 */
export const MAX_MCP_REQUEST_BYTES = 64 * 1024;

export interface ProductionServices {
  client: KitaPlusClient;
  calendar: CalendarService;
  messages: MessageService;
  meals: MealService;
}

export interface ProductionServicesOptions {
  /** Explicit state directory; defaults to `KITAPLUS_STATE_DIR` or the platform default. */
  stateDir?: string;
  /** Testing override for the API origin. The client still only accepts the official origin or loopback HTTP. */
  baseUrl?: string;
  /** Injectable clock for deterministic service tests. */
  now?: () => number;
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
  return {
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

  const services = await createProductionServices(options, env);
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

    if (req.url !== "/mcp") {
      res.writeHead(404).end();
      return;
    }

    const supplied = Buffer.from(req.headers.authorization ?? "");
    if (supplied.length !== expectedAuthorization.length || !timingSafeEqual(supplied, expectedAuthorization)) {
      res.writeHead(401, { "WWW-Authenticate": "Bearer" }).end();
      return;
    }

    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST" }).end();
      return;
    }

    const mcp = createProductionServer(version, {
      calendar: services.calendar,
      messages: services.messages,
      meals: services.meals,
    });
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
  return http;
}
