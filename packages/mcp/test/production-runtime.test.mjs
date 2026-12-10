// Production runtime tests: private state (session, installation key, bearer
// token), the hardened Streamable HTTP endpoint and the CLI commands that
// share the same state across processes. Everything runs against synthetic
// loopback HTTP fixtures; no real account is contacted.

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { FileSessionStore } from "kitaplus-client";
import { serveProduction, MAX_MCP_REQUEST_BYTES } from "../dist/production-runtime.js";
import { makeSession, NOW, startServer } from "../../client/test-support/upstream.mjs";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const ACCOUNT = 73_451;

// ---------------------------------------------------------------------------
// Synthetic upstream (shapes follow the existing service tests)
// ---------------------------------------------------------------------------

function entry(id, startdatum) {
  return {
    id,
    einrichtungId: 7,
    name: `Termin ${id}`,
    startdatum,
    enddatum: startdatum,
    istSchliesstag: false,
    istFeiertag: false,
    beschreibung: null,
  };
}

function boardPost(id, datum, anhaenge = []) {
  return {
    id,
    einrichtungId: 10,
    projektgruppeId: null,
    datum,
    titel: `Beitrag ${id}`,
    text: "Synthetischer Beitragstext ohne persönliche Daten.",
    ende: null,
    anhaenge,
  };
}

function attachmentRef(id, name) {
  return { id, name, endung: "pdf", mimeType: "application/pdf", istDateiVorhanden: true };
}

async function startUpstream(state) {
  return startServer((record, response) => {
    const path = record.path;
    if (path === "/benutzer/get_own") {
      // Test seams for the login session probe.
      if (state.maintenance) return sendJson(response, { isWartungAktiv: true }, 503);
      if (state.denyAccount) return sendJson(response, { success: false, message: "denied" }, 401);
      return sendJson(response, { success: true, data: { id: ACCOUNT, vorname: "Synthetic" } });
    }
    if (path === "/app/refresh_token") {
      if (state.denyAccount) return sendJson(response, { success: false, message: "denied" }, 401);
      return sendJson(response, { success: false, message: "unexpected path" }, 404);
    }
    if (path === "/termin/getTermine") {
      const key = `${record.query.year}-${String(Number(record.query.month)).padStart(2, "0")}`;
      const spec = state.calendar[key] ?? { entries: [] };
      return sendJson(response, { data: spec.entries, total: spec.entries.length });
    }
    if (path === "/orga_nachrichten/index") {
      return sendJson(response, { data: state.board.data, total: state.board.data.length });
    }
    if (path === "/nachrichten/getNachrichten") {
      return sendJson(response, { data: [], total: 0 });
    }
    if (path === "/orga_nachrichten/get_file" || path === "/nachrichten/get_file") {
      const id = Number(path.endsWith("get_file") ? record.query.orgAnhangId ?? record.query.anhangId : 0);
      const file = Object.values(state.files).find((candidate) => candidate.id === id);
      if (!file) return sendJson(response, { success: false, message: "unknown attachment" }, 404);
      return sendJson(response, {
        success: true,
        data: Buffer.from(file.bytes).toString("base64"),
        filename: file.filename,
        type: file.mimeType,
      });
    }
    return sendJson(response, { success: false, message: `unexpected path ${path}` }, 404);
  });
}

function sendJson(response, body, status = 200) {
  const payload = Buffer.from(JSON.stringify(body));
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(payload.byteLength),
  });
  response.end(payload);
}

// ---------------------------------------------------------------------------
// State directory and HTTP helpers
// ---------------------------------------------------------------------------

async function tempStateDir() {
  return mkdtemp(join(tmpdir(), "kitaplus-runtime-"));
}

/** Seeds a session the way the CLI login would write it into the state dir. */
async function seedSession(stateDir) {
  await new FileSessionStore(join(stateDir, "session.json")).write(makeSession());
}

function startProduction(stateDir, tokenFile, baseUrl) {
  return serveProduction("9.9.9", {
    stateDir,
    baseUrl,
    now: () => NOW,
    env: { KITAPLUS_MCP_TOKEN_FILE: tokenFile },
  });
}

