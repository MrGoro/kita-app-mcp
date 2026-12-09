import { randomUUID } from "node:crypto";
import {
  acceptedContent,
  CLIENT_CAPABILITIES_META_KEY,
  inputRequired,
  inputResponse,
  PROTOCOL_VERSION_META_KEY,
  type ClientCapabilities,
  type McpServer,
  type RequestStateCodec,
} from "@modelcontextprotocol/server";
import { z } from "zod/v4";
import type { Continuation } from "./production-server.js";

const TOOL_NAME = "kita_test_chat_confirmation";
const OPENAI_FORM = "openai/elicitation";
const PROBE_TTL_MS = 5 * 60_000;
const MAX_PENDING = 32;
const PREVIEW = "Fiktiver Testauftrag: Gemüse-Eintopf (Mittagessen) für Lea Beispiel am Dienstag, 15. Dezember 2026. Preis: 3,85 €. Es wird nichts bei KitaPlus bestellt.";
const answerSchema = z.strictObject({ confirm: z.boolean() });
const formSchema = {
  type: "object" as const,
  properties: { confirm: { type: "boolean" as const, title: "Diesen fiktiven Auftrag bestätigen" } },
  required: ["confirm"],
};

function result(status: string) {
  const data = { status, simulation: true };
  return { structuredContent: data, content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

/** Separate from every KitaPlus service and the approval ledger. */
export function createConfirmationProbe(codec: RequestStateCodec<Continuation>) {
  const pending = new Map<string, number>();
  return (server: McpServer) => {
    server.registerTool(
      TOOL_NAME,
      {
        title: "Chat-Freigabe mit fiktivem Mittagessen testen",
        description:
          "Ausschließlich zur ausdrücklich angefragten Chat-Freigabeprobe. Zeigt ein fiktives Essen im Dialog. " +
          "Die Entscheidung ist eine Simulation ohne KitaPlus-Zugriff. Verwende dieses Werkzeug nie für echte Bestellungen.",
        inputSchema: z.strictObject({ surface: z.enum(["web", "mobile"]) }),
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
      async ({ surface }, { mcpReq }) => {
        // The SDK validates these wire fields but v2.5.0 types the envelope as an empty object.
        const envelope = mcpReq.envelope as {
          [PROTOCOL_VERSION_META_KEY]?: string;
          [CLIENT_CAPABILITIES_META_KEY]?: ClientCapabilities;
        } | undefined;
        const state = mcpReq.requestState<Continuation>();
        const ref = state?.ref ?? `probe-${randomUUID()}`;
        const binding = `${TOOL_NAME}:${surface}`;
        const log = (event: string, fields: Record<string, string | boolean> = {}) => {
          // Only fixed classifications, the selected surface and our fictional run ID.
          console.info(JSON.stringify({
            component: "kitaplus-confirmation-probe", event, surface, run: ref,
            protocol: envelope?.[PROTOCOL_VERSION_META_KEY] ?? "unknown",
            ...fields,
          }));
        };
        if (state !== undefined) {
          if (state.binding !== binding || !ref.startsWith("probe-")) {
            return result("invalid-probe-state");
          }
          const expiresAt = pending.get(ref);
          pending.delete(ref);
          if (expiresAt === undefined || expiresAt <= Date.now()) {
            log("resume-rejected");
            return result("expired-or-replayed");
          }
          const response = inputResponse(mcpReq.inputResponses, "confirm");
          const content = acceptedContent(mcpReq.inputResponses, "confirm", answerSchema);
          let status = "missing-or-invalid-answer";
          if (response.kind === "elicit") {
            if (response.action === "decline" || response.action === "cancel") status = response.action;
            else if (content) status = content.confirm ? "simulated-confirmed" : "not-confirmed";
          }
          log("decision", { status });
          return result(status);
        }

        const capabilities = envelope?.[CLIENT_CAPABILITIES_META_KEY];
        const elicitation = capabilities?.elicitation;
        const standard = elicitation?.form !== undefined || (elicitation !== undefined && Object.keys(elicitation).length === 0);
        const extension: unknown = capabilities?.extensions?.[OPENAI_FORM];
        const openai = typeof extension === "object" && extension !== null && "form" in extension &&
          typeof extension.form === "object" && extension.form !== null && !Array.isArray(extension.form);
        const format = !standard ? "unsupported" : openai ? "openai" : "standard";
        log("capabilities", { standard, openai, format });
        if (!standard) return result("form-not-supported");

        const now = Date.now();
        for (const [run, expiresAt] of pending) {
          if (expiresAt <= now) pending.delete(run);
        }
        if (pending.size >= MAX_PENDING) {
          log("busy");
          return result("probe-busy");
        }
        pending.set(ref, now + PROBE_TTL_MS);
        const requestState = await codec.mint({ ref, binding });
        const confirm = inputRequired.elicit(openai ? {
          message: PREVIEW,
          requestedSchema: { type: "object", properties: {} },
          _meta: {
            [OPENAI_FORM]: { requestedSchema: formSchema },
          },
        } : { message: PREVIEW, requestedSchema: formSchema });
        log("form-requested", { format });
        return inputRequired({ requestState, inputRequests: { confirm } });
      },
    );
  };
}
