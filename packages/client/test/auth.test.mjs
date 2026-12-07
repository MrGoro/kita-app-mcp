import assert from "node:assert/strict";
import { test } from "node:test";
import {
  KitaPlusClient,
  LoginRejectedError,
  MemorySessionStore,
  ReauthRequiredError,
  TwoFactorRejectedError,
  UnexpectedResponseError,
} from "kitaplus-client";
import {
  FAR_FUTURE,
  FakeTransport,
  FUTURE,
  NOW,
  accountHandler,
  expectNoSecret,
  jsonResponse,
  jwt,
  makeSession,
  routes,
} from "../test-support/upstream.mjs";

const USERNAME = "parent@example.test";
const PASSWORD = "correct-horse-battery-staple";
const CODE = "123456";

function loginBody(overrides = {}) {
  return {
    success: true,
    token: "access-token-login",
    refresh_token: "refresh-token-login",
    refresh_token_expiration: Math.floor((NOW + 30 * 24 * 60 * 60 * 1000) / 1000),
    rememberMe: true,
    ...overrides,
  };
}

test("login sends the documented JSON fields and stores no password", async () => {
  const store = new MemorySessionStore();
  const transport = new FakeTransport(() => jsonResponse(loginBody()));
  const client = new KitaPlusClient({ sessionStore: store, transport, now: () => NOW });

  const result = await client.login({ username: ` ${USERNAME} `, password: PASSWORD });

  assert.equal(result.status, "authenticated");
  assert.equal(transport.requests.length, 1);
  const [request] = transport.requests;
  assert.equal(request.method, "POST");
  const url = new URL(request.url);
  assert.equal(url.origin, "https://eappbroker.kitaplus.de");
  assert.equal(url.pathname, "/app/login_check");
  assert.equal(url.search, "");
  assert.match(request.headers["content-type"], /^application\/json/);
  assert.equal(request.headers.authorization, undefined);

  const body = JSON.parse(request.body);
  assert.equal(body.username, USERNAME);
  assert.equal(body.password, PASSWORD);
  assert.equal(body.rememberMe, true);
  assert.equal(body.authCode, null);
  assert.equal(typeof body.clientInfo, "object");
  assert.equal(typeof body.clientInfo.userAgent, "string");
  assert.equal(typeof body.clientInfo.browserFingerprint, "string");

  const persisted = await store.read();
  assert.equal(persisted.tokens.accessToken, "access-token-login");
  assert.equal(persisted.tokens.refreshToken, "refresh-token-login");
  const serialized = JSON.stringify(persisted);
  expectNoSecret(serialized, [USERNAME, PASSWORD, CODE]);
});

test("login returns a TOTP challenge and the continuation sends the code", async () => {
  const store = new MemorySessionStore();
  const transport = new FakeTransport((request, count) => {
    const body = JSON.parse(request.body);
    if (count === 1) {
      assert.equal(body.authCode, null);
      return jsonResponse({
        twoFaRequired: true,
        twoFaMethod: 1,
        twoFaDelivery: "Authenticator app",
      });
    }
    assert.equal(body.authCode, CODE);
    return jsonResponse(loginBody());
  });
  const client = new KitaPlusClient({ sessionStore: store, transport, now: () => NOW });

  const challenge = await client.login({ username: USERNAME, password: PASSWORD });
  assert.equal(challenge.status, "two-factor-required");
  assert.equal(challenge.challenge.method, "totp");
  assert.equal(challenge.challenge.deliveryTime, "Authenticator app");
  assert.equal((await store.read()), null);

  const completed = await client.completeTwoFactor({
    username: USERNAME,
    password: PASSWORD,
    authCode: CODE,
  });
  assert.equal(completed.status, "authenticated");
  assert.equal(transport.requests.length, 2);
  assert.equal((await store.read()).tokens.accessToken, "access-token-login");
});

test("an e-mail-code challenge is reported as such", async () => {
  const transport = new FakeTransport(() =>
    jsonResponse({ twoFaRequired: true, twoFaMethod: "2", twoFaDelivery: 12 }),
  );
  const client = new KitaPlusClient({ transport, sessionStore: new MemorySessionStore(), now: () => NOW });

  const result = await client.login({ username: USERNAME, password: PASSWORD });
  assert.equal(result.status, "two-factor-required");
  assert.equal(result.challenge.method, "email-code");
  assert.equal(result.challenge.deliveryTime, "12");
});

test("a rejected one-time code is distinguishable from a wrong password", async () => {
  const transport = new FakeTransport(() =>
    jsonResponse({ twoFaRequired: true, twoFaMethod: 1, message: "code 123456 is wrong" }),
  );
  const client = new KitaPlusClient({ transport, sessionStore: new MemorySessionStore(), now: () => NOW });

  await assert.rejects(
    client.completeTwoFactor({ username: USERNAME, password: PASSWORD, authCode: CODE }),
    (error) => {
      assert.ok(error instanceof TwoFactorRejectedError);
      assert.ok(error instanceof LoginRejectedError);
      assert.equal(error.code, "two-factor-rejected");
      expectNoSecret(error.message, [USERNAME, PASSWORD, CODE]);
      return true;
    },
  );
});

