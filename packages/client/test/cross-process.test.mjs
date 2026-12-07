import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { FileSessionStore } from "kitaplus-client";
import {
  FAR_FUTURE,
  jsonResponse,
  jwt,
  makeSession,
  sendJson,
  startServer,
} from "../test-support/upstream.mjs";

const WORKER = fileURLToPath(new URL("../test-support/refresh-worker.mjs", import.meta.url));

async function runWorker(baseUrl, sessionPath) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WORKER], {
      env: {
        ...process.env,
        KITAPLUS_TEST_BASE_URL: baseUrl,
        KITAPLUS_TEST_SESSION_PATH: sessionPath,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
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
}

test("separate processes share one refresh rotation on the same session file", { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "kitaplus-refresh-"));
  const sessionPath = join(directory, "session.json");
  const store = new FileSessionStore(sessionPath);
  const liveNow = Date.now();
  await store.write(
    makeSession({
      tokens: {
        accessToken: "access-token-old",
        accessTokenExpiresAt: liveNow - 1_000,
        refreshTokenExpiresAt: liveNow + 24 * 60 * 60 * 1000,
      },
      updatedAt: liveNow,
    }),
  );

  let currentAccess = "access-token-old";
  let refreshCalls = 0;
  const upstream = await startServer(async (request, response) => {
    if (request.path === "/app/refresh_token") {
      refreshCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 40));
      currentAccess = jwt(FAR_FUTURE);
      sendJson(response, {
        success: true,
        token: currentAccess,
        refresh_token: "refresh-token-new",
        refresh_token_expiration: Math.floor(FAR_FUTURE / 1000),
      });
      return;
    }
    if (request.path === "/benutzer/get_own") {
      if (request.headers.authorization === `Bearer ${currentAccess}`) {
        sendJson(response, { success: true, data: { id: 7 } });
      } else {
        sendJson(response, { success: false, message: "token rejected" }, 401);
      }
      return;
    }
    sendJson(response, { success: false }, 404);
  });

  try {
    const workers = await Promise.all(
      Array.from({ length: 5 }, () => runWorker(upstream.baseUrl, sessionPath)),
    );
    for (const worker of workers) {
      assert.equal(worker.code, 0, `worker failed: ${worker.stderr}`);
      assert.deepEqual(JSON.parse(worker.stdout), { id: 7 });
    }
    assert.equal(refreshCalls, 1, "only one process may use the refresh token");

    const persisted = await store.read();
    assert.equal(persisted.tokens.accessToken, jwt(FAR_FUTURE));
    assert.equal(persisted.tokens.refreshToken, "refresh-token-new");

    const info = await stat(sessionPath);
    assert.equal(info.mode & 0o077, 0, "the session file is owner-only");

    const again = await runWorker(upstream.baseUrl, sessionPath);
    assert.equal(again.code, 0, again.stderr);
    assert.equal(refreshCalls, 1, "a later process reuses the rotated token");
  } finally {
    await upstream.close();
    await rm(directory, { recursive: true, force: true });
  }
});

