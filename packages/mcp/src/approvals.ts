/**
 * F2 local human approval boundary. This is not a feature tool: no prepare or
 * submit tool exists yet, no MCP tool and no HTTP route exposes approval, and
 * the read-only default services never open this storage. The ledger is the
 * one place where a human decision about a later KitaPlus write is recorded,
 * and it backs the future write flows of `docs/folgefunktionen.md`.
 *
 * Narrow trust model: approval happens only through a trusted operator on the
 * host or Docker console with filesystem access to the private state
 * directory. The interactive CLI requires a real TTY, but a TTY only enforces
 * the interactive flow; it cannot attest a human when an agent already
 * controls the same host identity. Merely holding an `action_ref`, setting a
 * model boolean or carrying a token on an HTTP or tool signature never
 * approves anything.
 *
 * A proposal is bound immutably to the parent account, the child, the
 * operation kind, the exact normalized effect and an expiry. The candidate
 * identity for coordination is (account, child, operation, inclusive
 * from/to). A claim checks exact account ownership before handling any
 * status, then is allowed only once, only for an approved, unexpired
 * proposal whose effect basis still matches, and only when no other
 * submitting or unresolved proposal overlaps the same account and child by
 * date — an absence and a meal booking for the same child and day therefore
 * never both claim. Concurrent processes are serialized by one synchronous
 * `BEGIN IMMEDIATE` transaction; SQLite releases the lock if a process dies,
 * and a claimed row can never be claimed again, so a crash while claimed
 * cannot produce a second write. Repeated claims on a submitting row return a
 * conservative in-progress result without claiming; an uncertain row answers
 * that its outcome is unknown and stays blocking until it was verified
 * independently. The ledger offers no reset or resend shortcut and never
 * retries anything.
 *
 * The future operation path re-reads current read-only information freshly
 * after claiming and before dispatch; the stored basis hash lets a claim
 * reject a proposal whose snapshot is stale. Credentials, PIN, refresh
 * tokens and code-generated upstream POST payloads are never stored here;
 * feature paths rebuild payloads from current read-only information.
 *
 * All state updates are ordinary audited SQLite transactions with bounded
 * synchronous steps; nothing awaits inside an open transaction. The database
 * lives in the private per-installation state directory (owner-only) and is
 * created only when the approval ledger is explicitly opened.
 */

import { createHash, randomBytes } from "node:crypto";
import { chmod } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CliError } from "./errors.js";
import { ensurePrivateDirectory } from "./state.js";

export const APPROVAL_DB_FILE_NAME = "approvals.sqlite";

/** Default lifetime of a proposal: 15 minutes. */
export const DEFAULT_APPROVAL_TTL_MS = 15 * 60 * 1000;

export type ApprovalStatus =
  | "proposed"
  | "approved"
  | "denied"
  | "submitting"
  | "confirmed"
  | "rejected"
  | "uncertain";

/** The three outcomes a submitter can finalize a claimed proposal with. */
export type ApprovalOutcome = "confirmed" | "rejected" | "uncertain";

export type ApprovalErrorReason =
  | "invalid"
  | "not-found"
  | "expired"
  | "not-approved"
  | "denied"
  | "wrong-account"
  | "stale-effect"
  | "overlapping"
  | "already-decided"
  | "not-claimed"
  | "already-finalized"
  | "uncertain";

/** Ledger rejection. The message is static, safe and free of stored content. */
export class ApprovalError extends CliError {
  readonly reason: ApprovalErrorReason;

  constructor(reason: ApprovalErrorReason, message: string) {
    super(message);
    this.name = "ApprovalError";
    this.reason = reason;
  }
}

export interface ApprovalProposalInput {
  /** Parent account the proposal is bound to; a string or number id. */
  accountId: string | number;
  /** Stable child identity the proposal is bound to. */
  childRef: string;
  /** Human display name of the child, for the stable summary. */
  childName: string;
  /** Normalized action kind, for example `absence` or `meal-booking`. */
  operation: string;
  /** First local calendar day, `YYYY-MM-DD`, inclusive. */
  fromDay: string;
  /** Last local calendar day, `YYYY-MM-DD`, inclusive. */
  toDay: string;
  /**
   * The exact normalized effect of the operation, stored immutably. Plain
   * JSON object without credentials, PIN or upstream payloads.
   */
  effect: Record<string, unknown>;
  /**
   * Hex SHA-256 of the normalized current situation the prepare step read.
   * A claim supplies the freshly computed basis and a mismatch rejects the
   * proposal as stale.
   */
  effectBasisHash: string;
  /** Human display of the cost, as supplied by the operation, or null. */
  cost?: string | null;
  /** Human display of side effects, as supplied by the operation. */
  sideEffects?: string[];
}

