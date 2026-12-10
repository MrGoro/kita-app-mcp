/**
 * Absence service: the one-child, whole-day absence workflow bound to the
 * F2 approval ledger. It is an isolated service on purpose — no MCP tool is
 * registered here; a later adapter only maps this interface onto tools.
 *
 * Read steps use only the reviewed client calls `getAccountId`,
 * `getFacilitiesAndChildren`, `listAbsenceReports` and `getMealOrderData`.
 * The single write goes through the client's same-bearer one-shot sender
 * (`sendAbsenceReport`), which is never retried, replayed or refreshed after
 * dispatch. The service never cancels a meal order, never submits a PIN and
 * never infers a reason: a required PIN or a meal cancellation ends in a
 * typed parent-app handoff, and an unproven effect stays uncertain and
 * blocking. Results and errors never carry raw ids, payloads, tokens or the
 * free reason texts.
 */

import { createHash, createHmac, hkdfSync } from "node:crypto";
import { InvalidInputError, KitaPlusConfigError, ReauthRequiredError } from "kitaplus-client";
import type {
  AbsenceReason,
  AbsenceReport,
  ChildSummary,
  FacilitiesAndChildren,
  KitaPlusClient,
  MealDay,
} from "kitaplus-client";
import { ApprovalError, germanFullDate, type ApprovalLedger, type ApprovalProposal } from "./approvals.js";

/** At most 28 inclusive calendar days per one absence report. */
export const MAX_ABSENCE_WINDOW_DAYS = 28;
/** All local days are resolved in this timezone; the workflow is date-only. */
export const ABSENCE_TIMEZONE = "Europe/Berlin";
/** `grundText` is required for reason `other` and bounded here. */
export const MAX_REASON_TEXT_CHARS = 200;
/** The optional free comment is bounded as well. */
export const MAX_COMMENT_CHARS = 200;

/** Failures of the absence operations. Messages never name raw ids or upstream text. */
export class AbsenceServiceError extends Error {
  readonly reason:
    | "malformed"
    | "invalid-window"
    | "invalid-reason"
    | "not-visible"
    | "ambiguous-profile"
    | "coverage-unclear"
    | "overlap-parent-app"
    | "meal-impact-unclear"
    | "meal-cancellation-needed"
    | "profile-changed"
    | "identity-not-proven"
    | "effect-changed"
    | "blocked";

  constructor(reason: AbsenceServiceError["reason"], message: string) {
    super(message);
    this.name = "AbsenceServiceError";
    this.reason = reason;
  }
}

export interface AbsenceServiceOptions {
  /** Installation key (at least 32 bytes) that binds the opaque child references. */
  installationKey: Buffer | Uint8Array | string;
  /** Injectable clock; defaults to `Date.now`. Only used for the local-today bound. */
  now?: () => number;
}

export interface PrepareAbsenceRequest {
  /** First local calendar day, `YYYY-MM-DD`, inclusive; today or later in Europe/Berlin. */
  from: string;
  /** Last local calendar day, `YYYY-MM-DD`, inclusive; at most 27 days after `from`. */
  to: string;
  /** Semantic category; a reason is never inferred from free text. */
  reason: AbsenceReason;
  /** Required for `other` (max 200 chars); sent only with `other`. */
  reasonText?: string;
  /** Optional free comment (max 200 chars); sent only when non-empty. */
  comment?: string;
  /** Opaque child reference; required when several children are visible. */
  childRef?: string;
}

export interface AbsenceChildChoice {
  child_ref: string;
  label: string | null;
  facilityName: string | null;
}

export interface AbsencePreview {
  childLabel: string | null;
  facilityName: string | null;
  fromDay: string;
  toDay: string;
  reason: AbsenceReason;
  /**
   * Proven meal effect for the window: the child has no meal module, or every
   * window day is proven free of active bookings. Active bookings and unknown
   * coverage are refused before a proposal exists.
   */
  mealImpact: "no_meal_module" | "no_active_bookings";
}

export type PrepareAbsenceResult =
  /** Several children are visible and no reference was given; the adapter must ask. */
  | { kind: "child-choice-required"; children: AbsenceChildChoice[] }
  /** An existing reported absence already covers the exact window; nothing to do. */
  | { kind: "already-reported"; existing: { status: "sent" | "seen"; fromDay: string; toDay: string } }
  /** A new, human-approved proposal for exactly one send; `actionRef` is the ledger ref. */
  | {
      kind: "prepared";
      actionRef: string;
      preview: AbsencePreview;
      expiresAt: number;
    };

export interface SubmitAbsenceRequest {
  /** The `actionRef` of a prepared proposal. */
  actionRef: string;
  /** The authenticated parent account id of the submitting path. */
  accountId: number;
}