async function stop(server) {
  server.closeAllConnections?.();
  server.close();
  await once(server, "close");
}

/** One raw JSON-RPC POST against /mcp. */
async function rpc(port, token, body, headers = {}, path = "/mcp") {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  return { status: res.status, headers: res.headers, body: parsed, text };
}

async function callTool(port, token, name, args) {
  const res = await rpc(port, token, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name, arguments: args },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.error, undefined, JSON.stringify(res.body));
  return res.body.result;
}

test("the production form endpoint requires its separate private host credential", async (t) => {
  const dir = await tempStateDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const token = randomBytes(32).toString("base64url");
  const hostToken = randomBytes(32).toString("base64url");
  const tokenFile = join(dir, "regular-token");
  const hostTokenFile = join(dir, "host-token");
  await writeFile(tokenFile, token, { mode: 0o600 });
  await writeFile(hostTokenFile, hostToken, { mode: 0o600 });
  const env = {
    KITAPLUS_PORT: "0", KITAPLUS_MCP_TOKEN_FILE: tokenFile,
    KITAPLUS_ABSENCE_TOOLS: "1", KITAPLUS_MEAL_BOOKING_TOOLS: "1", KITAPLUS_MEAL_CANCELLATION_TOOLS: "1",
  };
  const regular = await serveProduction("9.9.9", { stateDir: dir, env });
  const disabled = await fetch(`http://127.0.0.1:${regular.address().port}/mcp/confirmation`, { method: "POST" });
  assert.equal(disabled.status, 404);
  await stop(regular);
  await assert.rejects(serveProduction("9.9.9", {
    stateDir: dir, env: { ...env, KITAPLUS_MCP_CONFIRMATION_TOKEN_FILE: tokenFile },
  }), /separate private host token/);
  const server = await serveProduction("9.9.9", {
    stateDir: dir, env: { ...env, KITAPLUS_MCP_CONFIRMATION_TOKEN_FILE: hostTokenFile },
  });
  t.after(() => stop(server));
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const [path, credential] of [["/mcp/confirmation", token], ["/mcp", hostToken]]) {
    const response = await fetch(`${base}${path}`, { method: "POST", headers: { authorization: `Bearer ${credential}` } });
    assert.equal(response.status, 401);
  }
  const client = new Client({ name: "trusted-host-test", version: "1.0.0" }, {
    capabilities: { elicitation: {} },
    versionNegotiation: { mode: { pin: "2026-07-28" } },
  });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp/confirmation`), {
    authProvider: { token: async () => hostToken },
  }));
  try {
    const { tools } = await client.listTools();
    const names = tools.map(({ name }) => name).sort();
    assert.deepEqual(names, [
      "kita_book_meal", "kita_book_meals", "kita_cancel_meal", "kita_decide_action_card", "kita_decide_confirmation_card_test", "kita_find_messages", "kita_get_attachment",
      "kita_get_meal_balance", "kita_get_message", "kita_list_events", "kita_list_meal_bookings", "kita_report_absence",
      "kita_test_chat_confirmation", "kita_test_confirmation_card",
    ]);
    const actionDecisionTool = tools.find(({ name }) => name === "kita_decide_action_card");
    assert.deepEqual(actionDecisionTool._meta.ui, { visibility: ["app"] });
    for (const name of ["kita_book_meal", "kita_book_meals", "kita_cancel_meal", "kita_report_absence"]) {
      assert.equal(tools.find((tool) => tool.name === name)._meta.ui.resourceUri,
        "ui://kitaplus/action-confirmation-v1.html");
    }
    await testConfirmationCard(client, tools);
  } finally {
    await client.close();
  }

  const probe = "kita_test_chat_confirmation";
  const version = "2026-07-28";
  const openai = "openai/elicitation";
  async function invokeProbe(capabilities, continuation = {}) {
    const response = await rpc(server.address().port, hostToken, {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: {
        name: probe,
        arguments: { surface: "web" },
        _meta: {
          "io.modelcontextprotocol/protocolVersion": version,
          "io.modelcontextprotocol/clientInfo": { name: "synthetic-client", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": capabilities,
        },
        ...continuation,
      },
    }, { "MCP-Protocol-Version": version, "Mcp-Method": "tools/call", "Mcp-Name": probe }, "/mcp/confirmation");
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(response.body.error, undefined);
    return response.body.result;
  }

  // This production runtime has no saved KitaPlus session.
  const withoutForm = await invokeProbe({ elicitation: { url: {} }, extensions: { [openai]: { form: {} } } });
  assert.deepEqual(withoutForm.structuredContent, { status: "form-not-supported", simulation: true });

  const standard = { elicitation: {} };
  const standardResult = await invokeProbe(standard);
  assert.equal(standardResult.resultType, "input_required", JSON.stringify(standardResult));
  assert.equal(standardResult.inputRequests.confirm.params.requestedSchema.properties.confirm.type, "boolean");

  const extended = { elicitation: { form: {} }, extensions: { [openai]: { form: {} } } };
  const pending = await invokeProbe(extended);
  assert.equal(pending.resultType, "input_required", JSON.stringify(pending));
  const form = pending.inputRequests.confirm.params;
  assert.match(form.message, /Lea Beispiel.*15\. Dezember 2026.*3,85 €/);
  assert.deepEqual(form.requestedSchema, { type: "object", properties: {} });
  assert.equal(form._meta[openai].requestedSchema.properties.confirm.type, "boolean");
  const continuation = {
    requestState: pending.requestState,
    inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
  };
  const results = await Promise.all([invokeProbe(extended, continuation), invokeProbe(extended, continuation)]);
  assert.deepEqual(results.map((result) => result.structuredContent.status).sort(), [
    "expired-or-replayed", "simulated-confirmed",
  ]);
  const declined = await invokeProbe(standard, {
    requestState: standardResult.requestState,
    inputResponses: { confirm: { action: "decline" } },
  });
  assert.equal(declined.structuredContent.status, "decline");
  const fresh = await invokeProbe(standard);
  const cancelled = await invokeProbe(standard, {
    requestState: fresh.requestState,
    inputResponses: { confirm: { action: "cancel" } },
  });
  assert.equal(cancelled.structuredContent.status, "cancel");
});

async function testConfirmationCard(client, tools) {
  const openTool = tools.find(({ name }) => name === "kita_test_confirmation_card");
  const decisionTool = tools.find(({ name }) => name === "kita_decide_confirmation_card_test");
  const uri = openTool._meta.ui.resourceUri;
  assert.deepEqual(decisionTool._meta.ui, { visibility: ["app"] });
  const [resource] = (await client.readResource({ uri })).contents;
  assert.equal(resource.mimeType, "text/html;profile=mcp-app");
  const script = /<script>([\s\S]+)<\/script>/.exec(resource.text)?.[1];
  assert.ok(script);

  for (const [decision, expected] of [["confirm", "simulated-confirmed"], ["decline", "decline"]]) {
    const result = await client.callTool({ name: openTool.name, arguments: { surface: "web" } });
    const token = result._meta["kitaplus/confirmation-card"].token;
    assert.ok(token);
    assert.equal(JSON.stringify(result.content).includes(token), false);
    assert.equal(JSON.stringify(result.structuredContent).includes(token), false);

    const outbound = [];
    const elements = new Map();
    const parent = { postMessage: (message) => outbound.push(JSON.parse(JSON.stringify(message))) };
    const button = {
      disabled: true,
      dataset: { decision },
      addEventListener(_type, listener) { this.click = listener; },
    };
    let receive;
    runInNewContext(script, {
      window: { parent, addEventListener: (_type, listener) => { receive = listener; } },
      document: {
        body: { offsetHeight: 160 },
        documentElement: { clientWidth: 350 },
        querySelectorAll: () => [button],
        getElementById(id) {
          if (!elements.has(id)) elements.set(id, {});
          return elements.get(id);
        },
      },
      ResizeObserver: class { observe() {} },
      setTimeout: () => 1,
      clearTimeout: () => {},
    });
    const deliver = (data) => receive({ source: parent, data: { jsonrpc: "2.0", ...data } });
    assert.equal(outbound[0].method, "ui/initialize");
    deliver({ id: 1, result: {} });
    assert.equal(outbound[1].method, "ui/notifications/initialized");
    assert.equal(button.disabled, true);
    deliver({ method: "ui/notifications/tool-result", params: result });
    assert.equal(elements.get("price").textContent, "3,85 €");
    button.click({ isTrusted: false });
    assert.equal(outbound.filter(({ method }) => method === "tools/call").length, 0);
    button.click({ isTrusted: true });
    button.click({ isTrusted: true });
    const [submission, duplicate] = outbound.filter(({ method }) => method === "tools/call");
    assert.equal(duplicate, undefined);
    assert.deepEqual(submission.params, { name: decisionTool.name, arguments: { token, decision } });

    const settled = await client.callTool(submission.params);
    assert.equal(settled.structuredContent.status, expected);
    deliver({ id: submission.id, result: settled });
    assert.equal(elements.get("status").textContent, decision === "confirm" ? "Test bestätigt." : "Test abgelehnt.");
    const replay = await client.callTool(submission.params);
    assert.equal(replay.isError, true);
    assert.equal(replay.structuredContent.status, "expired-or-replayed");
  }
}

function spawnCli(args, { stdin } = {}) {
  const child = spawn(process.execPath, [CLI, ...args], { stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const done = once(child, "exit").then(([code, signal]) => ({ code, signal, stdout, stderr }));
  if (stdin !== undefined) {
    child.stdin.end(stdin);
  } else {
    child.stdin.end();
  }
  return done;
}

// ---------------------------------------------------------------------------
// HTTP hardening
// ---------------------------------------------------------------------------

test("the production endpoint requires the bearer token even on loopback", async (t) => {
  const stateDir = await tempStateDir();
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const tokenFile = join(stateDir, "supplied-token");
  const token = randomBytes(32).toString("hex");
  await writeFile(tokenFile, `${token}\n`, { mode: 0o600 });
  await seedSession(stateDir);
  const upstream = await startUpstream({ calendar: {}, board: { data: [] }, files: {} });
  t.after(() => upstream.close());
  const server = await startProduction(stateDir, tokenFile, upstream.baseUrl);
  t.after(() => stop(server));
  const { port } = server.address();

  // Health answers without the token and without any private account data.
  for (const path of ["/healthz", "/readyz"]) {
    const res = await fetch(`http://127.0.0.1:${port}${path}`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, "ok");
    assert.equal(body.mode, "production");
    assert.equal(JSON.stringify(body).includes(String(ACCOUNT)), false);
  }

  // Every /mcp request needs the exact bearer token, loopback included.
  const missing = await rpc(port, undefined, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(missing.status, 401);
  assert.equal(missing.headers.get("www-authenticate"), "Bearer");
  const wrong = await rpc(port, randomBytes(32).toString("hex"), {
    jsonrpc: "2.0", id: 1, method: "tools/list",
  });
  assert.equal(wrong.status, 401);

  // With the token the endpoint serves the reviewed tool catalog.
  const list = await rpc(port, token, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(list.status, 200);
  const names = list.body.result.tools.map((tool) => tool.name);
  assert.deepEqual(names.sort(), [
    "kita_find_messages",
    "kita_get_attachment",
    "kita_get_meal_balance",
    "kita_get_message",
    "kita_list_events",
    "kita_list_meal_bookings",
  ]);

  // Non-POST methods are refused after authentication.
  const wrongMethod = await new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, method: "GET", path: "/mcp", headers: { authorization: `Bearer ${token}` } },
      (res) => { res.resume(); resolve(res.statusCode); },
    );
    req.on("error", reject);
    req.end();
  });
  assert.equal(wrongMethod, 405);

  // Unknown paths stay unknown.
  const unknown = await fetch(`http://127.0.0.1:${port}/token`, {
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(unknown.status, 404);
});