export interface ApprovalProposal {
  ref: string;
  accountId: string;
  childRef: string;
  childName: string;
  operation: string;
  fromDay: string;
  toDay: string;
  effect: Record<string, unknown>;
  /** SHA-256 of the canonical effect contents (integrity and stable view). */
  effectHash: string;
  effectBasisHash: string;
  cost: string | null;
  sideEffects: string[];
  createdAt: number;
  expiresAt: number;
  status: ApprovalStatus;
  decidedAt: number | null;
  claimedAt: number | null;
  finalizedAt: number | null;
}

export interface ClaimRequest {
  /** Account the submitting path operates as; must match the proposal. */
  accountId: string | number;
  /** Freshly computed basis hash; a mismatch rejects the proposal as stale. */
  effectBasisHash: string;
}

export type ClaimResult =
  /** This caller holds the one and only claim and may submit exactly once. */
  | { outcome: "claimed"; proposal: ApprovalProposal }
  /**
   * A claim already exists (possibly from a process that has since died).
   * This is a conservative in-progress answer: never issue another claim.
   */
  | { outcome: "in-progress"; proposal: ApprovalProposal };

export interface ApprovalLedgerOptions {
  /** Injectable clock for expiry tests. */
  now?: () => number;
  /** Proposal lifetime in milliseconds; defaults to 15 minutes. */
  ttlMs?: number;
}

const STATUSES: ReadonlySet<string> = new Set<ApprovalStatus>([
  "proposed",
  "approved",
  "denied",
  "submitting",
  "confirmed",
  "rejected",
  "uncertain",
]);

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const HASH_PATTERN = /^[0-9a-f]{64}$/;
const OPERATION_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;

const MAX_EFFECT_JSON_CHARS = 8192;
const MAX_DISPLAY_CHARS = 200;
const MAX_SIDE_EFFECTS = 12;

/** The ledger over the private `approvals.sqlite` of one installation. */
export class ApprovalLedger {
  readonly #db: DatabaseSync;
  readonly #now: () => number;
  readonly #ttlMs: number;
  #closed = false;

  /** @internal Use `openApprovalLedger`. */
  constructor(db: DatabaseSync, options: ApprovalLedgerOptions) {
    this.#db = db;
    this.#now = options.now ?? (() => Date.now());
    this.#ttlMs = options.ttlMs ?? DEFAULT_APPROVAL_TTL_MS;
    if (!Number.isInteger(this.#ttlMs) || this.#ttlMs < 1 || this.#ttlMs > 24 * 60 * 60 * 1000) {
      throw new ApprovalError("invalid", "Die Auftragslaufzeit ist ungültig.");
    }
  }

  /**
   * Saves a short-lived proposal in status `proposed`. Pure prepare calls do
   * not touch existing rows, so overlapping prepares always coexist.
   */
  prepare(input: ApprovalProposalInput): ApprovalProposal {
    const accountId = normalizeAccountId(input.accountId);
    const childRef = normalizeIdentity(input.childRef, "childRef");
    const childName = sanitizeDisplay(input.childName, "childName", 120);
    const operation = normalizeOperation(input.operation);
    const fromDay = normalizeDay(input.fromDay);
    const toDay = normalizeDay(input.toDay);
    if (fromDay > toDay) {
      throw new ApprovalError("invalid", "Der Zeitraum ist ungültig.");
    }
    const effect = normalizeEffect(input.effect);
    const effectJson = canonicalJson(effect);
    const effectBasisHash = normalizeHash(input.effectBasisHash);
    const cost = input.cost === undefined || input.cost === null
      ? null
      : sanitizeDisplay(input.cost, "cost", MAX_DISPLAY_CHARS);
    const sideEffects = normalizeSideEffects(input.sideEffects ?? []);
    const effectHash = createHash("sha256").update(effectJson, "utf8").digest("hex");
    const createdAt = this.#now();
    const expiresAt = createdAt + this.#ttlMs;
    const ref = newRef();
    this.#db
      .prepare(
        `INSERT INTO approval_proposals
           (ref, account_id, child_ref, child_name, operation, from_day, to_day,
            effect_json, effect_hash, effect_basis_hash, cost, side_effects_json,
            created_at, expires_at, status, decided_at, claimed_at, finalized_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'proposed', NULL, NULL, NULL)`,
      )
      .run(
        ref,
        accountId,
        childRef,
        childName,
        operation,
        fromDay,
        toDay,
        effectJson,
        effectHash,
        effectBasisHash,
        cost,
        JSON.stringify(sideEffects),
        createdAt,
        expiresAt,
      );
    const proposal = this.get(ref);
    if (!proposal) {
      throw new ApprovalError("invalid", "Der Freigabeauftrag konnte nicht gespeichert werden.");
    }
    return proposal;
  }

  /** Safe read: the proposal or null. Never prompts and never changes state. */
  get(ref: string): ApprovalProposal | null {
    const row = this.#db
      .prepare("SELECT * FROM approval_proposals WHERE ref = ?")
      .get(ref);
    return row ? rowToProposal(row) : null;
  }

  /**
   * Records the single human decision made in the interactive CLI. Only a
   * `proposed`, unexpired proposal can be decided; a decision is final and
   * can never be reversed or repeated.
   */
  decide(ref: string, decision: "approve" | "deny"): ApprovalProposal {
    this.decideMany([ref], decision);
    return this.#requireProposal(ref);
  }

  /** One decision for every proposal on the same confirmation card. */
  decideMany(refs: readonly string[], decision: "approve" | "deny"): void {
    if (decision !== "approve" && decision !== "deny") {
      throw new ApprovalError("invalid", "Die Freigabeentscheidung ist ungültig.");
    }
    this.#transaction(() => {
      const now = this.#now();
      const update = this.#db.prepare("UPDATE approval_proposals SET status = ?, decided_at = ? WHERE ref = ? AND status = 'proposed'");
      for (const ref of refs) {
        const proposal = rowToProposal(this.#requireRow(ref));
        if (proposal.status !== "proposed") {
          throw new ApprovalError("already-decided", "Über diesen Auftrag ist bereits entschieden.");
        }
        if (proposal.expiresAt <= now) {
          throw new ApprovalError("expired", "Der Freigabeauftrag ist abgelaufen; bitte neu vorbereiten.");
        }
        update.run(decision === "approve" ? "approved" : "denied", now, ref);
      }
    });
  }

