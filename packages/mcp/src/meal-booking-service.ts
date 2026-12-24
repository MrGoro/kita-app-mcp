/**
 * Meal booking service: the single-date, single-child meal-order workflow
 * bound to the F2 approval ledger. It is an isolated service on purpose — no
 * MCP tool is registered here; a later adapter only maps this interface onto
 * tools.
 *
 * Read steps use only the reviewed client calls `getAccountId`,
 * `getFacilitiesAndChildren`, `listAbsenceReports` and `getMealOrderData`.
 * The write goes through the client's verified `prepareMealOrder`/
 * `sendMealOrder` contract, whose one-shot sender is never retried, replayed
 * or refreshed after dispatch. The internal ledger child key is the exact
 * shared F3 key (`deriveChildReferenceKey`/`childLedgerReference`), so an
 * absence and a meal booking for the same verified parent/child/facility
 * overlap in the ledger even though their public child references live in
 * distinct namespaces. Public child references additionally carry the
 * canonical meal read reference (`kita_list_meal_bookings` lists exactly it,
 * derived through the shared `meal-reference-keys` helper), so the read-to-
 * write handoff selects the same child; legacy booking and variant
 * references keep this service's own key namespace.
 *
 * No write happens on an existing active meal (reported directly instead),
 * an unverified cancellation, unclear eligibility, an unclear required
 * variant, or an active or unverifiable overlapping absence. The typed
 * client contract carries no deadline field, so a facility deadline can only
 * surface as the client's definite `rejected` send outcome; nothing here
 * guesses a deadline, a currency or a price. The price is displayed exactly
 * as the decimal string KitaPlus sent. Results and errors never carry raw
 * ids, payloads, tokens or upstream free text.
 */

import { createHash, createHmac, hkdfSync } from "node:crypto";
import { activeMealOnDay, InvalidInputError, KitaPlusConfigError, MealOrderChangedError, ReauthRequiredError, UnexpectedResponseError } from "kitaplus-client";
import type {
  AbsenceReport,
  ChildSummary,
  FacilitiesAndChildren,
  KitaPlusClient,
  MealDay,
  MealOrderData,
  MealOrderPreview,
  MealOrderSendResult,
  MealType,
  MealVariant,
} from "kitaplus-client";
import { ApprovalError, germanFullDate, priceDisplay, type ApprovalLedger, type ApprovalProposal } from "./approvals.js";
import { childLedgerReference, deriveChildReferenceKey } from "./absence-service.js";
import { deriveMealReferenceKey, mealReadChildReference } from "./meal-reference-keys.js";

/** All local days are resolved in this timezone; the workflow is date-only. */
export const MEAL_BOOKING_TIMEZONE = "Europe/Berlin";
/** The ledger operation kind of this workflow. */
export const MEAL_BOOKING_OPERATION = "meal-booking";
export const MEAL_CANCELLATION_OPERATION = "meal-cancellation";

/** Failures of the meal-booking operations. Messages never name raw ids or upstream text. */
export class MealBookingServiceError extends Error {
  readonly reason:
    | "malformed"
    | "invalid-date"
    | "not-visible"
    | "ambiguous-profile"
    | "profile-changed"
    | "child-not-bookable"
    | "absence-blocked"
    | "absence-unclear"
    | "offer-unclear"
    | "no-offer"
    | "closed"
    | "variant-unknown"
    | "identity-not-proven"
    | "effect-changed"
    | "blocked";

  constructor(reason: MealBookingServiceError["reason"], message: string) {
    super(message);
    this.name = "MealBookingServiceError";
    this.reason = reason;
  }
}

export interface MealBookingServiceOptions {
  /** Installation key (at least 32 bytes) that binds the opaque references. */
  installationKey: Buffer | Uint8Array | string;
  /** Injectable clock; defaults to `Date.now`. Only used for the local-today bound. */
  now?: () => number;
}

export interface PrepareMealBookingRequest {
  /** The single local booking day, `YYYY-MM-DD`; today or later in Europe/Berlin. */
  date: string;
  /** Opaque child reference; required when several bookable children are visible. */
  childRef?: string;
  /** Opaque variant reference offered by a `variant-choice-required` result. */
  variantRef?: string;
}

export interface MealBookingChildChoice {
  child_ref: string;
  label: string | null;
  facilityName: string | null;
}

export interface MealBookingVariantChoice {
  variant_ref: string;
  label: string | null;
  mealTypeName: string | null;
  /** Exact price as the decimal string KitaPlus sent, e.g. `"3.85"`. No currency is inferred. */
  price: string;
}

export type PrepareMealCancellationResult =
  | { kind: "child-choice-required"; children: MealBookingChildChoice[] }
  | { kind: "already-cancelled" | "no-booking" | "parent-app-required"; date: string }
  | { kind: "prepared"; actionRef: string; expiresAt: number; preview: MealCancellationPreview };

interface MealCancellationPreview {
  childLabel: string | null;
  facilityName: string | null;
  date: string;
  mealTypeName: string | null;
  variantName: string | null;
  originalAmount: string | null;
}

export type SubmitMealCancellationResult =
  | { kind: "cancelled"; credit: string | null }
  | { kind: "parent-app-required"; requirement: "pin" | "unavailable" }
  | { kind: "rejected" | "uncertain" | "blocked" };

interface MealCancellationEffect extends MealCancellationPreview {
  kind: typeof MEAL_CANCELLATION_OPERATION;
  childId: number;
  externalId: number;
  parentAccountId: number;
  mealAccountId: number;
  variantId: number;
  mealTypeId: number;
  bookingId: number | null;
  bookingVersion: string | null;
  offeredPrice: string;
}

export interface MealBookingPreview {
  childLabel: string | null;
  facilityName: string | null;
  date: string;
  mealTypeName: string | null;
  variantName: string | null;
  /** Exact price as the decimal string KitaPlus sent, e.g. `"3.85"`. No currency is inferred. */
  price: string;
  /** True when a proven cancelled prior booking is reordered with its id. */
  reordersCancelledPrior: boolean;
}

export type PrepareMealBookingResult =
  /** Several bookable children are visible and no reference was given; the adapter must ask. */
  | { kind: "child-choice-required"; children: MealBookingChildChoice[] }
  /** Several orderable variants exist and none was chosen; the adapter must ask. */
  | { kind: "variant-choice-required"; date: string; variants: MealBookingVariantChoice[] }
  /** An active meal booking for the day is proven; it is reported directly, never overwritten. */
  | {
      kind: "already-booked";
      existing: { date: string; mealTypeName: string | null; variantName: string | null; price: string | null };
    }
  /** A new, human-approved proposal for exactly one send; `actionRef` is the ledger ref. */
  | {
      kind: "prepared";
      actionRef: string;
      expiresAt: number;
      preview: MealBookingPreview;
    };

export interface SubmitMealBookingRequest {
  /** The `actionRef` of a prepared proposal. */
  actionRef: string;
  /** The authenticated parent account id of the submitting path. */
  accountId: number;
}

export type SubmitMealBookingResult =
  /** Sent and proven by readback with the exact child, day, variant and an active order. */
  | { kind: "submitted"; summary: string }
  /** The fresh recheck proved an active booking for the day; nothing was sent. */
  | { kind: "already-booked"; summary: string }
  /**
   * The send was refused before any POST (KitaPlus rejected it, a newer
   * confirmed overlapping order made the stale proposal unwritable, or a
   * changed absence blocked it); nothing is pending.
   */
  | { kind: "rejected"; summary: string }
  /**
   * The facility requires a PIN. Documented as definitely unwritten; the
   * parent app must finish the case. A second POST is never attempted.
   */
  | { kind: "parent-app-required"; requirement: "pin"; summary: string }
  /**
   * Timeout, contradictory or incomplete response/readback. The proposal
   * stays persisted and blocking; never make a second attempt while this
   * could have applied.
   */
  | { kind: "uncertain"; summary: string }
  /** Another claim already holds this proposal; this call sent nothing. */
  | { kind: "blocked"; reason: "already-claimed"; summary: string };

