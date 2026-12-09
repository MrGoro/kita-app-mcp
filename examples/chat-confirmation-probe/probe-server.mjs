// Stage A host probe (docs/implementierung/10-chat-bestaetigung.md, package A):
// a disposable synthetic MCP tool that proves the in-chat confirmation flow
// over the same hardened Streamable HTTP style as the production runtime,
// with fully fictional data and a local fake send counter. Nothing here talks
// to a real KitaPlus account, persists anything, or is part of the production
// server.
//
// The tool:
// - returns one fixed fake meal preview (fictional child, date, variant and
//   the exact decimal price string, rendered as "3,85 €" per the presentation
//   rule of the planning doc, with no float conversion anywhere),
// - requests explicit form input through the modern `input_required` result
//   (protocol revision 2026-07-28) with an embedded form-mode elicitation,
// - increments the local fake send counter exactly once, only after an
//   accepted continuation that carries a valid, unexpired, single-use
//   `requestState` and an accepted elicitation with `confirm: true`.
//
// Serving style: the same hardening front as `production-runtime.ts` (bearer
// token required on every `/mcp` request including loopback — possession
// only, not host or human attestation; Host/Origin allowlist, POST-only
// `/mcp`, token-free `/healthz` and `/readyz`, capped request bodies,
// redacted diagnostics) — but the `/mcp` leg itself uses the SDK's modern
// per-request entry (`createMcpHandler` + `toNodeHandler`) with
// `legacy: 'reject'`. This makes the probe a strict-modern adapter,
// deliberately different from the current production adapter (per-request
// `NodeStreamableHTTPServerTransport` over a 2025-era `initialize`
// handshake). No host-incompatibility run against either adapter was
// performed; the two styles are only distinguished here, see README.md.
//
// Diagnostics stay redacted: no request bodies, no tokens, no account data.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { createMcpHandler, McpServer, acceptedContent, createRequestStateCodec, inputRequired, inputResponse } from "@modelcontextprotocol/server";
import { hostHeaderValidation, originValidation, toNodeHandler } from "@modelcontextprotocol/node";
import { z } from "zod/v4";

/** The fixed synthetic preview. Every value is fictional; no real account data. */
export const FAKE_PREVIEW = Object.freeze({
  childLabel: "Lea Beispiel (fiktiv)",
  facilityName: "Sonnenhof (fiktiv)",
  date: "2026-12-15",
  mealTypeName: "Mittagessen",
  variantName: "Gemüse-Eintopf",
  // Exact decimal string, kept verbatim; no float conversion, no rounding.
  price: "3.85",
  // Presentation rule of the planning doc for the proven parent app only.
  priceDisplay: "3,85 €",
});

export const PROBE_TOOL_NAME = "probe_confirm_meal_preview";

/** The explicit confirmation form; nothing is pre-selected. */
export const confirmationSchema = z.object({
  confirm: z.boolean().describe("Die vorgeschlagene Bestellung ausdrücklich bestätigen."),
});

/** Conservative cap for one JSON-RPC request body, same value as production. */
export const MAX_PROBE_REQUEST_BYTES = 64 * 1024;

function previewMessage() {
  return (
    `Buchen: ${FAKE_PREVIEW.mealTypeName} · ${FAKE_PREVIEW.variantName} für ` +
    `${FAKE_PREVIEW.childLabel} am ${FAKE_PREVIEW.date} in ${FAKE_PREVIEW.facilityName}. ` +
    `Preis laut KitaPlus: ${FAKE_PREVIEW.priceDisplay}. ` +
    `Synthetische Stage-A-Probe ohne echtes KitaPlus-Konto; die Bestätigung wird nur in einem ` +
    `lokalen Zähler bestätigt.`
  );
}

function result(payload) {
  return { structuredContent: payload, content: [{ type: "text", text: JSON.stringify(payload) }] };
}

/**
 * Builds one probe McpServer instance. The `requestState` seam verifies every
 * echoed state before the handler runs: HMAC integrity and expiry come from
 * the SDK codec, and a local single-use set makes each minted continuation
 * consumable exactly once, so a replay after acceptance is refused with the
 * frozen `-32602` instead of counting a second send.
 */
