import { randomBytes, randomUUID } from "node:crypto";
import { CLIENT_CAPABILITIES_META_KEY, type ClientCapabilities, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v4";
import { renderConfirmationCard } from "./confirmation-card.js";

const CARD_URI = "ui://kitaplus/confirmation-probe-v1.html";
const CARD_MIME = "text/html;profile=mcp-app";
const DECISION_TOOL = "kita_decide_confirmation_card_test";
const CARD_META = "kitaplus/confirmation-card";
const MAX_PENDING = 32;
const TTL_MS = 5 * 60_000;

const preview = {
  child: "Lea Beispiel",
  date: "Dienstag, 15. Dezember 2026",
  meal: "Gemüse-Eintopf (Mittagessen)",
  price: "3,85 €",
};

function result(status: string) {
  const data = { status, simulation: true };
  return { structuredContent: data, content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

/** The card probe has no dependency on the account, KitaPlus client or approval ledger. */
export function createConfirmationCardProbe() {
  const html = renderConfirmationCard(DECISION_TOOL, CARD_META);
  const pending = new Map<string, { run: string; surface: "web" | "mobile"; expiresAt: number }>();
  const log = (event: string, fields: Record<string, string | boolean> = {}) => {
    console.info(JSON.stringify({ component: "kitaplus-confirmation-card-probe", event, ...fields }));
  };
  return (server: McpServer) => {
    server.registerResource("Bestellkartenprobe", CARD_URI, { mimeType: CARD_MIME }, (uri) => {
      log("resource-read");
      return { contents: [{ uri: uri.href, mimeType: CARD_MIME, text: html }] };
    });

    server.registerTool(
      "kita_test_confirmation_card",
      {
        title: "Freigabe einer fiktiven Bestellung per Karte testen",
        description:
          "Zeigt ausschließlich zur ausdrücklich angefragten Freigabeprobe eine Karte mit einer fiktiven Mahlzeit. " +
          "Die Entscheidung erfolgt durch Klick auf der Karte. Diese Simulation greift nicht auf KitaPlus zu.",
        inputSchema: z.strictObject({ surface: z.enum(["web", "mobile"]) }),
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        _meta: { ui: { resourceUri: CARD_URI } },
      },
      ({ surface }, { mcpReq }) => {
        const now = Date.now();
        for (const [token, entry] of pending) {
          if (entry.expiresAt <= now) pending.delete(token);
        }
        if (pending.size >= MAX_PENDING) {
          log("busy", { surface });
          return result("probe-busy");
        }
        const token = randomBytes(32).toString("base64url");
        const run = randomUUID();
        pending.set(token, { run, surface, expiresAt: now + TTL_MS });
        const envelope = mcpReq.envelope as { [CLIENT_CAPABILITIES_META_KEY]?: ClientCapabilities } | undefined;
        const ui = envelope?.[CLIENT_CAPABILITIES_META_KEY]?.extensions?.["io.modelcontextprotocol/ui"] !== undefined;
        log("card-ready", { surface, run, ui });
        const card = result("card-ready");
        return {
          ...card,
          structuredContent: { ...card.structuredContent, preview },
          // Tool-result metadata reaches the iframe without entering model context.
          _meta: { [CARD_META]: { token } },
        };
      },
    );

    server.registerTool(
      DECISION_TOOL,
      {
        title: "Fiktive Entscheidung der Testkarte erfassen",
        description: "Erfasst eine Testentscheidung ausschließlich aus der Bestellkartenprobe.",
        inputSchema: z.strictObject({
          token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
          decision: z.enum(["confirm", "decline"]),
        }),
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        _meta: { ui: { resourceUri: CARD_URI, visibility: ["app"] } },
      },
      ({ token, decision }) => {
        const entry = pending.get(token);
        pending.delete(token);
        if (!entry || entry.expiresAt <= Date.now()) {
          log("decision-rejected");
          return { ...result("expired-or-replayed"), isError: true };
        }
        const status = decision === "confirm" ? "simulated-confirmed" : "decline";
        log("decision", { run: entry.run, surface: entry.surface, status });
        return result(status);
      },
    );
  };
}