test("the production endpoint rejects foreign Host and Origin before handling", async (t) => {
  const stateDir = await tempStateDir();
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const tokenFile = join(stateDir, "supplied-token");
  const token = randomBytes(32).toString("hex");
  await writeFile(tokenFile, `${token}\n`, { mode: 0o600 });
  await seedSession(stateDir);
  const upstream = await startUpstream({ calendar: {}, board: { data: [] }, files: {} });
  t.after(() => upstream.close());
  const server = await startProduction(stateDir, tokenFile, upstream.baseUrl);
  t.after(() => stop(server));
  const { port } = server.address();

  const send = (headers) =>
    new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port,
          method: "POST",
          path: "/mcp",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
            ...headers,
          },
        },
        (res) => { res.resume(); resolve(res.statusCode); },
      );
      req.on("error", reject);
      req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
    });

  // A foreign Host header never reaches the handler (DNS rebinding guard).
  const foreignHost = await send({ Host: "evil.example" });
  assert.ok(foreignHost >= 400, `expected a rejection, got ${foreignHost}`);

  // Server-to-server: any Origin, even loopback, is refused.
  const withOrigin = await send({ Origin: "http://127.0.0.1" });
  assert.ok(withOrigin >= 400, `expected a rejection, got ${withOrigin}`);

  // Health stays reachable without Host tricks.
  const health = await fetch(`http://127.0.0.1:${port}/healthz`);
  assert.equal(health.status, 200);

  // No request content is reflected anywhere in the responses.
  assert.equal(upstream.requests.length, 0, "rejected requests never reach the upstream");
});

