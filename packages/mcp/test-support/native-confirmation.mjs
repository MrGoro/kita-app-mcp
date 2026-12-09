import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, createRequestStateCodec } from "@modelcontextprotocol/server";
import { createProductionServer } from "../dist/production-server.js";
import { createActionCards } from "../dist/action-card.js";

const VERSION = "2026-07-28";
const CLIENT = { name: "native-confirmation-test", version: "1.0.0" };
const CAPABILITIES = { elicitation: {} };

export async function nativeConfirmationFixture(t, { ledger, services }, { enableCards = false } = {}) {
  const codec = createRequestStateCodec({ key: randomBytes(32), ttlSeconds: 30 });
  const hostA = randomBytes(16).toString("hex");
  const hostB = randomBytes(16).toString("hex");
  const buildHandler = (hostId, cards = enableCards ? createActionCards() : undefined) => toNodeHandler(createMcpHandler(
    () => createProductionServer("0.1.0-test", {
      ...services,
      ...(hostId ? { trustedConfirmation: { hostId, ledger, codec, cards } } : {}),
    }),
    { legacy: "reject" },
  ), { onerror: () => {} });
  // The trusted contexts here represent two separately authenticated test hosts.
  const authenticated = new Map([
    [`Bearer ${hostA}`, buildHandler("host-a")],
    [`Bearer ${hostB}`, buildHandler("host-b")],
  ]);
  const untrusted = buildHandler();
  const server = createServer((req, res) => {
    void (authenticated.get(req.headers.authorization) ?? untrusted)(req, res);
  });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const url = new URL(`http://127.0.0.1:${server.address().port}/mcp`);

  async function connect({ token = hostA, respond, autoFulfill = true } = {}) {
    const prompts = [];
    const client = new Client(CLIENT, {
      capabilities: CAPABILITIES,
      inputRequired: { autoFulfill },
      versionNegotiation: { mode: { pin: VERSION } },
    });
    client.setRequestHandler("elicitation/create", async ({ params }) => {
      prompts.push(params);
      assert.ok(respond, "A test must explicitly choose a reply to the displayed prompt");
      return respond(params);
    });
    await client.connect(new StreamableHTTPClientTransport(url, {
      ...(token ? { authProvider: { token: async () => token } } : {}),
    }));
    t.after(() => client.close());
    return { client, prompts };
  }

  async function resume(tool, args, requestState, token = hostA) {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": VERSION,
        "Mcp-Method": "tools/call",
        "Mcp-Name": tool,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: tool,
          arguments: args,
          requestState,
          inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": VERSION,
            "io.modelcontextprotocol/clientInfo": CLIENT,
            "io.modelcontextprotocol/clientCapabilities": CAPABILITIES,
          },
        },
      }),
    });
    return response.json();
  }

  return { connect, resume, hostB };
}
