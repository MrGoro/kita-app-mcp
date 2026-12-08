/**
 * Typed errors at the KitaPlus HTTP boundary.
 *
 * Public errors never carry upstream response text, raw response objects or an arbitrary
 * `cause`. They expose a stable code plus checked metadata such as HTTP status, a fixed
 * reason or an operating-system error code from a small allow-list. Diagnostics that came
 * from the network are not part of an error object at all.
 */

export type KitaPlusErrorCode =
  | "config"
  | "invalid-input"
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

/** Only Node/OS errno-style codes are useful as public diagnostics. */
const SAFE_DIAGNOSTIC = /^(?:E[A-Z0-9]+|EAI_[A-Z]+)$/;

/** Return a checked diagnostic code from a local error, or `undefined`. */
export function safeDiagnostic(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && SAFE_DIAGNOSTIC.test(code) ? code : undefined;
}

export class KitaPlusError extends Error {
  readonly code: KitaPlusErrorCode;
  /** Optional, checked local diagnostic (for example `EACCES`). Never upstream text. */
  readonly diagnostic: string | undefined;

  constructor(code: KitaPlusErrorCode, message: string, diagnostic?: string) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.diagnostic = diagnostic;
  }
}

/** Configuration that would send credentials outside the documented KitaPlus backend. */
export class KitaPlusConfigError extends KitaPlusError {
  constructor(message: string) {
    super("config", message);
  }
}

/** Caller input that violates a documented domain boundary, for example a calendar window. */
export class InvalidInputError extends KitaPlusError {
  constructor(message: string) {
    super("invalid-input", message);
  }
}

/**
 * The send-time fresh reads disagree with the verified preview: a changed price, account
 * link, user or day fact. This is a checked input change, never an identity failure: nothing
 * was dispatched and the caller must build a new preview. It stays an `InvalidInputError` for
 * callers that only handle the base type, while typed callers can separate it from genuine
 * authentication failures without matching message text.
 */
export class MealOrderChangedError extends InvalidInputError {
  constructor(changed: readonly string[]) {
    super(
      `The meal order changed since the verified preview (${changed.join(", ")}); a new preview is required. Nothing was sent.`,
    );
  }
}

export class TransportError extends KitaPlusError {
  constructor(
    message = "The KitaPlus request failed before a response was received.",
    diagnostic?: string,
    code: "transport" | "timeout" = "transport",
  ) {
    super(code, message, diagnostic);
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

  constructor(endpoint: string, status: number) {
    super("upstream-rejected", `KitaPlus rejected ${endpoint} (HTTP ${status}).`);
    this.endpoint = endpoint;
    this.status = status;
  }
}

export class UpstreamUnavailableError extends KitaPlusError {
  readonly endpoint: string;
  readonly status: number;
  readonly retryAfterMs: number | undefined;

  constructor(endpoint: string, status: number, retryAfterMs?: number) {
    super("upstream-unavailable", `KitaPlus was unavailable for ${endpoint} (HTTP ${status}).`);
    this.endpoint = endpoint;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export class RateLimitedError extends KitaPlusError {
  readonly endpoint: string;
  readonly status: number;
  /** Actual server recommendation in milliseconds; not shortened by a local retry budget. */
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
  constructor() {
    super("maintenance", "KitaPlus is in maintenance.");
  }
}

export class LoginRejectedError extends KitaPlusError {
  readonly status: number;

  constructor(
    status: number,
    code: "login-rejected" | "two-factor-rejected" = "login-rejected",
  ) {
    super(code, `KitaPlus rejected the login (HTTP ${status}).`);
    this.status = status;
  }
}

export class TwoFactorRejectedError extends LoginRejectedError {
  constructor(status: number) {
    super(status, "two-factor-rejected");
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
 * usable response or could not store the new pair safely. The old token must not be sent again;
 * the caller has to log in explicitly.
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

  constructor(reason: SessionStoreError["reason"], message: string, diagnostic?: string) {
    super("session-store", message, diagnostic);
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

/**
 * Remove control characters and known secret shapes from a server-provided diagnostic string.
 * Exact values, whitespace-normalised values, URL/form encodings, JSON escapes, Base64 and
 * Base64URL encodings of every supplied secret are redacted. The helper remains public for
 * callers that keep a diagnostic of their own, even though this client's public errors no
 * longer include upstream text.
 */
export function sanitizeServerMessage(value: unknown, secrets: readonly string[] = []): string | undefined {
  if (typeof value !== "string") return undefined;
  let text = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!text) return undefined;

  const variants = new Set<string>();
  for (const secret of secrets) {
    if (typeof secret === "string") addSecretVariants(variants, secret);
  }
  for (const secret of [...variants].sort((left, right) => right.length - left.length)) {
    if (secret.length < 3) continue;
    text = text.split(secret).join("[redacted]");
  }

  text = text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, "[redacted-jwt]");
  if (text.length > 300) text = `${text.slice(0, 297)}...`;
  return text || undefined;
}

function addSecretVariants(target: Set<string>, secret: string): void {
  if (!secret) return;
  const add = (variant: string): void => {
    if (variant.length >= 3) target.add(variant);
  };
  add(secret);
  add(secret.trim());
  add(secret.replace(/\s+/g, " ").trim());
  add(secret.replace(/\s+/g, ""));
  add(encodeURIComponent(secret));
  add(new URLSearchParams([["v", secret]]).toString().slice(2));
  add(JSON.stringify(secret).slice(1, -1));
  const bytes = Buffer.from(secret, "utf8");
  add(bytes.toString("base64"));
  add(bytes.toString("base64url"));
}
