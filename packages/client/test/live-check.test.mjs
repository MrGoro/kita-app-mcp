import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { FileSessionStore } from "kitaplus-client";
import { parseLiveCheckArgs, runLiveCheck } from "../dist/live-check.js";
import {
  FAR_FUTURE,
  expectNoSecret,
  jwt,
  makeSession,
  sendJson,
  startServer,
} from "../test-support/upstream.mjs";

const USERNAME = "live-parent@example.test";
const PASSWORD = "live-secret-password";
const CODE = "654321";
const BOARD_BYTES = Buffer.from("board attachment bytes", "utf8");
const INBOX_BYTES = Buffer.from("inbox attachment bytes", "utf8");
const TITLE = "Vertraulicher Titel";
const TEXT = "Vertraulicher Nachrichtentext";

function attachmentBody(bytes, filename, type) {
  return { success: true, data: Buffer.from(bytes).toString("base64"), filename, type };
}

async function syntheticUpstream(options = {}) {
  const state = {
    loginCalls: 0,
    refreshCalls: 0,
    requireTwoFactor: options.requireTwoFactor ?? false,
    rejectLogin: options.rejectLogin ?? false,
    rotateRefresh: options.rotateRefresh ?? true,
    includeAttachments: options.includeAttachments ?? true,
    truncateBoard: options.truncateBoard ?? false,
  };
  const server = await startServer((request, response) => {
    if (request.path === "/app/login_check") {
      state.loginCalls += 1;
      const body = JSON.parse(request.body || "{}");
      if (state.rejectLogin) {
        sendJson(response, { success: false, message: `wrong password ${body.password}` }, 401);
        return;
      }
      if (state.requireTwoFactor && !body.authCode) {
        sendJson(response, { twoFaRequired: true, twoFaMethod: 1 });
        return;
      }
      if (state.requireTwoFactor && body.authCode !== CODE) {
        sendJson(response, { twoFaRequired: true, message: "wrong code" });
        return;
      }
      sendJson(response, {
        success: true,
        token: jwt(FAR_FUTURE),
        refresh_token: "live-refresh-token",
        refresh_token_expiration: Math.floor(FAR_FUTURE / 1000),
      });
      return;
    }
    if (request.path === "/app/refresh_token") {
      state.refreshCalls += 1;
      sendJson(response, {
        success: true,
        token: jwt(FAR_FUTURE),
        refresh_token: state.rotateRefresh ? "live-refresh-token-2" : "live-refresh-token",
      });
      return;
    }
    if (request.path === "/benutzer/get_own") {
      sendJson(response, { success: true, data: { id: 7 } });
      return;
    }
    if (request.path === "/benutzer/get_einrichtungen_kinder") {
      sendJson(response, {
        kinder: [
          {
            id: 1,
            vorname: "Kind",
            elternkonto: {
              id: 100,
              einrichtung: { id: 10, currentStammdaten: { name: "Kita" } },
            },
          },
        ],
        gruppen: [],
        projektgruppen: [],
      });
      return;
    }
    if (request.path === "/termin/getTermine") {
      sendJson(response, {
        data: [
          {
            id: 1,
            einrichtungId: 10,
            name: "Termin",
            startdatum: "2026-12-07T08:00:00",
            enddatum: "2026-12-07T12:00:00",
          },
        ],
        total: 1,
      });
      return;
    }
    if (request.path === "/orga_nachrichten/index") {
      if (state.truncateBoard) {
        const start = Number(request.query.start ?? 0);
        const limit = Number(request.query.limit ?? 50);
        sendJson(response, {
          data: Array.from({ length: limit }, (_, index) => ({
            id: start + index + 1,
            einrichtungId: 10,
            titel: TITLE,
            text: TEXT,
          })),
          total: 10_000,
        });
        return;
      }
      sendJson(response, {
        data: [
          {
            id: 1,
            einrichtungId: 10,
            titel: TITLE,
            text: TEXT,
            ...(state.includeAttachments
              ? { anhaenge: [{ id: 101, name: "board.pdf", endung: "pdf", mimeType: "application/pdf" }] }
              : {}),
          },
        ],
        total: 1,
      });
      return;
    }
    if (request.path === "/nachrichten/getNachrichten") {
      sendJson(response, {
        data: [
          {
            id: 2,
            nachricht: {
              id: 200,
              einrichtungId: 10,
              titel: TITLE,
              text: TEXT,
              ...(state.includeAttachments
                ? { anhaenge: [{ id: 201, name: "inbox.pdf", endung: "pdf", mimeType: "application/pdf" }] }
                : {}),
            },
          },
        ],
        total: 1,
      });
      return;
    }
    if (request.path === "/orga_nachrichten/get_file") {
      sendJson(response, attachmentBody(BOARD_BYTES, "board.pdf", "application/pdf"));
      return;
    }
    if (request.path === "/nachrichten/get_file") {
      sendJson(response, attachmentBody(INBOX_BYTES, "inbox.pdf", "application/pdf"));
      return;
    }
    sendJson(response, { success: false }, 404);
  });
  return { server, state };
}

