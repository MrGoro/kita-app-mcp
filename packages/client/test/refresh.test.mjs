import assert from "node:assert/strict";
import { test } from "node:test";
import {
  KitaPlusClient,
  MaintenanceError,
  MemorySessionStore,
  RateLimitedError,
  ReauthRequiredError,
  SessionStateUncertainError,
  TransportError,
} from "kitaplus-client";
import {
  FakeTransport,
  FAR_FUTURE,
  FUTURE,
  NOW,
  accountHandler,
  jsonResponse,
  jwt,
  makeSession,
  routes,
} from "../test-support/upstream.mjs";

const OLD_ACCESS = "access-token-old";
const NEW_ACCESS = jwt(FAR_FUTURE);
const OLD_REFRESH = "refresh-token-old";
const NEW_REFRESH = "refresh-token-new";

function expiringSession(overrides = {}) {
  return makeSession({
    tokens: {
      accessToken: OLD_ACCESS,
      accessTokenExpiresAt: NOW - 1_000,
      ...overrides,
    },
  });
}

function refreshHandler(overrides = {}) {
  return (request, count) => {
    if (request.method === "POST" && new URL(request.url).pathname === "/app/refresh_token") {
      return overrides.refresh?.(request, count) ?? jsonResponse(refreshedBody());
    }
    if (new URL(request.url).pathname === "/benutzer/get_own") return accountHandler()();
    return jsonResponse({ success: false, message: "unexpected request" }, 404);
  };
}

function refreshedBody() {
  return {
    success: true,
    token: NEW_ACCESS,
    refresh_token: NEW_REFRESH,
    refresh_token_expiration: Math.floor(FAR_FUTURE / 1000),
    rememberMe: true,
  };
}

test("parallel reads in one process trigger exactly one refresh and all see the rotated token", async () => {
  const store = new MemorySessionStore(expiringSession());
  const transport = new FakeTransport(refreshHandler());
  const client = new KitaPlusClient({
    sessionStore: store,
    transport,
    now: () => NOW,
    retries: { maxRetries: 0 },
    sleep: async () => undefined,
  });

  const results = await Promise.all(Array.from({ length: 8 }, () => client.getAccountId()));
  assert.equal(results.length, 8);
  assert.equal(transport.posts.length, 1, "one refresh for eight concurrent reads");
  assert.equal(transport.gets.length, 8);
  for (const request of transport.gets) {
    assert.equal(request.headers.authorization, `Bearer ${NEW_ACCESS}`);
  }

  const persisted = await store.read();
  assert.equal(persisted.tokens.accessToken, NEW_ACCESS);
  assert.equal(persisted.tokens.refreshToken, NEW_REFRESH);
  assert.equal(persisted.refreshState.kind, "idle");
});

test("a second client reuses the rotated token from the shared store", async () => {
  const store = new MemorySessionStore(expiringSession());
  const firstTransport = new FakeTransport(refreshHandler());
  const first = new KitaPlusClient({ sessionStore: store, transport: firstTransport, now: () => NOW });
  await first.getAccountId();

  const secondTransport = new FakeTransport(routes({ "/benutzer/get_own": accountHandler() }));
  const second = new KitaPlusClient({ sessionStore: store, transport: secondTransport, now: () => NOW });
  await second.getAccountId();

  assert.equal(secondTransport.posts.length, 0);
  assert.equal(secondTransport.gets[0].headers.authorization, `Bearer ${NEW_ACCESS}`);
});

test("a GET rejected with 401 is retried after one token rotation", async () => {
  let current = "rotated-token-only";
  const store = new MemorySessionStore(makeSession({ tokens: { accessToken: OLD_ACCESS } }));
  const transport = new FakeTransport((request) => {
    const path = new URL(request.url).pathname;
    if (path === "/app/refresh_token") {
      current = NEW_ACCESS;
      return jsonResponse({ success: true, token: NEW_ACCESS, refresh_token: NEW_REFRESH });
    }
    if (path === "/benutzer/get_own") {
      return request.headers.authorization === `Bearer ${current}`
        ? jsonResponse({ success: true, data: { id: 7 } })
        : jsonResponse({ success: false, message: "token rejected" }, 401);
    }
    return jsonResponse({}, 404);
  });
  const client = new KitaPlusClient({ sessionStore: store, transport, now: () => NOW });

  const account = await client.getAccountId();
  assert.equal(account.id, 7);
  assert.equal(transport.posts.length, 1);
  assert.equal(transport.gets.length, 2);
});