interface MealBookingChild {
  child: ChildSummary;
  externalId: number;
  parentAccountId: number;
  /** The public reference of this service's own namespace (legacy accepts). */
  ref: string;
  /** The canonical read reference `kita_list_meal_bookings` lists. */
  readRef: string;
  /** The shared internal ledger child key, identical to the F3 absence key. */
  ledgerRef: string;
  /** An explicitly inactive meal module is not bookable; unknown stays allowed. */
  bookable: boolean;
  label: string | null;
  facilityName: string | null;
}

/** The immutable, normalized effect of one meal-order send. */
interface MealBookingEffect {
  kind: typeof MEAL_BOOKING_OPERATION;
  childId: number;
  facilityId: number | null;
  facilityName?: string | null;
  parentAccountId: number;
  date: string;
  mealTypeId: number | null;
  mealTypeName: string | null;
  variantId: number;
  variantName: string | null;
  /** Exact decimal string as KitaPlus sent it; no currency. */
  price: string;
  /** `cancelled-prior` only with a proven cancelled booking carrying its id. */
  bookingEvidence: "first" | "cancelled-prior";
  /**
   * The prior cancelled booking id bound from the prepare-time verified
   * preview; `null` for a first booking. Required on every writable proposal;
   * only older confirmed records may lack it and stay replayable.
   */
  priorBookingId: number | null;
}

/** An explicitly orderable, priced, addressable variant of one day. */
interface OfferEntry {
  mealType: MealType;
  variant: MealVariant;
  variantId: number;
  price: string;
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const REFERENCE_PATTERN = /^[0-9a-f]{64}$/;
const KEY_BYTES = 32;
const MIN_KEY_BYTES = 32;
const HKDF_SALT = "kitaplus-meal-booking-service/v1";

export class MealBookingService {
  readonly #client: KitaPlusClient;
  readonly #ledger: ApprovalLedger;
  readonly #now: () => number;
  /** This service's public-reference key; distinct from the shared ledger key. */
  readonly #publicKey: Buffer;
  /** The canonical meal read-reference key; identical to the read service's. */
  readonly #readKey: Buffer;
  /** The exact shared F3 ledger key; identical for the same verified tuple. */
  readonly #ledgerKey: Buffer;

  constructor(client: KitaPlusClient, ledger: ApprovalLedger, options: MealBookingServiceOptions) {
    this.#client = client;
    this.#ledger = ledger;
    this.#now = options.now ?? (() => Date.now());
    const master = parseInstallationKey(options.installationKey);
    this.#publicKey = Buffer.from(
      hkdfSync("sha256", master, HKDF_SALT, "meal-booking-reference-binding", KEY_BYTES),
    );
    this.#readKey = deriveMealReferenceKey(master);
    this.#ledgerKey = deriveChildReferenceKey(options.installationKey);
  }

