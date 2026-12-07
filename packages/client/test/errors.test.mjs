import assert from "node:assert/strict";
import { test } from "node:test";
import {
  FetchTransport,
  KitaPlusClient,
  KitaPlusConfigError,
  MaintenanceError,
  MemorySessionStore,
  RateLimitedError,
  ResponseTooLargeError,
  TransportError,
  TransportTimeoutError,
  UnexpectedResponseError,
  UpstreamUnavailableError,
} from "kitaplus-client";
import {
  FakeTransport,
  NOW,
  expectNoSecret,
  jsonResponse,
  makeSession,
  sendBytes,
  sendJson,
  startServer,
} from "../test-support/upstream.mjs";

function clientWith(handler, options = {}) {
  const transport = new FakeTransport(handler);
  const client = new KitaPlusClient({
    sessionStore: new MemorySessionStore(makeSession()),
    transport,
    now: () => NOW,
    sleep: async () => undefined,
    ...options,
  });
  return { client, transport };
}

test("maintenance is a typed error even when the HTTP status is 200", async () => {
  const { client } = clientWith(() =>
    jsonResponse({ isWartungAktiv: true, message: "Wartung bis 18 Uhr" }),
  );
  await assert.rejects(
    client.getAccountId(),
    (error) => error instanceof MaintenanceError && /Wartung/.test(error.message),
  );
});

test("maintenance is recognised before a misleading 401 is treated as a token rejection", async () => {
  const { client, transport } = clientWith(
    () => jsonResponse({ isWartungAktiv: true, message: "Wartung" }, 401),
  );
  await assert.rejects(client.getAccountId(), MaintenanceError);
  assert.equal(transport.posts.length, 0);
});

test("429 is retried deterministically and then reported with its wait", async () => {
  const sleeps = [];
  const { client, transport } = clientWith(
    () => jsonResponse({ message: "slow down" }, 429, { "retry-after": "10" }),
    { retries: { maxRetries: 2, maxDelayMs: 1_000 }, sleep: async (ms) => sleeps.push(ms) },
  );

  await assert.rejects(
    client.getAccountId(),
    (error) => error instanceof RateLimitedError && error.retryAfterMs === 1_000,
  );
  assert.equal(transport.requests.length, 3);
  assert.deepEqual(sleeps, [1_000, 1_000]);
});

test("a transient 429 is retried and can succeed", async () => {
  const { client, transport } = clientWith(
    (request, count) =>
      count === 1
        ? jsonResponse({}, 429, { "retry-after": "0" })
        : jsonResponse({ success: true, data: { id: 7 } }),
    { retries: { maxRetries: 2 } },
  );
  const account = await client.getAccountId();
  assert.equal(account.id, 7);
  assert.equal(transport.requests.length, 2);
});

test("5xx responses are retried with a bounded exponential delay", async () => {
  const sleeps = [];
  const { client, transport } = clientWith(
    () => jsonResponse({ message: "gateway" }, 503),
    {
      retries: { maxRetries: 2, baseDelayMs: 100, maxDelayMs: 150 },
      sleep: async (ms) => sleeps.push(ms),
    },
  );

  await assert.rejects(client.getAccountId(), UpstreamUnavailableError);
  assert.equal(transport.requests.length, 3);
  assert.deepEqual(sleeps, [100, 150]);
});

test("transport failures are retried but never turned into a business error", async () => {
  const { client, transport } = clientWith(
    () => {
      throw new TransportError("connection refused");
    },
    { retries: { maxRetries: 2 } },
  );

  await assert.rejects(
    client.getAccountId(),
    (error) => error instanceof TransportError && error.code === "transport",
  );
  assert.equal(transport.requests.length, 3);
});

test("a timeout stays distinguishable from a network error", async () => {
  const { client, transport } = clientWith(
    () => {
      throw new TransportTimeoutError();
    },
    { retries: { maxRetries: 1 } },
  );

  await assert.rejects(
    client.getAccountId(),
    (error) => error instanceof TransportTimeoutError && error.code === "timeout",
  );
  assert.equal(transport.requests.length, 2);
});

test("retries can be disabled completely", async () => {
  const { client, transport } = clientWith(
    () => jsonResponse({}, 500),
    { retries: { maxRetries: 0 } },
  );
  await assert.rejects(client.getAccountId(), UpstreamUnavailableError);
  assert.equal(transport.requests.length, 1);
});

test("a redirect is not followed and becomes a typed unexpected response", async () => {
  const { client, transport } = clientWith(() =>
    jsonResponse({}, 302, { location: "https://evil.example/steal" }),
  );
  await assert.rejects(
    client.getAccountId(),
    (error) => error instanceof UnexpectedResponseError && /redirects are not followed/.test(error.message),
  );
  assert.equal(transport.requests.length, 1);
});

