/**
 * Meal service: the business operations behind `kita_list_meal_bookings` and
 * `kita_get_meal_balance`. The result contract lives here, not in either
 * surface; the production server projects these results without further ids.
 *
 * Both operations first prove the authorized profile through the reviewed
 * client steps `getAccountId` and `getFacilitiesAndChildren`:
 * - Only children from the parsed `kinder[]` list count as verified
 *   (non-guest evidence). An explicit `istGast: true` in `raw` excludes a
 *   child; an absent flag is fine, and PWA gastkinder never appear here.
 * - An explicit inactive meal module (`vppActive === false`) excludes a
 *   child. A generic upstream rejection is never read as inactive.
 * - A child needs a matching parent account from the same profile, and its
 *   external identity comes from `raw.idExtern`.
 * - Verpflegungskonten are associated through the parent `raw.verpflegungskontoId`
 *   (never the parent account id itself); an explicit inactive account
 *   (`isActive === false`) is excluded.
 *
 * Child and meal-account references are opaque HMAC-SHA256 hex digests under a
 * key derived from the private installation key. The child reference binds the
 * exact tuple of internal and external child id, parent account and facility;
 * a reference is only ever resolved by matching against a freshly enumerated
 * authorized set, and an ambiguous duplicate binding is rejected. A reference
 * that no longer matches an enabled subject fails closed instead of silently
 * selecting another child or account.
 *
 * Booking evidence is read strictly from the parsed client types: a missing
 * day, a duplicate date or an unknown booking state is never proof of no
 * booking, and a duplicate or unknown day never asserts a negative status;
 * visible active bookings survive mixed evidence and the day is marked
 * incomplete. A booking amount is only the exact decimal the booking record
 * itself carries; the current variant price is not the confirmed amount. The
 * account balance keeps the exact decimal string (zero is a success) for
 * exactly one resolved account; currency stays null because the current
 * contract carries no verified currency field. Bank fields are never
 * projected.
 *
 * Every listing also carries a compact `summary` overview of the same window
 * for exactly the selected child: counted date buckets for booked, cancelled,
 * unbooked, no-offer and unverified days plus the incomplete days. A day is
 * only named actionable (`openOrderable`) when the verified `istBestellbar`
 * flags prove an orderable unbooked offer at both levels — meal type and
 * variant explicitly orderable — and the day is today or later in
 * Europe/Berlin; unknown or explicitly not orderable bookability, and past
 * days even with a stale orderable flag, stay in `openOther` and are never
 * merged into the no-offer bucket. The summary reports booking facts only,
 * never whether the child needs care or food on a day, and `view: "summary"`
 * returns just that overview without the per-day reports.
 */

import { createHmac } from "node:crypto";
import { InvalidInputError, KitaPlusConfigError } from "kitaplus-client";
import { deriveMealReferenceKey, mealReadChildReference } from "./meal-reference-keys.js";
import type {
  ChildSummary,
  FacilitiesAndChildren,
  KitaPlusClient,
  MealAccount,
  MealBooking,
  MealDay,
  ParentAccountSummary,
} from "kitaplus-client";

/** Working limit for one bookings call: at most 31 inclusive days. */
export const MAX_MEAL_WINDOW_DAYS = 31;

export type MealDayStatus = "active" | "cancelled" | "no_booking" | "no_offer" | "closed" | "unverified";

/** Failures of the meal operations. Messages never name raw ids or upstream text. */
export class MealServiceError extends Error {
  readonly reason:
    | "malformed"
    | "not-visible"
    | "profile-changed"
    | "module-unavailable"
    | "upstream-schema"
    | "upstream-unavailable";
  readonly nextAction: string;

  constructor(
    reason: MealServiceError["reason"],
    message: string,
    nextAction?: string,
  ) {
    super(message);
    this.name = "MealServiceError";
    this.reason = reason;
    this.nextAction =
      nextAction ??
      {
        malformed: "Call the tool again and use a freshly listed reference.",
        "not-visible": "Call the tool again; the listed choices name the current references.",
        "profile-changed": "Call the tool again for fresh data and references.",
        "module-unavailable":
          "Check the KitaPlus app; the meal module may not be enabled for this profile.",
        "upstream-schema":
          "Retry once; if the source keeps reporting a duplicated listing, report it.",
        "upstream-unavailable":
          "Retry the call later; a linked account that is not reported stays unknown.",
      }[reason];
  }
}

export interface MealServiceOptions {
  /** Injectable clock for `as_of`. */
  now?: () => number;
  /** Private installation key for the opaque references; required. */
  installationKey?: Buffer | Uint8Array | string;
}