test("the JSON-RPC request body is capped independently of the file limit", async (t) => {
  const stateDir = await tempStateDir();
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const tokenFile = join(stateDir, "supplied-token");
  const token = randomBytes(32).toString("hex");
  await writeFile(tokenFile, `${token}\n`, { mode: 0o600 });
  await seedSession(stateDir);
  const upstream = await startUpstream({ calendar: {}, board: { data: [] }, files: {} });
  t.after(() => upstream.close());
  const server = await startProduction(stateDir, tokenFile, upstream.baseUrl);
  t.after(() => stop(server));
  const { port } = server.address();

  const oversized = "x".repeat(MAX_MCP_REQUEST_BYTES + 1024);
  const res = await rpc(port, token, {
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "kita_find_messages", arguments: { query: oversized } },
  });
  assert.equal(res.status, 413);
});

// ---------------------------------------------------------------------------
// Shared private state across processes, restart survival, byte equality
// ---------------------------------------------------------------------------

test("CLI and server share one session and one installation key across processes", async (t) => {
  const stateDir = await tempStateDir();
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const tokenFile = join(stateDir, "supplied-token");
  const token = randomBytes(32).toString("hex");
  await writeFile(tokenFile, `${token}\n`, { mode: 0o600 });
  // The session as the CLI login would have written it.
  await seedSession(stateDir);

  const ORIGINAL = Buffer.concat([
    randomBytes(96 * 1024),
    Buffer.from("%PDF-1.4 synthetic original\n"),
    randomBytes(32 * 1024),
  ]);
  const upstream = await startUpstream({
    calendar: { "2027-01": { entries: [entry(42, "2027-01-11T18:30:00")] } },
    board: { data: [boardPost(5, "2027-01-14T09:00:00", [attachmentRef(9, "Bericht")])] },
    files: { report: { id: 9, bytes: ORIGINAL, filename: "Bericht.pdf", mimeType: "application/pdf" } },
  });
  t.after(() => upstream.close());

  // A server process serves the session over the hardened endpoint.
  const server = await startProduction(stateDir, tokenFile, upstream.baseUrl);
  const { port } = server.address();

  const events = await callTool(port, token, "kita_list_events", {
    from: "2027-01-01",
    to: "2027-01-31",
  });
  assert.equal(events.structuredContent.items.length, 1);
  assert.equal(events.structuredContent.items[0].title, "Termin 42");

  const search = await callTool(port, token, "kita_find_messages", { source: "board" });
  const hit = search.structuredContent.hits[0];
  const download = await callTool(port, token, "kita_get_attachment", {
    message_ref: hit.message_ref,
    attachment_ref: hit.attachments[0].attachment_ref,
  });
  const blob = download.content.find((block) => block.type === "resource").resource.blob;
  assert.deepEqual(Buffer.from(blob, "base64"), ORIGINAL, "the original arrives byte-identical");

  // The first process provisioned the installation key privately.
  const keyPath = join(stateDir, "installation-key");
  const keyInfo = await stat(keyPath);
  assert.equal(keyInfo.mode & 0o777, 0o600);
  const key = (await readFile(keyPath, "utf8")).trim();
  const sessionText = await readFile(join(stateDir, "session.json"), "utf8");
  assert.equal(sessionText.includes(key), false, "the session file never carries the installation key");
  assert.equal(sessionText.includes(token), false, "the session file never carries the bearer token");
  assert.notEqual(key, token);
  const keyBefore = await readFile(keyPath);

  await stop(server);

  // A separate CLI process reuses the same session and the same key.
  const downloadPath = join(stateDir, "downloaded.pdf");
  const cli = await spawnCli([
    "attachment", "download",
    "--state-dir", stateDir,
    "--base-url", upstream.baseUrl,
    "--message-ref", hit.message_ref,
    "--attachment-ref", hit.attachments[0].attachment_ref,
    "--out", downloadPath,
  ]);
  assert.equal(cli.code, 0, cli.stderr);
  const written = await readFile(downloadPath);
  assert.deepEqual(written, ORIGINAL, "the CLI writes the original byte-identical");
  assert.equal((await stat(downloadPath)).mode & 0o777, 0o600);

  const cliEvents = await spawnCli([
    "events",
    "--state-dir", stateDir,
    "--base-url", upstream.baseUrl,
    "--from", "2027-01-01",
    "--to", "2027-01-31",
  ]);
  assert.equal(cliEvents.code, 0, cliEvents.stderr);
  assert.equal(JSON.parse(cliEvents.stdout).items[0].title, "Termin 42");

  // The key survived both processes unchanged.
  assert.deepEqual(await readFile(keyPath), keyBefore);

  // A restarted server process keeps working with the same session and token.
  const restarted = await startProduction(stateDir, tokenFile, upstream.baseUrl);
  t.after(() => stop(restarted));
  const afterRestart = await callTool(restarted.address().port, token, "kita_list_events", {
    from: "2027-01-01",
    to: "2027-01-31",
  });
  assert.equal(afterRestart.structuredContent.items.length, 1);
});