export type SubmitAbsenceResult =
  /** Sent and proven by readback with the exact child, range, reason and state. */
  | { kind: "submitted"; confirmation: "sent" | "seen"; summary: string }
  /** The fresh recheck before sending proved the effect already exists; nothing was sent. */
  | { kind: "already-reported"; summary: string }
  /**
   * The send was refused before any POST (KitaPlus rejected it, or a newer
   * confirmed overlap made the stale proposal unwritable); nothing is pending.
   */
  | { kind: "rejected"; summary: string }
  /**
   * The facility requires a PIN or a meal-order cancellation. Documented as
   * definitely unwritten; the parent app must finish the case. A second POST
   * is never attempted.
   */
  | { kind: "parent-app-required"; requirement: "pin" | "meal-cancellation"; summary: string }
  /**
   * Timeout, contradictory or incomplete response/readback. The proposal stays
   * persisted and blocking; never make a same or overlapping second attempt
   * while this could have applied.
   */
  | { kind: "uncertain"; summary: string }
  /** Another claim already holds this proposal; this call sent nothing. */
  | { kind: "blocked"; reason: "already-claimed"; summary: string };

interface VerifiedChild {
  child: ChildSummary;
  externalId: number;
  parentAccountId: number;
  ref: string;
  label: string | null;
  facilityName: string | null;
}

/** The immutable, normalized effect of one absence send. */
interface AbsenceEffect {
  kind: "absence";
  childId: number;
  facilityId: number | null;
  facilityName?: string | null;
  parentAccountId: number;
  reason: AbsenceReason;
  startDate: string;
  endDate: string;
  /** The verified meal state of the window, frozen with the effect. */
  mealImpact: "no_meal_module" | "no_active_bookings";
  comment?: string;
  reasonText?: string;
}

const DAY_MS = 86_400_000;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const REFERENCE_PATTERN = /^[0-9a-f]{64}$/;
const KEY_BYTES = 32;
const MIN_KEY_BYTES = 32;
const HKDF_SALT = "kitaplus-absence-service/v1";
const OPERATION = "absence";

const REASON_LABELS: Readonly<Record<AbsenceReason, string>> = {
  illness: "Krankheit",
  vacation: "Urlaub",
  other: "Sonstiges",
};

export class AbsenceService {
  readonly #client: KitaPlusClient;
  readonly #ledger: ApprovalLedger;
  readonly #now: () => number;
  readonly #referenceKey: Buffer;

  constructor(client: KitaPlusClient, ledger: ApprovalLedger, options: AbsenceServiceOptions) {
    this.#client = client;
    this.#ledger = ledger;
    this.#now = options.now ?? (() => Date.now());
    this.#referenceKey = deriveChildReferenceKey(options.installationKey);
  }