  /**
   * The one and only claim before a single submit. Exact account ownership is
   * checked first, before handling any status, so a foreign account never
   * learns the status or the contents of a proposal — not even on a repeat
   * over a submitting row. The claim itself runs in one synchronous
   * `BEGIN IMMEDIATE` transaction, so concurrent processes serialize and a
   * crash releases the lock without ever allowing a second claim. Overlapping
   * submitting or uncertain proposals for the same account and child block
   * the claim, regardless of the operation kind — an absence and a meal
   * booking for the same child and day therefore never both submit. An
   * approved row is claimable exactly once and becomes `submitting` here, so
   * two approved overlapping proposals cannot both submit either. A row that
   * is still `submitting` answers in-progress instead of claiming again; an
   * `uncertain` row answers that its outcome is unknown and stays blocking.
   */
  claim(ref: string, request: ClaimRequest): ClaimResult {
    const accountId = normalizeAccountId(request.accountId);
    const effectBasisHash = normalizeHash(request.effectBasisHash);
    const claimed = this.#transaction(() => {
      const proposal = rowToProposal(this.#requireRow(ref));
      if (proposal.accountId !== accountId) {
        throw new ApprovalError("wrong-account", "Der Freigabeauftrag gehört zu einem anderen Konto.");
      }
      if (proposal.status === "submitting") {
        // Already claimed, possibly by a process that has since died: answer
        // conservatively and never issue another claim.
        return false;
      }
      if (proposal.status !== "approved") {
        if (proposal.status === "proposed") {
          throw new ApprovalError("not-approved", "Der Freigabeauftrag ist noch nicht freigegeben.");
        }
        if (proposal.status === "denied") {
          throw new ApprovalError("denied", "Der Freigabeauftrag wurde abgelehnt.");
        }
        if (proposal.status === "uncertain") {
          throw new ApprovalError(
            "uncertain",
            "Der Ausgang dieses Auftrags ist unklar; er bleibt bis zur unabhängigen Klärung blockiert.",
          );
        }
        throw new ApprovalError("already-finalized", "Über diesen Auftrag liegt ein Abschluss vor.");
      }
      if (proposal.expiresAt <= this.#now()) {
        throw new ApprovalError("expired", "Der Freigabeauftrag ist abgelaufen; bitte neu vorbereiten.");
      }
      if (proposal.effectBasisHash !== effectBasisHash) {
        throw new ApprovalError(
          "stale-effect",
          "Die Sachlage hat sich geändert; der Auftrag ist veraltet und muss neu vorbereitet werden.",
        );
      }
      const overlap = this.#db
        .prepare(
          `SELECT 1 FROM approval_proposals
            WHERE account_id = ? AND child_ref = ? AND ref <> ?
              AND status IN ('submitting', 'uncertain')
              AND from_day <= ? AND to_day >= ?
            LIMIT 1`,
        )
        .get(accountId, proposal.childRef, ref, proposal.toDay, proposal.fromDay);
      if (overlap) {
        throw new ApprovalError(
          "overlapping",
          "Für dieses Kind gibt es bereits einen überlappenden offenen oder unklaren Auftrag.",
        );
      }
      const changes = Number(
        this.#db
          .prepare("UPDATE approval_proposals SET status = 'submitting', claimed_at = ? WHERE ref = ? AND status = 'approved'")
          .run(this.#now(), ref).changes,
      );
      return changes === 1;
    });
    const proposal = this.#requireProposal(ref);
    return claimed ? { outcome: "claimed", proposal } : { outcome: "in-progress", proposal };
  }