test("status reports the session without ever asking for credentials", async (t) => {
  const stateDir = await tempStateDir();
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await seedSession(stateDir);

  const status = await spawnCli(["status", "--state-dir", stateDir]);
  assert.equal(status.code, 0, status.stderr);
  const parsed = JSON.parse(status.stdout);
  assert.equal(parsed.session.state, "active");
  assert.equal(parsed.state_dir, stateDir);
  // Token material never appears in the status output.
  assert.equal(status.stdout.includes("refresh-token-old"), false);
  assert.equal(/"accessToken":/.test(status.stdout), false);
  assert.equal(/"refreshToken":/.test(status.stdout), false);
});

// ---------------------------------------------------------------------------
// Credential handling
// ---------------------------------------------------------------------------

test("login refuses a non-terminal stdin and never echoes credentials", async (t) => {
  const stateDir = await tempStateDir();
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const PASSWORD = "sup3r-s3cret-pipe-password";

  const result = await spawnCli(["login", "--state-dir", stateDir], { stdin: `${PASSWORD}\n123456\n` });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Terminal/i);
  const combined = `${result.stdout}\n${result.stderr}`;
  assert.equal(combined.includes(PASSWORD), false, "the piped password must never appear in the output");
  assert.equal(combined.includes("123456"), false, "the piped one-time code must never appear in the output");
});