function recorder() {
  const lines = [];
  const prompts = [];
  const io = {
    prompt(label) {
      prompts.push(label);
      return Promise.resolve(USERNAME);
    },
    promptHidden(label) {
      prompts.push(label);
      return Promise.resolve(label.includes("Passwort") ? PASSWORD : CODE);
    },
    output(line) {
      lines.push(line);
    },
  };
  return { lines, prompts, io };
}

test("the live check runs against the fake upstream and prints only status lines", { timeout: 20_000 }, async () => {
  const { server, state } = await syntheticUpstream();
  const directory = await mkdtemp(join(tmpdir(), "kitaplus-live-"));
  const sessionPath = join(directory, "nested", "private", "session.json");
  const { lines, prompts, io } = recorder();
  try {
    const result = await runLiveCheck({ baseUrl: server.baseUrl, sessionPath, io });
    assert.equal(result.ok, true, lines.join("\n"));
    assert.equal(result.failures, 0);
    assert.equal(state.loginCalls, 1);
    assert.equal(state.refreshCalls, 0);
    assert.deepEqual(prompts, ["E-Mail: ", "Passwort: "]);
    assert.ok(lines.some((line) => line.startsWith("[ok] Anmeldung")));
    assert.ok(lines.some((line) => line.startsWith("[ok] Einrichtungen und Kinder")));
    assert.ok(lines.some((line) => line.startsWith("[ok] Kalender")));
    assert.ok(lines.some((line) => line.startsWith("[ok] Schwarzes Brett")));
    assert.ok(lines.some((line) => line.startsWith("[ok] Postfach")));
    assert.ok(lines.some((line) => line.includes("Bytes")));
    const output = lines.join("\n");
    expectNoSecret(output, [USERNAME, PASSWORD, CODE, TITLE, TEXT, "board.pdf", "inbox.pdf"]);

    const session = JSON.parse(await readFile(sessionPath, "utf8"));
    assert.equal(typeof session.tokens.refreshToken, "string");
    expectNoSecret(JSON.stringify(session), [PASSWORD, CODE]);
    assert.equal((await stat(sessionPath)).mode & 0o077, 0);

    const requests = server.requests;
    for (const request of requests) {
      if (request.method === "POST") {
        assert.ok(["/app/login_check", "/app/refresh_token"].includes(request.path));
      } else {
        assert.equal(request.method, "GET");
      }
    }
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("the live check completes a TOTP challenge without echoing the code", { timeout: 20_000 }, async () => {
  const { server, state } = await syntheticUpstream({ requireTwoFactor: true });
  const directory = await mkdtemp(join(tmpdir(), "kitaplus-live-2fa-"));
  const { lines, prompts, io } = recorder();
  try {
    const result = await runLiveCheck({ baseUrl: server.baseUrl, sessionPath: join(directory, "session.json"), io });
    assert.equal(result.ok, true, lines.join("\n"));
    assert.equal(state.loginCalls, 2);
    assert.deepEqual(prompts, ["E-Mail: ", "Passwort: ", "Einmalcode: "]);
    assert.ok(lines.includes("[ok] Anmeldung: zweiter Faktor erforderlich (totp)"));
    expectNoSecret(lines.join("\n"), [USERNAME, PASSWORD, CODE]);
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a second run reuses the session and a session-only run does not prompt", { timeout: 20_000 }, async () => {
  const { server, state } = await syntheticUpstream();
  const directory = await mkdtemp(join(tmpdir(), "kitaplus-live-reuse-"));
  const sessionPath = join(directory, "session.json");
  try {
    const first = recorder();
    assert.equal((await runLiveCheck({ baseUrl: server.baseUrl, sessionPath, io: first.io })).ok, true);
    assert.equal(state.loginCalls, 1);

    const second = recorder();
    const result = await runLiveCheck({ baseUrl: server.baseUrl, sessionPath, sessionOnly: true, io: second.io });
    assert.equal(result.ok, true, second.lines.join("\n"));
    assert.equal(state.loginCalls, 1, "a stored session is reused");
    assert.deepEqual(second.prompts, []);
    assert.ok(second.lines.includes("[ok] Sitzung: ohne Refresh genutzt"));
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("the live check reports a rotation only when a new refresh token is stored", async (t) => {
  for (const rotateRefresh of [true, false]) {
    await t.test(`upstream rotates: ${rotateRefresh}`, async () => {
      const { server, state } = await syntheticUpstream({ rotateRefresh });
      const directory = await mkdtemp(join(tmpdir(), "kitaplus-live-refresh-"));
      try {
        const sessionPath = join(directory, "session.json");
        const store = new FileSessionStore(sessionPath);
        await store.write(makeSession({ tokens: { accessTokenExpiresAt: 0, refreshToken: "live-refresh-token" } }));
        const { io, lines, prompts } = recorder();
        const result = await runLiveCheck({ baseUrl: server.baseUrl, sessionPath, sessionOnly: true, io });
        assert.equal(result.ok, true);
        assert.equal(state.refreshCalls, 1);
        assert.deepEqual(prompts, []);
        assert.equal(lines.includes("[ok] Sitzung: Tokenrotation beobachtet"), rotateRefresh);
        assert.equal(lines.includes("[hinweis] Sitzung: Refresh ohne beobachtete Tokenrotation"), !rotateRefresh);
      } finally {
        await server.close();
        await rm(directory, { recursive: true, force: true });
      }
    });
  }
});

test("a fresh login can replace an unreadable session", async () => {
  const { server, state } = await syntheticUpstream();
  const directory = await mkdtemp(join(tmpdir(), "kitaplus-live-fresh-"));
  try {
    const sessionPath = join(directory, "session.json");
    await writeFile(sessionPath, "invalid JSON", { mode: 0o600 });
    const { io } = recorder();
    const result = await runLiveCheck({ baseUrl: server.baseUrl, sessionPath, fresh: true, io });
    assert.equal(result.ok, true);
    assert.equal(state.loginCalls, 1);
    assert.equal((await new FileSessionStore(sessionPath).read()).refreshState.kind, "idle");
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a rejected login produces only a redacted code and status", { timeout: 20_000 }, async () => {
  const { server } = await syntheticUpstream({ rejectLogin: true });
  const directory = await mkdtemp(join(tmpdir(), "kitaplus-live-fail-"));
  const { lines, io } = recorder();
  try {
    const result = await runLiveCheck({ baseUrl: server.baseUrl, sessionPath: join(directory, "session.json"), io });
    assert.equal(result.ok, false);
    assert.ok(result.failures >= 1);
    const output = lines.join("\n");
    assert.ok(output.includes("[fehler] Anmeldung: login-rejected (HTTP 401)"));
    expectNoSecret(output, [USERNAME, PASSWORD, CODE, TITLE, TEXT]);
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("saved originals are written with owner-only permissions and exact bytes", { timeout: 20_000 }, async () => {
  const { server } = await syntheticUpstream();
  const directory = await mkdtemp(join(tmpdir(), "kitaplus-live-files-"));
  const sessionPath = join(directory, "session.json");
  const attachments = join(directory, "attachments");
  const { lines, io } = recorder();
  try {
    const result = await runLiveCheck({
      baseUrl: server.baseUrl,
      sessionPath,
      saveAttachmentsDir: attachments,
      io,
    });
    assert.equal(result.ok, true, lines.join("\n"));
    const files = await readdir(attachments);
    assert.equal(files.length, 2);
    const contents = await Promise.all(files.map((file) => readFile(join(attachments, file))));
    const all = Buffer.concat(contents);
    assert.ok(all.includes(BOARD_BYTES));
    assert.ok(all.includes(INBOX_BYTES));
    for (const file of files) {
      assert.equal((await stat(join(attachments, file))).mode & 0o077, 0);
      assert.match(file, /^(board|inbox)-/);
    }
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("the CLI flags are parsed without prompting and reject contradictory combinations", () => {
  const parsed = parseLiveCheckArgs(
    ["--session", "/tmp/private/session.json", "--base-url", "http://127.0.0.1:8080", "--fresh"],
    "/ignored/default.json",
  );
  assert.deepEqual(parsed, {
    help: false,
    sessionPath: "/tmp/private/session.json",
    baseUrl: "http://127.0.0.1:8080",
    fresh: true,
    sessionOnly: false,
    saveAttachmentsDir: undefined,
    calendar: undefined,
  });
  assert.equal(parseLiveCheckArgs(["--help"], "/x").help, true);
  assert.deepEqual(parseLiveCheckArgs(["--calendar", "2026-12"], "/x").calendar, {
    year: 2026,
    month: 12,
  });
  assert.throws(() => parseLiveCheckArgs(["--session"], "/x"), /--session requires a path/);
  assert.throws(() => parseLiveCheckArgs(["--base-url"], "/x"), /--base-url requires an origin/);
  assert.throws(() => parseLiveCheckArgs(["--calendar"], "/x"), /YYYY-MM form/);
  assert.throws(() => parseLiveCheckArgs(["--calendar", "2026-13"], "/x"), /between 1 and 12/);
  assert.throws(() => parseLiveCheckArgs(["--nope"], "/x"), /Unknown argument/);
  assert.throws(
    () => parseLiveCheckArgs(["--fresh", "--session-only"], "/x"),
    /cannot be combined/,
  );
});

test("the real CLI entry point prints usage and rejects unknown flags", { timeout: 20_000 }, async () => {
  const cli = fileURLToPath(new URL("../dist/live-check.js", import.meta.url));
  const run = (args) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [cli, ...args], { stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });

  const help = await run(["--help"]);
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /Usage:/);

  const invalid = await run(["--not-a-flag"]);
  assert.equal(invalid.code, 2);
  assert.match(invalid.stderr, /Unknown argument/);
  expectNoSecret(`${help.stdout}${help.stderr}${invalid.stdout}${invalid.stderr}`, [PASSWORD, CODE]);
});

test("the live CLI refuses interactive login from a pipe with no terminal", { timeout: 10_000 }, async () => {
  const { server, state } = await syntheticUpstream();
  const directory = await mkdtemp(join(tmpdir(), "kitaplus-no-pty-"));
  try {
    const cli = fileURLToPath(new URL("../dist/live-check.js", import.meta.url));
    const child = spawn(process.execPath, [cli, "--session", join(directory, "session.json"), "--base-url", server.baseUrl]);
    child.stdin.end();
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    const code = await new Promise((resolve) => child.on("close", resolve));
    assert.equal(code, 1);
    assert.match(output, /terminal-required/);
    assert.doesNotMatch(output, /E-Mail:|Passwort:|Einmalcode:/);
    assert.equal(state.loginCalls, 0);
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("real CLI hides password and code with terminal stdin and redirected stdout", { timeout: 20_000 }, async () => {
  const { server, state } = await syntheticUpstream({ requireTwoFactor: true });
  const directory = await mkdtemp(join(tmpdir(), "kitaplus-pty-"));
  try {
    const probe = fileURLToPath(new URL("../test-support/terminal-probe.py", import.meta.url));
    const cli = fileURLToPath(new URL("../dist/live-check.js", import.meta.url));
    const child = spawn("python3", [probe, process.execPath, cli, server.baseUrl, join(directory, "session.json")]);
    let output = "", errors = "";
    child.stdout.on("data", chunk => output += chunk);
    child.stderr.on("data", chunk => errors += chunk);
    const code = await new Promise(resolve => child.on("close", resolve));
    assert.equal(code, 0, errors);
    const result = JSON.parse(output);
    assert.equal(result.code, 0, JSON.stringify(result));
    assert.equal(result.remaining, 0);
    assert.equal(state.loginCalls, 2);
    expectNoSecret(result.stdout + result.stderr + result.terminal, [PASSWORD, CODE]);
    // Both hidden prompts must stay visible on screen: a readline line redraw
    // (ESC[0J erases from column 1) issued after a label wipes it, which once
    // made the password and one-time-code prompts invisible. The bytes after a
    // label up to the next newline must never contain such an erase.
    const tailAfterLabel = (text, label) => {
      const index = text.lastIndexOf(label);
      assert.notEqual(index, -1, `${label} must appear in the output`);
      const newline = text.indexOf("\n", index);
      return text.slice(index + label.length, newline === -1 ? text.length : newline);
    };
    assert.equal(
      tailAfterLabel(result.stdout, "Passwort: ").includes("\u001b[0J"),
      false,
      "the password label must not be erased by a line redraw",
    );
    assert.equal(
      tailAfterLabel(result.stdout, "Einmalcode: ").includes("\u001b[0J"),
      false,
      "the one-time-code label must not be erased by a line redraw",
    );
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Ctrl-D at a hidden prompt aborts the CLI with a redacted message instead of hanging", { timeout: 20_000 }, async () => {
  const { server, state } = await syntheticUpstream();
  const directory = await mkdtemp(join(tmpdir(), "kitaplus-pty-eof-"));
  try {
    const probe = fileURLToPath(new URL("../test-support/terminal-eof-probe.py", import.meta.url));
    const cli = fileURLToPath(new URL("../dist/live-check.js", import.meta.url));
    const child = spawn("python3", [probe, process.execPath, cli, server.baseUrl, join(directory, "session.json")]);
    let output = "", errors = "";
    child.stdout.on("data", chunk => output += chunk);
    child.stderr.on("data", chunk => errors += chunk);
    const code = await new Promise(resolve => child.on("close", resolve));
    assert.equal(code, 0, errors);
    const result = JSON.parse(output);
    assert.equal(result.remaining, 0);
    // Before the fix a real PTY sending Ctrl-D at "Passwort: " left the prompt
    // promise unsettled: the CLI could exit with 13 ("Detected unsettled
    // top-level await") or, once readline had closed, exit silently with 0.
    // The check must fail closed with exit code 1 and a redacted code.
    assert.equal(result.code, 1, JSON.stringify(result));
    assert.match(result.stdout, /prompt-aborted/);
    assert.equal(/unsettled/i.test(`${result.stdout}${result.stderr}`), false);
    // The abort happens before any login request is sent.
    assert.equal(state.loginCalls, 0);
    expectNoSecret(result.stdout + result.stderr + result.terminal, [PASSWORD, CODE]);
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});
