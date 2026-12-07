/**
 * P3 message service, Part B: opaque, versioned and expiring tokens for result
 * cursors and message/attachment references.
 *
 * Every token is AES-256-GCM ciphertext under a key derived from the private
 * installation key with HKDF-SHA256. The serialized token is therefore opaque
 * and authenticated: it carries no raw account or record id, no search text, no
 * message text and no secret in the clear, and any change of a byte breaks
 * decryption. The version is the only public part ("v1."). The expiry lives
 * inside the encrypted payload and is checked after decryption.
 *
 * Standard Node cryptography only; no additional dependency. Runtime key
 * provisioning stays part of P4: the service accepts the key in a controlled
 * way and stable references work across processes that share the same key.
 */

import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { KitaPlusConfigError } from "kitaplus-client";

export const MESSAGE_TOKEN_VERSION = 1 as const;
const TOKEN_PREFIX = "v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const MIN_KEY_BYTES = 32;
const HKDF_SALT = "kitaplus-message-service/v1";

export type MessageTokenKind = "cursor" | "message" | "attachment";
export type MessageTokenChannel = "board" | "inbox";
export type MessageTokenSourceFilter = "all" | "board" | "inbox";

export type MessageTokenReason =
  | "malformed"
  | "tampered"
  | "expired"
  | "foreign-account"
  | "not-visible"
  | "attachment-mismatch"
  | "filter-changed";

/** Recoverable rejection of a cursor or a reference. Always carries a next step. */
export class MessageTokenError extends Error {
  readonly code: "message-cursor-rejected" | "message-reference-rejected";
  readonly tokenKind: MessageTokenKind;
  readonly reason: MessageTokenReason;
  readonly nextAction: string;

  constructor(tokenKind: MessageTokenKind, reason: MessageTokenReason, message: string, nextAction?: string) {
    super(message);
    this.name = "MessageTokenError";
    this.code = tokenKind === "cursor" ? "message-cursor-rejected" : "message-reference-rejected";
    this.tokenKind = tokenKind;
    this.reason = reason;
    this.nextAction = nextAction ?? DEFAULT_NEXT_ACTIONS[reason];
  }
}

const DEFAULT_NEXT_ACTIONS: Record<MessageTokenReason, string> = {
  malformed: "Run a new search and use a freshly issued cursor or reference.",
  tampered: "Run a new search and use a freshly issued cursor or reference.",
  expired: "The token expired. Run a new search for fresh cursors and references.",
  "foreign-account": "The token was issued for another parent profile. Search again in the current profile.",
  "not-visible": "The entry is no longer visible in the bounded slice. Run the search again.",
  "attachment-mismatch": "The attachment does not belong to this message. Run the search again and pair both references.",
  "filter-changed": "Continue with the original search filter or start a new search.",
};

/** The verified result slice changed between the cursor issuance and the continuation. */
export class MessageSnapshotChangedError extends Error {
  readonly code = "message-snapshot-changed";
  readonly nextAction = "Run a new search; the verified result slice changed since the cursor was issued.";

  constructor(message = "The verified result snapshot changed since this cursor was issued.") {
    super(message);
    this.name = "MessageSnapshotChangedError";
  }
}

export interface CursorTokenPayload {
  v: typeof MESSAGE_TOKEN_VERSION;
  kind: "cursor";
  /** Authorized account id the search was bound to. */
  acct: number;
  source: MessageTokenSourceFilter;
  /** HMAC fingerprint of the normalized filter binding; the search text itself is never stored. */
  queryFingerprint: string;
  /** SHA-256 fingerprint of the ordered verified hits and the source coverages. */
  snapshot: string;
  offset: number;
  limit: number;
  /** Effective window pinned at search start, including pinned relative defaults. */
  from: string | null;
  to: string | null;
  hasAttachments: boolean | null;
  exp: number;
}