export interface ListMealBookingsRequest {
  /** First day, `YYYY-MM-DD`, inclusive. */
  from: string;
  /** Last day, `YYYY-MM-DD`, inclusive. */
  to: string;
  /** Opaque child reference from a previous listing. */
  childRef?: string | null;
  /**
   * `"detail"` (the default) returns the per-day reports plus the compact
   * `summary`; `"summary"` returns only the compact `summary` with `days` set
   * to null. Both views cover the same validated window and the same evidence.
   */
  view?: "detail" | "summary" | null;
}

export interface MealBookingLabel {
  mealType: string | null;
  variant: string | null;
  /**
   * Exact decimal booking amount (`bestellung.betrag`) as KitaPlus sent it, or
   * null when the booking does not carry one. The current variant price is not
   * the confirmed amount, so it is never substituted. No currency is inferred.
   */
  price: string | null;
}

export interface MealDayReport {
  /** Normalized `YYYY-MM-DD` window day; the report covers every window day exactly once. */
  date: string;
  status: MealDayStatus;
  /** Present when the ordering view explicitly blocks orders for the day. */
  closureReason?: string | null;
  /** Visible active bookings of the day; cancelled and unknown evidence only shape the status. */
  bookings: MealBookingLabel[];
  /** True when unknown, duplicate or undated evidence affects the day. */
  incomplete: boolean;
}

export interface MealWarning {
  code: string;
  message: string;
  action: string | null;
}

/** Counted dates of one summary bucket; every window day lands in exactly one status bucket. */
export interface MealOverviewBucket {
  count: number;
  /** Sorted `YYYY-MM-DD` dates, so long windows stay readable at a glance. */
  dates: string[];
}

/**
 * The compact end-user overview of one listing window for exactly the
 * selected child. The status buckets partition the window; `incomplete`
 * is a cross-cutting subset that flags days whose evidence is not complete,
 * including days with a visible active booking. The buckets only ever state
 * booking and offer facts; whether the child needs care or food on a day is
 * outside the tool and is named as such in `notes`.
 */
export interface MealOverviewSummary {
  /** Today's date in Europe/Berlin; the reference between past and upcoming days. */
  today: string;
  /** Days with at least one visible active booking, even on incomplete days. */
  booked: MealOverviewBucket;
  /** Days whose only booking evidence is a verified cancellation. */
  cancelled: MealOverviewBucket;
  /**
   * Verified unbooked days today or later with a verified orderable offer
   * (`istBestellbar` explicitly true on both the variant and the meal type):
   * the actionable dates, with bookability exactly as KitaPlus reported it.
   */
  openOrderable: MealOverviewBucket;
  /**
   * Verified unbooked days with a verified offer whose bookability is not
   * proven orderable at both levels — unknown or explicitly not orderable at
   * either — plus past days even when a stale flag reports them orderable.
   * Not actionable without checking the KitaPlus app, never merged into
   * `noOffer`, and a past day is never implied booked.
   */
  openOther: MealOverviewBucket;
  /** Days with a verified empty offer list. */
  noOffer: MealOverviewBucket;
  /** Days explicitly closed for new meal orders without a visible active booking. */
  closed: MealOverviewBucket;
  /** Days with missing, duplicated or unknown evidence: investigate, never "no action needed". */
  unverified: MealOverviewBucket;
  /** Days affected by unknown or duplicate evidence; may include booked days. */
  incomplete: MealOverviewBucket;
  notes: string[];
}

export interface ListMealBookingsResult {
  /** The selected child, or null when a selection is required. */
  child: { label: string | null; facilityName: string | null } | null;
  /** The eligible children with opaque references, labels and facility names. */
  children: Array<{ child_ref: string; label: string | null; facilityName: string | null }>;
  from: string;
  to: string;
  /** Per-day reports for the window; null while a child selection is required or for `view: "summary"`. */
  days: MealDayReport[] | null;
  /** The compact overview of the same window; null while a child selection is required. */
  summary: MealOverviewSummary | null;
  coverage: {
    requested: { from: string; to: string; maxDays: number };
    daysRequested: number;
    daysReported: number;
    status: "complete" | "partial";
  };
  as_of: string;
  warnings: MealWarning[];
  next_cursor: null;
}

export interface GetMealBalanceRequest {
  /** Opaque meal-account reference from a previous listing. */
  mealAccountRef?: string | null;
}

export interface MealBalanceAccount {
  meal_account_ref: string;
  /** Account name from the verified PWA field `raw.bezeichnung`, or null. */
  name: string | null;
  /**
   * Exact decimal balance as sent, `"0.00"` included. Only the resolved
   * account carries one; while an account selection is required it stays null.
   */
  balance: string | null;
  /**
   * Null always: the current PWA contract carries no verified currency field,
   * so no raw key is interpreted as one.
   */
  currency: string | null;
  facilityName: string | null;
  /** Labels of the profile children that share this account. */
  childNames: string[];
}

export interface GetMealBalanceResult {
  accounts: MealBalanceAccount[];
  as_of: string;
  warnings: MealWarning[];
  next_cursor: null;
}

