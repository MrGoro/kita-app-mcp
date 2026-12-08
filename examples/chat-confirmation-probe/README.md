# Chat-Confirmation Probe (Stage A, disposable)

Disposable synthetic MCP fixture for the in-chat confirmation (`input_required`)
host flow, per package A of `docs/implementierung/10-chat-bestaetigung.md` and
`docs/implementierung/auftrag-chat-bestaetigung.txt`. Everything here is
throwaway experiment material: one fictional meal preview, one local fake send
counter, no real KitaPlus account, no deployment, nothing persisted. The whole
directory can be deleted after Stage A is reviewed.

## What the probe does

`probe-server.mjs` serves one synthetic tool, `probe_confirm_meal_preview`,
over Streamable HTTP on loopback with the same hardening front as
`packages/mcp/src/production-runtime.ts`:

- bearer token required on every `/mcp` request, loopback included (401 without),
- `Host` allowlist `localhost` / `127.0.0.1` / `[::1]`; no browser `Origin` accepted,
- `POST`-only `/mcp`; token-free, private-data-free `/healthz` and `/readyz`,
- 64 KiB request-body cap, JSON responses, per-request server instances,
- redacted diagnostics: no request bodies, tokens or account data are logged.

The bearer authenticates **possession only**: any loopback client that holds
the token can drive the confirmation flow directly, and the `Host` allowlist
is request-shape hardening, not host or human attestation. There is no trusted
ingress in this probe; trusted ingress stays recorded as unverified.

The tool flow:

1. Round one returns a modern `input_required` result (protocol revision
   2026-07-28) carrying a fixed fictional preview (child "Lea Beispiel
   (fiktiv)", 2026-12-15, "Gemüse-Eintopf", price kept as the exact decimal
   string `3.85`, presented as `3,85 €` per the planning doc) plus an explicit
   form-mode elicitation (`confirm: boolean`, required, nothing pre-selected)
   and a signed, single-use `requestState`.
2. Round two echoes that state plus the client's answer. The `requestState`
   seam verifies HMAC integrity, expiry and single use **before** the handler
   runs; only an accepted elicitation with a schema-valid `confirm: true`
   increments the in-memory fake send counter — exactly once.

## Protocol and capabilities record

Measured against SDK `@modelcontextprotocol/*` 2.4.0 (the installed versions):

- The endpoint serves the **2026-07-28** era only (`server/discover` answers
  `supportedVersions` containing `2026-07-28`; claim-less 2025-style traffic is
  refused because the endpoint runs `legacy: 'reject'`).
- The SDK client pins that era with
  `versionNegotiation: { mode: { pin: "2026-07-28" } }`; the client default is
  the legacy 2025 handshake, which this endpoint (correctly) refuses.
- Client capability needed for the form: `elicitation` (form mode is the
  default for a bare declaration). The `input_required` result embeds
  `inputRequests.confirm` with `method: "elicitation/create"`, `mode: "form"`.
- Client auto-fulfil: `ClientOptions.inputRequired` (default `autoFulfill:
  true`, `maxRounds: 10`) drives the multi-round-trip retry; the answer comes
  from the registered `elicitation/create` request handler. Manual inspection
  mode is per-call `allowInputRequired: true`, which surfaces the raw
  `input_required` result (`resultType`, `inputRequests`, `requestState`).
- Modern-era HTTP requires the SEP-2243 headers `MCP-Protocol-Version` and
  `Mcp-Method` (plus `Mcp-Name` for `tools/call`) and the `_meta` envelope in
  `params`; the tests build those by hand for the adversarial rounds.
- Integrity seam: `createRequestStateCodec` (HMAC, wire shape
  `v1.<payload>.<mac>`, ≥32-byte key) plus a local single-use set. Verify
  failures answer the frozen `-32602` with `data.reason:
  "invalid_request_state"`; no reason detail leaks to the caller. Note the
  codec's expiry check compares `exp` against `floor(now)`, so a state with
  `ttlSeconds: 1` needs a wait of at least ~2.5 s to expire reliably (the
  expiry test sleeps 2.6 s).

No legacy/OpenAI-extension probing was needed: the modern flow worked
end-to-end over the SDK's own transport, so no fallback probe was run.

## Test matrix (all passing)

`probe.test.mjs` — 11 deterministic tests:

| Case | Proven behaviour |
| --- | --- |
| protocol record | `server/discover` + `tools/list` on the strict modern endpoint |
| auth boundary | 401 without token (possession gate only); claim-less 2025 `initialize` refused as a legacy version (`400`, JSON-RPC `-32022`, requested version named) |
| accept | one form, exact details, counter +1, `status: "sent"` |
| decline | `status: "decline"`, counter stays 0 |
| cancel | `status: "cancel"`, counter stays 0 |
| no response | manual mode surfaces `input_required`, no handler call, counter 0 |
| expiry | echoed state past TTL → `-32602`, counter 0 |
| wrong state | tampered MAC → `-32602`, counter 0 |
| replay | byte-identical reuse → `-32602`, counter unchanged |
| false response | accepted with `confirm: false` → `status: "not-confirmed"`, counter 0 |
| invalid response | accepted content failing the schema → `status: "invalid-response"`, counter 0 |

## Run it