  /**
   * Finalizes a claimed proposal with the submit result. Only `submitting`
   * rows can be finalized. An `uncertain` row stays persisted and blocking;
   * it may later be clarified to `confirmed` or `rejected` once the outcome
   * was verified against fresh read-only information. Re-finalizing an
   * unclarified row answers that the outcome is unknown and keeps the row
   * blocking instead of reporting a conclusion. A resolved row is never
   * claimed or finalized again, and the ledger never retries anything on its
   * own.
   */
  finalize(ref: string, outcome: ApprovalOutcome): ApprovalProposal {
    if (outcome !== "confirmed" && outcome !== "rejected" && outcome !== "uncertain") {
      throw new ApprovalError("invalid", "Das Auftragsergebnis ist ungültig.");
    }
    this.#transaction(() => {
      const proposal = rowToProposal(this.#requireRow(ref));
      const claimable = proposal.status === "submitting" ||
        (proposal.status === "uncertain" && outcome !== "uncertain");
      if (claimable) {
        this.#db
          .prepare("UPDATE approval_proposals SET status = ?, finalized_at = ? WHERE ref = ? AND status IN ('submitting', 'uncertain')")
          .run(outcome, this.#now(), ref);
        return;
      }
      if (proposal.status === "uncertain") {
        throw new ApprovalError(
          "uncertain",
          "Der Ausgang dieses Auftrags ist unklar; er bleibt bis zur unabhängigen Klärung blockiert.",
        );
      }
      if (proposal.status === "confirmed" || proposal.status === "rejected") {
        throw new ApprovalError("already-finalized", "Über diesen Auftrag liegt ein Abschluss vor.");
      }
      throw new ApprovalError("not-claimed", "Der Freigabeauftrag ist nicht zum Senden reserviert.");
    });
    return this.#requireProposal(ref);
  }

  /**
   * Answers whether another proposal for the same account and child overlaps
   * this proposal's window and was confirmed after this proposal was
   * prepared. A newer confirmed overlap makes a stale overlapping proposal
   * definitely unwritable even while a stale read still hides the confirmed
   * report; confirmed rows older than the proposal never block it.
   */
  hasNewerConfirmedOverlap(proposal: ApprovalProposal): boolean {
    const row = this.#db
      .prepare(
        `SELECT 1 FROM approval_proposals
          WHERE ref <> ? AND account_id = ? AND child_ref = ?
            AND status = 'confirmed' AND finalized_at IS NOT NULL AND finalized_at > ?
            AND from_day <= ? AND to_day >= ?
          LIMIT 1`,
      )
      .get(
        proposal.ref,
        proposal.accountId,
        proposal.childRef,
        proposal.createdAt,
        proposal.toDay,
        proposal.fromDay,
      );
    return row !== undefined;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }

  #requireRow(ref: string): Record<string, unknown> {
    const row = this.#db
      .prepare("SELECT * FROM approval_proposals WHERE ref = ?")
      .get(ref);
    if (!row) {
      throw new ApprovalError("not-found", "Zu dieser Auftragsreferenz ist kein Freigabeauftrag gespeichert.");
    }
    return row;
  }

  #requireProposal(ref: string): ApprovalProposal {
    const proposal = this.get(ref);
    if (!proposal) {
      throw new ApprovalError("not-found", "Zu dieser Auftragsreferenz ist kein Freigabeauftrag gespeichert.");
    }
    return proposal;
  }

  /** Bounded synchronous transaction; nothing awaits inside it. */
  #transaction<T>(work: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.#db.exec("ROLLBACK");
      } catch {
        // Keep the original error; the transaction is discarded either way.
      }
      throw error;
    }
  }
}

