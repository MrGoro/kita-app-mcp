import { randomBytes } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v4";
import { renderConfirmationCard } from "./confirmation-card.js";

export const ACTION_CARD_URI = "ui://kitaplus/action-confirmation-v1.html";
const TOOL = "kita_decide_action_card";
const META = "kitaplus/action-card";
const MIME = "text/html;profile=mcp-app";
type Decision = "confirm" | "decline";
type Settle = (decision: Decision) => Promise<Record<string, unknown>>;

function result(data: Record<string, unknown>) {
  return { structuredContent: data, content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

export function createActionCards() {
  const pending = new Map<string, { expiresAt: number; settle: Settle }>();
  const html = renderConfirmationCard(TOOL, META, false);
  return {
    show(message: string, settle: Settle) {
      const now = Date.now();
      for (const [token, card] of pending) {
        if (card.expiresAt <= now) pending.delete(token);
      }
      if (pending.size >= 32) return result({ status: "card-busy" });
      const token = randomBytes(32).toString("base64url");
      pending.set(token, { expiresAt: now + 5 * 60_000, settle });
      return { ...result({ status: "awaiting-confirmation", message }), _meta: { [META]: { token } } };
    },
    register(server: McpServer) {
      server.registerResource("KitaPlus-Freigabe", ACTION_CARD_URI, { mimeType: MIME }, (uri) => ({
        contents: [{ uri: uri.href, mimeType: MIME, text: html }],
      }));
      server.registerTool(TOOL, {
        title: "KitaPlus-Auftrag entscheiden",
        description: "Erfasst eine ausdrückliche Entscheidung auf der KitaPlus-Freigabekarte.",
        inputSchema: z.strictObject({
          token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
          decision: z.enum(["confirm", "decline"]),
        }),
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
        _meta: { ui: { resourceUri: ACTION_CARD_URI, visibility: ["app"] } },
      }, async ({ token, decision }) => {
        const card = pending.get(token);
        pending.delete(token);
        if (!card || card.expiresAt <= Date.now()) {
          return { ...result({ status: "expired-or-replayed", summary: "Die Freigabe ist abgelaufen oder wurde bereits verarbeitet." }), isError: true };
        }
        try {
          return result(await card.settle(decision));
        } catch {
          return { ...result({ status: "uncertain", summary: "Der Ausgang ist unklar. Prüfe den aktuellen Stand in KitaPlus." }), isError: true };
        }
      });
    },
  };
}
