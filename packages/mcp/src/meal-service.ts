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
 * key derived from the private installation key. A reference is only ever
 * resolved by matching against a freshly enumerated authorized set; a valid
 * reference that no longer matches an enabled subject fails closed instead of
 * silently selecting another child or account.
 *
 * Booking evidence is read strictly from the parsed client types: a missing
 * day, a duplicate date or an unknown booking state is never proof of no
 * booking; visible active bookings survive mixed evidence and the day is
 * marked incomplete. The account balance keeps the exact decimal string
 * (zero is a success); currency stays null unless the response actually
 * carries one. Bank fields are never projected.
 */

import { createHmac, hkdfSync } from "node:crypto";
import { InvalidInputError, KitaPlusConfigError } from "kitaplus-client";
import type {
  ChildSummary,
  FacilitiesAndChildren,
  KitaPlusClient,
  MealAccount,
  MealDay,
  ParentAccountSummary,
} from "kitaplus-client";

/** Working limit for one bookings call: at most 31 inclusive days. */
export const MAX_MEAL_WINDOW_DAYS = 31;

export type MealDayStatus = "active" | "cancelled" | "no_booking" | "no_offer" | "unverified";

/** Failures of the meal operations. Messages never name raw ids or upstream text. */
export class MealServiceError extends Error {
  readonly reason: "malformed" | "not-visible" | "profile-changed" | "module-unavailable";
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
}

export interface MealBookingLabel {
  mealType: string | null;
  variant: string | null;
  /** Exact decimal price as KitaPlus sent it, or null when not evidenced. No currency is inferred. */
  price: string | null;
}

export interface MealDayReport {
  /** Normalized `YYYY-MM-DD` window day; the report covers every window day exactly once. */
  date: string;
  status: MealDayStatus;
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

export interface ListMealBookingsResult {
  /** The selected child, or null when a selection is required. */
  child: { label: string | null; facilityName: string | null } | null;
  /** The eligible children with opaque references, labels and facility names. */
  children: Array<{ child_ref: string; label: string | null; facilityName: string | null }>;
  from: string;
  to: string;
  /** Per-day reports for the window, or null when no child was selected yet. */
  days: MealDayReport[] | null;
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
  /** Account name only when the response actually carries one. */
  name: string | null;
  /** Exact decimal balance as sent, `"0.00"` included; null when not evidenced. */
  balance: string | null;
  /** Currency only when the response actually claims one; otherwise null. */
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
const KEY_BYTES = 32;
const MIN_KEY_BYTES = 32;
const HKDF_SALT = "kitaplus-meal-service/v1";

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
    this.#referenceKey = Buffer.from(hkdfSync("sha256", master, HKDF_SALT, "meal-reference-binding", KEY_BYTES));
  }