  /**
   * Validates the single day, proves the authorized child scope, refuses an
   * active or unverifiable overlapping absence, reads the current offers and
   * verifies the chosen offer through the read-only client
   * `prepareMealOrder` preflight for the same account, child, day and
   * variant. A technical preflight failure stores nothing and sends nothing.
   * When the case is executable, a short-lived approval proposal is stored
   * that binds the exact verified price, meal-type and variant labels and
   * the prior cancelled booking id for exactly one send.
   *
   * Returned instead of a proposal: an existing active booking for the day
   * (`already-booked`), several orderable variants without a choice
   * (`variant-choice-required`) or several bookable children without a
   * reference (`child-choice-required`). Refused before any proposal: an
   * active or unverifiable overlapping absence, unclear offers or eligibility,
   * an unverified cancellation, a day without offers and an unknown variant
   * reference. The price is stored for the human approval display exactly as
   * the decimal string KitaPlus sent; no currency is inferred.
   */
  async prepareMealBooking(request: PrepareMealBookingRequest): Promise<PrepareMealBookingResult> {
    const date = this.#strictDate(request.date);

    const { accountId, profile } = await this.#authorizedProfile();
    const children = this.#verifiedChildren(accountId, profile);
    const bookable = children.filter((entry) => entry.bookable);

    let selected: MealBookingChild;
    if (request.childRef === undefined) {
      if (bookable.length === 0) {
        throw new MealBookingServiceError(
          "not-visible",
          "Für dieses Elternprofil ist kein Kind mit aktiver Essensbestellung sichtbar.",
        );
      }
      if (bookable.length > 1) {
        return {
          kind: "child-choice-required",
          // The canonical read reference, so a listed child_ref carries over
          // unchanged from kita_list_meal_bookings into this tool.
          children: bookable.map((entry) => ({
            child_ref: entry.readRef,
            label: entry.label,
            facilityName: entry.facilityName,
          })),
        };
      }
      selected = bookable[0] as MealBookingChild;
    } else {
      selected = this.#selectChild(children, request.childRef);
      if (!selected.bookable) {
        throw new MealBookingServiceError(
          "child-not-bookable",
          "Für das ausgewählte Kind ist die Essensbestellung nicht aktiv.",
        );
      }
    }

    const absence = await this.#absenceConflict(selected.child.id, date);
    if (absence === "blocked") {
      throw new MealBookingServiceError(
        "absence-blocked",
        "Für diesen Tag ist bereits eine Abwesenheit gemeldet. Bitte kläre sie vor der Buchung in der KitaPlus-Eltern-App.",
      );
    }
    if (absence === "unclear") {
      throw new MealBookingServiceError(
        "absence-unclear",
        "Die Abwesenheit für dieses Kind lässt sich nicht prüfen. Eine Buchung ist derzeit nicht möglich.",
      );
    }

    const scan = await this.#scanDay(selected, date);
    if (scan.kind === "unclear") {
      throw new MealBookingServiceError(
        "offer-unclear",
        "Das Angebot oder der Buchungsstatus für diesen Tag ist unklar. Eine Buchung ist derzeit nicht möglich.",
      );
    }
    if (scan.kind === "no-offer") {
      throw new MealBookingServiceError("no-offer", "Für diesen Tag gibt es kein Essensangebot.");
    }
    if (scan.kind === "closed") {
      throw new MealBookingServiceError("closed", "KitaPlus hat die Essensbestellung für diesen Tag gesperrt.");
    }
    if (scan.active.length === 1) {
      const active = scan.active[0] as { mealType: MealType; variant: MealVariant };
      return {
        kind: "already-booked",
        existing: {
          date,
          mealTypeName: active.mealType.name,
          variantName: active.variant.name,
          price: active.variant.price,
        },
      };
    }
    if (scan.active.length > 1) {
      throw new MealBookingServiceError(
        "offer-unclear",
        "KitaPlus meldet für diesen Tag mehrere aktive Buchungen. Der Buchungsstatus ist unklar.",
      );
    }
    if (scan.offers.length === 0) {
      if (scan.unknownEligibility) {
        throw new MealBookingServiceError(
          "offer-unclear",
          "KitaPlus meldet nicht eindeutig, welche Varianten an diesem Tag bestellbar sind.",
        );
      }
      throw new MealBookingServiceError("no-offer", "Für diesen Tag ist keine Variante als bestellbar ausgewiesen.");
    }

    const offer = this.#selectOffer(accountId, selected, date, scan.offers, request.variantRef);
    if (!offer) {
      return {
        kind: "variant-choice-required",
        date,
        variants: scan.offers.map((entry) => ({
          variant_ref: this.#variantRef(accountId, selected, date, entry.variantId),
          label: entry.variant.name,
          mealTypeName: entry.mealType.name,
          price: entry.price,
        })),
      };
    }

    // The read-only verified preflight: the client's prepareMealOrder
    // rebuilds every technical fact from three fresh reads for exactly this
    // child, day and variant. It runs before the proposal is stored, so a
    // technical failure stores no row and can never approach a send, and the
    // proposal binds the exact verified price, labels and prior booking id.
    const verified = await this.#client.prepareMealOrder({
      childId: selected.child.id,
      childExternalId: selected.externalId,
      parentAccountId: selected.parentAccountId,
      date,
      variantId: offer.variantId,
    });
    // The fresh preview must belong to the same authenticated account, child,
    // linked parent account, day and concrete offer the proposal is for;
    // anything else is a refusal, and nothing was stored or sent.
    if (
      verified.authenticatedAccountId !== accountId ||
      verified.childId !== selected.child.id ||
      verified.childExternalId !== selected.externalId ||
      verified.parentAccountId !== selected.parentAccountId ||
      verified.date !== date ||
      verified.variantId !== offer.variantId
    ) {
      throw new MealBookingServiceError(
        "effect-changed",
        "Die Vorschau passt nicht zur gewählten Buchung. Bitte bereite die Buchung neu vor.",
      );
    }

    const effect: MealBookingEffect = {
      kind: MEAL_BOOKING_OPERATION,
      childId: selected.child.id,
      facilityId: selected.child.facilityId,
      facilityName: selected.facilityName,
      parentAccountId: selected.parentAccountId,
      date,
      mealTypeId: verified.mealTypeId,
      mealTypeName: verified.mealTypeName,
      variantId: offer.variantId,
      variantName: verified.variantName,
      price: verified.price,
      bookingEvidence: verified.priorBookingId === null ? "first" : "cancelled-prior",
      priorBookingId: verified.priorBookingId,
    };
    const basis = this.#basisHash(accountId, selected, effect);

    const proposal = this.#ledger.prepare({
      accountId,
      childRef: selected.ledgerRef,
      childName: selected.label ?? "Kind",
      operation: MEAL_BOOKING_OPERATION,
      fromDay: date,
      toDay: date,
      effect: { ...effect },
      effectBasisHash: basis,
      cost: effect.price,
      sideEffects: [],
    });

    return {
      kind: "prepared",
      actionRef: proposal.ref,
      expiresAt: proposal.expiresAt,
      preview: {
        childLabel: selected.label,
        facilityName: selected.facilityName,
        date,
        mealTypeName: effect.mealTypeName,
        variantName: effect.variantName,
        price: effect.price,
        reordersCancelledPrior: effect.bookingEvidence === "cancelled-prior",
      },
    };
  }

  /**
   * Sends exactly one prepared, human-approved meal booking after the
   * ledger's atomic one-shot claim. The same authenticated account as the
   * proposal is required; an unknown, foreign-operation or foreign-account
   * reference all answer with one identical refusal that reveals neither
   * existence, state nor operation kind — and status lookups and the
   * operation type become visible only after that ownership gate. After the
   * claim a newer confirmed overlapping operation for the same account and
   * child — including a confirmed absence through the shared ledger key —
   * rejects this stale proposal, the authoritative child scope, the absence
   * conflict and the offers are read again, and only then does the client's
   * verified one-shot sender rebuild every preview fact from fresh reads and
   * dispatch exactly once with the approved account. Every refusal before
   * the POST is a definite refusal, never an uncertain outcome. The outcome
   * is only confirmed by a readback that proves the exact child, day, variant
   * and an active order. Timeout, contradictory or incomplete answers stay
   * uncertain and blocking; no second attempt is ever made while an uncertain
   * operation could have applied.
   */
  async validatePreparedMealBooking(proposal: ApprovalProposal, accountId: number): Promise<void> {
    if (proposal.operation !== MEAL_BOOKING_OPERATION || proposal.accountId !== String(accountId) ||
        proposal.status !== "proposed" || (await this.#client.getAccountId()).id !== accountId) {
      throw this.#blocked("Der Essensauftrag gehört nicht zur aktuellen Freigabe.");
    }
    const effect = mealBookingEffect(proposal);
    const checked = await this.#preClaimRecheck(proposal, effect, accountId);
    if (checked.kind !== "clear" || checked.basis !== proposal.effectBasisHash) {
      throw new MealBookingServiceError("effect-changed", "Die Buchungslage hat sich geändert. Bitte neu vorbereiten.");
    }
  }

  async submitMealBooking(request: SubmitMealBookingRequest): Promise<SubmitMealBookingResult> {
    if (!Number.isInteger(request.accountId) || request.accountId <= 0) {
      throw new MealBookingServiceError("malformed", "Die Kontokennung ist ungültig.");
    }

    // The authenticated account and the claimed account must be the same one;
    // this gate runs before anything about the proposal is used or disclosed.
    const account = await this.#client.getAccountId();
    if (account.id !== request.accountId) {
      throw new MealBookingServiceError(
        "identity-not-proven",
        "Das angemeldete KitaPlus-Konto passt nicht zum Auftrag. Es wurde nichts gesendet.",
      );
    }

    // One identical refusal for an unknown reference, a reference of another
    // operation and a reference of another account: the answer never separates
    // existence, state or operation kind of a row.
    const proposal = this.#ledger.get(request.actionRef);
    if (
      !proposal ||
      proposal.operation !== MEAL_BOOKING_OPERATION ||
      proposal.accountId !== String(request.accountId)
    ) {
      throw this.#blocked(
        "Zu dieser Auftragsreferenz ist kein freigegebener Essensauftrag dieses Kontos gespeichert.",
      );
    }

    const effect = mealBookingEffect(proposal);

    // A repeated submit of an already confirmed order delivers the stored
    // state after a fresh readback instead of sending anything again.
    if (proposal.status === "confirmed") {
      return this.#confirmedReplay(proposal, effect, account.id);
    }

    if (proposal.status !== "approved") {
      // Not approved (or already claimed, denied, uncertain or finalized):
      // the ledger's own gate answers definitively; no recheck, no dispatch.
      let gate;
      try {
        gate = this.#ledger.claim(proposal.ref, {
          accountId: request.accountId,
          effectBasisHash: proposal.effectBasisHash,
        });
      } catch (error) {
        throw this.#wrapApproval(error);
      }
      if (gate.outcome === "in-progress") {
        return {
          kind: "blocked",
          reason: "already-claimed",
          summary: "Der Auftrag wird bereits verarbeitet. Er wurde nicht erneut gesendet.",
        };
      }
      // Unreachable for non-approved rows; answer conservatively without sending.
      throw this.#blocked("Der Auftrag kann nicht sicher übermittelt werden; es wurde nichts gesendet.");
    }

    // Only proposals of the current binding carry the verified preflight
    // facts; an older approved row lacks the bound prior booking id and is
    // definitely unwritable. Refusing before the recheck and the claim, and
    // because the stored basis never matches the recomputed one again, this
    // closes the row without any send.
    if (effect.priorBookingId === undefined) {
      throw new MealBookingServiceError(
        "effect-changed",
        "Für diesen Auftrag fehlen geprüfte Angaben. Bitte bereite die Buchung neu vor.",
      );
    }

    // Fresh recheck of child scope, absence conflict and offers before the
    // claim, then the atomic one-shot claim with the fresh basis so a changed
    // situation (including a price or offer change) rejects the proposal as
    // stale. A pre-claim abort never finalizes the row: it stays `approved`,
    // but its stored basis no longer matches, so it can never be claimed again.
    const rechecked = await this.#preClaimRecheck(proposal, effect, account.id);
    if (rechecked.kind === "already-booked") {
      return { kind: "already-booked", summary: rechecked.summary };
    }

    let claimed;
    try {
      claimed = this.#ledger.claim(proposal.ref, {
        accountId: request.accountId,
        effectBasisHash: rechecked.basis,
      });
    } catch (error) {
      throw this.#wrapApproval(error);
    }
    if (claimed.outcome === "in-progress") {
      return {
        kind: "blocked",
        reason: "already-claimed",
        summary: "Der Auftrag wird bereits verarbeitet. Er wurde nicht erneut gesendet.",
      };
    }

    // A newer confirmed overlapping operation for the same account and child —
    // an absence included, through the shared ledger key — makes this stale
    // proposal definitely unwritable even while a stale read still hides the
    // confirmed order; older confirmed rows never block.
    if (this.#ledger.hasNewerConfirmedOverlap(claimed.proposal)) {
      this.#ledger.finalize(claimed.proposal.ref, "rejected");
      return {
        kind: "rejected",
        summary:
          "Für dieses Kind liegt bereits ein neuerer bestätigter Auftrag für denselben Tag vor. Dieser Auftrag wurde nicht gesendet.",
      };
    }

    // The claim is held and the single POST has not begun. The absence
    // conflict is read again: a conflict found here is definitely unwritten,
    // so the proposal is finalized as rejected and the call ends with a
    // definite refusal. `uncertain` stays reserved for outcomes that cannot
    // safely be known after the POST began.
    try {
      const absence = await this.#absenceConflict(effect.childId, effect.date);
      if (absence === "blocked") {
        throw new MealBookingServiceError(
          "absence-blocked",
          "Für diesen Tag ist inzwischen eine Abwesenheit gemeldet. Es wurde nichts gesendet.",
        );
      }
      if (absence === "unclear") {
        throw new MealBookingServiceError(
          "absence-unclear",
          "Die Abwesenheit für diesen Tag lässt sich nicht mehr prüfen. Es wurde nichts gesendet.",
        );
      }
    } catch (error) {
      this.#ledger.finalize(claimed.proposal.ref, "rejected");
      throw error;
    }

    return this.#dispatchOnce(claimed.proposal, effect, rechecked.selected, account.id);
  }

  // -----------------------------------------------------------------------
  // Cancellation uses the same child scope and durable approval ledger.
  // -----------------------------------------------------------------------

  async prepareMealCancellation(request: Pick<PrepareMealBookingRequest, "date" | "childRef">): Promise<PrepareMealCancellationResult> {
    const date = this.#strictDate(request.date);
    const { accountId, profile } = await this.#authorizedProfile();
    const children = this.#verifiedChildren(accountId, profile).filter((child) => child.bookable);
    if (request.childRef === undefined && children.length > 1) {
      return {
        kind: "child-choice-required",
        children: children.map((child) => ({
          child_ref: child.readRef, label: child.label, facilityName: child.facilityName,
        })),
      };
    }
    const selected = request.childRef === undefined ? children[0] : this.#selectChild(children, request.childRef);
    if (!selected) return { kind: "parent-app-required", date };
    const scope = {
      childId: selected.child.id, childExternalId: selected.externalId, parentAccountId: selected.parentAccountId,
    };
    const target = activeMealOnDay(await this.#client.getMealOrderData({ ...scope, from: date, to: date }), date);
    if (target.status === "none") return { kind: "no-booking", date };
    if (target.status === "already-cancelled") return { kind: "already-cancelled", date };
    if (target.status !== "cancellable" || target.variant.id === null) return { kind: "parent-app-required", date };

    const verified = await this.#client.prepareMealCancellation({ ...scope, date, variantId: target.variant.id })
      .catch(cancellationPreflightFailure);
    if (!verified || verified.authenticatedAccountId !== accountId || verified.priorBookingId !== target.bookingId) {
      return { kind: "parent-app-required", date };
    }
    const { preview, effect } = this.#cancellationEffect(selected, verified);
    const proposal = this.#ledger.prepare({
      accountId, childRef: selected.ledgerRef, childName: selected.label ?? "Kind",
      operation: MEAL_CANCELLATION_OPERATION, fromDay: date, toDay: date,
      effect: { ...effect }, effectBasisHash: cancellationBasis(effect),
    });
    return { kind: "prepared", actionRef: proposal.ref, expiresAt: proposal.expiresAt, preview };
  }

  async submitMealCancellation(request: SubmitMealBookingRequest): Promise<SubmitMealCancellationResult> {
    const { accountId, profile } = await this.#authorizedProfile();
    const proposal = this.#ledger.get(request.actionRef);
    if (accountId !== request.accountId || proposal?.operation !== MEAL_CANCELLATION_OPERATION ||
        proposal.accountId !== String(accountId)) throw this.#blocked("Der Abbestellauftrag ist nicht verfügbar.");
    const effect = cancellationEffect(proposal);
    if (proposal.status === "confirmed") {
      try {
        if (await this.#readCancellation(effect, accountId)) return { kind: "cancelled", credit: null };
      } catch {
        return { kind: "uncertain" };
      }
      return { kind: "uncertain" };
    }
    if (proposal.status !== "approved") throw this.#blocked("Der Abbestellauftrag ist nicht freigegeben oder wurde bereits verarbeitet.");
    const selected = this.#verifiedChildren(accountId, profile).find((child) => child.bookable && child.ledgerRef === proposal.childRef);
    if (!selected || effect.date < localToday(this.#now())) return { kind: "parent-app-required", requirement: "unavailable" };

    const checked = await this.#client.prepareMealCancellation({
      childId: selected.child.id, childExternalId: selected.externalId, parentAccountId: selected.parentAccountId,
      date: effect.date, variantId: effect.variantId,
    }).catch(cancellationPreflightFailure);
    if (!checked) return { kind: "parent-app-required", requirement: "unavailable" };
    const basis = cancellationBasis(this.#cancellationEffect(selected, checked).effect);
    if (checked.authenticatedAccountId !== accountId || basis !== proposal.effectBasisHash) {
      return { kind: "parent-app-required", requirement: "unavailable" };
    }
    let claimed;
    try {
      claimed = this.#ledger.claim(proposal.ref, { accountId, effectBasisHash: basis });
    } catch (error) {
      throw this.#wrapApproval(error);
    }
    if (claimed.outcome === "in-progress") return { kind: "blocked" };
    if (this.#ledger.hasNewerConfirmedOverlap(claimed.proposal)) {
      this.#ledger.finalize(proposal.ref, "rejected");
      return { kind: "rejected" };
    }

    const previousCredits = await this.#client.listMealCancellationCredits(checked).catch(() => null);
    let result: MealOrderSendResult;
    try {
      result = await this.#client.sendMealCancellation(checked);
    } catch (error) {
      if (error instanceof InvalidInputError || error instanceof ReauthRequiredError) {
        this.#ledger.finalize(proposal.ref, "rejected");
        return { kind: "parent-app-required", requirement: "unavailable" };
      }
      this.#ledger.finalize(proposal.ref, "uncertain");
      return { kind: "uncertain" };
    }
    if (result.outcome !== "accepted") {
      this.#ledger.finalize(proposal.ref, "rejected");
      return result.outcome === "pin-needed" ? { kind: "parent-app-required", requirement: "pin" } : { kind: "rejected" };
    }
    if (!(await this.#readCancellation(effect, accountId).catch(() => false))) {
      this.#ledger.finalize(proposal.ref, "uncertain");
      return { kind: "uncertain" };
    }
    this.#ledger.finalize(proposal.ref, "confirmed");
    if (previousCredits === null) return { kind: "cancelled", credit: null };
    const currentCredits = await this.#client.listMealCancellationCredits(checked).catch(() => null);
    const previousIds = new Set(previousCredits.map((entry) => entry.id));
    const added = currentCredits?.filter((entry) => entry.cancelled && !previousIds.has(entry.id));
    return { kind: "cancelled", credit: added?.length === 1 ? added[0]?.amount ?? null : null };
  }

  #cancellationEffect(selected: MealBookingChild, order: MealOrderPreview) {
    const preview: MealCancellationPreview = {
      childLabel: selected.label, facilityName: selected.facilityName, date: order.date,
      mealTypeName: order.mealTypeName, variantName: order.variantName, originalAmount: order.originalAmount,
    };
    const effect: MealCancellationEffect = {
      ...preview, kind: MEAL_CANCELLATION_OPERATION, childId: order.childId, externalId: order.childExternalId,
      parentAccountId: order.parentAccountId, mealAccountId: order.mealAccountId,
      variantId: order.variantId, mealTypeId: order.mealTypeId, bookingId: order.priorBookingId,
      bookingVersion: order.bookingVersion, offeredPrice: order.price,
    };
    return { preview, effect };
  }

  async #readCancellation(effect: MealCancellationEffect, accountId: number): Promise<boolean> {
    const order = await this.#client.getMealOrderData({
      childId: effect.childId, childExternalId: effect.externalId, parentAccountId: effect.parentAccountId,
      from: effect.date, to: effect.date,
    });
    if ((await this.#client.getAccountId()).id !== accountId) return false;
    const mealAccount = order.row?.verpflegungskonto;
    if (typeof mealAccount !== "object" || mealAccount === null || !("id" in mealAccount) ||
        mealAccount.id !== effect.mealAccountId) return false;
    const days = order.days.filter((day) => day.date === effect.date);
    const types = days.length === 1 ? days[0]?.mealTypes : null;
    if (!types || types.some((type) => type.variants === null)) return false;
    const matches = types.flatMap((type) => (type.variants ?? [])
      .filter((variant) => variant.id === effect.variantId).map((variant) => ({ type, variant })));
    const match = matches.length === 1 ? matches[0] : undefined;
    const booking = match?.type.id === effect.mealTypeId ? match.variant.booking : null;
    return booking?.isCancelled === true && booking.raw.id === effect.bookingId;
  }

  // -----------------------------------------------------------------------
  // Authorization and child scope (shared tuple, three reference namespaces)
  // -----------------------------------------------------------------------

  async #authorizedProfile(): Promise<{ accountId: number; profile: FacilitiesAndChildren }> {
    const before = await this.#client.getAccountId();
    const profile = await this.#client.getFacilitiesAndChildren();
    const account = await this.#client.getAccountId();
    if (before.id !== account.id) {
      throw new MealBookingServiceError(
        "profile-changed",
        "Das Elternprofil hat sich beim Laden der Essensdaten geändert.",
      );
    }
    return { accountId: account.id, profile };
  }

  /**
   * Children of the parsed `kinder[]` list with verified non-guest evidence
   * and a matching parent account link, exactly as in the absence service.
   * Each entry carries the canonical read reference, the legacy public
   * reference of this service and the shared internal ledger key. A child with an explicitly inactive meal
   * module stays listed but is not bookable. Duplicated identity tuples are
   * source ambiguity and reject the call instead of guessing.
   */
  #verifiedChildren(accountId: number, profile: FacilitiesAndChildren): MealBookingChild[] {
    const verified: MealBookingChild[] = [];
    const refs = new Set<string>();
    for (const child of profile.children) {
      if (child.raw.istGast === true) continue;
      const externalId = positiveInteger(child.raw.idExtern);
      if (externalId === null) continue;
      const parentAccountId = child.parentAccountId;
      if (parentAccountId === null) continue;
      const parent = profile.parentAccounts.find(
        (entry) => entry.id === parentAccountId && entry.facilityId === child.facilityId,
      );
      if (!parent) continue;
      const ledgerRef = childLedgerReference(this.#ledgerKey, {
        accountId,
        childId: child.id,
        externalId,
        parentAccountId,
        facilityId: child.facilityId,
      });
      if (refs.has(ledgerRef)) {
        throw new MealBookingServiceError(
          "ambiguous-profile",
          "KitaPlus meldet dasselbe Kind mehrfach. Die Zuordnung ist unklar.",
        );
      }
      refs.add(ledgerRef);
      verified.push({
        child,
        externalId,
        parentAccountId,
        ref: this.#childRef(accountId, child, externalId, parentAccountId),
        readRef: mealReadChildReference(this.#readKey, {
          accountId,
          childId: child.id,
          externalId,
          parentAccountId,
          facilityId: child.facilityId,
        }),
        ledgerRef,
        bookable: child.vppActive !== false,
        label: child.firstName,
        facilityName: this.#facilityName(profile, child.facilityId),
      });
    }
    return verified;
  }

  #selectChild(children: MealBookingChild[], supplied: string): MealBookingChild {
    this.#assertReferenceFormat(supplied, "child");
    // The canonical read reference `kita_list_meal_bookings` lists selects the
    // child; the legacy booking reference of this service is still accepted.
    // Both only ever match a freshly verified current child of the same
    // authenticated account, so a stale or foreign reference never selects.
    const match = children.find((entry) => entry.readRef === supplied || entry.ref === supplied);
    if (!match) {
      throw new MealBookingServiceError(
        "not-visible",
        "Das angegebene Kind ist in diesem Elternprofil nicht mehr sichtbar.",
      );
    }
    return match;
  }

  #facilityName(profile: FacilitiesAndChildren, facilityId: number | null): string | null {
    if (facilityId === null) return null;
    return profile.facilities.find((facility) => facility.id === facilityId)?.name ?? null;
  }

  #childRef(accountId: number, child: ChildSummary, externalId: number, parentAccountId: number): string {
    return this.#publicRef(
      `meal-booking-refs/v1|child|${accountId}|${child.id}|${externalId}|${parentAccountId}|${child.facilityId ?? "none"}`,
    );
  }

  #variantRef(accountId: number, selected: MealBookingChild, date: string, variantId: number): string {
    return this.#publicRef(
      `meal-booking-refs/v1|variant|${accountId}|${selected.child.id}|${selected.externalId}|${selected.parentAccountId}|${date}|${variantId}`,
    );
  }

  #publicRef(domain: string): string {
    return createHmac("sha256", this.#publicKey).update(domain, "utf8").digest("hex");
  }

  #assertReferenceFormat(supplied: string, kind: "child" | "variant"): void {
    if (typeof supplied !== "string" || !REFERENCE_PATTERN.test(supplied)) {
      throw new MealBookingServiceError(
        "malformed",
        `Die Referenz für ${kind === "child" ? "das Kind" : "die Variante"} ist ungültig.`,
      );
    }
  }

  // -----------------------------------------------------------------------
  // Absence conflict and day offers
  // -----------------------------------------------------------------------

  /**
   * An absence report of this child that covers the day blocks the order;
   * a report of this child without parsed dates or status could overlap
   * anything and stays unverifiable. Non-overlapping reports are irrelevant.
   */
  async #absenceConflict(childId: number, date: string): Promise<"clear" | "blocked" | "unclear"> {
    const { reports } = await this.#client.listAbsenceReports();
    let blocked = false;
    for (const report of reports) {
      if (report.childId !== childId) continue;
      if (report.startDate === null || report.endDate === null || report.status === null) {
        return "unclear";
      }
      if (report.startDate <= date && report.endDate >= date) {
        blocked = true;
      }
    }
    return blocked ? "blocked" : "clear";
  }

  /**
   * Reads the single day and classifies it: unclear whenever a day row, a
   * coverage list, a booking state or a cancellation is missing, duplicated
   * or unverifiable; no-offer for an explicitly empty day; otherwise the
   * proven active bookings and the explicitly orderable, priced variants.
   */
  async #scanDay(selected: MealBookingChild, date: string): Promise<DayScan> {
    const order = await this.#client.getMealOrderData({
      childId: selected.child.id,
      childExternalId: selected.externalId,
      parentAccountId: selected.parentAccountId,
      from: date,
      to: date,
      respectClosures: true,
    });
    return this.#classifyDay(order.days, date);
  }

  #classifyDay(days: MealDay[], date: string): DayScan {
    const rows = days.filter((day) => day.date === date);
    // A missing, duplicated or undated day is never proof of anything.
    if (rows.length !== 1) return { kind: "unclear" };
    const day = rows[0];
    if (day?.orderingClosure) return { kind: "closed" };
    if (!day || day.mealTypes === null) return { kind: "unclear" };
    if (day.mealTypes.length === 0) return { kind: "no-offer" };
    const active: { mealType: MealType; variant: MealVariant }[] = [];
    const offers: OfferEntry[] = [];
    let unknownEligibility = false;
    for (const mealType of day.mealTypes) {
      if (mealType.variants === null) return { kind: "unclear" };
      for (const variant of mealType.variants) {
        if (variant.bookingState === "unknown") return { kind: "unclear" };
        if (variant.bookingState === "booked") {
          const booking = variant.booking;
          // Only a proven cancellation (`istAbbestellt === true`) proceeds;
          // a missing or unclear cancellation flag is never permission.
          if (booking === null || booking.isCancelled === null) return { kind: "unclear" };
          if (booking.isCancelled === false) active.push({ mealType, variant });
        }
        // The client's send contract proves both levels; a variant is only
        // offered when the meal type and the variant are explicitly orderable.
        if (variant.isOrderable === true && mealType.isOrderable === true) {
          // An orderable variant without a usable id or exact price cannot be
          // addressed or shown for approval; that is unclear, not permission.
          if (variant.id === null || variant.price === null) return { kind: "unclear" };
          offers.push({ mealType, variant, variantId: variant.id, price: variant.price });
        } else if (variant.isOrderable === null || mealType.isOrderable === null) {
          unknownEligibility = true;
        }
      }
    }
    return { kind: "scanned", active, offers, unknownEligibility };
  }

  #selectOffer(
    accountId: number,
    selected: MealBookingChild,
    date: string,
    offers: OfferEntry[],
    supplied: string | undefined,
  ): OfferEntry | null {
    if (supplied === undefined) {
      return offers.length === 1 ? (offers[0] as OfferEntry) : null;
    }
    this.#assertReferenceFormat(supplied, "variant");
    const match = offers.find((entry) => this.#variantRef(accountId, selected, date, entry.variantId) === supplied);
    if (!match) {
      throw new MealBookingServiceError(
        "variant-unknown",
        "Die gewählte Variante wird nicht mehr angeboten oder ist nicht eindeutig bestellbar. Bitte bereite die Buchung neu vor.",
      );
    }
    return match;
  }

  // -----------------------------------------------------------------------
  // Claim recheck, basis hash and the single dispatch
  // -----------------------------------------------------------------------

  /**
   * The authoritative recheck before the claim: it re-runs the child scope,
   * the absence conflict and the day offers and revalidates the stored effect
   * against the freshly verified child. An active booking found here ends the
   * call with a direct report; every other refusal is definite and nothing
   * was sent.
   */
  async #preClaimRecheck(
    proposal: ApprovalProposal,
    effect: MealBookingEffect,
    accountId: number,
  ): Promise<{ kind: "already-booked"; summary: string } | { kind: "clear"; selected: MealBookingChild; basis: string }> {
    const children = this.#verifiedChildren(accountId, await this.#client.getFacilitiesAndChildren());
    const selected = children.find((entry) => entry.ledgerRef === proposal.childRef);
    if (!selected) {
      throw new MealBookingServiceError(
        "profile-changed",
        "Das ausgewählte Kind ist in diesem Elternprofil nicht mehr sichtbar oder kann kein Essen bestellen.",
      );
    }
    if (
      effect.childId !== selected.child.id ||
      effect.parentAccountId !== selected.parentAccountId ||
      !selected.bookable
    ) {
      throw new MealBookingServiceError(
        "effect-changed",
        "Die Angaben in der Vorschau stimmen nicht mehr. Bitte bereite die Buchung neu vor.",
      );
    }
    const absence = await this.#absenceConflict(effect.childId, effect.date);
    if (absence === "blocked") {
      throw new MealBookingServiceError(
        "absence-blocked",
        "Für diesen Tag ist inzwischen eine Abwesenheit gemeldet. Kläre sie zuerst in der KitaPlus-Eltern-App.",
      );
    }
    if (absence === "unclear") {
      throw new MealBookingServiceError(
        "absence-unclear",
        "Die Angaben zur Abwesenheit haben sich geändert. Bitte bereite die Buchung neu vor.",
      );
    }
    const scan = await this.#scanDay(selected, effect.date);
    if (scan.kind === "unclear") {
      throw new MealBookingServiceError(
        "offer-unclear",
        "Das Essensangebot für diesen Tag hat sich geändert und lässt sich nicht eindeutig prüfen. Bitte bereite die Buchung neu vor.",
      );
    }
    if (scan.kind === "no-offer") {
      throw new MealBookingServiceError("no-offer", "Für diesen Tag wird kein Essen mehr angeboten. Bitte bereite die Buchung neu vor.");
    }
    if (scan.kind === "closed") {
      throw new MealBookingServiceError("closed", "KitaPlus hat die Essensbestellung für diesen Tag inzwischen gesperrt.");
    }
    if (scan.active.length === 1) {
      return { kind: "already-booked", summary: `Bereits gebucht. ${summaryText(selected, effect)}. Es wurde nichts gesendet.` };
    }
    if (scan.active.length > 1) {
      throw new MealBookingServiceError(
        "offer-unclear",
        "KitaPlus meldet für diesen Tag inzwischen mehrere aktive Buchungen. Bitte prüfe den Stand in der KitaPlus-Eltern-App.",
      );
    }
    const offer = scan.offers.find((entry) => entry.variantId === effect.variantId);
    if (!offer) {
      throw new MealBookingServiceError(
        "variant-unknown",
        "Die bestätigte Variante wird nicht mehr angeboten oder ist nicht eindeutig bestellbar. Bitte bereite die Buchung neu vor.",
      );
    }
    const evidence = offer.variant.bookingState === "booked" ? "cancelled-prior" : "first";
    if (evidence !== effect.bookingEvidence || offer.price !== effect.price ||
        proposal.childName !== (selected.label ?? "Kind") ||
        (effect.facilityName !== undefined && effect.facilityName !== selected.facilityName)) {
      throw new MealBookingServiceError(
        "effect-changed",
        "Das Angebot hat sich geändert. Bitte bereite die Buchung neu vor.",
      );
    }
    return { kind: "clear", selected, basis: this.#basisHash(accountId, selected, effect) };
  }

  /**
   * The single dispatch and its confirmation. The client rebuilds every
   * preview fact from fresh reads before the form goes out exactly once,
   * proving the session belongs to the proposal's authenticated account.
   * Every failure of the pre-send preparation is definite (nothing was sent),
   * including a fresh preview that no longer matches the approved effect;
   * every failure after the dispatch began stays uncertain and blocking,
   * because a second attempt could duplicate the write; only a readback that
   * proves the exact child, day, variant, exact price and an active order
   * confirms it.
   */
  async #dispatchOnce(
    proposal: ApprovalProposal,
    effect: MealBookingEffect,
    selected: MealBookingChild,
    authenticatedAccountId: number,
  ): Promise<SubmitMealBookingResult> {
    const summary = summaryText(selected, effect);
    let preview: MealOrderPreview;
    try {
      preview = await this.#client.prepareMealOrder({
        childId: effect.childId,
        childExternalId: selected.externalId,
        parentAccountId: effect.parentAccountId,
        date: effect.date,
        variantId: effect.variantId,
      });
    } catch (error) {
      // The client re-derives every fact from fresh reads; any failure here
      // happens before the dispatch, so nothing was sent.
      this.#ledger.finalize(proposal.ref, "rejected");
      throw error;
    }

    // The client's fresh preview must still agree with the immutable approved
    // effect in every compared fact: the authenticated account, the exact
    // child and external id, the linked parent account, the day, the variant
    // and its type id, both labels, the prior cancelled booking id and the
    // exact price. A preview rebuilt after an upstream change (for example a
    // renamed variant or a changed prior booking between the pre-claim
    // recheck and this read) would otherwise send the new fact; here it is
    // definitely unwritten, so the proposal ends as a closed refusal and
    // never as an uncertainty.
    if (
      preview.authenticatedAccountId !== authenticatedAccountId ||
      preview.childId !== effect.childId ||
      preview.childExternalId !== selected.externalId ||
      preview.parentAccountId !== effect.parentAccountId ||
      preview.date !== effect.date ||
      preview.variantId !== effect.variantId ||
      preview.mealTypeId !== effect.mealTypeId ||
      preview.mealTypeName !== effect.mealTypeName ||
      preview.variantName !== effect.variantName ||
      preview.priorBookingId !== effect.priorBookingId ||
      preview.price !== effect.price
    ) {
      this.#ledger.finalize(proposal.ref, "rejected");
      throw new MealBookingServiceError(
        "effect-changed",
        "Die aktuelle Vorschau weicht von der bestätigten Buchung ab. Bitte bereite die Buchung neu vor. Es wurde nichts gesendet.",
      );
    }

    let result: MealOrderSendResult;
    try {
      result = await this.#client.sendMealOrder(preview);
    } catch (error) {
      if (error instanceof MealOrderChangedError) {
        // The client's final changed-order check rejected the send after its
        // own fresh preview rebuild: definitely unwritten, a changed effect,
        // never an identity failure.
        this.#ledger.finalize(proposal.ref, "rejected");
        throw new MealBookingServiceError(
          "effect-changed",
          "Die Buchung hat sich seit der Vorschau geändert. Bitte bereite sie neu vor. Es wurde nichts gesendet.",
        );
      }
      if (error instanceof InvalidInputError || error instanceof ReauthRequiredError) {
        // Thrown by the identity proof before the form was dispatched.
        this.#ledger.finalize(proposal.ref, "rejected");
        throw new MealBookingServiceError(
          "identity-not-proven",
          "Das KitaPlus-Konto konnte beim Senden nicht verifiziert werden. Es wurde nichts gesendet.",
        );
      }
      // Transport failure, timeout, 429, 5xx, maintenance, an unrecognized
      // response or any unknown send outcome: the write state is unknown and
      // stays blocking.
      this.#ledger.finalize(proposal.ref, "uncertain");
      return {
        kind: "uncertain",
        summary: `Der Ausgang ist unklar. Prüfe vor einem neuen Auftrag den Stand in der KitaPlus-Eltern-App. ${summary}.`,
      };
    }

    if (result.outcome === "rejected") {
      // The only typed channel a blocked deadline or a changed eligibility can
      // take: a definite refusal before anything is pending.
      this.#ledger.finalize(proposal.ref, "rejected");
      return { kind: "rejected", summary: `KitaPlus hat die Buchung abgelehnt. ${summary}.` };
    }
    if (result.outcome === "pin-needed") {
      // Documented handoff: definitely unwritten, so the proposal ends and the
      // parent app takes over. A second POST is never attempted.
      this.#ledger.finalize(proposal.ref, "rejected");
      return {
        kind: "parent-app-required",
        requirement: "pin",
        summary: `Bitte bestätige die Buchung mit deiner PIN in der KitaPlus-Eltern-App. Es wurde nichts gesendet. ${summary}.`,
      };
    }

    // Accepted: confirm only through a readback that proves the exact child,
    // day, variant and an active order. The pre-send recheck proved that no
    // such booking existed, so a match is a new effect, not preflight.
    let confirmed = false;
    try {
      if (
        result.readback.childId === effect.childId &&
        result.readback.childExternalId === selected.externalId &&
        result.readback.parentAccountId === effect.parentAccountId &&
        result.readback.from === effect.date &&
        result.readback.to === effect.date
      ) {
        confirmed = this.#confirmFromReadback(await this.#client.getMealOrderData(result.readback), effect);
      }
    } catch {
      confirmed = false;
    }
    if (!confirmed) {
      this.#ledger.finalize(proposal.ref, "uncertain");
      return {
        kind: "uncertain",
        summary: `KitaPlus hat den Auftrag angenommen. Der Buchungsstatus ist noch unklar. Bitte prüfe ihn in der KitaPlus-Eltern-App. ${summary}.`,
      };
    }
    this.#ledger.finalize(proposal.ref, "confirmed");
    return { kind: "submitted", summary: `Buchung bestätigt. ${summary}.` };
  }

  /**
   * A repeated submit of a confirmed order: re-verify the stored booking from
   * a fresh read and report the stored state; never send again.
   */
  async #confirmedReplay(
    proposal: ApprovalProposal,
    effect: MealBookingEffect,
    accountId: number,
  ): Promise<SubmitMealBookingResult> {
    const children = this.#verifiedChildren(accountId, await this.#client.getFacilitiesAndChildren());
    const selected = children.find((entry) => entry.ledgerRef === proposal.childRef);
    const summary = selected ? summaryText(selected, effect) : `Essen am ${germanFullDate(effect.date) ?? effect.date}`;
    let confirmed = false;
    try {
      if (selected) {
        confirmed = this.#confirmFromReadback(
          await this.#client.getMealOrderData({
            childId: effect.childId,
            childExternalId: selected.externalId,
            parentAccountId: effect.parentAccountId,
            from: effect.date,
            to: effect.date,
          }),
          effect,
        );
      }
    } catch {
      confirmed = false;
    }
    if (!confirmed) {
      return {
        kind: "uncertain",
        summary: `Die Buchung war bereits bestätigt. Der aktuelle Stand ließ sich nicht erneut prüfen. Bitte prüfe ihn in der KitaPlus-Eltern-App. ${summary}.`,
      };
    }
    return { kind: "submitted", summary: `Die Buchung ist bereits bestätigt. Es wurde nichts erneut gesendet. ${summary}.` };
  }

  /**
   * Proves the accepted send from a fresh order-data read: exactly one day
   * row for the day and exactly one variant of the effect carrying a booked,
   * provably active order with the exact approved price. Anything missing,
   * incomplete, contradictory or priced differently is not a confirmation
   * and keeps the outcome uncertain; a mismatch is never claimed as success.
   */
  #confirmFromReadback(order: MealOrderData, effect: MealBookingEffect): boolean {
    const rows = order.days.filter((day) => day.date === effect.date);
    if (rows.length !== 1) return false;
    const day = rows[0];
    if (!day || day.mealTypes === null) return false;
    let matches = 0;
    for (const mealType of day.mealTypes) {
      if (mealType.variants === null) return false;
      for (const variant of mealType.variants) {
        if (variant.id !== effect.variantId) continue;
        if (variant.price !== effect.price) return false;
        if (variant.bookingState !== "booked") return false;
        if (variant.booking?.isCancelled !== false) return false;
        matches += 1;
      }
    }
    return matches === 1;
  }

  /**
   * SHA-256 of the canonical current situation: the account, the exact child
   * tuple, the day, the approved variant and its exact price, the booking
   * evidence and the proven-free absence state. The claim recomputes it and a
   * mismatch (an offer, price or eligibility change) rejects the proposal as
   * stale.
   */
  #basisHash(accountId: number, selected: MealBookingChild, effect: MealBookingEffect): string {
    const basis = {
      account: accountId,
      child: {
        id: selected.child.id,
        externalId: selected.externalId,
        parentAccountId: selected.parentAccountId,
        facilityId: selected.child.facilityId,
      },
      date: effect.date,
      mealTypeId: effect.mealTypeId,
      variantId: effect.variantId,
      price: effect.price,
      bookingEvidence: effect.bookingEvidence,
      // Bound explicitly so an older row (which lacks the fact) can never
      // recompute a matching basis again.
      priorBookingId: effect.priorBookingId ?? null,
      absence: "clear",
    };
    return createHash("sha256").update(canonicalJson(basis), "utf8").digest("hex");
  }

  /** Strict single local day: a real `YYYY-MM-DD`, today or later. */
  #strictDate(value: string): string {
    if (typeof value !== "string" || !DATE_PATTERN.test(value)) {
      throw new MealBookingServiceError("malformed", "Gib ein Datum im Format JJJJ-MM-TT an.");
    }
    const day = strictDay(value);
    if (day === null) {
      throw new MealBookingServiceError("malformed", "Das angegebene Datum ist ungültig.");
    }
    if (day < localToday(this.#now())) {
      throw new MealBookingServiceError(
        "invalid-date",
        "Eine Buchung ist nur für heute oder einen späteren Tag möglich.",
      );
    }
    return day;
  }

  #blocked(message: string): MealBookingServiceError {
    return new MealBookingServiceError("blocked", message);
  }

  #wrapApproval(error: unknown): MealBookingServiceError {
    if (error instanceof ApprovalError) {
      return this.#blocked(error.message);
    }
    throw error;
  }
}

