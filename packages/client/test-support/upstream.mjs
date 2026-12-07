import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";

export const NOW = 1_800_000_000_000; // 2027-01-15T08:00:00Z, well away from real time.
export const FUTURE = NOW + 60 * 60 * 1000;
export const FAR_FUTURE = NOW + 30 * 24 * 60 * 60 * 1000;

export function jwt(expiresAtMs = FUTURE) {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(expiresAtMs / 1000) })).toString("base64url");
  return `${header}.${payload}.synthetic-signature`;
}

export function makeSession(overrides = {}) {
  const tokens = {
    accessToken: jwt(),
    refreshToken: "refresh-token-old",
    accessTokenExpiresAt: FUTURE,
    refreshTokenExpiresAt: FAR_FUTURE,
    rememberMe: true,
    ...(overrides.tokens ?? {}),
  };
  return {
    version: 1,
    tokens,
    refreshState: overrides.refreshState ?? { kind: "idle" },
    updatedAt: overrides.updatedAt ?? NOW,
  };
}

export function toBytes(value) {
  if (value === undefined) return new Uint8Array();
  if (value instanceof Uint8Array) return value;
  if (Buffer.isBuffer(value)) return new Uint8Array(value);
  if (typeof value === "string") return new TextEncoder().encode(value);
  return new TextEncoder().encode(JSON.stringify(value));
}

export function jsonResponse(body, status = 200, headers = {}) {
  return {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
    body: toBytes(body),
  };
}

/**
 * Deterministic transport double. The handler receives the request and the 1-based request number.
 * It may return an HttpResponse-shaped object or throw to simulate a transport failure.
 */
export class FakeTransport {
  constructor(handler) {
    this.handler = handler;
    this.requests = [];
  }

  async request(request) {
    this.requests.push(request);
    const response = await this.handler(request, this.requests.length);
    if (!response) throw new Error("The fake transport handler returned no response.");
    return {
      status: response.status ?? 200,
      headers: response.headers ?? {},
      body: toBytes(response.body),
    };
  }

  get posts() {
    return this.requests.filter((request) => request.method === "POST");
  }

  get gets() {
    return this.requests.filter((request) => request.method === "GET");
  }
}

export function routes(handlers) {
  return (request, count) => {
    const url = new URL(request.url);
    const handler = handlers[url.pathname];
    if (!handler) return jsonResponse({ success: false, message: `unexpected path ${url.pathname}` }, 404);
    return handler(request, url, count);
  };
}

export function accountHandler() {
  return () => jsonResponse({ success: true, data: { id: 7, vorname: "Synthetic" } });
}

export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Start a loopback HTTP server. The handler receives (record, res, count) and may write the response. */
export async function startServer(handler) {
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const record = {
      method: request.method ?? "GET",
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: request.headers,
      body: Buffer.concat(chunks).toString("utf8"),
    };
    requests.push(record);
    try {
      await handler(record, response, requests.length);
    } catch {
      if (!response.headersSent) response.writeHead(500, { "content-type": "text/plain" });
      response.end("handler failed");
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    async close() {
      server.closeAllConnections?.();
      server.close();
      await once(server, "close");
    },
  };
}

export function sendJson(response, body, status = 200, headers = {}) {
  const payload = Buffer.from(JSON.stringify(body));
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(payload.byteLength),
    ...headers,
  });
  response.end(payload);
}

export function sendBytes(response, bytes, status = 200, headers = {}) {
  const payload = Buffer.from(bytes);
  response.writeHead(status, {
    "content-type": "application/octet-stream",
    "content-length": String(payload.byteLength),
    ...headers,
  });
  response.end(payload);
}

export function queryOf(request) {
  return Object.fromEntries(new URL(request.url).searchParams);
}

export function expectNoSecret(text, secrets) {
  for (const secret of secrets) {
    if (secret && text.includes(secret)) {
      throw new Error(`The text contains a secret value that must not appear: ${secret.slice(0, 4)}...`);
    }
  }
}
