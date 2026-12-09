// Stage A host probe tests (docs/implementierung/auftrag-chat-bestaetigung.txt,
// package A): the deterministic reference-client matrix for the disposable
// synthetic confirmation tool. Everything runs against the loopback probe in
// probe-server.mjs with fictional data; no real account, no deployment, no
// external service. The matrix proves accept, decline, cancel, expiry, no
// response, false or invalid response, wrong state and replay.
//
// Run: node --test examples/chat-confirmation-probe/probe.test.mjs
// (also picked up by the workspace-wide `npm test`).

import assert from "node:assert/strict";
import { test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  FAKE_PREVIEW,
  PROBE_TOOL_NAME,
  startProbeServer,
} from "./probe-server.mjs";

// The modern-era `_meta` envelope for hand-built JSON-RPC requests, used for
// the adversarial continuation rounds (expiry, wrong state, replay) that the
// SDK client would never send itself. It travels inside `params._meta` and is
// mirrored by the SEP-2243 standard headers (SEP-2243 presence is validated
// by the entry after era classification).
const PROBE_PROTOCOL_VERSION = "2026-07-28";

function modernEnvelope() {
  return {
    "io.modelcontextprotocol/protocolVersion": PROBE_PROTOCOL_VERSION,
    "io.modelcontextprotocol/clientInfo": { name: "probe-adversarial-client", version: "0.0.1" },
    "io.modelcontextprotocol/clientCapabilities": { elicitation: {} },
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Starts a probe and guarantees its shutdown after the test. */
async function withProbe(t, options = {}) {
  const probe = await startProbeServer(options);
  t.after(() => probe.close());
  return probe;
}

/**
 * Connects the SDK reference client. `elicit` receives every embedded
 * elicitation (captured in memory, never persisted) and returns the scripted
 * ElicitResult. `autoFulfill: false` keeps the multi-round-trip driver off so
 * the raw `input_required` payload surfaces for manual inspection.
 */
async function connectReferenceClient(probe, { autoFulfill = true, elicit } = {}) {
  const seen = [];
  const client = new Client(
    { name: "probe-reference-client", version: "0.0.1" },
    {
      capabilities: { elicitation: {} },
      inputRequired: { autoFulfill },
      // The SDK client defaults to the legacy 2025 handshake; the probe is a
      // strict modern endpoint, so the reference client pins the modern era.
      versionNegotiation: { mode: { pin: PROBE_PROTOCOL_VERSION } },
    },
  );
  client.setRequestHandler("elicitation/create", async (request) => {
    seen.push(request.params);
    return elicit(request.params);
  });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(probe.url), {
      authProvider: { token: async () => probe.token },
    }),
  );
  return { client, seen };
}

async function callProbeTool(client, options = {}) {
  return client.callTool({ name: PROBE_TOOL_NAME, arguments: {} }, options);
}