type DayScan =
  | { kind: "unclear" }
  | { kind: "no-offer" }
  | { kind: "closed" }
  | {
      kind: "scanned";
      active: { mealType: MealType; variant: MealVariant }[];
      offers: OfferEntry[];
      unknownEligibility: boolean;
    };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function mealBookingEffect(proposal: ApprovalProposal): MealBookingEffect {
  const effect = proposal.effect as Partial<MealBookingEffect>;
  if (
    effect.kind !== MEAL_BOOKING_OPERATION ||
    !Number.isInteger(effect.childId) ||
    !Number.isInteger(effect.parentAccountId) ||
    !Number.isInteger(effect.variantId) ||
    typeof effect.date !== "string" ||
    strictDay(effect.date) === null ||
    effect.date !== proposal.fromDay ||
    proposal.fromDay !== proposal.toDay ||
    typeof effect.price !== "string" ||
    effect.price.length === 0 ||
    (effect.bookingEvidence !== "first" && effect.bookingEvidence !== "cancelled-prior") ||
    // A present prior booking id must be a real id; only the absence is
    // tolerated here, for older confirmed records that stay replayable — the
    // writable path refuses those rows explicitly before anything is claimed.
    (effect.priorBookingId !== undefined &&
      effect.priorBookingId !== null &&
      !Number.isInteger(effect.priorBookingId))
  ) {
    throw new MealBookingServiceError("effect-changed", "Die gespeicherten Angaben zur Essensbuchung sind ungültig.");
  }
  return effect as MealBookingEffect;
}