interface ReferencePayloadBase {
  v: typeof MESSAGE_TOKEN_VERSION;
  acct: number;
  source: MessageTokenChannel;
  /** Board identity. Present instead of `inbox`, never together with it. */
  board?: { postId: number };
  /** Inbox identity: recipient entry and nested message. */
  inbox?: { recipientId: number; messageId: number };
  exp: number;
}

export interface MessageRefPayload extends ReferencePayloadBase {
  kind: "message";
  /** Effective window of the search that issued the reference; a re-find hint. */
  window: { from: string | null; to: string | null };
  /** Position of the hit in the verified result set at issuance time; a hint only. */
  hint: number;
}

export interface AttachmentRefPayload extends ReferencePayloadBase {
  kind: "attachment";
  attachmentId: number;
}

export type CursorTokenBinding = Omit<CursorTokenPayload, "v" | "kind" | "exp">;
export type MessageTokenBinding = Omit<MessageRefPayload, "v" | "kind" | "exp">;
export type AttachmentTokenBinding = Omit<AttachmentRefPayload, "v" | "kind" | "exp">;

/**
 * Encrypts and verifies cursors and references under keys derived from one
 * private installation key. Cursors and references use separate derived keys,
 * and query bindings use a separate HMAC key.
 */
export class MessageTokenCodec {
  readonly #cursorKey: Buffer;
  readonly #referenceKey: Buffer;
  readonly #bindingKey: Buffer;

  constructor(installationKey: Buffer | Uint8Array | string) {
    const master = parseInstallationKey(installationKey);
    this.#cursorKey = deriveKey(master, "cursor-encryption");
    this.#referenceKey = deriveKey(master, "reference-encryption");
    this.#bindingKey = deriveKey(master, "query-binding");
  }

  /** HMAC-SHA256 (hex) of a canonical binding string; never reverses to the input. */
  bindingFingerprint(value: string): string {
    return createHmac("sha256", this.#bindingKey).update(value, "utf8").digest("hex");
  }

  encodeCursor(binding: CursorTokenBinding, expiresAtMs: number): string {
    return this.#encrypt(
      this.#cursorKey,
      { v: MESSAGE_TOKEN_VERSION, kind: "cursor", ...binding, exp: expiresAtMs } satisfies CursorTokenPayload,
    );
  }

  encodeMessageRef(binding: MessageTokenBinding, expiresAtMs: number): string {
    return this.#encrypt(
      this.#referenceKey,
      { v: MESSAGE_TOKEN_VERSION, kind: "message", ...binding, exp: expiresAtMs } satisfies MessageRefPayload,
    );
  }

  encodeAttachmentRef(binding: AttachmentTokenBinding, expiresAtMs: number): string {
    return this.#encrypt(
      this.#referenceKey,
      { v: MESSAGE_TOKEN_VERSION, kind: "attachment", ...binding, exp: expiresAtMs } satisfies AttachmentRefPayload,
    );
  }

  decodeCursor(token: unknown, nowMs: number): CursorTokenPayload {
    return this.#decrypt(token, "cursor", nowMs) as CursorTokenPayload;
  }

  decodeMessageRef(token: unknown, nowMs: number): MessageRefPayload {
    return this.#decrypt(token, "message", nowMs) as MessageRefPayload;
  }

  decodeAttachmentRef(token: unknown, nowMs: number): AttachmentRefPayload {
    return this.#decrypt(token, "attachment", nowMs) as AttachmentRefPayload;
  }

  #encrypt(key: Buffer, payload: unknown): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
    const sealed = Buffer.concat([iv, ciphertext, cipher.getAuthTag()]);
    return `${TOKEN_PREFIX}.${sealed.toString("base64url")}`;
  }

  #decrypt(token: unknown, expectedKind: MessageTokenKind, nowMs: number): unknown {
    if (typeof token !== "string") {
      throw tokenError(expectedKind, "malformed", `${describeKind(expectedKind)} must be a string token.`);
    }
    const match = /^v1\.([A-Za-z0-9_-]+)$/.exec(token);
    if (!match) {
      throw tokenError(expectedKind, "malformed", `The ${describeKind(expectedKind)} is not a versioned token.`);
    }
    let raw: Buffer;
    try {
      raw = Buffer.from(match[1] as string, "base64url");
    } catch {
      throw tokenError(expectedKind, "malformed", `The ${describeKind(expectedKind)} is not valid Base64URL.`);
    }
    if (raw.length < IV_BYTES + TAG_BYTES + 1) {
      throw tokenError(expectedKind, "malformed", `The ${describeKind(expectedKind)} is truncated.`);
    }
    const iv = raw.subarray(0, IV_BYTES);
    const tag = raw.subarray(raw.length - TAG_BYTES);
    const ciphertext = raw.subarray(IV_BYTES, raw.length - TAG_BYTES);
    const key = expectedKind === "cursor" ? this.#cursorKey : this.#referenceKey;

    let plaintext: Buffer;
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAuthTag(tag);
      plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      // A wrong installation key, a foreign cursor key or any altered byte fails here.
      throw tokenError(expectedKind, "tampered", `The ${describeKind(expectedKind)} failed its authentication check.`);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(plaintext.toString("utf8"));
    } catch {
      throw tokenError(expectedKind, "malformed", `The ${describeKind(expectedKind)} does not carry a JSON payload.`);
    }
    const payload = assertPayload(parsed, expectedKind);
    if ((payload.exp as number) <= nowMs) {
      throw tokenError(expectedKind, "expired", `The ${describeKind(expectedKind)} has expired.`);
    }
    return payload;
  }
}