interface VerifiedChild {
  child: ChildSummary;
  externalId: number;
  parentAccountId: number;
  ref: string;
  label: string | null;
  facilityName: string | null;
}

interface VerifiedAccount {
  account: MealAccount;
  ref: string;
  facilityName: string | null;
  childNames: string[];
}

const REFERENCE_PATTERN = /^[0-9a-f]{64}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MIN_KEY_BYTES = 32;

export class MealService {
  readonly #client: KitaPlusClient;
  readonly #now: () => number;
  readonly #referenceKey: Buffer;

  constructor(client: KitaPlusClient, options: MealServiceOptions = {}) {
    this.#client = client;
    this.#now = options.now ?? (() => Date.now());
    if (options.installationKey === undefined || options.installationKey === null) {
      throw new KitaPlusConfigError("The meal service requires the installation key for its references.");
    }
    const master = parseInstallationKey(options.installationKey);
    this.#referenceKey = deriveMealReferenceKey(master);
  }

  /**
   * Meal plan and booking status per day for one child. The child is selected
   * by its opaque reference or, when only one child is eligible, directly;
   * with several eligible children and no reference the tool lists the
   * choices instead of guessing. Every window day is reported exactly once;
   * a day without usable evidence stays `unverified`, never `no_booking`.
   * The result additionally carries the compact `summary` overview of the
   * same window; `view: "summary"` returns only that overview.
   */
  async listMealBookings(request: ListMealBookingsRequest): Promise<ListMealBookingsResult> {
    if (request.view !== undefined && request.view !== null && request.view !== "detail" && request.view !== "summary") {
      throw new InvalidInputError("view must be \"detail\" or \"summary\".");
    }
    const summaryOnly = request.view === "summary";
    const { from, to, fromMs, toMs } = strictWindow(request.from, request.to);
    const windowDates = enumerateDays(fromMs, toMs);

    const { accountId, profile } = await this.#authorizedProfile();
    const children = this.#verifiedChildren(accountId, profile);
    if (children.length === 0) {
      throw new MealServiceError(
        "module-unavailable",
        "No bookable child is visible in this parent profile.",
      );
    }

    const selected = request.childRef
      ? this.#selectChild(children, request.childRef)
      : children.length === 1
        ? children[0]
        : null;
    const choices = children.map((entry) => ({
      child_ref: entry.ref,
      label: entry.label,
      facilityName: entry.facilityName,
    }));

    if (!selected) {
      return {
        child: null,
        children: choices,
        from,
        to,
        days: null,
        summary: null,
        coverage: {
          requested: { from, to, maxDays: MAX_MEAL_WINDOW_DAYS },
          daysRequested: windowDates.length,
          daysReported: 0,
          status: "partial",
        },
        as_of: new Date(this.#now()).toISOString(),
        warnings: [
          {
            code: "child-selection-required",
            message: "Several children are visible; pass one child_ref to read its meal days.",
            action: "Pick one of the listed children and call the tool again with its child_ref.",
          },
        ],
        next_cursor: null,
      };
    }

    const order = await this.#client.getMealOrderData({
      childId: selected.child.id,
      childExternalId: selected.externalId,
      parentAccountId: selected.parentAccountId,
      from,
      to,
      respectClosures: true,
    });

    // A local shared session can change the profile mid-read: the exact child
    // tuple must still be verified before the answer is released.
    await this.#revalidateSelectedChild(accountId, selected.ref);

    const { reports, warnings, daysReported, orderableDates } = this.#reportDays(order.days, windowDates);
    const complete = warnings.length === 0;
    const asOf = new Date(this.#now());
    return {
      child: { label: selected.label, facilityName: selected.facilityName },
      children: choices,
      from,
      to,
      days: summaryOnly ? null : reports,
      summary: this.#overviewSummary(reports, orderableDates, localToday(this.#now())),
      coverage: {
        requested: { from, to, maxDays: MAX_MEAL_WINDOW_DAYS },
        daysRequested: windowDates.length,
        daysReported,
        status: complete ? "complete" : "partial",
      },
      as_of: asOf.toISOString(),
      warnings,
      next_cursor: null,
    };
  }