test("parallel callers that already sent the old token reuse the rotation instead of refreshing twice", async () => {
  let current = "rotated-token-only";
  let releaseRefresh;
  const gate = new Promise((resolve) => {
    releaseRefresh = resolve;
  });
  const store = new MemorySessionStore(makeSession({ tokens: { accessToken: OLD_ACCESS } }));
  const transport = new FakeTransport(async (request) => {
    const path = new URL(request.url).pathname;
    if (path === "/app/refresh_token") {
      releaseRefresh();
      await gate;
      current = NEW_ACCESS;
      return jsonResponse({ success: true, token: NEW_ACCESS, refresh_token: NEW_REFRESH });
    }
    if (path === "/benutzer/get_own") {
      return request.headers.authorization === `Bearer ${current}`
        ? jsonResponse({ success: true, data: { id: 7 } })
        : jsonResponse({ success: false }, 401);
    }
    return jsonResponse({}, 404);
  });
  const client = new KitaPlusClient({ sessionStore: store, transport, now: () => NOW });

  const results = await Promise.all([client.getAccountId(), client.getAccountId(), client.getAccountId()]);
  assert.equal(results.length, 3);
  // One caller rotates; the other two either wait for it or see the changed token on their 401.
  assert.equal(transport.posts.length, 1);
});

test("a rejected refresh is persisted and never blindly repeated", async () => {
  const store = new MemorySessionStore(expiringSession());
  const transport = new FakeTransport(
    refreshHandler({ refresh: () => jsonResponse({ success: false, message: "refresh rejected" }, 401) }),
  );
  const client = new KitaPlusClient({ sessionStore: store, transport, now: () => NOW });

  await assert.rejects(
    client.getAccountId(),
    (error) => error instanceof ReauthRequiredError && error.reason === "refresh-rejected",
  );
  const persisted = await store.read();
  assert.equal(persisted.refreshState.kind, "rejected");
  assert.equal(persisted.refreshState.reason, "refresh-rejected");

  await assert.rejects(
    client.getAccountId(),
    (error) => error instanceof ReauthRequiredError && error.reason === "refresh-rejected",
  );
  assert.equal(transport.posts.length, 1, "the rejected refresh token is not sent again");
});

test("an expired refresh token fails locally without a network request", async () => {
  const store = new MemorySessionStore(
    makeSession({
      tokens: {
        accessToken: OLD_ACCESS,
        accessTokenExpiresAt: NOW - 1_000,
        refreshTokenExpiresAt: NOW - 1,
      },
    }),
  );
  const transport = new FakeTransport(() => jsonResponse({}));
  const client = new KitaPlusClient({ sessionStore: store, transport, now: () => NOW });

  await assert.rejects(
    client.getAccountId(),
    (error) => error instanceof ReauthRequiredError && error.reason === "refresh-expired",
  );
  assert.equal(transport.requests.length, 0);
  assert.equal((await store.read()).refreshState.kind, "rejected");
});

test("a lost refresh response leaves a visible uncertain state and is not retried", async () => {
  const store = new MemorySessionStore(expiringSession());
  const transport = new FakeTransport(
    refreshHandler({
      refresh: () => {
        throw new TransportError("connection reset");
      },
    }),
  );
  const client = new KitaPlusClient({ sessionStore: store, transport, now: () => NOW });

  await assert.rejects(
    client.getAccountId(),
    (error) => error instanceof SessionStateUncertainError && error.reason === "transport",
  );
  const persisted = await store.read();
  assert.equal(persisted.refreshState.kind, "uncertain");
  assert.equal(persisted.refreshState.reason, "transport");
  assert.equal(persisted.tokens.refreshToken, OLD_REFRESH, "the possibly rotated token is kept for diagnosis");

  await assert.rejects(
    client.getAccountId(),
    (error) => error instanceof SessionStateUncertainError,
  );
  assert.equal(transport.posts.length, 1, "an uncertain rotation is never silently retried");
});