export function createProbeMcpServer({ codec, usedNonces, counters }) {
  const server = new McpServer(
    { name: "chat-confirmation-probe", version: "0.0.1" },
    {
      requestState: {
        verify: async (state, ctx) => {
          // The codec throws fixed opaque reasons ('malformed' | 'mac' |
          // 'expired'); the seam answers -32602 with the frozen public shape.
          const payload = await codec.verify(state, ctx);
          if (usedNonces.has(payload.nonce)) throw new Error("used");
          usedNonces.add(payload.nonce);
          return payload;
        },
      },
    },
  );

  server.registerTool(
    PROBE_TOOL_NAME,
    {
      title: "Synthetische Bestellbestätigung (Probe)",
      description:
        "Wegwerfbare Stage-A-Probe: zeigt eine feste fiktive Mahlzeiten-Vorschau und fordert eine " +
        "ausdrückliche Form-Bestätigung an. Bestätigt wird nur über eine gültige, unverbrauchte " +
        "Fortsetzung; ein lokaler Zähler zählt bestätigte Sends. Keine echten KitaPlus-Daten.",
      inputSchema: z.object({}).strict(),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (_args, ctx) => {
      // Round one: no echoed state. Mint a short-lived, integrity-protected
      // continuation and embed the explicit confirmation form.
      if (ctx.mcpReq.requestState() === undefined) {
        const requestState = await codec.mint({
          tool: PROBE_TOOL_NAME,
          nonce: randomBytes(16).toString("hex"),
        });
        return inputRequired({
          requestState,
          inputRequests: {
            confirm: inputRequired.elicit({
              message: previewMessage(),
              requestedSchema: confirmationSchema,
            }),
          },
        });
      }

      // Round two: the seam has verified (and consumed) the echoed state.
      // Read the client's answer as untrusted input; only an accepted
      // elicitation with a schema-valid `confirm: true` counts as a send.
      const view = inputResponse(ctx.mcpReq.inputResponses, "confirm");
      if (view.kind !== "elicit") {
        return result({ status: "missing-response", sentCount: counters.sent });
      }
      if (view.action !== "accept") {
        return result({ status: view.action, sentCount: counters.sent });
      }
      const content = acceptedContent(ctx.mcpReq.inputResponses, "confirm", confirmationSchema);
      if (content === undefined) {
        return result({ status: "invalid-response", sentCount: counters.sent });
      }
      if (content.confirm !== true) {
        return result({ status: "not-confirmed", sentCount: counters.sent });
      }
      counters.sent += 1;
      return result({ status: "sent", preview: FAKE_PREVIEW, sentCount: counters.sent });
    },
  );

  return server;
}

/**
 * Starts the disposable probe endpoint on loopback. Returns the listening
 * server plus the in-memory handles the tests need (token, fake counter).
 * The token lives only in memory and is never written to disk. The
 * programmatic test factory may mint a random token here; the standalone
 * entry point instead requires a dedicated operator-provided `PROBE_TOKEN`
 * and never prints the value.
 */
export async function startProbeServer(options = {}) {
  const token = options.token ?? randomBytes(32).toString("hex");
  const codec = createRequestStateCodec({
    key: options.key ?? randomBytes(32),
    ttlSeconds: options.stateTtlSeconds ?? 600,
  });
  const usedNonces = new Set();
  const counters = { sent: 0 };

  // Strict modern-only endpoint: 2025-era (claim-less) traffic is rejected.
  // One fresh McpServer per request, like the production runtime's pattern.
  const handler = createMcpHandler(
    () => createProbeMcpServer({ codec, usedNonces, counters }),
    { legacy: "reject", maxRequestBodySize: MAX_PROBE_REQUEST_BYTES },
  );
  const nodeHandler = toNodeHandler(handler, {
    // Redacted diagnostics: request content stays inside the server.
    onerror: () => {},
  });

  const validateHost = hostHeaderValidation(["localhost", "127.0.0.1", "[::1]"]);
  // The endpoint is server-to-server and does not accept browser origins.
  const validateOrigin = originValidation([]);
  const expectedAuthorization = Buffer.from(`Bearer ${token}`);

  const http = createServer(async (req, res) => {
    if (!validateHost(req, res) || !validateOrigin(req, res)) return;
    res.setHeader("Cache-Control", "no-store");

    // Health stays reachable without the token and answers no private data.
    if (req.method === "GET" && (req.url === "/healthz" || req.url === "/readyz")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ status: "ok", mode: "chat-confirmation-probe" }));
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
      res.writeHead(405, { allow: "POST" }).end();
      return;
    }

    await nodeHandler(req, res);
  });

  const listening = once(http, "listening");
  http.listen(options.port ?? 0, "127.0.0.1");
  await listening;

  return {
    http,
    port: http.address().port,
    token,
    url: `http://127.0.0.1:${http.address().port}/mcp`,
    sentCount: () => counters.sent,
    async close() {
      await handler.close?.();
      http.closeAllConnections?.();
      http.close();
      await once(http, "close");
    },
  };
}

// Standalone run: `node examples/chat-confirmation-probe/probe-server.mjs`.
// Requires a dedicated PROBE_TOKEN from the operator's environment and never
// prints it (generate it without logging it, e.g.
// `export PROBE_TOKEN="$(openssl rand -hex 32)"`). Nothing is persisted. A
// manual host check uses the dedicated private tunnel route in README.md.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PROBE_PORT ?? "8787");
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error("PROBE_PORT must be an integer from 0 to 65535.");
    process.exit(1);
  }
  const token = process.env.PROBE_TOKEN;
  if (!token) {
    console.error(
      "PROBE_TOKEN is required for the standalone run (a dedicated probe-only secret;\n" +
        "generate it without logging it, e.g.:\n" +
        '  export PROBE_TOKEN="$(openssl rand -hex 32)"\n' +
        "  node examples/chat-confirmation-probe/probe-server.mjs)",
    );
    process.exit(1);
  }
  const probe = await startProbeServer({ port, token });
  console.log(`chat-confirmation-probe listening on http://127.0.0.1:${probe.port}/mcp`);
  console.log("Synthetic data only. The bearer token stays in process memory and is never printed. Stop with Ctrl-C; no state is written to disk.");
}
