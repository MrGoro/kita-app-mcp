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
    jsonResponse({ isWartungAktiv: true, message: "Wartung bis 18 Uhr im Haus Sonnenschein" }),
  );
  await assert.rejects(client.getAccountId(), (error) => {
    assert.ok(error instanceof MaintenanceError);
    assert.equal(error.code, "maintenance");
    assert.equal(error.message, "KitaPlus is in maintenance.");
    expectNoSecret(error.message, ["Wartung bis 18 Uhr", "Haus Sonnenschein"]);
    return true;
  });
});

test("maintenance is recognised before a misleading 401 is treated as a token rejection", async () => {
  const { client, transport } = clientWith(
    () => jsonResponse({ isWartungAktiv: true, message: "Wartung" }, 401),
  );
  await assert.rejects(client.getAccountId(), MaintenanceError);
  assert.equal(transport.posts.length, 0);
});

test("a Retry-After above the local budget is returned immediately and is not shortened", async () => {
  const sleeps = [];
  const { client, transport } = clientWith(
    () => jsonResponse({ message: "slow down" }, 429, { "retry-after": "60" }),
    { retries: { maxRetries: 2, maxDelayMs: 2_000 }, sleep: async (ms) => sleeps.push(ms) },
  );

  await assert.rejects(client.getAccountId(), (error) => {
    assert.ok(error instanceof RateLimitedError);
    assert.equal(error.retryAfterMs, 60_000, "the actual server recommendation is preserved");
    return true;
  });
  assert.equal(transport.requests.length, 1, "no automatic request before the server wait");
  assert.deepEqual(sleeps, []);
});

test("a Retry-After within the budget is waited out before the next request", async () => {
  const sleeps = [];
  const { client, transport } = clientWith(
    (request, count) =>
      count === 1
        ? jsonResponse({}, 429, { "retry-after": "0.12" })
        : jsonResponse({ success: true, data: { id: 7 } }),
    { retries: { maxRetries: 2, maxDelayMs: 1_000 }, sleep: async (ms) => sleeps.push(ms) },
  );

  const account = await client.getAccountId();
  assert.equal(account.id, 7);
  assert.equal(transport.requests.length, 2);
  assert.deepEqual(sleeps, [120]);
  assert.ok(sleeps[0] >= 120, "the automatic retry never precedes the server wait");
});

test("a service unavailable response does not trigger an early retry", async () => {
  const { client, transport } = clientWith(() => jsonResponse({}, 503, { "retry-after": "60" }));
  await assert.rejects(client.getAccountId(), (error) => {
    assert.ok(error instanceof UpstreamUnavailableError);
    assert.equal(error.retryAfterMs, 60_000);
    return true;
  });
  assert.equal(transport.gets.length, 1);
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

test("upstream text, raw causes and transformed secrets never reach a public error", async () => {
  const { inspect } = await import("node:util");
  const session = makeSession();
  const secret = "zwei  Leerzeichen und ein  Code";
  const privateText = "Elternbrief von Familie Beispiel";
  const { client } = clientWith(() =>
    jsonResponse(
      {
        success: false,
        message: `Bearer ${session.tokens.accessToken} rejected\u0000 ${secret} ${privateText}`,
        nested: { accessToken: session.tokens.accessToken, refreshToken: session.tokens.refreshToken },
      },
      400,
    ),
  );

  await assert.rejects(client.getAccountId(), (error) => {
    assert.equal(error.code, "upstream-rejected");
    assert.equal(error.status, 400);
    assert.equal(error.serverMessage, undefined, "no free upstream text field");
    assert.equal(error.cause, undefined, "no raw original error");
    for (const text of [
      error.message,
      String(error),
      inspect(error, { depth: 10, showHidden: true }),
      JSON.stringify(error),
    ]) {
      expectNoSecret(text, [
        session.tokens.accessToken,
        session.tokens.refreshToken,
        secret,
        "zwei Leerzeichen",
        privateText,
        "Familie Beispiel",
      ]);
    }
    return true;
  });
});

test("transformed synthetic secrets are redacted by the public helper", async () => {
  const { sanitizeServerMessage } = await import("kitaplus-client");
  const secret = "alpha  beta gamma";
  const variants = [
    secret,
    "alpha beta gamma",
    "alpha beta  gamma",
    "alpha%20%20beta%20gamma",
    "alpha++beta+gamma",
    JSON.stringify(secret).slice(1, -1),
    Buffer.from(secret, "utf8").toString("base64"),
    Buffer.from(secret, "utf8").toString("base64url"),
  ];
  for (const variant of variants) {
    const sanitized = sanitizeServerMessage(`diagnostic ${variant} end`, [secret]);
    assert.ok(sanitized, variant);
    expectNoSecret(sanitized, [secret, "alpha beta", "alpha++beta"]);
    assert.match(sanitized, /\[redacted\]/, variant);
  }
});

test("a transport failure keeps only a checked diagnostic code", async () => {
  const { inspect } = await import("node:util");
  const original = Object.assign(new Error("connect failed for secret-token"), { code: "ECONNREFUSED" });
  const transport = {
    async request() {
      throw original;
    },
  };
  const client = new KitaPlusClient({
    sessionStore: new MemorySessionStore(makeSession()),
    transport,
    now: () => NOW,
    retries: { maxRetries: 0 },
  });
  await assert.rejects(client.getAccountId(), (error) => {
    assert.ok(error instanceof TransportError);
    assert.equal(error.code, "transport");
    assert.equal(error.diagnostic, "ECONNREFUSED");
    assert.equal(error.cause, undefined);
    expectNoSecret(inspect(error, { depth: 10, showHidden: true }), ["secret-token"]);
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