  /**
   * Verpflegungskonto balances of the current profile. Accounts are associated
   * through the verified parent `verpflegungskontoId` links, including
   * multi-child and shared-account cases. Exactly one account is resolved: the
   * requested reference, or the single account only when exactly one account
   * is linked and verified; otherwise the choices are listed without balances.
   * A linked id reported more than once is unconditionally rejected as source
   * ambiguity; a linked account that is not reported stays unknown, never
   * proof of inactivity. A supplied reference is answered before any generic
   * empty-subject rejection, so a stale reference is never silently resolved
   * to another account.
   */
  async getMealBalance(request: GetMealBalanceRequest = {}): Promise<GetMealBalanceResult> {
    const { accountId, profile } = await this.#authorizedProfile();
    const links = this.#mealAccountLinks(profile);
    if (links.size === 0 && request.mealAccountRef == null) {
      throw new MealServiceError(
        "module-unavailable",
        "No meal account is linked to this parent profile.",
      );
    }

    // Without any link a supplied reference can only be stale, so the listing
    // is not fetched for a classification that cannot improve on it.
    const listedAccounts = links.size === 0 ? [] : (await this.#client.listMealAccounts()).accounts;
    const subjects = this.#verifiedAccounts(accountId, profile, listedAccounts, links);

    const selected = request.mealAccountRef
      ? this.#selectAccountByRef(accountId, subjects, links, listedAccounts, request.mealAccountRef)
      : links.size === 1 && subjects.length === 1
        ? (subjects[0] ?? null)
        : null;

    if (!request.mealAccountRef && subjects.length === 0) {
      // Unknown evidence takes precedence: while a linked account is missing
      // from the listing the answer stays unknown, and only when every linked
      // row is reported and explicitly inactive is the module unavailable.
      if ([...links.keys()].some((linkedId) => !listedAccounts.some((entry) => entry.id === linkedId))) {
        throw new MealServiceError(
          "upstream-unavailable",
          "KitaPlus did not report an eligible meal account for this parent profile; the linked accounts stay unknown.",
        );
      }
      throw new MealServiceError(
        "module-unavailable",
        "No enabled meal account is listed for this parent profile.",
      );
    }

    if (selected) {
      // The profile can change in a shared local session: the account must
      // still be linked before the balance is released.
      await this.#assertAccountStillLinked(accountId, selected.account.id);
    }

    return {
      accounts: (selected ? [selected] : subjects).map((entry) => ({
        meal_account_ref: entry.ref,
        name: optionalString(entry.account.raw.bezeichnung),
        // A balance is only released for the resolved account.
        balance: selected ? entry.account.balance : null,
        currency: null,
        facilityName: entry.facilityName,
        childNames: entry.childNames,
      })),
      as_of: new Date(this.#now()).toISOString(),
      warnings: this.#balanceWarnings(selected, links, listedAccounts),
      next_cursor: null,
    };
  }

  /**
   * Linked accounts KitaPlus did not report stay unknown and explicitly
   * inactive ones stay excluded; both facts are reported without naming ids,
   * and an unlinked account is never disclosed.
   */
  #balanceWarnings(
    selected: VerifiedAccount | null,
    links: Map<number, { parent: ParentAccountSummary; childNames: string[] }>,
    listed: MealAccount[],
  ): MealWarning[] {
    const warnings: MealWarning[] = [];
    if (!selected) {
      warnings.push({
        code: "account-selection-required",
        message: "Several meal accounts are linked; pass one meal_account_ref to read its balance.",
        action: "Pick one of the listed accounts and call the tool again with its meal_account_ref.",
      });
    }
    let unavailable = 0;
    let inactive = 0;
    for (const linkedId of links.keys()) {
      const account = listed.find((entry) => entry.id === linkedId);
      if (!account) unavailable += 1;
      else if (account.isActive === false) inactive += 1;
    }
    if (unavailable > 0) {
      warnings.push({
        code: "meal-account-unavailable",
        message: `KitaPlus did not report ${unavailable} linked meal account(s); their state stays unknown.`,
        action: "A missing account is not proof of inactivity; retry the call or ask KitaPlus.",
      });
    }
    if (inactive > 0) {
      warnings.push({
        code: "meal-account-inactive",
        message: `${inactive} linked meal account(s) are explicitly inactive and stay excluded.`,
        action: "Check the KitaPlus app for the current status of the account.",
      });
    }
    return warnings;
  }

  // -----------------------------------------------------------------------
  // Profile proof and subject enumeration
  // -----------------------------------------------------------------------

  /**
   * The authorized profile with the account identity read around the profile
   * fetch, so a session that swaps the account inside `getFacilitiesAndChildren`
   * fails closed instead of mixing two identities. On the initial read the
   * account is obtained before and checked after the profile fetch; with an
   * expected account the identity is read once after the profile and compared
   * against the known id.
   */
  async #authorizedProfile(expectedAccountId?: number): Promise<{ accountId: number; profile: FacilitiesAndChildren }> {
    // Identity proof and the authorized profile come from the reviewed client steps.
    const before = expectedAccountId === undefined ? await this.#client.getAccountId() : null;
    const profile = await this.#client.getFacilitiesAndChildren();
    const account = await this.#client.getAccountId();
    if ((before !== null && before.id !== account.id) || (expectedAccountId !== undefined && expectedAccountId !== account.id)) {
      throw new MealServiceError("profile-changed", "The parent profile changed while the meal data was read.");
    }
    return { accountId: account.id, profile };
  }