  /**
   * Meal plan and booking status per day for one child. The child is selected
   * by its opaque reference or, when only one child is eligible, directly;
   * with several eligible children and no reference the tool lists the
   * choices instead of guessing. Every window day is reported exactly once;
   * a day without usable evidence stays `unverified`, never `no_booking`.
   */
  async listMealBookings(request: ListMealBookingsRequest): Promise<ListMealBookingsResult> {
    const { from, to } = strictWindow(request.from, request.to);
    const windowDates = enumerateDays(from, to);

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
    });

    // A local shared session can change the profile mid-read: the child and
    // its parent account must still be visible before the answer is released.
    await this.#assertChildStillVisible(accountId, selected);

    const { reports, warnings, daysReported } = this.#reportDays(order.days, windowDates);
    const complete = warnings.length === 0;
    return {
      child: { label: selected.label, facilityName: selected.facilityName },
      children: choices,
      from,
      to,
      days: reports,
      coverage: {
        requested: { from, to, maxDays: MAX_MEAL_WINDOW_DAYS },
        daysRequested: windowDates.length,
        daysReported,
        status: complete ? "complete" : "partial",
      },
      as_of: new Date(this.#now()).toISOString(),
      warnings,
      next_cursor: null,
    };
  }

  /**
   * Verpflegungskonto balances of the current profile. Accounts are associated
   * through the verified parent `verpflegungskontoId` links, including
   * multi-child and shared-account cases. Without a reference the tool lists
   * every linked account with its balance; with a reference it resolves
   * exactly that account and never falls back to another one.
   */
  async getMealBalance(request: GetMealBalanceRequest = {}): Promise<GetMealBalanceResult> {
    const { accountId, profile } = await this.#authorizedProfile();
    const links = this.#mealAccountLinks(accountId, profile);
    if (links.size === 0) {
      throw new MealServiceError(
        "module-unavailable",
        "No meal account is linked to this parent profile.",
      );
    }

    const listed = await this.#client.listMealAccounts();
    const subjects = this.#verifiedAccounts(accountId, profile, listed.accounts, links);
    if (subjects.length === 0) {
      throw new MealServiceError(
        "module-unavailable",
        "No enabled meal account is listed for this parent profile.",
      );
    }

    const accounts = request.mealAccountRef
      ? [this.#selectAccountByRef(subjects, request.mealAccountRef)]
      : subjects;
    const selectedIds = new Set(accounts.map((entry) => entry.account.id));

    // The profile can change in a shared local session: every selected account
    // must still be linked and enabled before the answer is released.
    await this.#assertAccountsStillLinked(accountId, selectedIds);

    return {
      accounts: accounts.map((entry) => ({
        meal_account_ref: entry.ref,
        name: optionalString(entry.account.raw.name),
        balance: entry.account.balance,
        currency: optionalString(entry.account.raw.waehrung) ?? optionalString(entry.account.raw.currency),
        facilityName: entry.facilityName,
        childNames: entry.childNames,
      })),
      as_of: new Date(this.#now()).toISOString(),
      warnings: [],
      next_cursor: null,
    };
  }

  // -----------------------------------------------------------------------
  // Profile proof and subject enumeration
  // -----------------------------------------------------------------------

  async #authorizedProfile(): Promise<{ accountId: number; profile: FacilitiesAndChildren }> {
    // Identity proof and the authorized profile come from the reviewed client steps.
    const account = await this.#client.getAccountId();
    const profile = await this.#client.getFacilitiesAndChildren();
    return { accountId: account.id, profile };
  }

  /**
   * Children of the parsed `kinder[]` list with verified non-guest evidence,
   * an active meal module, a matching parent account and an external id.
   * PWA gastkinder never appear in this list; an explicit `istGast: true`
   * and an explicit `vppActive: false` exclude an entry. Unknown flags are
   * kept: a generic rejection is not inactive.
   */
  #verifiedChildren(accountId: number, profile: FacilitiesAndChildren): VerifiedChild[] {
    const verified: VerifiedChild[] = [];
    for (const child of profile.children) {
      if (child.raw.istGast === true) continue;
      if (child.vppActive === false) continue;
      const externalId = positiveInteger(child.raw.idExtern);
      if (externalId === null) continue;
      if (child.parentAccountId === null) continue;
      const parent = profile.parentAccounts.find((entry) => entry.id === child.parentAccountId);
      if (!parent) continue;
      verified.push({
        child,
        externalId,
        parentAccountId: child.parentAccountId,
        ref: this.#childRef(accountId, child.id),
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
    accountId: number,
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
    for (const account of accounts) {
      const link = links.get(account.id);
      if (!link) continue;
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

  #childRef(accountId: number, childId: number): string {
    return this.#ref(`meal-refs/v1|child|${accountId}|${childId}`);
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

  #selectAccountByRef(subjects: VerifiedAccount[], supplied: string): VerifiedAccount {
    this.#assertReferenceFormat(supplied, "meal-account");
    const match = subjects.find((entry) => entry.ref === supplied);
    if (!match) {
      throw new MealServiceError(
        "not-visible",
        "The referenced meal account is no longer visible or enabled in this parent profile.",
      );
    }
    return match;
  }

  // -----------------------------------------------------------------------
  // Response-time verification against a possibly changed local session
  // -----------------------------------------------------------------------

  async #assertChildStillVisible(accountId: number, selected: VerifiedChild): Promise<void> {
    const current = await this.#client.getAccountId();
    const profile = await this.#client.getFacilitiesAndChildren();
    if (current.id !== accountId) {
      throw new MealServiceError("profile-changed", "The parent profile changed while the meal data was read.");
    }
    const child = profile.children.find((entry) => entry.id === selected.child.id);
    const stillVisible =
      child !== undefined &&
      child.raw.istGast !== true &&
      child.parentAccountId === selected.child.parentAccountId &&
      positiveInteger(child.raw.idExtern) !== null &&
      profile.parentAccounts.some((entry) => entry.id === child.parentAccountId);
    if (!stillVisible) {
      throw new MealServiceError("profile-changed", "The selected child is no longer visible in this parent profile.");
    }
  }

  async #assertAccountsStillLinked(accountId: number, selectedIds: Set<number>): Promise<void> {
    const current = await this.#client.getAccountId();
    if (current.id !== accountId) {
      throw new MealServiceError("profile-changed", "The parent profile changed while the meal data was read.");
    }
    const profile = await this.#client.getFacilitiesAndChildren();
    const links = this.#mealAccountLinks(accountId, profile);
    for (const id of selectedIds) {
      if (!links.has(id)) {
        throw new MealServiceError(
          "profile-changed",
          "A selected meal account is no longer linked to this parent profile.",
        );
      }
    }
  }

  // -----------------------------------------------------------------------
  // Per-day reports: one status per window day, evidence kept honest
  // -----------------------------------------------------------------------

  #reportDays(days: MealDay[], windowDates: string[]): {
    reports: MealDayReport[];
    warnings: MealWarning[];
    daysReported: number;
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

      const bookings: MealBookingLabel[] = [];
      const bookingKeys = new Set<string>();
      let cancelled = 0;
      let unknown = false;
      let variantCount = 0;
      for (const row of rows) {
        if (row.mealTypes === null) {
          // An absent offer field is unknown coverage, never proof of no offers.
          unknown = true;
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
                // A duplicated day repeats the same evidence; the label is
                // listed once and the duplicate already marks the day.
                const key = JSON.stringify([mealType.name, variant.name, variant.price]);
                if (!bookingKeys.has(key)) {
                  bookingKeys.add(key);
                  bookings.push({
                    mealType: mealType.name,
                    variant: variant.name,
                    price: variant.price,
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
            }
          }
        }
      }

      let status: MealDayStatus;
      if (bookings.length > 0) status = "active";
      else if (cancelled > 0) status = "cancelled";
      else if (unknown) status = "unverified";
      else if (variantCount === 0) status = "no_offer";
      else status = "no_booking";
      // Visible active bookings survive mixed evidence; the day says so.
      const incomplete = unknown || duplicate;
      if (incomplete) unknownDays += 1;
      reports.push({ date, status, bookings, incomplete });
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

    return { reports, warnings, daysReported };
  }
}

// ---------------------------------------------------------------------------
// Input window: strict dates, at most 31 inclusive days, no Date.UTC shifting
// ---------------------------------------------------------------------------

function strictWindow(from: string, to: string): { from: string; to: string } {
  for (const [name, value] of [
    ["from", from],
    ["to", to],
  ] as const) {
    if (typeof value !== "string" || !DATE_PATTERN.test(value) || !isExistingCalendarDate(value)) {
      throw new InvalidInputError(`${name} must be a real calendar date as YYYY-MM-DD.`);
    }
  }
  if (from > to) {
    throw new InvalidInputError("from must not be after to.");
  }
  if (dayCount(from, to) > MAX_MEAL_WINDOW_DAYS) {
    throw new InvalidInputError(`The meal window is limited to ${MAX_MEAL_WINDOW_DAYS} inclusive days.`);
  }
  return { from, to };
}

function dayCount(from: string, to: string): number {
  let count = 1;
  let current: string | null = from;
  while (current !== null && current !== to) {
    current = nextDay(current);
    count += 1;
  }
  return count;
}

function enumerateDays(from: string, to: string): string[] {
  const dates: string[] = [];
  let current: string | null = from;
  while (current !== null) {
    dates.push(current);
    if (current === to) break;
    current = nextDay(current);
  }
  return dates;
}

/** The next calendar day as `YYYY-MM-DD`, or null past 9999-12-31. */
function nextDay(date: string): string | null {
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  const day = Number(date.slice(8, 10));
  const daysInMonth = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0;
  if (day < daysInMonth) {
    return `${date.slice(0, 8)}${String(day + 1).padStart(2, "0")}`;
  }
  if (month < 12) {
    return `${date.slice(0, 5)}${String(month + 1).padStart(2, "0")}01`;
  }
  if (year >= 9999) return null;
  return `${String(year + 1).padStart(4, "0")}-01-01`;
}

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function isExistingCalendarDate(value: string): boolean {
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (year < 1 || year > 9999 || month < 1 || month > 12) return false;
  const daysInMonth = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day >= 1 && day <= (daysInMonth[month - 1] ?? 0);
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