test("a rotated pair that cannot be stored becomes uncertain and the old token is not retried", async () => {
  const inner = new MemorySessionStore(expiringSession());
  const store = {
    read: () => inner.read(),
    clear: () => inner.clear(),
    withExclusive: (operation) => inner.withExclusive(operation),
    async write(session) {
      if (
        session.refreshState.kind === "idle" &&
        session.tokens.accessToken === NEW_ACCESS
      ) {
        throw new Error("simulated disk full after the refresh response");
      }
      await inner.write(session);
    },
  };
  const transport = new FakeTransport(refreshHandler());
  const client = new KitaPlusClient({ sessionStore: store, transport, now: () => NOW });

  await assert.rejects(
    client.getAccountId(),
    (error) => error instanceof SessionStateUncertainError && error.reason === "unexpected-response",
  );
  const persisted = await inner.read();
  assert.equal(persisted.refreshState.kind, "uncertain");
  assert.equal(persisted.tokens.refreshToken, OLD_REFRESH);

  await assert.rejects(client.getAccountId(), SessionStateUncertainError);
  assert.equal(transport.posts.length, 1, "the possibly rotated token is never sent again");
});

test("a server error or malformed refresh response also becomes uncertain", async () => {
  for (const [setup, reason] of [
    [() => jsonResponse({ success: false, message: "gateway" }, 502), "server-error"],
    [() => jsonResponse({ unexpected: true }), "unexpected-response"],
    [() => ({ status: 200, headers: {}, body: "not json" }), "unexpected-response"],
  ]) {
    const store = new MemorySessionStore(expiringSession());
    const transport = new FakeTransport(refreshHandler({ refresh: setup }));
    const client = new KitaPlusClient({ sessionStore: store, transport, now: () => NOW });

    await assert.rejects(
      client.getAccountId(),
      (error) => error instanceof SessionStateUncertainError && error.reason === reason,
    );
    assert.equal((await store.read()).refreshState.kind, "uncertain");
  }
});

test("maintenance and 429 during refresh return a typed error and keep the session retryable", async () => {
  const maintenanceStore = new MemorySessionStore(expiringSession());
  const maintenance = new KitaPlusClient({
    sessionStore: maintenanceStore,
    transport: new FakeTransport(
      refreshHandler({ refresh: () => jsonResponse({ isWartungAktiv: true, message: "wartung" }) }),
    ),
    now: () => NOW,
  });
  await assert.rejects(maintenance.getAccountId(), MaintenanceError);
  assert.equal((await maintenanceStore.read()).refreshState.kind, "idle");

  const rateStore = new MemorySessionStore(expiringSession());
  const rate = new KitaPlusClient({
    sessionStore: rateStore,
    transport: new FakeTransport(
      refreshHandler({
        refresh: () => jsonResponse({ message: "slow down" }, 429, { "retry-after": "5" }),
      }),
    ),
    now: () => NOW,
  });
  await assert.rejects(
    rate.getAccountId(),
    (error) => error instanceof RateLimitedError && error.retryAfterMs === 5_000,
  );
  assert.equal((await rateStore.read()).refreshState.kind, "idle");
});

test("an in-progress refresh marker from an interrupted process becomes uncertain", async () => {
  const store = new MemorySessionStore(
    makeSession({ refreshState: { kind: "in-progress", startedAt: NOW - 5_000 } }),
  );
  const transport = new FakeTransport(() => jsonResponse({}));
  const client = new KitaPlusClient({ sessionStore: store, transport, now: () => NOW });

  const info = await client.getSessionInfo();
  assert.equal(info.state, "uncertain");
  const persisted = await store.read();
  assert.equal(persisted.refreshState.kind, "uncertain");
  assert.equal(persisted.refreshState.reason, "interrupted");

  await assert.rejects(
    client.getAccountId(),
    (error) => error instanceof SessionStateUncertainError && error.reason === "interrupted",
  );
  assert.equal(transport.requests.length, 0);
});

test("a still-valid access token is used without a refresh", async () => {
  const store = new MemorySessionStore(
    makeSession({ tokens: { accessToken: OLD_ACCESS, accessTokenExpiresAt: FUTURE } }),
  );
  const transport = new FakeTransport(routes({ "/benutzer/get_own": accountHandler() }));
  const client = new KitaPlusClient({ sessionStore: store, transport, now: () => NOW });

  await client.getAccountId();
  assert.equal(transport.posts.length, 0);
});