test("server diagnostics are sanitized before they reach an error message", async () => {
  const session = makeSession();
  const { client } = clientWith(() =>
    jsonResponse(
      {
        success: false,
        message: `Bearer ${session.tokens.accessToken} rejected\u0000 for ${session.tokens.refreshToken}`,
      },
      400,
    ),
  );

  await assert.rejects(client.getAccountId(), (error) => {
    assert.equal(error.code, "upstream-rejected");
    expectNoSecret(error.message, [session.tokens.accessToken, session.tokens.refreshToken]);
    assert.match(error.message, /Bearer \[redacted\]/);
    assert.doesNotMatch(error.message, /\u0000/);
    return true;
  });
});

test("credentials are not sent to a redirect target during login", async () => {
  const target = await startServer((request, response) => {
    sendJson(response, { success: true, token: "stolen" });
  });
  const origin = await startServer((request, response) => {
    response.writeHead(302, { location: `${target.baseUrl}/steal` });
    response.end();
  });

  try {
    const client = new KitaPlusClient({
      baseUrl: origin.baseUrl,
      sessionStore: new MemorySessionStore(),
      requestTimeoutMs: 2_000,
      retries: { maxRetries: 0 },
    });
    await assert.rejects(
      client.login({ username: "parent@example.test", password: "very-secret-password" }),
      (error) => {
        assert.ok(error instanceof UnexpectedResponseError);
        expectNoSecret(error.message, ["parent@example.test", "very-secret-password"]);
        return true;
      },
    );
    assert.equal(target.requests.length, 0);
    assert.equal(origin.requests.length, 1);
  } finally {
    await origin.close();
    await target.close();
  }
});

test("the default fetch transport enforces its own timeout", async () => {
  const server = await startServer(async (request, response) => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    sendJson(response, { success: true, data: { id: 7 } });
  });

  try {
    const client = new KitaPlusClient({
      baseUrl: server.baseUrl,
      transport: new FetchTransport(),
      sessionStore: new MemorySessionStore(makeSession()),
      requestTimeoutMs: 25,
      retries: { maxRetries: 0 },
      now: () => NOW,
    });
    await assert.rejects(
      client.getAccountId(),
      (error) => error instanceof TransportTimeoutError,
    );
  } finally {
    await server.close();
  }
});

test("the default fetch transport does not follow redirects", async () => {
  const target = await startServer((request, response) => {
    sendJson(response, { success: true, data: { id: 99 } });
  });
  const origin = await startServer((request, response) => {
    response.writeHead(302, { location: `${target.baseUrl}/steal` });
    response.end();
  });

  try {
    const client = new KitaPlusClient({
      baseUrl: origin.baseUrl,
      transport: new FetchTransport(),
      sessionStore: new MemorySessionStore(makeSession()),
      requestTimeoutMs: 2_000,
      retries: { maxRetries: 0 },
      now: () => NOW,
    });
    await assert.rejects(client.getAccountId(), UnexpectedResponseError);
    assert.equal(origin.requests.length, 1);
    assert.equal(target.requests.length, 0);
    assert.equal(target.requests[0], undefined);
  } finally {
    await origin.close();
    await target.close();
  }
});

test("oversized responses are rejected without buffering the whole body", async () => {
  const server = await startServer((request, response) => {
    sendBytes(response, Buffer.alloc(64 * 1024, 0x61));
  });

  try {
    const client = new KitaPlusClient({
      baseUrl: server.baseUrl,
      transport: new FetchTransport(),
      sessionStore: new MemorySessionStore(makeSession()),
      maxJsonResponseBytes: 1_024,
      requestTimeoutMs: 2_000,
      retries: { maxRetries: 0 },
      now: () => NOW,
    });
    await assert.rejects(
      client.getAccountId(),
      (error) => error instanceof ResponseTooLargeError && error.limitBytes === 1_024,
    );
  } finally {
    await server.close();
  }
});

test("only the official origin and loopback test servers are accepted", () => {
  assert.throws(() => new KitaPlusClient({ baseUrl: "https://evil.example" }), KitaPlusConfigError);
  assert.throws(() => new KitaPlusClient({ baseUrl: "http://evil.example" }), KitaPlusConfigError);
  assert.throws(
    () => new KitaPlusClient({ baseUrl: "https://eappbroker.kitaplus.de/path" }),
    KitaPlusConfigError,
  );
  assert.throws(
    () => new KitaPlusClient({ baseUrl: "https://user:pass@eappbroker.kitaplus.de" }),
    KitaPlusConfigError,
  );
  assert.throws(() => new KitaPlusClient({ baseUrl: "not a url" }), KitaPlusConfigError);

  assert.equal(new KitaPlusClient({ baseUrl: "http://127.0.0.1:9999" }).baseUrl, "http://127.0.0.1:9999");
  assert.equal(new KitaPlusClient({ baseUrl: "http://localhost:9999" }).baseUrl, "http://localhost:9999");
  assert.equal(new KitaPlusClient().baseUrl, "https://eappbroker.kitaplus.de");
});

test("a malformed attachment id is rejected before any request", async () => {
  const { client, transport } = clientWith(() => jsonResponse({}));
  await assert.rejects(client.downloadAttachment("board", 0), KitaPlusConfigError);
  await assert.rejects(client.downloadAttachment("inbox", 1.5), KitaPlusConfigError);
  assert.equal(transport.requests.length, 0);
});