  /**
   * Validates the window and reason, proves the authorized child scope, reads
   * the current absence coverage and the meal impact, and stores a short-lived
   * approval proposal for exactly one send when the case is executable.
   *
   * Refused before any proposal: an existing exact coverage (returned as
   * `already-reported`), any partial overlap with an existing report, unclear
   * coverage, an unclear meal impact or an active meal booking that could need
   * a cancellation — unless the child provably has no meal module. There is
   * no implicit meal cancellation anywhere in this service.
   */
  async prepareAbsence(request: PrepareAbsenceRequest): Promise<PrepareAbsenceResult> {
    const { from, to } = this.#strictWindow(request);
    const { comment, reasonText } = this.#optionalTexts(request);

    const { accountId, profile } = await this.#authorizedProfile();
    const children = this.#verifiedChildren(accountId, profile);
    if (children.length === 0) {
      throw new AbsenceServiceError(
        "not-visible",
        "Für dieses Elternprofil kann derzeit kein Kind abgemeldet werden.",
      );
    }

    const selected = request.childRef === undefined
      ? children.length === 1
        ? children[0]
        : null
      : this.#selectChild(children, request.childRef);
    if (!selected) {
      return {
        kind: "child-choice-required",
        children: children.map((entry) => ({
          child_ref: entry.ref,
          label: entry.label,
          facilityName: entry.facilityName,
        })),
      };
    }

    const coverage = this.#coverage(await this.#client.listAbsenceReports(), selected, from, to);
    if (coverage.kind === "unclear") {
      throw new AbsenceServiceError(
        "coverage-unclear",
        "Der Zeitraum oder Status einer bestehenden Abwesenheitsmeldung ist unklar.",
      );
    }
    if (coverage.kind === "covered") {
      return {
        kind: "already-reported",
        existing: {
          status: coverage.report.status === 4 ? "seen" : "sent",
          fromDay: coverage.report.startDate as string,
          toDay: coverage.report.endDate as string,
        },
      };
    }
    if (coverage.kind === "partial") {
      throw new AbsenceServiceError(
        "overlap-parent-app",
        "Der Zeitraum überschneidet sich teilweise mit einer bestehenden Abwesenheitsmeldung. Bitte kläre die Tage in der KitaPlus-Eltern-App.",
      );
    }

    const meal = await this.#mealImpact(accountId, selected, from, to);
    if (meal.state === "active") {
      throw new AbsenceServiceError(
        "meal-cancellation-needed",
        "Für den Zeitraum ist Essen gebucht. Bitte bestelle es zuerst in der KitaPlus-Eltern-App ab.",
      );
    }
    if (meal.state === "unknown") {
      throw new AbsenceServiceError(
        "meal-impact-unclear",
        "Die Essensbuchungen für den Zeitraum lassen sich nicht prüfen. Die Abwesenheit kann derzeit nicht vorbereitet werden.",
      );
    }
    const basis = this.#basisHash(accountId, selected, coverage, meal, from, to);
    const mealImpact = meal.state === "no_meal_module" ? "no_meal_module" : "no_active_bookings";
    const effect: AbsenceEffect = {
      kind: OPERATION,
      childId: selected.child.id,
      facilityId: selected.child.facilityId,
      facilityName: selected.facilityName,
      parentAccountId: selected.parentAccountId,
      reason: request.reason,
      startDate: from,
      endDate: to,
      mealImpact,
      ...(comment === null ? {} : { comment }),
      ...(reasonText === null ? {} : { reasonText }),
    };

    const proposal = this.#ledger.prepare({
      accountId,
      childRef: selected.ref,
      childName: selected.label ?? "Kind",
      operation: OPERATION,
      fromDay: from,
      toDay: to,
      effect: { ...effect },
      effectBasisHash: basis,
      cost: null,
      sideEffects: [],
    });

    return {
      kind: "prepared",
      actionRef: proposal.ref,
      expiresAt: proposal.expiresAt,
      preview: {
        childLabel: selected.label,
        facilityName: selected.facilityName,
        fromDay: from,
        toDay: to,
        reason: request.reason,
        mealImpact,
      },
    };
  }

  /**
   * Sends exactly one prepared, human-approved absence after the ledger's
   * atomic one-shot claim. The same authenticated account as the proposal is
   * required; an unknown, foreign-operation or foreign-account reference all
   * answer with one identical refusal that reveals neither existence, state
   * nor operation kind. After the claim a newer confirmed overlapping
   * operation for the same account and child rejects this stale proposal, the
   * authoritative child scope, absence coverage and meal impact are read
   * again, and only then does the client's one-shot sender prove the
   * authenticated account with the same bearer before the single POST. Every
   * refusal before the POST is a definite refusal, never an uncertain
   * outcome. The outcome is only confirmed by a readback that proves the
   * exact child, range, reason and a sent/seen state. Timeout, contradictory
   * or incomplete answers stay uncertain and blocking; no second attempt is
   * ever made while an uncertain operation could have applied.
   */
  async submitAbsence(request: SubmitAbsenceRequest): Promise<SubmitAbsenceResult> {
    if (!Number.isInteger(request.accountId) || request.accountId <= 0) {
      throw new AbsenceServiceError("malformed", "Die Kontokennung ist ungültig.");
    }

    // The authenticated account and the claimed account must be the same one;
    // this gate runs before anything about the proposal is used or disclosed.
    const account = await this.#client.getAccountId();
    if (account.id !== request.accountId) {
      throw new AbsenceServiceError(
        "identity-not-proven",
        "Das angemeldete KitaPlus-Konto passt nicht zum Auftrag. Es wurde nichts gesendet.",
      );
    }

    // One identical refusal for an unknown reference, a reference of another
    // operation and a reference of another account: the answer never separates
    // existence, state or operation kind of a row.
    const proposal = this.#ledger.get(request.actionRef);
    if (!proposal || proposal.operation !== OPERATION || proposal.accountId !== String(request.accountId)) {
      throw this.#blocked(
        "Zu dieser Auftragsreferenz ist kein freigegebener Abwesenheitsauftrag dieses Kontos gespeichert.",
      );
    }

    // Fresh recheck of absence coverage, meal impact and child scope after the
    // identity gate, then the ledger's atomic one-shot claim with the fresh
    // basis so a changed situation rejects the proposal as stale. A pre-claim
    // abort never finalizes the row: it stays `approved`, but its stored basis
    // no longer matches the fresh situation, so it can never be claimed again.
    const children = this.#verifiedChildren(account.id, await this.#client.getFacilitiesAndChildren());
    const selected = children.find((entry) => entry.ref === proposal.childRef);
    if (!selected) {
      throw new AbsenceServiceError(
        "profile-changed",
        "Das ausgewählte Kind ist in diesem Elternprofil nicht mehr sichtbar oder kann nicht abgemeldet werden.",
      );
    }
    const coverage = this.#coverage(
      await this.#client.listAbsenceReports(),
      selected,
      proposal.fromDay,
      proposal.toDay,
    );
    if (coverage.kind === "unclear" || coverage.kind === "partial") {
      throw new AbsenceServiceError(
        "coverage-unclear",
        "Die Angaben zur Abwesenheit haben sich geändert. Bitte bereite die Meldung neu vor.",
      );
    }
    if (coverage.kind === "covered") {
      const { reason } = proposalEffect(proposal);
      return {
        kind: "already-reported",
        summary: `Bereits gemeldet. ${summaryText(selected, proposal.fromDay, proposal.toDay, reason)}. Es wurde nichts gesendet.`,
      };
    }
    const meal = await this.#mealImpact(account.id, selected, proposal.fromDay, proposal.toDay);
    if (meal.state === "active") {
      throw new AbsenceServiceError(
        "meal-cancellation-needed",
        "Für diesen Zeitraum ist inzwischen Essen gebucht. Bitte bestelle es zuerst in der KitaPlus-Eltern-App ab.",
      );
    }
    if (meal.state === "unknown") {
      throw new AbsenceServiceError(
        "meal-impact-unclear",
        "Die Essensbuchungen für den Zeitraum lassen sich nicht mehr prüfen. Bitte bereite die Meldung neu vor.",
      );
    }
    const basis = this.#basisHash(account.id, selected, coverage, meal, proposal.fromDay, proposal.toDay);

    // The stored, immutable effect must still describe exactly this send.
    const effect = proposalEffect(proposal);
    if (
      effect.startDate !== proposal.fromDay ||
      effect.endDate !== proposal.toDay ||
      effect.childId !== selected.child.id ||
      effect.parentAccountId !== selected.parentAccountId ||
      (effect.facilityName !== undefined && effect.facilityName !== selected.facilityName) ||
      proposal.childName !== (selected.label ?? "Kind")
    ) {
      throw new AbsenceServiceError(
        "effect-changed",
        "Die Angaben in der Vorschau stimmen nicht mehr. Bitte bereite die Meldung neu vor.",
      );
    }

    let claimed;
    try {
      claimed = this.#ledger.claim(proposal.ref, {
        accountId: request.accountId,
        effectBasisHash: basis,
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

    // A newer confirmed overlapping operation for the same account and child
    // makes this stale proposal definitely unwritable even while a stale read
    // still hides the confirmed report; older confirmed rows never block.
    if (this.#ledger.hasNewerConfirmedOverlap(claimed.proposal)) {
      this.#ledger.finalize(claimed.proposal.ref, "rejected");
      return {
        kind: "rejected",
        summary:
          "Für dieses Kind liegt bereits eine neuere bestätigte Meldung vor, die sich mit dem Zeitraum überschneidet. Dieser Auftrag wurde nicht gesendet.",
      };
    }

    // The claim is held and the single POST has not begun. The authoritative
    // child scope, absence coverage and meal impact are read again: a conflict
    // found here is definitely unwritten, so the proposal is finalized as
    // rejected and the call ends with a definite refusal. `uncertain` stays
    // reserved for outcomes that cannot safely be known after the POST began.
    let rechecked;
    try {
      rechecked = await this.#recheckAfterClaim(account.id, claimed.proposal);
    } catch (error) {
      this.#ledger.finalize(claimed.proposal.ref, "rejected");
      throw error;
    }
    if (rechecked.kind === "covered") {
      this.#ledger.finalize(claimed.proposal.ref, "rejected");
      return {
        kind: "already-reported",
        summary: `Bereits gemeldet. ${summaryText(rechecked.selected, effect.startDate, effect.endDate, effect.reason)}. Es wurde nichts gesendet.`,
      };
    }

    return this.#dispatchOnce(claimed.proposal, effect, selected, account.id);
  }

  /**
   * The authoritative recheck after the claim and before the single POST. It
   * re-runs the child scope, the absence coverage and the meal impact and
   * revalidates the stored effect against the freshly verified child. Every
   * refusal here happens before any write and is a definite refusal, never an
   * uncertain outcome.
   */
  async #recheckAfterClaim(
    accountId: number,
    proposal: ApprovalProposal,
  ): Promise<{ kind: "clear" } | { kind: "covered"; selected: VerifiedChild }> {
    const children = this.#verifiedChildren(accountId, await this.#client.getFacilitiesAndChildren());
    const selected = children.find((entry) => entry.ref === proposal.childRef);
    if (!selected) {
      throw new AbsenceServiceError(
        "profile-changed",
        "Das ausgewählte Kind ist in diesem Elternprofil nicht mehr sichtbar oder kann nicht abgemeldet werden.",
      );
    }
    const coverage = this.#coverage(
      await this.#client.listAbsenceReports(),
      selected,
      proposal.fromDay,
      proposal.toDay,
    );
    if (coverage.kind === "partial") {
      throw new AbsenceServiceError(
        "overlap-parent-app",
        "Der Zeitraum überschneidet sich mit einer bestehenden Abwesenheitsmeldung. Bitte kläre die Tage in der KitaPlus-Eltern-App.",
      );
    }
    if (coverage.kind === "unclear") {
      throw new AbsenceServiceError(
        "coverage-unclear",
        "Die Angaben zur Abwesenheit haben sich geändert. Bitte bereite die Meldung neu vor.",
      );
    }
    if (coverage.kind === "covered") {
      return { kind: "covered", selected };
    }
    const meal = await this.#mealImpact(accountId, selected, proposal.fromDay, proposal.toDay);
    if (meal.state === "active") {
      throw new AbsenceServiceError(
        "meal-cancellation-needed",
        "Für diesen Zeitraum ist inzwischen Essen gebucht. Bitte bestelle es zuerst in der KitaPlus-Eltern-App ab.",
      );
    }
    if (meal.state === "unknown") {
      throw new AbsenceServiceError(
        "meal-impact-unclear",
        "Die Essensbuchungen für den Zeitraum lassen sich nicht mehr prüfen. Bitte bereite die Meldung neu vor.",
      );
    }
    const effect = proposalEffect(proposal);
    if (
      effect.childId !== selected.child.id ||
      effect.parentAccountId !== selected.parentAccountId
    ) {
      throw new AbsenceServiceError(
        "effect-changed",
        "Die Angaben in der Vorschau stimmen nicht mehr. Bitte bereite die Meldung neu vor.",
      );
    }
    return { kind: "clear" };
  }

  /**
   * The single dispatch and its confirmation. The identity proof carries the
   * authenticated user account id from the `get_own` namespace — never the
   * child's linked `elternkonto` id, which only associates the child and
   * orders. Every failure after the POST has begun stays uncertain and
   * blocking, because a second attempt could duplicate the write; only a
   * readback that proves the exact effect confirms it.
   */
  async #dispatchOnce(
    proposal: ApprovalProposal,
    effect: AbsenceEffect,
    selected: VerifiedChild,
    authenticatedAccountId: number,
  ): Promise<SubmitAbsenceResult> {
    const summary = summaryText(selected, effect.startDate, effect.endDate, effect.reason);
    let outcome;
    try {
      outcome = (await this.#client.sendAbsenceReport({
        childId: effect.childId,
        expectedAccountId: authenticatedAccountId,
        reason: effect.reason,
        startDate: effect.startDate,
        endDate: effect.endDate,
        ...(effect.comment === undefined ? {} : { comment: effect.comment }),
        ...(effect.reasonText === undefined ? {} : { reasonText: effect.reasonText }),
      })).outcome;
    } catch (error) {
      if (error instanceof InvalidInputError || error instanceof ReauthRequiredError) {
        // Thrown by the identity proof before the form was dispatched.
        this.#ledger.finalize(proposal.ref, "rejected");
        throw new AbsenceServiceError(
          "identity-not-proven",
          "Das KitaPlus-Konto konnte beim Senden nicht verifiziert werden. Es wurde nichts gesendet.",
        );
      }
      // Transport failure, timeout, 429, 5xx, maintenance or any unrecognized
      // response after dispatch: the write state is unknown and stays blocking.
      this.#ledger.finalize(proposal.ref, "uncertain");
      return {
        kind: "uncertain",
        summary: `Der Ausgang ist unklar. Prüfe vor einer neuen Meldung den Stand in der KitaPlus-Eltern-App. ${summary}.`,
      };
    }

    if (outcome === "rejected") {
      this.#ledger.finalize(proposal.ref, "rejected");
      return { kind: "rejected", summary: `KitaPlus hat die Meldung abgelehnt. ${summary}.` };
    }
    if (outcome === "pin-needed") {
      // Documented handoff: definitely unwritten, so the proposal ends and the
      // parent app takes over. A second POST is never attempted.
      this.#ledger.finalize(proposal.ref, "rejected");
      return {
        kind: "parent-app-required",
        requirement: "pin",
        summary: `Bitte bestätige die Meldung mit deiner PIN in der KitaPlus-Eltern-App. Es wurde nichts gesendet. ${summary}.`,
      };
    }
    if (outcome === "bestellung-cancellation-needed") {
      this.#ledger.finalize(proposal.ref, "rejected");
      return {
        kind: "parent-app-required",
        requirement: "meal-cancellation",
        summary: `Bitte bestelle zuerst das Essen in der KitaPlus-Eltern-App ab. Die Meldung wurde nicht gesendet. ${summary}.`,
      };
    }

    // Accepted: confirm only through a readback that proves the exact child,
    // range, reason and a sent/seen state. The pre-send recheck proved that no
    // such report existed, so a match is a new effect, not preflight.
    let confirmation: "sent" | "seen" | null;
    try {
      confirmation = this.#confirmFromReadback(await this.#client.listAbsenceReports(), effect);
    } catch {
      confirmation = null;
    }
    if (confirmation === null) {
      this.#ledger.finalize(proposal.ref, "uncertain");
      return {
        kind: "uncertain",
        summary: `KitaPlus hat den Auftrag angenommen. Der Meldestatus ist noch unklar. Bitte prüfe ihn in der KitaPlus-Eltern-App. ${summary}.`,
      };
    }
    this.#ledger.finalize(proposal.ref, "confirmed");
    return {
      kind: "submitted",
      confirmation,
      summary: `Abwesenheit gemeldet. ${summary}.` +
        (confirmation === "seen" ? " KitaPlus zeigt die Meldung als gesehen an." : ""),
    };
  }

  // -----------------------------------------------------------------------
  // Input validation
  // -----------------------------------------------------------------------

  /** Strict local date-only window: today or later, at most 28 inclusive days. */
  #strictWindow(request: PrepareAbsenceRequest): { from: string; to: string } {
    const from = strictDay(request.from);
    const to = strictDay(request.to);
    if (from === null || to === null || from > to) {
      throw new AbsenceServiceError(
        "invalid-window",
        "Gib gültige Kalendertage im Format JJJJ-MM-TT an. Der erste Tag darf nicht nach dem letzten liegen.",
      );
    }
    const today = localToday(this.#now());
    if (from < today) {
      throw new AbsenceServiceError(
        "invalid-window",
        "Der erste Abwesenheitstag muss heute oder später liegen (Ortszeit Deutschland).",
      );
    }
    const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS + 1;
    if (days > MAX_ABSENCE_WINDOW_DAYS) {
      throw new AbsenceServiceError(
        "invalid-window",
        `Der Zeitraum darf höchstens ${MAX_ABSENCE_WINDOW_DAYS} Kalendertage umfassen.`,
      );
    }
    return { from, to };
  }

  /** Semantic reason names only; free text is never turned into a reason. */
  #optionalTexts(request: PrepareAbsenceRequest): { comment: string | null; reasonText: string | null } {
    if (request.reason !== "illness" && request.reason !== "vacation" && request.reason !== "other") {
      throw new AbsenceServiceError(
        "invalid-reason",
        "Wähle Krankheit, Urlaub oder Sonstiges als Grund.",
      );
    }
    const reasonText = normalizeOptionalText(
      request.reasonText,
      "reasonText",
      MAX_REASON_TEXT_CHARS,
    );
    if (request.reason === "other") {
      if (reasonText === null) {
        throw new AbsenceServiceError(
          "invalid-reason",
          "Gib bei Sonstiges eine kurze Begründung an.",
        );
      }
    } else if (request.reasonText !== undefined) {
      throw new AbsenceServiceError(
        "invalid-reason",
        "Eine zusätzliche Begründung ist nur bei Sonstiges möglich.",
      );
    }
    const comment = normalizeOptionalText(request.comment, "comment", MAX_COMMENT_CHARS);
    return { comment, reasonText };
  }

  // -----------------------------------------------------------------------
  // Authorized child scope (narrow client reads only)
  // -----------------------------------------------------------------------

  async #authorizedProfile(): Promise<{ accountId: number; profile: FacilitiesAndChildren }> {
    const before = await this.#client.getAccountId();
    const profile = await this.#client.getFacilitiesAndChildren();
    const account = await this.#client.getAccountId();
    if (before.id !== account.id) {
      throw new AbsenceServiceError(
        "profile-changed",
        "Das Elternprofil hat sich beim Laden der Abwesenheitsdaten geändert.",
      );
    }
    return { accountId: account.id, profile };
  }

  /**
   * Children of the parsed `kinder[]` list with verified non-guest evidence, a
   * matching parent account link and an external id for the meal read. A child
   * with an explicitly inactive meal module stays reportable; its meal impact
   * is then proven as "no meal module". Duplicated identity tuples are source
   * ambiguity and reject the call instead of guessing.
   */
  #verifiedChildren(accountId: number, profile: FacilitiesAndChildren): VerifiedChild[] {
    const verified: VerifiedChild[] = [];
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
      const ref = this.#childRef(accountId, child, externalId, parentAccountId);
      if (refs.has(ref)) {
        throw new AbsenceServiceError(
          "ambiguous-profile",
          "KitaPlus meldet dasselbe Kind mehrfach. Die Zuordnung ist unklar.",
        );
      }
      refs.add(ref);
      verified.push({
        child,
        externalId,
        parentAccountId,
        ref,
        label: child.firstName,
        facilityName: this.#facilityName(profile, child.facilityId),
      });
    }
    return verified;
  }

  #selectChild(children: VerifiedChild[], supplied: string): VerifiedChild {
    if (typeof supplied !== "string" || !REFERENCE_PATTERN.test(supplied)) {
      throw new AbsenceServiceError("malformed", "Die Referenz für das Kind ist ungültig.");
    }
    const match = children.find((entry) => entry.ref === supplied);
    if (!match) {
      throw new AbsenceServiceError(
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
    return childLedgerReference(this.#referenceKey, {
      accountId,
      childId: child.id,
      externalId,
      parentAccountId,
      facilityId: child.facilityId,
    });
  }

  #ref(domain: string): string {
    return createHmac("sha256", this.#referenceKey).update(domain, "utf8").digest("hex");
  }

  // -----------------------------------------------------------------------
  // Current absence coverage
  // -----------------------------------------------------------------------

  #coverage(
    result: { reports: AbsenceReport[] },
    selected: VerifiedChild,
    from: string,
    to: string,
  ):
    | { kind: "none" }
    | { kind: "covered"; report: AbsenceReport }
    | { kind: "partial" }
    | { kind: "unclear" } {
    let covered: AbsenceReport | null = null;
    let partial = false;
    for (const report of result.reports) {
      if (report.childId !== selected.child.id) continue;
      // A report for this child without parsed dates or status could overlap
      // anything and is never proof of no coverage.
      if (report.startDate === null || report.endDate === null || report.status === null) {
        return { kind: "unclear" };
      }
      if (report.startDate > to || report.endDate < from) continue;
      if (report.startDate <= from && report.endDate >= to) {
        covered = covered ?? report;
      } else {
        partial = true;
      }
    }
    if (covered) return { kind: "covered", report: covered };
    if (partial) return { kind: "partial" };
    return { kind: "none" };
  }

  // -----------------------------------------------------------------------
  // Meal impact: proven clear, active, unknown, or no meal module at all
  // -----------------------------------------------------------------------

  async #mealImpact(
    accountId: number,
    selected: VerifiedChild,
    from: string,
    to: string,
  ): Promise<{ state: "no_meal_module" } | { state: "clear" } | { state: "active" } | { state: "unknown" }> {
    // An explicitly inactive meal module proves there is no linked meal
    // module; only then is no booking read needed.
    if (selected.child.vppActive === false) return { state: "no_meal_module" };

    const order = await this.#client.getMealOrderData({
      childId: selected.child.id,
      childExternalId: selected.externalId,
      parentAccountId: selected.parentAccountId,
      from,
      to,
    });

    // A local shared session can change the profile mid-read: the exact child
    // tuple must still be verified before the effect is released.
    const { profile } = await this.#authorizedProfile();
    if (!this.#verifiedChildren(accountId, profile).some((entry) => entry.ref === selected.ref)) {
      throw new AbsenceServiceError(
        "profile-changed",
        "Das ausgewählte Kind ist in diesem Elternprofil nicht mehr sichtbar oder kann nicht abgemeldet werden.",
      );
    }

    const rowsByDate = new Map<string, MealDay[]>();
    let undated = 0;
    for (const day of order.days) {
      if (day.date === null) {
        undated += 1;
        continue;
      }
      const rows = rowsByDate.get(day.date);
      if (rows) rows.push(day);
      else rowsByDate.set(day.date, [day]);
    }
    if (undated > 0) return { state: "unknown" };

    for (let ms = Date.parse(`${from}T00:00:00Z`); ms <= Date.parse(`${to}T00:00:00Z`); ms += DAY_MS) {
      const date = new Date(ms).toISOString().slice(0, 10);
      const rows = rowsByDate.get(date) ?? [];
      // A missing, duplicated or undated day is never proof of no booking.
      if (rows.length !== 1) return { state: "unknown" };
      const day = rows[0];
      if (!day || day.mealTypes === null) return { state: "unknown" };
      for (const type of day.mealTypes) {
        if (type.variants === null) return { state: "unknown" };
        for (const variant of type.variants) {
          if (variant.bookingState === "booked") {
            if (variant.booking?.isCancelled === false) return { state: "active" };
            if (variant.booking?.isCancelled !== true) return { state: "unknown" };
          } else if (variant.bookingState === "unknown") {
            return { state: "unknown" };
          }
        }
      }
    }
    return { state: "clear" };
  }

  // -----------------------------------------------------------------------
  // Readback confirmation and basis hashing
  // -----------------------------------------------------------------------

  /**
   * Proves the accepted send from a fresh absence list: exactly one report of
   * the authorized child and facility, the exact range and reason, and a
   * sent/seen state. Anything missing, incomplete or contradictory is null and
   * keeps the outcome uncertain.
   */
  #confirmFromReadback(result: { reports: AbsenceReport[] }, effect: AbsenceEffect): "sent" | "seen" | null {
    let confirmation: "sent" | "seen" | null = null;
    let matches = 0;
    for (const report of result.reports) {
      if (report.childId !== effect.childId) continue;
      if (effect.facilityId !== null && report.facilityId !== null && report.facilityId !== effect.facilityId) {
        return null;
      }
      const overlaps =
        report.startDate !== null &&
        report.endDate !== null &&
        report.startDate <= effect.endDate &&
        report.endDate >= effect.startDate;
      if (!overlaps) continue;
      const exact =
        report.startDate === effect.startDate &&
        report.endDate === effect.endDate &&
        report.reason === grundOf(effect.reason);
      if (!exact) return null;
      if (report.status !== 3 && report.status !== 4) return null; // status absent or unknown: incomplete proof
      const state = report.status === 3 ? "sent" : "seen";
      // Only exactly one exact proof may confirm; duplicates or contradictory
      // states keep the outcome uncertain instead of last-row-wins.
      if (matches > 0 && confirmation !== state) return null;
      matches += 1;
      if (matches > 1) return null;
      confirmation = state;
    }
    return confirmation;
  }

  /**
   * SHA-256 of the canonical current situation: the account, the exact child
   * tuple, the relevant absence evidence and the per-day meal classification.
   * The claim recomputes it and a mismatch rejects the proposal as stale.
   */
  #basisHash(
    accountId: number,
    selected: VerifiedChild,
    coverage: { kind: "none" | "partial" },
    meal: { state: string },
    from: string,
    to: string,
  ): string {
    const basis = {
      account: accountId,
      child: {
        id: selected.child.id,
        externalId: selected.externalId,
        parentAccountId: selected.parentAccountId,
        facilityId: selected.child.facilityId,
      },
      coverage: coverage.kind,
      meal: meal.state,
      from,
      to,
    };
    return createHash("sha256").update(canonicalJson(basis), "utf8").digest("hex");
  }

  #blocked(message: string): AbsenceServiceError {
    return new AbsenceServiceError("blocked", message);
  }

  #wrapApproval(error: unknown): AbsenceServiceError {
    if (error instanceof ApprovalError) {
      return this.#blocked(error.message);
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * The installation-bound key behind the internal ledger child references. It
 * is exported so a sibling write service (the meal booking workflow) derives
 * the exact same scoped key and therefore stores the exact same internal
 * child/overlap identity for the same verified parent/child/facility tuple.
 * Public child references of a service may use their own namespace; the
 * ledger key must not, or overlap detection across operations would break.
 */
export function deriveChildReferenceKey(installationKey: Buffer | Uint8Array | string): Buffer {
  const master = parseInstallationKey(installationKey);
  return Buffer.from(hkdfSync("sha256", master, HKDF_SALT, "absence-reference-binding", KEY_BYTES));
}

/**
 * The canonical internal ledger child key for one verified tuple. The tuple
 * keeps the three id namespaces strictly apart: `accountId` is the
 * authenticated `/benutzer/get_own` account id, `parentAccountId` the
 * facility `elternkonto` id and `externalId` the KitaPlus external child id.
 */
export function childLedgerReference(
  referenceKey: Buffer,
  scope: {
    accountId: number;
    childId: number;
    externalId: number;
    parentAccountId: number;
    facilityId: number | null;
  },
): string {
  return createHmac("sha256", referenceKey)
    .update(
      `absence-refs/v1|child|${scope.accountId}|${scope.childId}|${scope.externalId}|${scope.parentAccountId}|${scope.facilityId ?? "none"}`,
      "utf8",
    )
    .digest("hex");
}

function proposalEffect(proposal: ApprovalProposal): AbsenceEffect {
  const effect = proposal.effect as Partial<AbsenceEffect>;
  if (
    effect.kind !== OPERATION ||
    !Number.isInteger(effect.childId) ||
    !Number.isInteger(effect.parentAccountId) ||
    typeof effect.startDate !== "string" ||
    typeof effect.endDate !== "string" ||
    (effect.reason !== "illness" && effect.reason !== "vacation" && effect.reason !== "other")
  ) {
    throw new AbsenceServiceError("effect-changed", "Die gespeicherte Abwesenheitsmeldung ist ungültig.");
  }
  return effect as AbsenceEffect;
}

function grundOf(reason: AbsenceReason): 1 | 2 | 3 {
  return reason === "illness" ? 1 : reason === "vacation" ? 2 : 3;
}

function summaryText(selected: VerifiedChild, from: string, to: string, reason: AbsenceReason): string {
  const child = selected.label ?? "das Kind";
  const facility = selected.facilityName === null ? "" : ` (${selected.facilityName})`;
  const start = germanFullDate(from) ?? from;
  const end = germanFullDate(to) ?? to;
  const period = from === to ? `am ${start}` : `vom ${start} bis ${end}`;
  return `Abwesenheit für ${child}${facility} ${period} (${REASON_LABELS[reason]})`;
}

/** The current local day in Europe/Berlin as `YYYY-MM-DD`. */
function localToday(nowMs: number): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: ABSENCE_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(nowMs));
  const year = parts.find((part) => part.type === "year")?.value;
  const month = parts.find((part) => part.type === "month")?.value;
  const day = parts.find((part) => part.type === "day")?.value;
  if (!year || !month || !day) {
    throw new AbsenceServiceError("malformed", "Das aktuelle Datum für Deutschland konnte nicht ermittelt werden.");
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

function normalizeOptionalText(value: unknown, field: string, maxChars: number): string | null {
  if (value === undefined) return null;
  if (typeof value !== "string") {
    throw new AbsenceServiceError("malformed", `Das Feld „${field}“ muss Text enthalten.`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new AbsenceServiceError("malformed", `Wenn du „${field}“ angibst, muss das Feld Text enthalten.`);
  }
  if (trimmed.length > maxChars) {
    throw new AbsenceServiceError("malformed", `Das Feld „${field}“ darf höchstens ${maxChars} Zeichen enthalten.`);
  }
  return trimmed;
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