test("a rejected login never exposes credentials in its error", async () => {
  const transport = new FakeTransport(() =>
    jsonResponse(
      {
        success: false,
        message: `Login for ${USERNAME} failed: password ${PASSWORD} and code ${CODE} are invalid.`,
      },
      401,
    ),
  );
  const client = new KitaPlusClient({ transport, sessionStore: new MemorySessionStore(), now: () => NOW });

  await assert.rejects(
    client.login({ username: USERNAME, password: PASSWORD, authCode: CODE }),
    (error) => {
      assert.ok(error instanceof LoginRejectedError);
      assert.equal(error.code, "login-rejected");
      assert.equal(error.status, 401);
      expectNoSecret(error.message, [USERNAME, PASSWORD, CODE]);
      return true;
    },
  );
});

test("a login response without a token is a typed unexpected response", async () => {
  const transport = new FakeTransport(() => jsonResponse({ success: true, refresh_token: "only-refresh" }));
  const client = new KitaPlusClient({ transport, sessionStore: new MemorySessionStore(), now: () => NOW });

  await assert.rejects(
    client.login({ username: USERNAME, password: PASSWORD }),
    (error) => error instanceof UnexpectedResponseError && error.code === "unexpected-response",
  );
});

test("rememberMe=false survives login and refresh when the upstream omits the field", async () => {
  const store = new MemorySessionStore();
  const sent = [];
  const transport = new FakeTransport((request, count) => {
    const path = new URL(request.url).pathname;
    if (path === "/app/login_check") {
      sent.push(JSON.parse(request.body));
      return jsonResponse({
        success: true,
        token: "login-access-without-expiry",
        refresh_token: "login-refresh",
        refresh_token_expiration: Math.floor(FAR_FUTURE / 1000),
      });
    }
    if (path === "/app/refresh_token") {
      sent.push(Object.fromEntries(new URLSearchParams(request.body)));
      return jsonResponse({
        success: true,
        token: jwt(FAR_FUTURE),
        refresh_token: "rotated-refresh",
        refresh_token_expiration: Math.floor(FAR_FUTURE / 1000),
      });
    }
    return jsonResponse({ success: true, data: { id: 7 } }, count === 0 ? 500 : 200);
  });
  const client = new KitaPlusClient({ sessionStore: store, transport, now: () => NOW });

  const login = await client.login({
    username: USERNAME,
    password: PASSWORD,
    rememberMe: false,
  });
  assert.equal(login.status, "authenticated");
  assert.equal(sent[0].rememberMe, false);
  assert.equal((await store.read()).tokens.rememberMe, false);

  const account = await client.getAccountId();
  assert.equal(account.id, 7);
  assert.equal(sent[1].rememberMe, "false", "the refresh form keeps the stored preference");
  assert.equal((await store.read()).tokens.rememberMe, false);
});

test("a stored session is reused by a second client without another login", async () => {
  const store = new MemorySessionStore(makeSession());
  const transport = new FakeTransport(routes({ "/benutzer/get_own": accountHandler() }));
  const client = new KitaPlusClient({ sessionStore: store, transport, now: () => NOW });

  const account = await client.getAccountId();
  assert.equal(account.id, 7);
  assert.equal(transport.requests.length, 1);
  const request = transport.requests[0];
  assert.equal(request.method, "GET");
  assert.equal(request.headers.authorization, `Bearer ${makeSession().tokens.accessToken}`);
  assert.equal(request.headers["x-requested-with"], "XMLHttpRequest");
  assert.equal(transport.posts.length, 0);
});

test("a missing session is reported as reauthentication, not as a transport error", async () => {
  const transport = new FakeTransport(() => jsonResponse({ success: true, data: { id: 7 } }));
  const client = new KitaPlusClient({ transport, sessionStore: new MemorySessionStore(), now: () => NOW });

  await assert.rejects(
    client.getAccountId(),
    (error) => error instanceof ReauthRequiredError && error.reason === "missing-session",
  );
  assert.equal(transport.requests.length, 0);

  const info = await client.getSessionInfo();
  assert.equal(info.state, "missing");
  assert.equal(info.canRefresh, false);
});

test("clearSession removes the stored tokens and requires a new login", async () => {
  const store = new MemorySessionStore(makeSession());
  const transport = new FakeTransport(routes({ "/benutzer/get_own": accountHandler() }));
  const client = new KitaPlusClient({ sessionStore: store, transport, now: () => NOW });

  await client.clearSession();
  assert.equal(await store.read(), null);
  await assert.rejects(client.getAccountId(), ReauthRequiredError);
  assert.equal(transport.requests.length, 0);
});

test("session information is safe and reflects token lifetimes", async () => {
  const active = new KitaPlusClient({
    sessionStore: new MemorySessionStore(makeSession()),
    transport: new FakeTransport(() => jsonResponse({})),
    now: () => NOW,
  });
  const info = await active.getSessionInfo();
  assert.equal(info.state, "active");
  assert.equal(info.accessTokenExpiresAt, FUTURE);
  assert.equal(info.canRefresh, true);
  assert.equal("accessToken" in info, false);
  assert.equal("refreshToken" in info, false);

  const expired = new KitaPlusClient({
    sessionStore: new MemorySessionStore(
      makeSession({ tokens: { refreshTokenExpiresAt: NOW - 1 } }),
    ),
    transport: new FakeTransport(() => jsonResponse({})),
    now: () => NOW,
  });
  const expiredInfo = await expired.getSessionInfo();
  assert.equal(expiredInfo.state, "expired");
  assert.equal(expiredInfo.canRefresh, false);
});