  /**
   * Children of the parsed `kinder[]` list with verified non-guest evidence,
   * an active meal module, a matching parent account and an external id. The
   * reference binds the exact tuple of internal id, external id, parent
   * account and facility; a child reported with an identical tuple is source
   * ambiguity and the call is rejected instead of silently dropping it. PWA
   * gastkinder never appear in this list; an explicit `istGast: true` and an
   * explicit `vppActive: false` exclude an entry. Unknown flags are kept: a
   * generic rejection is not inactive.
   */
  #verifiedChildren(accountId: number, profile: FacilitiesAndChildren): VerifiedChild[] {
    const verified: VerifiedChild[] = [];
    const refs = new Set<string>();
    for (const child of profile.children) {
      if (child.raw.istGast === true) continue;
      if (child.vppActive === false) continue;
      const externalId = positiveInteger(child.raw.idExtern);
      if (externalId === null) continue;
      const parentAccountId = child.parentAccountId;
      if (parentAccountId === null) continue;
      // The parent link must match the child's facility, not only its id.
      const parent = profile.parentAccounts.find(
        (entry) => entry.id === parentAccountId && entry.facilityId === child.facilityId,
      );
      if (!parent) continue;
      const ref = this.#childRef(accountId, child, externalId, parentAccountId);
      // The reference binds the exact tuple: a duplicated tuple makes the
      // source ambiguous, so it is rejected rather than guessed or dropped.
      if (refs.has(ref)) {
        throw new MealServiceError(
          "upstream-schema",
          "KitaPlus reported the same child more than once; the child data is ambiguous.",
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

  /**
   * The authoritative current meal-account links: the parent `raw.verpflegungskontoId`
   * values, never the parent account ids. Explicit inactive accounts drop out.
   */
  #mealAccountLinks(
    profile: FacilitiesAndChildren,
  ): Map<number, { parent: ParentAccountSummary; childNames: string[] }> {
    const links = new Map<number, { parent: ParentAccountSummary; childNames: string[] }>();
    for (const parent of profile.parentAccounts) {
      const linkedId = positiveInteger(parent.raw.verpflegungskontoId);
      if (linkedId === null || parent.id === null) continue;
      const childNames = profile.children
        .filter((child) => child.parentAccountId === parent.id && child.firstName)
        .map((child) => child.firstName as string);
      const existing = links.get(linkedId);
      if (existing) {
        // Several parents can link the same account (shared accounts): every
        // contributing parent's children join the account's labels.
        for (const name of childNames) {
          if (!existing.childNames.includes(name)) existing.childNames.push(name);
        }
        continue;
      }
      links.set(linkedId, { parent, childNames });
    }
    return links;
  }

  #verifiedAccounts(
    accountId: number,
    profile: FacilitiesAndChildren,
    accounts: MealAccount[],
    links: Map<number, { parent: ParentAccountSummary; childNames: string[] }>,
  ): VerifiedAccount[] {
    const subjects: VerifiedAccount[] = [];
    const seen = new Set<number>();
    for (const account of accounts) {
      const link = links.get(account.id);
      if (!link) continue;
      // A linked id reported more than once is source ambiguity even when the
      // rows disagree on amount or activity; it is rejected, never resolved or
      // silently dropped, so the check runs before the inactive exclusion.
      if (seen.has(account.id)) {
        throw new MealServiceError(
          "upstream-schema",
          "KitaPlus reported a linked meal account more than once; the account data is ambiguous.",
        );
      }
      seen.add(account.id);
      if (account.isActive === false) continue;
      subjects.push({
        account,
        ref: this.#accountRef(accountId, account.id),
        facilityName: this.#facilityName(profile, link.parent.facilityId),
        childNames: link.childNames,
      });
    }
    return subjects;
  }

  #facilityName(
    profile: FacilitiesAndChildren,
    facilityId: number | null,
  ): string | null {
    if (facilityId === null) return null;
    return profile.facilities.find((facility) => facility.id === facilityId)?.name ?? null;
  }

  // -----------------------------------------------------------------------
  // Opaque references: HMAC over domain, account and subject identity
  // -----------------------------------------------------------------------