function describeKind(kind: MessageTokenKind): string {
  return kind === "cursor" ? "result cursor" : kind === "message" ? "message reference" : "attachment reference";
}

function tokenError(kind: MessageTokenKind, reason: MessageTokenReason, message: string): MessageTokenError {
  return new MessageTokenError(kind, reason, message);
}

const DATE_PATTERN = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/;

function assertPayload(value: unknown, expectedKind: MessageTokenKind): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw tokenError(expectedKind, "malformed", "The token payload is not an object.");
  }
  const payload = value as Record<string, unknown>;
  if (payload.v !== MESSAGE_TOKEN_VERSION) {
    throw tokenError(expectedKind, "malformed", `Unsupported token version ${String(payload.v)}.`);
  }
  if (payload.kind !== expectedKind) {
    throw tokenError(
      expectedKind,
      "malformed",
      `The token is a ${String(payload.kind)} token, not a ${describeKind(expectedKind)}.`,
    );
  }
  if (!isPositiveInteger(payload.acct)) {
    throw tokenError(expectedKind, "malformed", "The token account binding is invalid.");
  }
  if (!isFiniteInteger(payload.exp) || (payload.exp as number) <= 0) {
    throw tokenError(expectedKind, "malformed", "The token expiry is invalid.");
  }
  if (expectedKind === "cursor") {
    // A cursor binds the search, not a single row: no channel identity is present.
    if (payload.source !== "all" && payload.source !== "board" && payload.source !== "inbox") {
      throw tokenError(expectedKind, "malformed", "The cursor source binding is invalid.");
    }
    if (typeof payload.queryFingerprint !== "string" || !FINGERPRINT_PATTERN.test(payload.queryFingerprint)) {
      throw tokenError(expectedKind, "malformed", "The cursor query fingerprint is invalid.");
    }
    if (typeof payload.snapshot !== "string" || !FINGERPRINT_PATTERN.test(payload.snapshot)) {
      throw tokenError(expectedKind, "malformed", "The cursor snapshot fingerprint is invalid.");
    }
    if (!isIntegerAtLeast(payload.offset, 0)) {
      throw tokenError(expectedKind, "malformed", "The cursor offset is invalid.");
    }
    if (!isIntegerInRange(payload.limit, 1, 50)) {
      throw tokenError(expectedKind, "malformed", "The cursor page size is invalid.");
    }
    assertNullableDate(payload.from, "from", expectedKind);
    assertNullableDate(payload.to, "to", expectedKind);
    if (payload.hasAttachments !== null && typeof payload.hasAttachments !== "boolean") {
      throw tokenError(expectedKind, "malformed", "The cursor attachment filter is invalid.");
    }
  } else {
    if (payload.source !== "board" && payload.source !== "inbox") {
      throw tokenError(expectedKind, "malformed", "The token source binding is invalid.");
    }
    assertIdentity(payload, expectedKind);
  }
  if (expectedKind === "message") {
    const window = payload.window;
    if (typeof window !== "object" || window === null || Array.isArray(window)) {
      throw tokenError(expectedKind, "malformed", "The reference window is invalid.");
    }
    const win = window as Record<string, unknown>;
    assertNullableDate(win.from, "from", expectedKind);
    assertNullableDate(win.to, "to", expectedKind);
    if (!isIntegerAtLeast(payload.hint, 0)) {
      throw tokenError(expectedKind, "malformed", "The reference hint is invalid.");
    }
  }
  if (expectedKind === "attachment" && !isPositiveInteger(payload.attachmentId)) {
    throw tokenError(expectedKind, "malformed", "The attachment identity is invalid.");
  }
  return payload;
}