// ---------------------------------------------------------------------------
// Private state review regressions (token format, atomic publication, safety)
// ---------------------------------------------------------------------------

test("the local mcp-token path enforces the same format on every path", async (t) => {
  const stateDir = await tempStateDir();
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const tokenPath = join(stateDir, "mcp-token");

  // A short token stored privately must not enable bearer auth.
  await writeFile(tokenPath, "short-token\n", { mode: 0o600 });
  await assert.rejects(
    serveProduction("9.9.9", { stateDir, now: () => NOW, env: {} }),
    /token/i,
  );
  assert.equal((await readFile(tokenPath, "utf8")).trim(), "short-token", "the invalid file stays untouched");

  // A valid existing secret is preserved unchanged by a start-up.
  const valid = randomBytes(32).toString("hex");
  await writeFile(tokenPath, `${valid}\n`, { mode: 0o600 });
  const server = await serveProduction("9.9.9", { stateDir, now: () => NOW, env: { KITAPLUS_PORT: "0" } });
  assert.equal((await readFile(tokenPath, "utf8")).trim(), valid);
  await stop(server);

  // Concurrent start-ups converge on one privately published token file.
  const fresh = await tempStateDir();
  t.after(() => rm(fresh, { recursive: true, force: true }));
  const servers = await Promise.all([
    serveProduction("9.9.9", { stateDir: fresh, now: () => NOW, env: { KITAPLUS_PORT: "0" } }),
    serveProduction("9.9.9", { stateDir: fresh, now: () => NOW, env: { KITAPLUS_PORT: "0" } }),
  ]);
  t.after(() => Promise.all(servers.map(stop)));
  const published = (await readFile(join(fresh, "mcp-token"), "utf8")).trim();
  assert.match(published, /^[A-Za-z0-9_-]{32,}$/);
  assert.equal(
    (await readdir(fresh)).filter((name) => name.startsWith("mcp-token")).length,
    1,
    "exactly one token file exists after the race",
  );
});