  #childRef(
    accountId: number,
    child: ChildSummary,
    externalId: number,
    parentAccountId: number,
  ): string {
    return mealReadChildReference(this.#referenceKey, {
      accountId,
      childId: child.id,
      externalId,
      parentAccountId,
      facilityId: child.facilityId,
    });
  }

  #accountRef(accountId: number, mealAccountId: number): string {
    return this.#ref(`meal-refs/v1|account|${accountId}|${mealAccountId}`);
  }

  #ref(domain: string): string {
    return createHmac("sha256", this.#referenceKey).update(domain, "utf8").digest("hex");
  }

  /** Match a reference against the freshly enumerated subject set; never guess. */
  #assertReferenceFormat(supplied: string, kind: "child" | "meal-account"): void {
    if (typeof supplied !== "string" || !REFERENCE_PATTERN.test(supplied)) {
      throw new MealServiceError(
        "malformed",
        `The ${kind} reference is not a valid opaque reference.`,
      );
    }
  }

  #selectChild(children: VerifiedChild[], supplied: string): VerifiedChild {
    this.#assertReferenceFormat(supplied, "child");
    const match = children.find((entry) => entry.ref === supplied);
    if (!match) {
      throw new MealServiceError(
        "not-visible",
        "The referenced child is no longer visible or enabled in this parent profile.",
      );
    }
    return match;
  }

  /**
   * Resolve the referenced account against the current authorized candidates.
   * A stale reference is classified against the linked ids only — explicitly
   * inactive, no longer reported or no longer linked — so an unlinked account
   * is never disclosed and another account is never selected silently.
   */
  #selectAccountByRef(
    accountId: number,
    subjects: VerifiedAccount[],
    links: Map<number, { parent: ParentAccountSummary; childNames: string[] }>,
    listed: MealAccount[],
    supplied: string,
  ): VerifiedAccount {
    this.#assertReferenceFormat(supplied, "meal-account");
    const match = subjects.find((entry) => entry.ref === supplied);
    if (match) return match;
    for (const linkedId of links.keys()) {
      if (this.#accountRef(accountId, linkedId) !== supplied) continue;
      const account = listed.find((entry) => entry.id === linkedId);
      if (account && account.isActive === false) {
        throw new MealServiceError(
          "not-visible",
          "The referenced meal account is no longer active in this parent profile.",
        );
      }
      throw new MealServiceError(
        "upstream-unavailable",
        "The referenced meal account is no longer reported by KitaPlus; its state stays unknown.",
      );
    }
    throw new MealServiceError(
      "not-visible",
      "The referenced meal account reference is stale; call the tool again for the current references.",
    );
  }

  // -----------------------------------------------------------------------
  // Response-time verification against a possibly changed local session
  // -----------------------------------------------------------------------

  /**
   * Re-verify the selected child with the same criteria as the initial
   * enumeration: the exact tuple bound to the reference must still match one
   * authorized child. A changed external id, parent, facility, a guest or
   * VPP-inactive flag fails closed; a duplicated tuple is already rejected by
   * the verified enumeration, so a single match check suffices.
   */
  async #revalidateSelectedChild(accountId: number, ref: string): Promise<void> {
    const { profile } = await this.#authorizedProfile(accountId);
    const match = this.#verifiedChildren(accountId, profile).find((entry) => entry.ref === ref);
    if (!match) {
      throw new MealServiceError("profile-changed", "The selected child is no longer visible or enabled in this parent profile.");
    }
  }

  async #assertAccountStillLinked(accountId: number, mealAccountId: number): Promise<void> {
    const { profile } = await this.#authorizedProfile(accountId);
    if (!this.#mealAccountLinks(profile).has(mealAccountId)) {
      throw new MealServiceError(
        "profile-changed",
        "The selected meal account is no longer linked to this parent profile.",
      );
    }
  }

  // -----------------------------------------------------------------------
  // Per-day reports: one status per window day, evidence kept honest
  // -----------------------------------------------------------------------

  #reportDays(days: MealDay[], windowDates: string[]): {
    reports: MealDayReport[];
    warnings: MealWarning[];
    daysReported: number;
    /** Days with a verified orderable unbooked offer: both `istBestellbar` flags explicitly true. */
    orderableDates: Set<string>;
  } {
    const rowsByDate = new Map<string, MealDay[]>();
    let undated = 0;
    for (const day of days) {
      if (day.date === null) {
        undated += 1;
        continue;
      }
      const rows = rowsByDate.get(day.date);
      if (rows) rows.push(day);
      else rowsByDate.set(day.date, [day]);
    }

    const warnings: MealWarning[] = [];
    const reports: MealDayReport[] = [];
    const orderableDates = new Set<string>();
    let daysReported = 0;
    let missingDays = 0;
    let duplicateDays = 0;
    let unknownDays = 0;

    for (const date of windowDates) {
      const rows = rowsByDate.get(date) ?? [];
      if (rows.length === 0) {
        // A missing day is not evidence of no booking.
        missingDays += 1;
        reports.push({ date, status: "unverified", bookings: [], incomplete: true });
        continue;
      }
      daysReported += 1;
      const duplicate = rows.length > 1;
      if (duplicate) duplicateDays += 1;
      const closure = duplicate ? undefined : rows[0]?.orderingClosure;

      const bookings: MealBookingLabel[] = [];
      const bookingKeys = new Set<string>();
      let cancelled = 0;
      let unknown = false;
      let variantCount = 0;
      let orderableOpen = false;
      for (const row of rows) {
        if (row.mealTypes === null) {
          // An absent offer field is unknown coverage, never proof of no offers.
          if (!row.orderingClosure) unknown = true;
          continue;
        }
        for (const mealType of row.mealTypes) {
          if (mealType.variants === null) {
            unknown = true;
            continue;
          }
          for (const variant of mealType.variants) {
            variantCount += 1;
            if (variant.bookingState === "booked") {
              if (variant.booking?.isCancelled === false) {
                // Only fully identical evidence collapses; distinct bookings
                // with the same label are never collapsed.
                const key = JSON.stringify([mealType.name, variant.raw]);
                if (!bookingKeys.has(key)) {
                  bookingKeys.add(key);
                  bookings.push({
                    mealType: mealType.name,
                    variant: variant.name,
                    price: bookingAmount(variant.booking),
                  });
                }
              } else if (variant.booking?.isCancelled === true) {
                cancelled += 1;
              } else {
                // A booked record without a usable flag stays unknown.
                unknown = true;
              }
            } else if (variant.bookingState === "unknown") {
              // An absent booking field is not proof of no booking.
              unknown = true;
            } else if (variant.isOrderable === true && mealType.isOrderable === true) {
              // Bookability of an unbooked offer comes only from the verified
              // `istBestellbar` flags, with the same explicit criteria as the
              // booking path: meal type and variant must both be explicitly
              // orderable. Unknown or false at either level proves nothing.
              orderableOpen = true;
            }
          }
        }
      }

      let status: MealDayStatus;
      if (bookings.length > 0) status = "active";
      else if (closure) status = "closed";
      else if (duplicate || unknown) {
        // Duplicate or unknown evidence keeps positive findings but never
        // asserts a negative status, not even next to a canceled entry.
        status = "unverified";
      } else if (cancelled > 0) status = "cancelled";
      else if (variantCount === 0) status = "no_offer";
      else status = "no_booking";
      // Visible active bookings survive mixed evidence; the day says so.
      const incomplete = unknown || duplicate;
      if (incomplete) unknownDays += 1;
      if (orderableOpen && !closure) orderableDates.add(date);
      reports.push({ date, status, bookings, incomplete, ...(closure ? { closureReason: closure.reason } : {}) });
    }

    if (missingDays > 0) {
      warnings.push({
        code: "missing-meal-days",
        message: `KitaPlus reported no data for ${missingDays} of the requested days; those days stay unverified.`,
        action: "A missing day is not proof of no booking; ask KitaPlus or retry the window later.",
      });
    }
    if (duplicateDays > 0) {
      warnings.push({
        code: "duplicate-meal-days",
        message: `${duplicateDays} requested days were reported more than once and are marked incomplete.`,
        action: "The source delivered conflicting days; retry the call to re-verify them.",
      });
    }
    if (unknownDays > 0) {
      warnings.push({
        code: "unknown-meal-evidence",
        message: "Some days carry unknown booking or offer evidence and are marked incomplete.",
        action: "Unknown evidence is not proof of no booking; retry the call or ask KitaPlus.",
      });
    }
    if (undated > 0) {
      warnings.push({
        code: "undated-meal-day",
        message: `${undated} reported days carry no usable date and could not be assigned to the window.`,
        action: "The source delivered undated days; the window coverage stays partial.",
      });
    }

    return { reports, warnings, daysReported, orderableDates };
  }

  /**
   * The compact overview of one listing window. The status buckets are a
   * partition of the window (every day lands in exactly one, so their counts
   * sum to the requested days); `incomplete` is the cross-cutting subset of
   * days with unknown or duplicate evidence and may contain booked days. An
   * unbooked day is only actionable when the verified `istBestellbar` flags
   * prove an orderable offer at both levels and the day is not past; unknown
   * or explicitly not orderable bookability, and past days even with a stale
   * orderable flag, land in `openOther`, never in `noOffer` or `booked`.
   * `today` is the current local day in Europe/Berlin.
   */
  #overviewSummary(reports: MealDayReport[], orderableDates: Set<string>, today: string): MealOverviewSummary {
    const booked: MealOverviewBucket = { count: 0, dates: [] };
    const cancelled: MealOverviewBucket = { count: 0, dates: [] };
    const openOrderable: MealOverviewBucket = { count: 0, dates: [] };
    const openOther: MealOverviewBucket = { count: 0, dates: [] };
    const noOffer: MealOverviewBucket = { count: 0, dates: [] };
    const closed: MealOverviewBucket = { count: 0, dates: [] };
    const unverified: MealOverviewBucket = { count: 0, dates: [] };
    const incomplete: MealOverviewBucket = { count: 0, dates: [] };
    const pastOrderable: string[] = [];
    const put = (bucket: MealOverviewBucket, date: string): void => {
      bucket.count += 1;
      bucket.dates.push(date);
    };
    for (const day of reports) {
      // `reports` follows the sorted window, so every bucket stays sorted.
      if (day.status === "active") put(booked, day.date);
      else if (day.status === "cancelled") put(cancelled, day.date);
      else if (day.status === "no_booking") {
        if (orderableDates.has(day.date) && day.date < today) {
          // A stale upstream flag never makes a past day actionable; the
          // verified offer stays honestly reported in `openOther`.
          pastOrderable.push(day.date);
          put(openOther, day.date);
        } else {
          put(orderableDates.has(day.date) ? openOrderable : openOther, day.date);
        }
      } else if (day.status === "no_offer") put(noOffer, day.date);
      else if (day.status === "closed") put(closed, day.date);
      else put(unverified, day.date);
      if (day.incomplete) put(incomplete, day.date);
    }
    const notes = [
      "Booking and offer facts for exactly one child only: the tool cannot determine whether the child needs care or food on a day.",
      "Use only openOrderable for days that can be ordered now. The KitaPlus ordering view takes precedence over calendar entries. Closed days have an explicit order block and should be excluded from a purchase plan.",
      "openOther days have a verified offer but unproven bookability (unknown or explicitly not orderable at either level); they are not actionable without checking the KitaPlus app.",
      "unverified and incomplete days carry missing or duplicate evidence and are never proof that no action is needed.",
      "Dates before today (Europe/Berlin) are past and cannot be acted on; future menus can still change.",
    ];
    if (pastOrderable.length > 0) {
      notes.push(
        `The reported orderable offers for ${pastOrderable.join(", ")} stay in openOther, not openOrderable: those days are past and can no longer be booked.`,
      );
    }
    return {
      today,
      booked,
      cancelled,
      openOrderable,
      openOther,
      noOffer,
      closed,
      unverified,
      incomplete,
      notes,
    };
  }
}

