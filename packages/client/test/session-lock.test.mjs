import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  FileSessionStore,
  KitaPlusClient,
  MemorySessionStore,
  SessionStoreError,
} from "kitaplus-client";
import {
  FAR_FUTURE,
  FakeTransport,
  jsonResponse,
  jwt,
  makeSession,
  routes,
} from "../test-support/upstream.mjs";

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitFor(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition was not reached in time");
    await sleep(10);
  }
}

async function deadProcessId() {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await once(child, "exit");
  return child.pid;
}

async function writeLock(path, pid, token, ageMs = 0) {
  const lockPath = `${path}.lock`;
  await writeFile(lockPath, JSON.stringify({ version: 1, pid, token, at: Date.now() }), {
    mode: 0o600,
  });
  if (ageMs > 0) {
    const old = new Date(Date.now() - ageMs);
    await utimes(lockPath, old, old);
  }
}

test("a live owner keeps exclusivity beyond the stale age", { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "kitaplus-live-owner-"));
  const sessionPath = join(directory, "session.json");
  const events = [];
  const owner = new FileSessionStore(sessionPath, {
    lockStaleMs: 50,
    lockHeartbeatMs: 0,
    lockTimeoutMs: 5_000,
  });
  const contender = new FileSessionStore(sessionPath, {
    lockStaleMs: 50,
    lockHeartbeatMs: 0,
    lockTimeoutMs: 5_000,
  });
  try {
    const holding = owner.withExclusive(async () => {
      events.push("owner-start");
      await sleep(250); // four times the stale age
      events.push("owner-end");
    });
    await waitFor(() => events.includes("owner-start"));
    await sleep(100);
    const waiting = contender.withExclusive(async () => {
      events.push("contender");
    });
    await Promise.all([holding, waiting]);
    assert.deepEqual(events, ["owner-start", "owner-end", "contender"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the heartbeat keeps a live lock fresh", { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "kitaplus-heartbeat-"));
  const sessionPath = join(directory, "session.json");
  const owner = new FileSessionStore(sessionPath, {
    lockStaleMs: 120,
    lockHeartbeatMs: 20,
    lockTimeoutMs: 5_000,
  });
  try {
    await owner.withExclusive(async () => {
      await sleep(300);
      const info = await stat(`${sessionPath}.lock`);
      assert.ok(Date.now() - info.mtimeMs < 120, "the owner kept refreshing the lock mtime");
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an abandoned lock from a dead owner is reclaimed after the stale age", { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "kitaplus-dead-owner-"));
  const sessionPath = join(directory, "session.json");
  const pid = await deadProcessId();
  await writeLock(sessionPath, pid, "dead-token", 1_000);
  const store = new FileSessionStore(sessionPath, {
    lockStaleMs: 50,
    lockHeartbeatMs: 0,
    lockTimeoutMs: 2_000,
  });
  try {
    await store.withExclusive(async () => {
      assert.equal(await store.read(), null);
    });
    await assert.rejects(stat(`${sessionPath}.lock`), (error) => error.code === "ENOENT");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("abandoned-lock cleanup cannot remove a new lock created by another owner", { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "kitaplus-cleanup-race-"));
  const sessionPath = join(directory, "session.json");
  const lockPath = `${sessionPath}.lock`;
  const pid = await deadProcessId();
  await writeLock(sessionPath, pid, "stale-token", 1_000);

  let newLockToken;
  const store = new FileSessionStore(sessionPath, {
    lockStaleMs: 50,
    lockHeartbeatMs: 0,
    lockTimeoutMs: 250,
    onLockCleanup: async (phase) => {
      if (phase === "before-rename") {
        // While the breaker is held, a cooperating acquirer cannot create a new lock:
        // the old path still exists, so O_EXCL creation fails.
        await assert.rejects(
          writeFile(lockPath, "should not win", { flag: "wx", mode: 0o600 }),
          (error) => error.code === "EEXIST",
        );
        return;
      }
      // Simulate a fast new owner that acquired the path immediately after quarantine.
      newLockToken = "fresh-owner-token";
      await writeFile(
        lockPath,
        JSON.stringify({ version: 1, pid: process.pid, token: newLockToken, at: Date.now() }),
        { flag: "wx", mode: 0o600 },
      );
    },
  });

  try {
    await assert.rejects(
      store.withExclusive(async () => {
        throw new Error("the new owner must keep the lock");
      }),
      (error) => error instanceof SessionStoreError && error.reason === "lock-timeout",
    );
    const fresh = JSON.parse(await readFile(lockPath, "utf8"));
    assert.equal(fresh.token, newLockToken, "the fresh lock was neither removed nor renamed");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("login waits for a blocked refresh and leaves one consistent, usable session", { timeout: 15_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "kitaplus-login-refresh-"));
  const sessionPath = join(directory, "session.json");
  const seedStore = new FileSessionStore(sessionPath);
  const liveNow = Date.now();
  await seedStore.write(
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

  const events = [];
  let releaseRefresh;
  const refreshGate = new Promise((resolve) => {
    releaseRefresh = resolve;
  });
  let refreshStarted;
  const started = new Promise((resolve) => {
    refreshStarted = resolve;
  });

  const refreshTransport = new FakeTransport(async (request) => {
    const path = new URL(request.url).pathname;
    if (path === "/app/refresh_token") {
      events.push("refresh-start");
      refreshStarted();
      await refreshGate;
      events.push("refresh-end");
      return jsonResponse({
        success: true,
        token: jwt(FAR_FUTURE),
        refresh_token: "new-refresh",
        refresh_token_expiration: Math.floor(FAR_FUTURE / 1000),
      });
    }
    if (path === "/benutzer/get_own") {
      return jsonResponse({ success: true, data: { id: 7 } });
    }
    return jsonResponse({}, 404);
  });
  const refreshClient = new KitaPlusClient({
    sessionStore: new FileSessionStore(sessionPath),
    transport: refreshTransport,
  });
  const refreshPromise = refreshClient.getAccountId();
  await started;

  const loginTransport = new FakeTransport((request) => {
    if (new URL(request.url).pathname === "/app/login_check") {
      events.push("login-start");
      return jsonResponse({
        success: true,
        token: jwt(FAR_FUTURE),
        refresh_token: "login-refresh",
        refresh_token_expiration: Math.floor(FAR_FUTURE / 1000),
      });
    }
    return jsonResponse({}, 404);
  });
  const loginClient = new KitaPlusClient({
    sessionStore: new FileSessionStore(sessionPath),
    transport: loginTransport,
  });
  const loginPromise = loginClient.login({
    username: "parent@example.test",
    password: "synthetic-password",
    rememberMe: false,
  });

  try {
    await sleep(100);
    assert.deepEqual(events, ["refresh-start"], "login must not interleave with refresh");
    releaseRefresh();
    const [account, loginResult] = await Promise.all([refreshPromise, loginPromise]);
    assert.equal(account.id, 7);
    assert.equal(loginResult.status, "authenticated");

    const persisted = await seedStore.read();
    assert.equal(persisted.tokens.accessToken, jwt(FAR_FUTURE));
    assert.equal(persisted.tokens.refreshToken, "login-refresh");
    assert.equal(persisted.tokens.rememberMe, false);
    assert.equal(persisted.refreshState.kind, "idle");

    const verify = new KitaPlusClient({
      sessionStore: seedStore,
      transport: new FakeTransport(routes({ "/benutzer/get_own": () => jsonResponse({ success: true, data: { id: 7 } }) })),
    });
    assert.equal((await verify.getAccountId()).id, 7);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a two-factor challenge holds no lock while the one-time code is typed", { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "kitaplus-2fa-lock-"));
  const sessionPath = join(directory, "session.json");
  const transport = new FakeTransport((request, count) => {
    if (count === 1) {
      return jsonResponse({ twoFaRequired: true, twoFaMethod: 1 });
    }
    return jsonResponse({
      success: true,
      token: "access-after-code",
      refresh_token: "refresh-after-code",
      refresh_token_expiration: Math.floor(FAR_FUTURE / 1000),
    });
  });
  const client = new KitaPlusClient({
    sessionStore: new FileSessionStore(sessionPath),
    transport,
  });
  try {
    const challenge = await client.login({
      username: "parent@example.test",
      password: "synthetic-password",
    });
    assert.equal(challenge.status, "two-factor-required");
    await assert.rejects(stat(`${sessionPath}.lock`), (error) => error.code === "ENOENT");
    assert.equal((await client.getSessionInfo()).state, "missing");

    const completed = await client.completeTwoFactor({
      username: "parent@example.test",
      password: "synthetic-password",
      authCode: "123456",
    });
    assert.equal(completed.status, "authenticated");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the in-memory store still serialises parallel login writes", async () => {
  const store = new MemorySessionStore();
  const first = new KitaPlusClient({
    sessionStore: store,
    transport: new FakeTransport(() =>
      jsonResponse({ success: true, token: "first-access", refresh_token: "first-refresh" }),
    ),
  });
  const second = new KitaPlusClient({
    sessionStore: store,
    transport: new FakeTransport(() =>
      jsonResponse({ success: true, token: "second-access", refresh_token: "second-refresh" }),
    ),
  });
  const results = await Promise.all([
    first.login({ username: "a@example.test", password: "a" }),
    second.login({ username: "b@example.test", password: "b" }),
  ]);
  assert.equal(results.every((result) => result.status === "authenticated"), true);
  const persisted = await store.read();
  assert.ok(
    ["first-access", "second-access"].includes(persisted.tokens.accessToken),
    "the final session is one complete login, not a mixture",
  );
  assert.ok(
    ["first-refresh", "second-refresh"].includes(persisted.tokens.refreshToken),
  );
});

test("three contenders cannot replace a lock while abandoned-lock cleanup is paused", { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "kitaplus-three-contenders-"));
  const path = join(directory, "session.json");
  await writeLock(path, await deadProcessId(), "abandoned", 1_000);
  let resume, entered;
  const paused = new Promise(resolve => entered = resolve);
  const gate = new Promise(resolve => resume = resolve);
  const options = { lockStaleMs: 50, lockTimeoutMs: 4_000, lockHeartbeatMs: 0 };
  const cleaner = new FileSessionStore(path, { ...options, onLockCleanup: async phase => {
    if (phase === "before-rename") { entered(); await gate; }
  }});
  const events = [];
  let active = 0;
  const work = name => async () => {
    assert.equal(++active, 1);
    events.push(name);
    await sleep(40);
    --active;
  };
  try {
    const first = cleaner.withExclusive(work("cleaner"));
    await paused;
    const second = new FileSessionStore(path, options).withExclusive(work("second"));
    const third = new FileSessionStore(path, options).withExclusive(work("third"));
    await sleep(100);
    assert.deepEqual(events, []);
    resume();
    await Promise.all([first, second, third]);
    assert.deepEqual(new Set(events), new Set(["cleaner", "second", "third"]));
  } finally {
    resume();
    await rm(directory, { recursive: true, force: true });
  }
});