/**
 * Opens the ledger of one installation. Creates the private state directory
 * owner-only when needed and the database with owner-only permissions. The
 * read-only production services never call this; only the approval CLI and
 * the future write flows do.
 */
export async function openApprovalLedger(
  stateDir: string,
  options: ApprovalLedgerOptions = {},
): Promise<ApprovalLedger> {
  await ensurePrivateDirectory(stateDir);
  const path = join(stateDir, APPROVAL_DB_FILE_NAME);
  const db = new DatabaseSync(path, { timeout: 5000 });
  await chmod(path, 0o600);
  db.exec(`
    CREATE TABLE IF NOT EXISTS approval_proposals (
      ref TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      child_ref TEXT NOT NULL,
      child_name TEXT NOT NULL,
      operation TEXT NOT NULL,
      from_day TEXT NOT NULL,
      to_day TEXT NOT NULL,
      effect_json TEXT NOT NULL,
      effect_hash TEXT NOT NULL,
      effect_basis_hash TEXT NOT NULL,
      cost TEXT,
      side_effects_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      status TEXT NOT NULL,
      decided_at INTEGER,
      claimed_at INTEGER,
      finalized_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS approval_proposals_overlap
      ON approval_proposals (account_id, child_ref, from_day, to_day);
  `);
  return new ApprovalLedger(db, options);
}

/**
 * The deterministic, human-readable one-line preview of one stored proposal,
 * rendered only from the persisted, verified effect facts and the sanitized
 * display labels — never from model-authored text, raw technical ids,
 * user-supplied prices or authorization material. Operations without a
 * known, complete effect answer `null` so callers keep their canonical
 * fallback (the exact effect JSON). Shared between the approval CLI and the
 * in-chat confirmation flow, so both show exactly the same wording.
 *
 * Meal bookings name child, meal type, variant, the concrete weekday with
 * its Berlin date and the exact offered price in euros, plus a reorder
 * indication when a prior booking is cancelled and re-ordered. Absences name
 * child, the inclusive date range, the reason category and the exact text
 * that will be sent, plus the verified meal impact for the window.
 */
export function renderOperationPreview(proposal: ApprovalProposal): string | null {
  const effect = proposal.effect;
  if (effect === null || typeof effect !== "object" || Array.isArray(effect)) return null;
  if (proposal.operation === "meal-booking") return mealPreview(proposal, effect);
  if (proposal.operation === "meal-cancellation") return cancellationPreview(proposal, effect);
  if (proposal.operation === "absence") return absencePreview(proposal, effect);
  return null;
}

const GERMAN_WEEKDAYS = [
  "Sonntag",
  "Montag",
  "Dienstag",
  "Mittwoch",
  "Donnerstag",
  "Freitag",
  "Samstag",
] as const;

const ISO_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** The `[year, month, dayOfMonth]` parts of a validated `YYYY-MM-DD` string. */
function isoParts(day: string): [number, number, number] {
  const parts = day.split("-");
  return [Number(parts[0]), Number(parts[1]), Number(parts[2])];
}

/** Strict `YYYY-MM-DD` calendar-day validation; no Date parsing of stored text. */
function isValidDay(day: unknown): day is string {
  if (typeof day !== "string" || !ISO_DAY_PATTERN.test(day)) return false;
  const [year, month, dayOfMonth] = isoParts(day);
  const date = new Date(Date.UTC(year, month - 1, dayOfMonth));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === dayOfMonth
  );
}

/** `2026-12-15` → `Dienstag, 15.12.2026`; invalid days answer `null`. */
function germanDate(day: string): string | null {
  if (!isValidDay(day)) return null;
  const [year, month, dayOfMonth] = isoParts(day);
  const weekday = GERMAN_WEEKDAYS[new Date(Date.UTC(year, month - 1, dayOfMonth)).getUTCDay()];
  return `${weekday}, ${pad2(dayOfMonth)}.${pad2(month)}.${year}`;
}