// ---------------------------------------------------------------------------
// Input window: strict dates, at most 31 inclusive days, UTC date-only. The
// count is computed before any date is produced, so a huge rejected range
// fails on one subtraction, never on a scan.
// ---------------------------------------------------------------------------

const DAY_MS = 86_400_000;

function strictWindow(from: string, to: string): { from: string; to: string; fromMs: number; toMs: number } {
  const fromMs = utcDayMs(from);
  const toMs = utcDayMs(to);
  if (fromMs === null) {
    throw new InvalidInputError("from must be a real calendar date as YYYY-MM-DD.");
  }
  if (toMs === null) {
    throw new InvalidInputError("to must be a real calendar date as YYYY-MM-DD.");
  }
  if (from > to) {
    throw new InvalidInputError("from must not be after to.");
  }
  if ((toMs - fromMs) / DAY_MS + 1 > MAX_MEAL_WINDOW_DAYS) {
    throw new InvalidInputError(`The meal window is limited to ${MAX_MEAL_WINDOW_DAYS} inclusive days.`);
  }
  return { from, to, fromMs, toMs };
}

/**
 * A `YYYY-MM-DD` string as UTC date-only milliseconds, or null when it is not
 * a real calendar date. The parse anchors at UTC midnight and the exact
 * `toISOString()` roundtrip rejects rolled-over values such as 02-30 without
 * any manual calendar arithmetic; year 0000 is rejected explicitly. Years
 * 0001-9999 keep their real year, so the difference of two date-only values
 * is an exact multiple of a day and DST-independent.
 */