test("a damaged installation key stops the start-up instead of being replaced", async (t) => {
  const stateDir = await tempStateDir();
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const keyPath = join(stateDir, "installation-key");
  await writeFile(keyPath, "not-a-usable-key\n", { mode: 0o600 });
  await assert.rejects(
    serveProduction("9.9.9", { stateDir, now: () => NOW, env: {} }),
    /installation key/i,
  );
  assert.equal((await readFile(keyPath, "utf8")).trim(), "not-a-usable-key");
});

test("unsafe existing state directories are rejected", async (t) => {
  const root = await tempStateDir();
  t.after(() => rm(root, { recursive: true, force: true }));

  // A symbolic link is never a state directory.
  const real = join(root, "real");
  await mkdir(real, { mode: 0o700 });
  const linked = join(root, "linked");
  await symlink(real, linked);
  await assert.rejects(
    serveProduction("9.9.9", { stateDir: linked, now: () => NOW, env: {} }),
    /symbolic link/i,
  );

  // A group/world-accessible existing directory is refused, never silently used.
  const open = join(root, "open");
  await mkdir(open, { mode: 0o700 });
  await chmod(open, 0o755);
  await assert.rejects(
    serveProduction("9.9.9", { stateDir: open, now: () => NOW, env: {} }),
    /owner only/i,
  );
});