function cancellationBasis(effect: MealCancellationEffect): string {
  return createHash("sha256").update(canonicalJson(effect), "utf8").digest("hex");
}

function cancellationPreflightFailure(error: unknown): null {
  if (error instanceof UnexpectedResponseError) return null;
  throw error;
}

function cancellationEffect(proposal: ApprovalProposal): MealCancellationEffect {
  const effect = proposal.effect as Partial<MealCancellationEffect>;
  if (effect.kind !== MEAL_CANCELLATION_OPERATION || effect.date !== proposal.fromDay ||
      effect.date !== proposal.toDay ||
      [effect.childId, effect.externalId, effect.parentAccountId, effect.mealAccountId,
        effect.variantId, effect.mealTypeId, effect.bookingId].some((id) => !Number.isSafeInteger(id) || Number(id) <= 0)) {
    throw new MealBookingServiceError("effect-changed", "Der Abbestellauftrag enthält keine verifizierte Buchung.");
  }
  return effect as MealCancellationEffect;
}

function summaryText(selected: MealBookingChild, effect: MealBookingEffect): string {
  const child = selected.label ?? "das Kind";
  const facility = selected.facilityName === null ? "" : ` (${selected.facilityName})`;
  const meal = effect.variantName ?? effect.mealTypeName ?? "Essen";
  const date = germanFullDate(effect.date) ?? effect.date;
  const price = priceDisplay(effect.price);
  return `${meal} für ${child}${facility} am ${date}${price === null ? "" : `, ${price}`}`;
}

