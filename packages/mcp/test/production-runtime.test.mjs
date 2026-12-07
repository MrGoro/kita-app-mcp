// Production runtime tests: private state (session, installation key, bearer
// token), the hardened Streamable HTTP endpoint and the CLI commands that
// share the same state across processes. Everything runs against synthetic
// loopback HTTP fixtures; no real account is contacted.

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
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
      return sendJson(response, { success: true, data: { id: ACCOUNT, vorname: "Synthetic" } });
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
async function rpc(port, token, body, headers = {}) {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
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
    "kita_get_message",
    "kita_list_events",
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