function utcDayMs(value: string): number | null {
  if (typeof value !== "string" || !DATE_PATTERN.test(value) || value.startsWith("0000")) return null;
  const ms = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10) === value ? ms : null;
}

/** At most MAX_MEAL_WINDOW_DAYS inclusive dates, produced only after the count check. */
function enumerateDays(fromMs: number, toMs: number): string[] {
  const dates: string[] = [];
  for (let ms = fromMs; ms <= toMs; ms += DAY_MS) {
    dates.push(new Date(ms).toISOString().slice(0, 10));
  }
  return dates;
}

const DECIMAL_PATTERN = /^-?\d+(?:\.\d+)?$/;

/**
 * The current local day in Europe/Berlin as `YYYY-MM-DD`; the summary
 * reference between past and upcoming days. Same small helper as the other
 * local-time services; wall-clock dates are never taken from UTC.
 */
function localToday(nowMs: number): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Berlin",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(nowMs));
  const year = parts.find((part) => part.type === "year")?.value;
  const month = parts.find((part) => part.type === "month")?.value;
  const day = parts.find((part) => part.type === "day")?.value;
  if (!year || !month || !day) {
    throw new MealServiceError("malformed", "The local date could not be resolved in Europe/Berlin.");
  }
  return `${year}-${month}-${day}`;
}

/** The exact decimal booking amount the booking record itself carries, or null. */
function bookingAmount(booking: MealBooking | null): string | null {
  const value = booking?.raw?.betrag;
  return typeof value === "string" && DECIMAL_PATTERN.test(value) ? value : null;
}

function positiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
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