function startWorker(baseUrl, sessionPath) {
  const child = spawn(process.execPath, [WORKER], {
    env: {
      ...process.env,
      KITAPLUS_TEST_BASE_URL: baseUrl,
      KITAPLUS_TEST_SESSION_PATH: sessionPath,
      KITAPLUS_TEST_READY: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let readySeen = false;
  let markReady;
  const ready = new Promise((resolve) => {
    markReady = resolve;
  });
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
    if (!readySeen && stdout.includes("ready\n")) {
      readySeen = true;
      markReady();
    }
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const done = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
  return { ready, done };
}

test("a deterministically blocked rotation across processes uses exactly one refresh", { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "kitaplus-blocked-"));
  const sessionPath = join(directory, "session.json");
  const store = new FileSessionStore(sessionPath);
  const liveNow = Date.now();
  await store.write(
    makeSession({
      tokens: {
        accessToken: "old-access",
        accessTokenExpiresAt: liveNow - 1_000,
        refreshToken: "old-refresh",
        refreshTokenExpiresAt: liveNow + 24 * 60 * 60 * 1000,
      },
      updatedAt: liveNow,
    }),
  );

  let currentAccess = "old-access";
  let refreshCalls = 0;
  let releaseRefresh;
  const gate = new Promise((resolve) => {
    releaseRefresh = resolve;
  });
  let markStarted;
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });
  const upstream = await startServer(async (request, response) => {
    if (request.path === "/app/refresh_token") {
      refreshCalls += 1;
      markStarted();
      await gate;
      currentAccess = jwt(FAR_FUTURE);
      sendJson(response, {
        success: true,
        token: currentAccess,
        refresh_token: "refresh-token-blocked-new",
        refresh_token_expiration: Math.floor(FAR_FUTURE / 1000),
      });
      return;
    }
    if (request.path === "/benutzer/get_own") {
      if (request.headers.authorization === `Bearer ${currentAccess}`) {
        sendJson(response, { success: true, data: { id: 7 } });
      } else {
        sendJson(response, { success: false, message: "old token rejected" }, 401);
      }
      return;
    }
    sendJson(response, { success: false }, 404);
  });

  const workers = Array.from({ length: 6 }, () => startWorker(upstream.baseUrl, sessionPath));
  try {
    await Promise.all(workers.map((worker) => worker.ready));
    await started;
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(refreshCalls, 1, "the blocked rotation must not be repeated by another process");

    releaseRefresh();
    const results = await Promise.all(workers.map((worker) => worker.done));
    for (const result of results) {
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout.replace("ready\n", "")), { id: 7 });
    }
    assert.equal(refreshCalls, 1);
    const persisted = await store.read();
    assert.equal(persisted.tokens.refreshToken, "refresh-token-blocked-new");
    assert.equal(persisted.tokens.accessToken, jwt(FAR_FUTURE));
  } finally {
    releaseRefresh();
    await upstream.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("an interrupted atomic write never leaves a partial session file", { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "kitaplus-atomic-"));
  const sessionPath = join(directory, "session.json");
  const original = makeSession();
  const store = new FileSessionStore(sessionPath);

  try {
    await store.write(original);
    const failing = new FileSessionStore(sessionPath, {
      atomicWriter: async () => {
        throw new Error("simulated crash before rename");
      },
    });
    await assert.rejects(failing.write(makeSession({ tokens: { accessToken: "partial-token" } })));
    const stillThere = await store.read();
    assert.deepEqual(stillThere, original);

    const mode = (await stat(sessionPath)).mode;
    assert.equal(mode & 0o077, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("FileSessionStore rejects symlinks, foreign permissions and invalid JSON", { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "kitaplus-store-"));
  try {
    const symlinkPath = join(directory, "link.json");
    const targetPath = join(directory, "target.json");
    const target = new FileSessionStore(targetPath);
    await target.write(makeSession());
    const { symlink } = await import("node:fs/promises");
    await symlink(targetPath, symlinkPath);
    await assert.rejects(
      new FileSessionStore(symlinkPath).read(),
      (error) => error.code === "session-store" && error.reason === "permissions",
    );

    const loosePath = join(directory, "loose.json");
    const loose = new FileSessionStore(loosePath);
    await loose.write(makeSession());
    const { chmod } = await import("node:fs/promises");
    await chmod(loosePath, 0o644);
    const read = await loose.read();
    assert.equal(read.tokens.accessToken, makeSession().tokens.accessToken);
    assert.equal((await stat(loosePath)).mode & 0o077, 0, "permissions are tightened on read");

    const invalidPath = join(directory, "invalid.json");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(invalidPath, "{not json", { mode: 0o600 });
    await assert.rejects(
      new FileSessionStore(invalidPath).read(),
      (error) => error.code === "session-store" && error.reason === "invalid-session",
    );

    await assert.rejects(
      new FileSessionStore(invalidPath).write({ version: 1, tokens: {} }),
      (error) => error.code === "session-store",
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a first run with a missing session directory is not an error", { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "kitaplus-first-run-"));
  const sessionPath = join(directory, "nested", "private", "session.json");
  const store = new FileSessionStore(sessionPath);
  try {
    assert.equal(await store.read(), null);
    const info = await store.withExclusive(async () => store.read());
    assert.equal(info, null);
    await store.write(makeSession());
    assert.equal((await store.read()).tokens.accessToken, makeSession().tokens.accessToken);
    assert.equal((await stat(sessionPath)).mode & 0o077, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a session file without a valid refresh state is rejected, not guessed", async () => {
  const directory = await mkdtemp(join(tmpdir(), "kitaplus-store-invalid-"));
  try {
    const { writeFile } = await import("node:fs/promises");
    const path = join(directory, "session.json");
    await writeFile(
      path,
      JSON.stringify({ ...makeSession(), refreshState: { kind: "mystery" } }),
      { mode: 0o600 },
    );
    await assert.rejects(
      new FileSessionStore(path).read(),
      (error) => error.code === "session-store" && error.reason === "invalid-session",
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
