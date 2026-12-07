/** Typed errors at the KitaPlus HTTP boundary. Messages never contain credentials. */

export type KitaPlusErrorCode =
  | "config"
  | "transport"
  | "timeout"
  | "response-too-large"
  | "unexpected-response"
  | "upstream-rejected"
  | "upstream-unavailable"
  | "rate-limited"
  | "maintenance"
  | "login-rejected"
  | "two-factor-rejected"
  | "reauth-required"
  | "session-uncertain"
  | "session-store"
  | "attachment-unavailable"
  | "attachment-invalid"
  | "attachment-too-large";

export class KitaPlusError extends Error {
  readonly code: KitaPlusErrorCode;

  constructor(code: KitaPlusErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options && "cause" in options ? { cause: options.cause } : undefined);
    this.name = new.target.name;
    this.code = code;
  }
}

/** Configuration that would send credentials outside the documented KitaPlus backend. */
export class KitaPlusConfigError extends KitaPlusError {
  constructor(message: string) {
    super("config", message);
  }
}

export class TransportError extends KitaPlusError {
  constructor(
    message = "The KitaPlus request failed before a response was received.",
    options?: { cause?: unknown },
    code: "transport" | "timeout" = "transport",
  ) {
    super(code, message, options);
  }
}

export class TransportTimeoutError extends TransportError {
  constructor(message = "The KitaPlus request timed out.") {
    super(message, undefined, "timeout");
    this.name = "TransportTimeoutError";
  }
}

export class ResponseTooLargeError extends KitaPlusError {
  readonly limitBytes: number;

  constructor(limitBytes: number, message = `The upstream response exceeded the ${limitBytes} byte limit.`) {
    super("response-too-large", message);
    this.limitBytes = limitBytes;
  }
}

/** A response that does not match the documented contract (missing data, wrong type, invalid JSON). */
export class UnexpectedResponseError extends KitaPlusError {
  readonly endpoint: string;
  readonly status: number;
  readonly reason: string;

  constructor(endpoint: string, status: number, reason: string) {
    super("unexpected-response", `Unexpected KitaPlus response for ${endpoint} (HTTP ${status}): ${reason}`);
    this.endpoint = endpoint;
    this.status = status;
    this.reason = reason;
  }
}

/** HTTP 200/4xx with success:false or a documented server-side rejection. */
export class UpstreamRejectedError extends KitaPlusError {
  readonly endpoint: string;
  readonly status: number;
  readonly serverMessage: string | undefined;

  constructor(endpoint: string, status: number, serverMessage?: string) {
    super(
      "upstream-rejected",
      `KitaPlus rejected ${endpoint} (HTTP ${status})${serverMessage ? `: ${serverMessage}` : "."}`,
    );
    this.endpoint = endpoint;
    this.status = status;
    this.serverMessage = serverMessage;
  }
}

export class UpstreamUnavailableError extends KitaPlusError {
  readonly endpoint: string;
  readonly status: number;
  readonly serverMessage: string | undefined;

  constructor(endpoint: string, status: number, serverMessage?: string) {
    super(
      "upstream-unavailable",
      `KitaPlus was unavailable for ${endpoint} (HTTP ${status})${serverMessage ? `: ${serverMessage}` : "."}`,
    );
    this.endpoint = endpoint;
    this.status = status;
    this.serverMessage = serverMessage;
  }
}

export class RateLimitedError extends KitaPlusError {
  readonly endpoint: string;
  readonly status: number;
  readonly retryAfterMs: number | undefined;