/** `2026-12-15` → `15.12.`; invalid days answer `null`. */
function germanDayMonth(day: string): string | null {
  if (!isValidDay(day)) return null;
  const [, month, dayOfMonth] = isoParts(day);
  return `${pad2(dayOfMonth)}.${pad2(month)}.`;
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** `2026-12-17` → `17.12.2026`; invalid days answer `null`. */
export function germanFullDate(day: string): string | null {
  if (!isValidDay(day)) return null;
  const [year, month, dayOfMonth] = isoParts(day);
  return `${pad2(dayOfMonth)}.${pad2(month)}.${year}`;
}

/**
 * The euro presentation of the exact decimal string KitaPlus sent, per the
 * planning doc: the dot becomes a comma and ` €` is appended. Pure string
 * transform — no float conversion or rounding. Unsupported values cannot
 * produce a preview.
 */
export function priceDisplay(price: unknown): string | null {
  if (typeof price !== "string" || !/^-?\d+(?:\.\d+)?$/.test(price)) return null;
  return `${price.replace(".", ",")} €`;
}

function mealPreview(proposal: ApprovalProposal, effect: Record<string, unknown>): string | null {
  if (effect.kind !== "meal-booking" || !isValidDay(effect.date)) return null;
  const date = germanDate(effect.date);
  if (date === null) return null;
  const price = priceDisplay(effect.price);
  if (price === null) return null;
  const type = typeof effect.mealTypeName === "string" ? effect.mealTypeName : null;
  const variant = typeof effect.variantName === "string" ? effect.variantName : null;
  const child = previewChild(proposal, effect);
  const subject =
    type === null && variant === null
      ? `Eine Essensbestellung für ${child}`
      : `${safeText(type ?? "Essen")}${variant === null || variant === type ? "" : ` · ${safeText(variant)}`} für ${child}`;
  const reorder =
    effect.bookingEvidence === "cancelled-prior"
      ? " Für diesen Tag wurde die frühere Bestellung bereits storniert."
      : "";
  return `${subject} am ${date} buchen. Preis laut KitaPlus: ${safeText(price)}.${reorder}`;
}

function cancellationPreview(proposal: ApprovalProposal, effect: Record<string, unknown>): string | null {
  if (effect.kind !== "meal-cancellation" || !isValidDay(effect.date) ||
      typeof effect.bookingId !== "number" || !Number.isSafeInteger(effect.bookingId) || effect.bookingId <= 0) return null;
  const date = germanDate(effect.date);
  if (date === null) return null;
  const meal = typeof effect.mealTypeName === "string" ? safeText(effect.mealTypeName) : "Essen";
  const variant = typeof effect.variantName === "string" && effect.variantName !== meal
    ? ` · ${safeText(effect.variantName)}` : "";
  const amount = priceDisplay(effect.originalAmount);
  return `${meal}${variant} für ${previewChild(proposal, effect)} am ${date} abbestellen.` +
    (amount === null ? "" : ` Ursprünglich gebuchter Betrag ${amount}.`) +
    " Die Höhe einer Gutschrift steht erst nach der Abbestellung fest.";
}

function previewChild(proposal: ApprovalProposal, effect: Record<string, unknown>): string {
  const facility = typeof effect.facilityName === "string" ? ` (${safeText(effect.facilityName)})` : "";
  return `${safeText(proposal.childName)}${facility}`;
}

const ABSENCE_REASON_PHRASES: Readonly<Record<string, string>> = {
  illness: "krankmelden",
  vacation: "abmelden (Urlaub)",
  other: "abmelden (Sonstiges)",
};

const ABSENCE_MEAL_IMPACT_PHRASES: Readonly<Record<string, string>> = {
  no_active_bookings: "Für diese Tage sind keine aktiven Essensbuchungen vorhanden.",
  no_meal_module: "Für diese Tage ist kein Essensmodul verfügbar.",
};

function absencePreview(proposal: ApprovalProposal, effect: Record<string, unknown>): string | null {
  if (effect.kind !== "absence") return null;
  const reason = effect.reason;
  if (typeof reason !== "string" || !Object.hasOwn(ABSENCE_REASON_PHRASES, reason) ||
      !isValidDay(effect.startDate) || !isValidDay(effect.endDate)) return null;
  const phrase = ABSENCE_REASON_PHRASES[reason];
  const child = previewChild(proposal, effect);
  let range: string;
  if (effect.startDate === effect.endDate) {
    const date = germanDate(effect.startDate);
    if (date === null) return null;
    range = `am ${date}`;
  } else {
    const from = germanDayMonth(effect.startDate);
    const to = germanFullDate(effect.endDate);
    if (from === null || to === null) return null;
    const fromYear = effect.startDate.slice(0, 4) !== effect.endDate.slice(0, 4);
    // Different years: the start is written with its year too, e.g.
    // `vom 30.12.2026 bis einschließlich 02.01.2027`.
    range = fromYear
      ? `vom ${from}${effect.startDate.slice(0, 4)} bis einschließlich ${to}`
      : `vom ${from} bis einschließlich ${to}`;
  }
  const impact =
    typeof effect.mealImpact === "string"
      ? (ABSENCE_MEAL_IMPACT_PHRASES[effect.mealImpact] ?? null)
      : null;
  // The exact reason and comment text that will be sent, verbatim as display
  // data; only rendered when the stored effect actually carries them.
  const texts = [
    typeof effect.reasonText === "string" && effect.reasonText.length > 0
      ? `Zu meldender Text: „${safeText(effect.reasonText)}“.`
      : null,
    typeof effect.comment === "string" && effect.comment.length > 0
      ? `Kommentar: „${safeText(effect.comment)}“.`
      : null,
  ].filter((text): text is string => text !== null);
  return [
    `${child} ${range} ${phrase}.`,
    ...(impact === null ? [] : [impact]),
    ...texts,
  ].join(" ");
}

/**
 * The deterministic, stable summary shown before a human decides. It names
 * the actual child, the inclusive dates, the cost and the side effects the
 * operation supplied, the readable operation preview when the stored effect
 * is a known, complete one, plus the exact effect contents. Every stored or
 * upstream-controlled string is rendered through a visible-escape renderer:
 * raw C0/C1 controls and Unicode format characters — including bidi
 * overrides, and inside JSON effect strings and keys — appear as literal
 * `\uXXXX` text instead of steering the terminal, while ordinary characters
 * (including non-ASCII letters) pass through unchanged.
 */
export function renderApprovalSummary(proposal: ApprovalProposal): string {
  const preview = renderOperationPreview(proposal);
  return [
    `KitaPlus-Freigabe ${proposal.ref}`,
    `Konto: ${safeText(proposal.accountId)}`,
    `Kind: ${safeText(proposal.childName)} (${safeText(proposal.childRef)})`,
    `Vorgang: ${proposal.operation}`,
    ...(preview === null ? [] : [`Vorschau: ${preview}`]),
    `Zeitraum: ${proposal.fromDay} bis ${proposal.toDay} (inklusive)`,
    `Kosten: ${safeText(proposal.cost ?? "nicht angegeben")}`,
    ...(proposal.sideEffects.length === 0
      ? ["Nebenwirkungen: keine angegeben"]
      : ["Nebenwirkungen:", ...proposal.sideEffects.map((effect) => `  - ${safeText(effect)}`)]),
    `Wirkung: ${safeText(canonicalJson(proposal.effect))}`,
    `Gültig bis: ${new Date(proposal.expiresAt).toISOString()}`,
    `Status: ${proposal.status}`,
  ].join("\n");
}

/**
 * Visible-escape rendering for the confirmation display: C0/C1 controls, DEL
 * and Unicode format characters — including the bidi controls — become a
 * literal `\uXXXX` sequence instead of reaching the terminal raw. The escape
 * is also the JSON escape, so an escaped effect still reads as the exact
 * approved effect. Ordinary characters, including non-ASCII letters, pass
 * through untouched.
 */
function safeText(text: string): string {
  return text.replace(
    /\p{Cc}|\p{Cf}/gu,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function newRef(): string {
  return randomBytes(16).toString("hex");
}

/** Strips control characters so stored display text can never steer a terminal. */
function sanitizeDisplay(text: unknown, field: string, maxChars: number): string {
  if (typeof text !== "string") {
    throw new ApprovalError("invalid", `Das Feld "${field}" ist ungültig.`);
  }
  const cleaned = text.replace(/[\u0000-\u001F\u007F-\u009F]/g, "").trim();
  if (!cleaned || cleaned.length > maxChars) {
    throw new ApprovalError("invalid", `Das Feld "${field}" ist ungültig.`);
  }
  return cleaned;
}

function normalizeIdentity(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 128) {
    throw new ApprovalError("invalid", `Das Feld "${field}" ist ungültig.`);
  }
  // Identities are exact tokens: no surrounding or embedded whitespace and no
  // control characters.
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001F\u007F-\u009F]/.test(value)) {
    throw new ApprovalError("invalid", `Das Feld "${field}" ist ungültig.`);
  }
  return value;
}