function assertIdentity(payload: Record<string, unknown>, expectedKind: MessageTokenKind): void {
  const board = payload.board;
  const inbox = payload.inbox;
  const hasBoard = typeof board === "object" && board !== null && !Array.isArray(board);
  const hasInbox = typeof inbox === "object" && inbox !== null && !Array.isArray(inbox);
  if (hasBoard === hasInbox) {
    throw tokenError(expectedKind, "malformed", "The token must bind exactly one channel identity.");
  }
  if (hasBoard) {
    const b = board as Record<string, unknown>;
    if (!isPositiveInteger(b.postId)) {
      throw tokenError(expectedKind, "malformed", "The board identity is invalid.");
    }
  }
  if (hasInbox) {
    const i = inbox as Record<string, unknown>;
    if (!isPositiveInteger(i.recipientId) || !isPositiveInteger(i.messageId)) {
      throw tokenError(expectedKind, "malformed", "The inbox identity is invalid.");
    }
  }
}

function assertNullableDate(value: unknown, field: string, expectedKind: MessageTokenKind): void {
  if (value === null) return;
  if (typeof value !== "string" || !DATE_PATTERN.test(value)) {
    throw tokenError(expectedKind, "malformed", `The token ${field} bound is invalid.`);
  }
}

function isPositiveInteger(value: unknown): boolean {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isIntegerAtLeast(value: unknown, minimum: number): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= minimum;
}

function isIntegerInRange(value: unknown, minimum: number, maximum: number): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= minimum && value <= maximum;
}

function isFiniteInteger(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value);
}

function deriveKey(master: Buffer, info: string): Buffer {
  return Buffer.from(hkdfSync("sha256", master, HKDF_SALT, info, KEY_BYTES));
}

/** Accepts at least 32 bytes as a Buffer/Uint8Array, a hex string or a Base64(Base64URL) string. */
function parseInstallationKey(value: Buffer | Uint8Array | string): Buffer {
  if (value instanceof Uint8Array) {
    if (value.byteLength < MIN_KEY_BYTES) {
      throw new KitaPlusConfigError("The installation key must provide at least 32 bytes.");
    }
    return Buffer.from(value);
  }
  if (typeof value === "string") {
    if (/^[0-9a-fA-F]{64,}$/.test(value)) {
      const decoded = Buffer.from(value, "hex");
      if (decoded.byteLength >= MIN_KEY_BYTES) return decoded;
    }
    if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) {
      const decoded = Buffer.from(value, "base64");
      if (decoded.byteLength >= MIN_KEY_BYTES) return decoded;
    }
  }
  throw new KitaPlusConfigError(
    "The installation key must be at least 32 bytes, given as a Buffer, a hex string or a Base64 string.",
  );
}