/** The current local day in Europe/Berlin as `YYYY-MM-DD`. */
function localToday(nowMs: number): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: MEAL_BOOKING_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(nowMs));
  const year = parts.find((part) => part.type === "year")?.value;
  const month = parts.find((part) => part.type === "month")?.value;
  const day = parts.find((part) => part.type === "day")?.value;
  if (!year || !month || !day) {
    throw new MealBookingServiceError("malformed", "Das aktuelle Datum für Deutschland konnte nicht ermittelt werden.");
  }
  return `${year}-${month}-${day}`;
}

/** A strict `YYYY-MM-DD` real calendar date, or null. Year 0000 is rejected. */
function strictDay(value: string): string | null {
  if (typeof value !== "string" || !DATE_PATTERN.test(value) || value.startsWith("0000")) return null;
  const ms = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10) === value ? value : null;
}

function positiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

/** Accepts at least 32 bytes as a Buffer/Uint8Array, a hex string or a Base64 string. */
function parseInstallationKey(value: Buffer | Uint8Array | string): Buffer {
  if (value instanceof Uint8Array) {
    if (value.byteLength < MIN_KEY_BYTES) {
      throw new KitaPlusConfigError("The installation key must provide at least 32 bytes.");
    }
    return Buffer.from(value);
  }
  if (typeof value === "string") {
    const hex = value.trim();
    if (/^[0-9a-fA-F]+$/.test(hex) && hex.length >= MIN_KEY_BYTES * 2) {
      return Buffer.from(hex, "hex");
    }
    const decoded = Buffer.from(hex, "base64");
    if (decoded.byteLength >= MIN_KEY_BYTES) return decoded;
    throw new KitaPlusConfigError("The installation key must provide at least 32 bytes.");
  }
  throw new KitaPlusConfigError("The installation key must be a Buffer, Uint8Array or string.");
}

/** Stable key order so basis hashes are canonical. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (typeof value === "object" && value !== null) {
    const result: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(value).sort()) {
      result[key] = canonicalize((value as Record<string, unknown>)[key]);
    }
    return result;
  }
  return value;
}