function normalizeAccountId(value: unknown): string {
  if (typeof value === "number" && Number.isInteger(value)) return String(value);
  return normalizeIdentity(value, "accountId");
}

function normalizeOperation(value: unknown): string {
  if (typeof value !== "string" || !OPERATION_PATTERN.test(value)) {
    throw new ApprovalError("invalid", "Die Vorgangsart ist ungültig.");
  }
  return value;
}

function normalizeHash(value: unknown): string {
  if (typeof value !== "string" || !HASH_PATTERN.test(value)) {
    throw new ApprovalError("invalid", "Der Sachlage-Hash ist ungültig.");
  }
  return value;
}

function normalizeDay(value: unknown): string {
  if (typeof value !== "string" || !DAY_PATTERN.test(value)) {
    throw new ApprovalError("invalid", "Das Datum ist ungültig.");
  }
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new ApprovalError("invalid", "Das Datum ist ungültig.");
  }
  return value;
}

function normalizeEffect(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ApprovalError("invalid", "Die Wirkung ist ungültig.");
  }
  const effect = value as Record<string, unknown>;
  const json = canonicalJson(effect);
  if (json.length > MAX_EFFECT_JSON_CHARS) {
    throw new ApprovalError("invalid", "Die Wirkung ist ungültig.");
  }
  return effect;
}