  constructor(endpoint: string, status: number, retryAfterMs?: number) {
    super(
      "rate-limited",
      `KitaPlus rate-limited ${endpoint} (HTTP ${status})${retryAfterMs !== undefined ? `; retry after ${retryAfterMs} ms` : ""}.`,
    );
    this.endpoint = endpoint;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export class MaintenanceError extends KitaPlusError {
  readonly serverMessage: string | undefined;

  constructor(serverMessage?: string) {
    super("maintenance", `KitaPlus is in maintenance${serverMessage ? `: ${serverMessage}` : "."}`);
    this.serverMessage = serverMessage;
  }
}

export class LoginRejectedError extends KitaPlusError {
  readonly status: number;
  readonly serverMessage: string | undefined;

  constructor(
    status: number,
    serverMessage?: string,
    code: "login-rejected" | "two-factor-rejected" = "login-rejected",
  ) {
    super(
      code,
      `KitaPlus rejected the login (HTTP ${status})${serverMessage ? `: ${serverMessage}` : "."}`,
    );
    this.status = status;
    this.serverMessage = serverMessage;
  }
}

export class TwoFactorRejectedError extends LoginRejectedError {
  constructor(status: number, serverMessage?: string) {
    super(status, serverMessage, "two-factor-rejected");
    this.name = "TwoFactorRejectedError";
  }
}

export type ReauthReason = "missing-session" | "refresh-rejected" | "refresh-expired" | "access-denied";

/** The caller must ask the parent for the password again. The client never retries a login automatically. */
export class ReauthRequiredError extends KitaPlusError {
  readonly reason: ReauthReason;

  constructor(reason: ReauthReason) {
    const message =
      reason === "missing-session"
        ? "No KitaPlus session is stored. Log in interactively."
        : reason === "refresh-expired"
          ? "The stored KitaPlus refresh token has expired. Log in again."
          : reason === "access-denied"
            ? "KitaPlus denied the access token and it could not be renewed. Log in again."
            : "KitaPlus rejected the refresh token. Log in again.";
    super("reauth-required", message);
    this.reason = reason;
  }
}

/**
 * A refresh request may have rotated the token on the server, but the client did not receive a
 * usable response. The old token must not be sent again; the caller has to log in explicitly.
 */
export class SessionStateUncertainError extends KitaPlusError {
  readonly reason: "transport" | "unexpected-response" | "server-error" | "interrupted";

  constructor(reason: SessionStateUncertainError["reason"]) {
    super(
      "session-uncertain",
      "The outcome of the KitaPlus token rotation is unknown. Log in again before using the session.",
    );
    this.reason = reason;
  }
}

export class SessionStoreError extends KitaPlusError {
  readonly reason: "invalid-session" | "permissions" | "lock-timeout" | "io";

  constructor(reason: SessionStoreError["reason"], message: string, options?: { cause?: unknown }) {
    super("session-store", message, options);
    this.reason = reason;
  }
}

export class AttachmentUnavailableError extends KitaPlusError {
  readonly source: "board" | "inbox";
  readonly attachmentId: number;

  constructor(source: "board" | "inbox", attachmentId: number) {
    super("attachment-unavailable", `The ${source} attachment ${attachmentId} is not available.`);
    this.source = source;
    this.attachmentId = attachmentId;
  }
}

export class AttachmentInvalidError extends KitaPlusError {
  readonly source: "board" | "inbox";
  readonly attachmentId: number;
  readonly reason: string;

  constructor(source: "board" | "inbox", attachmentId: number, reason: string) {
    super("attachment-invalid", `The ${source} attachment ${attachmentId} is invalid: ${reason}`);
    this.source = source;
    this.attachmentId = attachmentId;
    this.reason = reason;
  }
}

export class AttachmentTooLargeError extends KitaPlusError {
  readonly source: "board" | "inbox";
  readonly attachmentId: number;
  readonly limitBytes: number;

  constructor(source: "board" | "inbox", attachmentId: number, limitBytes: number) {
    super(
      "attachment-too-large",
      `The ${source} attachment ${attachmentId} exceeds the ${limitBytes} byte limit.`,
    );
    this.source = source;
    this.attachmentId = attachmentId;
    this.limitBytes = limitBytes;
  }
}

/** Remove control characters and known secret shapes from a server-provided diagnostic string. */
export function sanitizeServerMessage(value: unknown, secrets: readonly string[] = []): string | undefined {
  if (typeof value !== "string") return undefined;
  let text = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  for (const secret of secrets) {
    if (secret) text = text.split(secret).join("[redacted]");
  }
  text = text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, "[redacted-jwt]");
  if (text.length > 300) text = `${text.slice(0, 297)}...`;
  return text || undefined;
}