```sh
# focused test (also discovered by the workspace-wide suite)
node --test examples/chat-confirmation-probe/probe.test.mjs

# whole workspace (build + all tests)
npm test

# standalone server (loopback). Requires a dedicated PROBE_TOKEN; the token
# is never printed. Generate it without logging it — the shell keeps only the
# command, not the value:
export PROBE_TOKEN="$(openssl rand -hex 32)"
node examples/chat-confirmation-probe/probe-server.mjs
# optional port: PROBE_PORT=8787 node examples/chat-confirmation-probe/probe-server.mjs
```

Stop the standalone server with Ctrl-C. Nothing is written to disk; the token
and the counter live only in process memory. The programmatic test factory
(`startProbeServer`) still mints a random in-memory token for the tests; only
the standalone entry point requires the operator-provided `PROBE_TOKEN` so the
same value can be exported to the private tunnel route below.

## Serving-style statement: probe adapter vs. production adapter

- **The probe is a strict-modern adapter.** Its `/mcp` leg runs the SDK's
  modern per-request entry (`createMcpHandler` + `toNodeHandler`,
  `legacy: 'reject'`): 2026-07-28 envelope claims, `MCP-Protocol-Version` /
  `Mcp-Method` headers and the multi-round-trip driver fields. Claim-less
  2025-style traffic and token-less calls are refused before any tool code
  runs (the "auth boundary" test).
- **The current production adapter serves the 2025 era.** `serveProduction` in
  `packages/mcp/src/production-runtime.ts` wires a per-request `McpServer` over
  `NodeStreamableHTTPServerTransport` answering a 2025-era `initialize`
  handshake without the modern envelope claims or driver fields. This README
  distinguishes the two adapter styles only: **no host-incompatibility run was
  performed** — nothing here claims an actual host was observed failing
  against either adapter.
- **Authentication and isolation of the existing route are unchanged** (bearer
  on every request including loopback, Host/Origin allowlists) — but the bearer
  proves possession only, and trusted ingress of the probe endpoint is
  unverified.
- **Remains to verify:** whether a real ChatGPT host (Web/iOS) negotiates the
  modern era, declares `elicitation`, auto-fulfils the form, and renders the
  confirmation; and whether the private tunnel route below is compatible with
  the strict modern adapter. Both need a manually exposed endpoint.

## Private manual test route (dedicated Secure MCP Tunnel, unverified)

For the manual host check, expose the probe through a **dedicated** Secure MCP
Tunnel using the profile
`examples/chat-confirmation-probe/probe-tunnel.fixture.yaml` (modeled on
`examples/tunnel-client.fixture.yaml`; copy it outside the repository before
use). Key points:

- **Separate and dedicated:** its own tunnel ID on the same host, upstream
  `http://127.0.0.1:8787/mcp` (the standalone probe). The production tunnel
  and the production service stay untouched — no deploy, no extra server code,
  and OAuth stays disabled (`oauth_discovery: disabled`).
- **Internal bearer injection:** the tunnel resolves
  `extra_headers.Authorization` from `PROBE_MCP_AUTHORIZATION` at runtime (an
  `env:` reference). The connector does not receive the static token; the
  probe-only secret proves access to that probe service only (possession —
  not host or human attestation).
- **Same secret on both ends:** run the probe with the matching `PROBE_TOKEN`
  and export `PROBE_MCP_AUTHORIZATION="Bearer ${PROBE_TOKEN}"` in the tunnel's
  operator shell (see "Run it" above; do not echo either value).
- **Loopback checks preserved:** the probe still binds `127.0.0.1` and keeps
  its `Host`/`Origin` allowlist and per-request bearer check; the tunnel is a
  local upstream and changes nothing there.
- **Remains to check:** strict modern compatibility of the tunnel path (era
  negotiation through the connector) has not been verified; no OAuth and no
  extra server code are involved.

## Manual Web + iOS check script (operator-run, unverified here)

Precondition: expose the probe endpoint through the dedicated private Secure
MCP Tunnel route above (no deploy from this repo, no real KitaPlus account
anywhere). Use a throwaway ChatGPT account/session; the connector reaches the
probe through the tunnel, which injects the bearer internally.

For each surface (ChatGPT Web, ChatGPT iOS), perform **exactly one deliberate
confirmation per action**:

1. Connect the probe MCP endpoint and start a chat.
2. Action 1: ask for the tool `probe_confirm_meal_preview`. Expect: the
   preview text (child, date, variant, `3,85 €`) and an explicit confirmation
   prompt. Confirm deliberately once. Expect: a send confirmation and counter
   `sentCount: 1`.
3. Action 2 (same chat): invoke the tool again. Expect: a **fresh**
   confirmation prompt (a new single-use state), then `sentCount: 2`.
4. Negative pass: invoke again and **decline/cancel** the prompt. Expect:
   counter unchanged.

Record per surface:

| Surface | Result |
| --- | --- |
| Local SDK reference client (all 11 matrix tests) | pass |
| Strict modern compatibility via the private tunnel route | unverified (to check) |
| ChatGPT Web | unverified (manual script above) |
| ChatGPT iOS | unverified (manual script above) |
| Trusted ingress (real host path) | unverified — the bearer proves possession only |

## Safety notes

- The probe never touches a real KitaPlus account or the production server.
- No tokens, personal data or raw request bodies are captured or logged.
- Stage A intentionally stops here: production wiring of `input_required`
  (Stage B+) is out of scope and uncommitted work stays untouched.