function normalizeSideEffects(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_SIDE_EFFECTS) {
    throw new ApprovalError("invalid", "Die Nebenwirkungen sind ungültig.");
  }
  return value.map((effect) => sanitizeDisplay(effect, "sideEffects", MAX_DISPLAY_CHARS));
}

/** Stable key order so the stored effect and its hash are canonical. */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (typeof value === "object" && value !== null) {
    // A null-prototype target so an own "__proto__" key stays a valid own
    // property instead of being silently dropped or re-parenting the record.
    const result: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(value).sort()) {
      result[key] = canonicalize((value as Record<string, unknown>)[key]);
    }
    return result;
  }
  return value;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value)) ?? "null";
}

function rowToProposal(row: Record<string, unknown>): ApprovalProposal {
  const status = rowText(row, "status");
  if (!STATUSES.has(status)) {
    throw new ApprovalError("invalid", "Gespeicherte Auftragsdaten sind unbrauchbar.");
  }
  let effect: Record<string, unknown>;
  let sideEffects: string[];
  try {
    effect = JSON.parse(rowText(row, "effect_json")) as Record<string, unknown>;
    const parsedSideEffects: unknown = JSON.parse(rowText(row, "side_effects_json"));
    if (!Array.isArray(parsedSideEffects) || parsedSideEffects.some((item) => typeof item !== "string")) {
      throw new Error("side effects");
    }
    sideEffects = parsedSideEffects as string[];
    if (typeof effect !== "object" || effect === null || Array.isArray(effect)) {
      throw new Error("effect");
    }
  } catch {
    throw new ApprovalError("invalid", "Gespeicherte Auftragsdaten sind unbrauchbar.");
  }
  const cost = row["cost"];
  if (cost !== null && cost !== undefined && typeof cost !== "string") {
    throw new ApprovalError("invalid", "Gespeicherte Auftragsdaten sind unbrauchbar.");
  }
  return {
    ref: rowText(row, "ref"),
    accountId: rowText(row, "account_id"),
    childRef: rowText(row, "child_ref"),
    childName: rowText(row, "child_name"),
    operation: rowText(row, "operation"),
    fromDay: rowText(row, "from_day"),
    toDay: rowText(row, "to_day"),
    effect,
    effectHash: rowText(row, "effect_hash"),
    effectBasisHash: rowText(row, "effect_basis_hash"),
    cost: (cost as string | null) ?? null,
    sideEffects,
    createdAt: rowInteger(row, "created_at"),
    expiresAt: rowInteger(row, "expires_at"),
    status: status as ApprovalStatus,
    decidedAt: rowNullableInteger(row, "decided_at"),
    claimedAt: rowNullableInteger(row, "claimed_at"),
    finalizedAt: rowNullableInteger(row, "finalized_at"),
  };
}

function rowText(row: Record<string, unknown>, column: string): string {
  const value = row[column];
  if (typeof value !== "string") {
    throw new ApprovalError("invalid", "Gespeicherte Auftragsdaten sind unbrauchbar.");
  }
  return value;
}

function rowInteger(row: Record<string, unknown>, column: string): number {
  const value = row[column];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ApprovalError("invalid", "Gespeicherte Auftragsdaten sind unbrauchbar.");
  }
  return value;
}

function rowNullableInteger(row: Record<string, unknown>, column: string): number | null {
  const value = row[column];
  if (value === null || value === undefined) return null;
  return rowInteger(row, column);
}