test("attachment download never overwrites an existing file or symlink", async (t) => {
  const stateDir = await tempStateDir();
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await seedSession(stateDir);
  const ORIGINAL = Buffer.from("%PDF-1.4 synthetic overwrite guard\n");
  const upstream = await startUpstream({
    calendar: {},
    board: { data: [boardPost(5, "2027-01-14T09:00:00", [attachmentRef(9, "Bericht")])] },
    files: { report: { id: 9, bytes: ORIGINAL, filename: "Bericht.pdf", mimeType: "application/pdf" } },
  });
  t.after(() => upstream.close());

  // The same state directory provisions one installation key for both runs.
  const search = await spawnCli([
    "messages", "--state-dir", stateDir, "--base-url", upstream.baseUrl,
    "--source", "board", "--from", "2027-01-01", "--to", "2027-01-31",
  ]);
  assert.equal(search.code, 0, search.stderr);
  const hit = JSON.parse(search.stdout).hits[0];
  const downloadArgs = [
    "attachment", "download",
    "--state-dir", stateDir,
    "--base-url", upstream.baseUrl,
    "--message-ref", hit.message_ref,
    "--attachment-ref", hit.attachments[0].attachment_ref,
  ];

  const out = join(stateDir, "original.pdf");
  const first = await spawnCli([...downloadArgs, "--out", out]);
  assert.equal(first.code, 0, first.stderr);
  assert.deepEqual(await readFile(out), ORIGINAL);

  // An existing target is refused and never modified.
  const second = await spawnCli([...downloadArgs, "--out", out]);
  assert.equal(second.code, 1);
  assert.match(second.stderr, /existiert bereits/);
  assert.deepEqual(await readFile(out), ORIGINAL, "the existing file stays untouched");

  // A symlink is refused too; its target is never written.
  const secretPath = join(stateDir, "secret");
  await writeFile(secretPath, "geheimnis", { mode: 0o600 });
  const linkPath = join(stateDir, "linked.pdf");
  await symlink(secretPath, linkPath);
  const third = await spawnCli([...downloadArgs, "--out", linkPath]);
  assert.equal(third.code, 1);
  assert.match(third.stderr, /existiert bereits/);
  assert.equal(await readFile(secretPath, "utf8"), "geheimnis", "the symlink target stays untouched");

  // A failed creation reports a static message, never a raw error with paths.
  const fourth = await spawnCli([...downloadArgs, "--out", join(stateDir, "no", "such", "dir.pdf")]);
  assert.equal(fourth.code, 1);
  assert.match(fourth.stderr, /konnte nicht erstellt werden/);
  assert.equal(fourth.stderr.includes("ENOENT"), false);
  assert.equal(fourth.stderr.includes(stateDir), false);
});

test("login re-prompts only for explicit reauth or uncertain sessions", async (t) => {
  // Upstream maintenance leaves the stored session untouched and stops
  // without asking for credentials again.
  const maintenanceDir = await tempStateDir();
  t.after(() => rm(maintenanceDir, { recursive: true, force: true }));
  await seedSession(maintenanceDir);
  const maintenanceUpstream = await startUpstream({
    maintenance: true,
    calendar: {},
    board: { data: [] },
    files: {},
  });
  t.after(() => maintenanceUpstream.close());
  const sessionBefore = await readFile(join(maintenanceDir, "session.json"), "utf8");

  const maintenance = await spawnCli([
    "login", "--state-dir", maintenanceDir, "--base-url", maintenanceUpstream.baseUrl,
  ]);
  assert.equal(maintenance.code, 1);
  assert.match(maintenance.stderr, /bleibt unverändert/);
  assert.equal(maintenance.stdout.includes("E-Mail"), false, "maintenance never starts a prompt");
  assert.equal(
    await readFile(join(maintenanceDir, "session.json"), "utf8"),
    sessionBefore,
    "the stored session stays untouched",
  );

  // A transport failure behaves like maintenance: report and stop.
  const offlineDir = await tempStateDir();
  t.after(() => rm(offlineDir, { recursive: true, force: true }));
  await seedSession(offlineDir);
  const offlineUpstream = await startUpstream({ calendar: {}, board: { data: [] }, files: {} });
  const offlineUrl = offlineUpstream.baseUrl;
  offlineUpstream.close();

  const offline = await spawnCli(["login", "--state-dir", offlineDir, "--base-url", offlineUrl]);
  assert.equal(offline.code, 1);
  assert.match(offline.stderr, /bleibt unverändert/);
  assert.equal(offline.stdout.includes("E-Mail"), false, "a transport failure never starts a prompt");

  // An explicit re-authentication requirement does prompt.
  const denyDir = await tempStateDir();
  t.after(() => rm(denyDir, { recursive: true, force: true }));
  await seedSession(denyDir);
  const denyUpstream = await startUpstream({
    denyAccount: true,
    calendar: {},
    board: { data: [] },
    files: {},
  });
  t.after(() => denyUpstream.close());

  const reauth = await spawnCli(["login", "--state-dir", denyDir, "--base-url", denyUpstream.baseUrl]);
  assert.equal(reauth.code, 1);
  assert.match(reauth.stdout, /neue Anmeldung erforderlich/);
  assert.match(reauth.stderr, /Terminal/i, "the re-auth path reaches the prompt and refuses a pipe");
});
