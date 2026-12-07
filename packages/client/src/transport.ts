import {
  ResponseTooLargeError,
  TransportError,
  TransportTimeoutError,
  safeDiagnostic,
} from "./errors.js";

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}

export interface HttpRequest {
  method: "GET" | "POST";
  url: string;
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  maxResponseBytes: number;
}

export interface HttpTransport {
  request(request: HttpRequest): Promise<HttpResponse>;
}

/**
 * Default transport. It never follows redirects, so Authorization headers and request bodies
 * cannot be forwarded to another host, and it bounds downloaded response bodies.
 */
export class FetchTransport implements HttpTransport {
  readonly #fetch: typeof fetch;

  constructor(fetchImplementation: typeof fetch = globalThis.fetch) {
    if (typeof fetchImplementation !== "function") {
      throw new TypeError("A fetch implementation is required.");
    }
    this.#fetch = fetchImplementation;
  }

  async request(request: HttpRequest): Promise<HttpResponse> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, request.timeoutMs);

    try {
      const response = await this.#fetch(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        redirect: "manual",
        signal: controller.signal,
      });

      const contentLength = Number(response.headers.get("content-length") ?? "");
      if (Number.isFinite(contentLength) && contentLength > request.maxResponseBytes) {
        await response.body?.cancel();
        throw new ResponseTooLargeError(request.maxResponseBytes);
      }

      const body = await readBody(response, request.maxResponseBytes);
      return {
        status: response.status,
        headers: headersToRecord(response.headers),
        body,
      };
    } catch (error) {
      if (error instanceof ResponseTooLargeError) throw error;
      if (timedOut || (error instanceof Error && error.name === "AbortError")) {
        throw new TransportTimeoutError();
      }
      if (error instanceof TransportError) throw error;
      throw new TransportError(undefined, safeDiagnostic(error));
    } finally {
      clearTimeout(timer);
    }
  }
}

async function readBody(response: Response, limitBytes: number): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > limitBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ResponseTooLargeError(limitBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function headersToRecord(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  headers.forEach((value, key) => {
    result[key.toLowerCase()] = value;
  });
  return result;
}