/** One hand-built modern-era JSON-RPC POST, for adversarial rounds. */
async function rawPost(probe, { method, params, name }) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${probe.token}`,
    "MCP-Protocol-Version": PROBE_PROTOCOL_VERSION,
    "Mcp-Method": method,
  };
  if (name !== undefined) headers["Mcp-Name"] = name;
  const res = await fetch(probe.url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 99, method, params }),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

function rawToolCall(probe, params) {
  return rawPost(probe, {
    method: "tools/call",
    name: PROBE_TOOL_NAME,
    params: { ...params, _meta: modernEnvelope() },
  });
}

/** One manual-mode round that surfaces the raw input_required payload. */
async function firstRound(probe) {
  const { client, seen } = await connectReferenceClient(probe, {
    autoFulfill: false,
    elicit: () => ({ action: "cancel" }),
  });
  const pending = await callProbeTool(client, { allowInputRequired: true });
  await client.close();
  assert.equal(pending.resultType, "input_required");
  assert.equal(typeof pending.requestState, "string");
  assert.equal(seen.length, 0, "the manual round never reaches the elicitation handler");
  return pending;
}

const ACCEPT_INPUT_RESPONSES = {
  confirm: { action: "accept", content: { confirm: true } },
};

// ---------------------------------------------------------------------------
// Protocol and capabilities record
// ---------------------------------------------------------------------------

test("the probe serves the modern 2026-07-28 era with the single synthetic tool", async (t) => {
  const probe = await withProbe(t);

  // server/discover records the protocol record without any handshake: the
  // supported versions and the server capabilities of this endpoint.
  const discover = await rawPost(probe, {
    method: "server/discover",
    params: { _meta: modernEnvelope() },
  });
  assert.equal(discover.status, 200);
  assert.deepEqual(discover.body.error, undefined);
  assert.ok(discover.body.result.supportedVersions.includes(PROBE_PROTOCOL_VERSION));
  assert.ok(discover.body.result.capabilities.tools);

  // The catalog is exactly the one disposable tool.
  const list = await rawPost(probe, {
    method: "tools/list",
    params: { _meta: modernEnvelope() },
  });
  assert.deepEqual(
    list.body.result.tools.map((tool) => tool.name),
    [PROBE_TOOL_NAME],
  );
});

test("auth boundary: the bearer proves possession only, claim-less 2025 initialize is refused as a legacy version", async (t) => {
  const probe = await withProbe(t);

  // Without the bearer token, `/mcp` is unreachable (same rule as production,
  // loopback included). The bearer authenticates *possession* only: any
  // loopback client that holds the token can drive the flow directly, and the
  // Host allowlist is request-shape hardening, not host or human attestation.
  const noToken = await fetch(probe.url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(noToken.status, 401);

  // The endpoint is strict-modern: a claim-less POST (a plain 2025-style
  // `initialize` handshake, i.e. the current production adapter's own wire
  // shape) never reaches the tool layer. Assert the specific legacy refusal:
  // HTTP 400 with JSON-RPC `-32022` naming the requested unsupported version.
  const claimless = await fetch(probe.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${probe.token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "legacy-client", version: "0.0.1" },
      },
    }),
  });
  assert.equal(claimless.status, 400);
  const body = await claimless.json().catch(() => null);
  assert.equal(body?.error?.code, -32022);
  assert.equal(body?.error?.data?.requested, "2025-11-25");
  assert.deepEqual(body?.error?.data?.supported, [PROBE_PROTOCOL_VERSION]);
  assert.equal(probe.sentCount(), 0);
});

// ---------------------------------------------------------------------------
// The acceptance matrix
// ---------------------------------------------------------------------------

test("accept: the explicit form confirmation is the one counted send", async (t) => {
  const probe = await withProbe(t);
  const { client, seen } = await connectReferenceClient(probe, {
    elicit: () => ({ action: "accept", content: { confirm: true } }),
  });

  const result = await callProbeTool(client);
  assert.equal(result.structuredContent.status, "sent");
  assert.equal(result.structuredContent.sentCount, 1);
  assert.deepEqual(result.structuredContent.preview, FAKE_PREVIEW);
  assert.equal(probe.sentCount(), 1);

  // Exactly one elicitation, carrying the readable synthetic details and an
  // explicit form with nothing pre-selected.
  assert.equal(seen.length, 1);
  const [params] = seen;
  // The readable synthetic details: child, variant and the exact price
  // presentation, all present in the form message.
  assert.ok(params.message.includes(FAKE_PREVIEW.childLabel));
  assert.ok(params.message.includes(FAKE_PREVIEW.variantName));
  assert.ok(params.message.includes(FAKE_PREVIEW.priceDisplay));
  assert.ok(params.message.includes(FAKE_PREVIEW.date));
  assert.equal(params.requestedSchema.type, "object");
  assert.deepEqual(params.requestedSchema.required, ["confirm"]);
  assert.equal(params.requestedSchema.properties.confirm.type, "boolean");
  assert.equal(params.requestedSchema.properties.confirm.default, undefined);
  await client.close();
});

test("decline: a declined form never counts", async (t) => {
  const probe = await withProbe(t);
  const { client } = await connectReferenceClient(probe, { elicit: () => ({ action: "decline" }) });

  const result = await callProbeTool(client);
  assert.equal(result.structuredContent.status, "decline");
  assert.equal(result.structuredContent.sentCount, 0);
  assert.equal(probe.sentCount(), 0);
  await client.close();
});

test("cancel: a cancelled form never counts", async (t) => {
  const probe = await withProbe(t);
  const { client } = await connectReferenceClient(probe, { elicit: () => ({ action: "cancel" }) });

  const result = await callProbeTool(client);
  assert.equal(result.structuredContent.status, "cancel");
  assert.equal(result.structuredContent.sentCount, 0);
  assert.equal(probe.sentCount(), 0);
  await client.close();
});

test("no response: an unanswered round surfaces the form and never counts", async (t) => {
  const probe = await withProbe(t);

  // Manual mode: the client shows the pending input request and stops. This
  // is the local stand-in for a user who never answers the form.
  const pending = await firstRound(probe);
  assert.equal(pending.inputRequests.confirm.method, "elicitation/create");
  assert.equal(pending.inputRequests.confirm.params.requestedSchema.required[0], "confirm");
  assert.equal(probe.sentCount(), 0);
});

test("expiry: an echoed state past its TTL is refused before any send", async (t) => {
  const probe = await withProbe(t, { stateTtlSeconds: 1 });
  const pending = await firstRound(probe);

  // The codec rejects a state only once `floor(now)` passes its `exp`
  // (mint-second + ttl), so the wait spans ttl plus one full second boundary.
  await sleep(2600);
  const retry = await rawToolCall(probe, {
    name: PROBE_TOOL_NAME,
    arguments: {},
    inputResponses: ACCEPT_INPUT_RESPONSES,
    requestState: pending.requestState,
  });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.error.code, -32602);
  assert.equal(retry.body.error.data.reason, "invalid_request_state");
  assert.equal(probe.sentCount(), 0);
});

test("wrong state: a tampered requestState is refused before any send", async (t) => {
  const probe = await withProbe(t);
  const pending = await firstRound(probe);

  // Change a signature byte so the test cannot change only base64url padding bits.
  const state = pending.requestState;
  const macStart = state.lastIndexOf(".") + 1;
  const tampered = state.slice(0, macStart) +
    (state[macStart] === "A" ? "B" : "A") + state.slice(macStart + 1);
  const retry = await rawToolCall(probe, {
    name: PROBE_TOOL_NAME,
    arguments: {},
    inputResponses: ACCEPT_INPUT_RESPONSES,
    requestState: tampered,
  });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.error.code, -32602);
  assert.equal(retry.body.error.data.reason, "invalid_request_state");
  assert.equal(probe.sentCount(), 0);
});

test("replay: a consumed continuation cannot count a second send", async (t) => {
  const probe = await withProbe(t);
  const pending = await firstRound(probe);

  // The legitimate accepted continuation counts exactly once.
  const first = await rawToolCall(probe, {
    name: PROBE_TOOL_NAME,
    arguments: {},
    inputResponses: ACCEPT_INPUT_RESPONSES,
    requestState: pending.requestState,
  });
  assert.deepEqual(first.body.error, undefined);
  assert.equal(first.body.result.structuredContent.status, "sent");
  assert.equal(first.body.result.structuredContent.sentCount, 1);

  // The byte-identical replay is refused and changes nothing.
  const replay = await rawToolCall(probe, {
    name: PROBE_TOOL_NAME,
    arguments: {},
    inputResponses: ACCEPT_INPUT_RESPONSES,
    requestState: pending.requestState,
  });
  assert.equal(replay.body.error.code, -32602);
  assert.equal(replay.body.error.data.reason, "invalid_request_state");
  assert.equal(probe.sentCount(), 1);
});

test("false response: an accepted form with confirm false never counts", async (t) => {
  const probe = await withProbe(t);
  const { client } = await connectReferenceClient(probe, {
    elicit: () => ({ action: "accept", content: { confirm: false } }),
  });

  const result = await callProbeTool(client);
  assert.equal(result.structuredContent.status, "not-confirmed");
  assert.equal(result.structuredContent.sentCount, 0);
  assert.equal(probe.sentCount(), 0);
  await client.close();
});

test("invalid response: accepted content that fails the form schema never counts", async (t) => {
  const probe = await withProbe(t);
  const { client } = await connectReferenceClient(probe, {
    elicit: () => ({ action: "accept", content: { confirm: "ja" } }),
  });

  const result = await callProbeTool(client);
  assert.equal(result.structuredContent.status, "invalid-response");
  assert.equal(result.structuredContent.sentCount, 0);
  assert.equal(probe.sentCount(), 0);
  await client.close();
});
