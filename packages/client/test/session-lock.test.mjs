import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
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

test("an interrupted owner releases its lock and two waiting stores never overlap", { timeout: 10_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "kitaplus-interrupted-owner-"));
  const sessionPath = join(directory, "session.json");
  const store = new FileSessionStore(sessionPath);
  await store.write(makeSession());
  t.after(() => rm(directory, { recursive: true, force: true }));

  const clientModule = new URL("../dist/index.js", import.meta.url);
  const owner = spawn(process.execPath, ["--input-type=module", "-e", `
    import { FileSessionStore } from ${JSON.stringify(clientModule.href)};
    const store = new FileSessionStore(process.argv[1]);
    await store.withExclusive(async () => {
      const session = await store.read();
      await store.write({ ...session, refreshState: { kind: "in-progress", startedAt: Date.now() } });
      process.stdout.write("holding\\n");
      // Reachable gate: the resolver stays referenced (an unreachable resolver
      // can be GC-collected, releasing the lock early under forced V8 GC),
      // while the interval keeps this process alive until the parent's
      // intentional SIGKILL arrives.
      const hold = new Promise((resolve) => {
        globalThis.__releaseLock = resolve;
        setInterval(() => {}, 1_000);
      });
      await hold;
    });
  `, sessionPath], { stdio: ["ignore", "pipe", "inherit"] });
  const ownerExit = once(owner, "exit");
  t.after(async () => { owner.kill("SIGKILL"); await ownerExit; });
  const [signal] = await Promise.race([once(owner.stdout, "data"), ownerExit]);
  assert.equal(String(signal), "holding\n");
  assert.equal((await stat(`${sessionPath}.lock.d`)).mode & 0o777, 0o700);

  const blocked = new FileSessionStore(sessionPath, { lockTimeoutMs: 40 });
  await assert.rejects(blocked.withExclusive(() => assert.fail("owner still holds the lock")),
    (error) => error instanceof SessionStoreError && error.reason === "lock-timeout");

  const events = [];
  let active = false;
  const work = (name) => async () => {
    assert.equal(active, false);
    active = true;
    events.push(name);
    assert.equal((await store.read()).refreshState.kind, "in-progress");
    await sleep(20);
    active = false;
  };
  const waiting = [store.withExclusive(work("first")), new FileSessionStore(sessionPath).withExclusive(work("second"))];
  await sleep(50);
  assert.deepEqual(events, []);
  owner.kill("SIGKILL");
  assert.deepEqual(await ownerExit, [null, "SIGKILL"]);
  await Promise.all(waiting);
  assert.deepEqual(events.sort(), ["first", "second"]);

  const transport = new FakeTransport(() => assert.fail("interrupted refresh must not be sent again"));
  const client = new KitaPlusClient({ sessionStore: store, transport });
  assert.equal((await client.getSessionInfo()).state, "uncertain");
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
    const contender = new FileSessionStore(sessionPath, { lockTimeoutMs: 100 });
    assert.equal(await contender.withExclusive(() => contender.read()), null);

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
