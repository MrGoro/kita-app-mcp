import { MealOrderChangedError, UnexpectedResponseError } from "./errors.js";
import type { ChildSummary, MealOrderData, MealOrderPreviewRequest, MealType, MealVariant } from "./types.js";

const PROFILE_PATH = "/benutzer/get_einrichtungen_kinder";
const MEAL_PATH = "/vpp/bestelldaten";
const OWN_PATH = "/benutzer/get_own";

/**
 * The immutable, verified preview of one new meal booking. Every fact was derived from the
 * upstream reads at preparation time and is checked again, field by field, when the order is
 * sent: any change rejects the send before anything is dispatched. The opaque signed fields
 * (`vppTechInfos`, `vppTechInfosSign`) are never stored here; the send rebuilds them from the
 * latest order-data read. Instances only come from `KitaPlusClient.prepareMealOrder`.
 */
export class MealOrderPreview {
  readonly intent: "book" | "cancel";
  /** Amount on the existing booking, independent of the current menu price or any credit. */
  readonly originalAmount: string | null;
  /** Existing booking timestamp when exposed, to distinguish a later order reusing the same ID. */
  readonly bookingVersion: string | null;
  /** KitaPlus child id, the `kindId` namespace of the order-data query and the send form. */
  readonly childId: number;
  /**
   * The child's `idExtern`; used to select the exact order-data row and sent as the order's
   * `kindKitaPlusId`, never as a query key.
   */
  readonly childExternalId: number;
  /** The child's linked `elternkonto` id, sent as the form's `elternkontoId`. Not the authenticated Benutzer id. */
  readonly parentAccountId: number;
  /** The linked meal account (`verpflegungskonto`) id all three reads must agree on. */
  readonly mealAccountId: number;
  /** Strict `YYYY-MM-DD` order day. */
  readonly date: string;
  readonly mealTypeId: number;
  readonly mealTypeName: string | null;
  readonly variantId: number;
  readonly variantName: string | null;
  /** Exact price as the decimal string KitaPlus sent, for example `"3.85"`. No currency is inferred. */
  readonly price: string;
  /** Existing booking ID for cancellation or reorder, or null for a first booking. */
  readonly priorBookingId: number | null;
  /** The authenticated `/benutzer/get_own` `data.id`; proven again with the sending bearer. */
  readonly authenticatedAccountId: number;
  /** The selected VPP user id, sent as `benutzerId` inside the order. */
  readonly vppBenutzerId: number;
  /**
   * The order-data row's own `kindId`; its own id space, never sent — the wire `kindId` is the
   * profile child id. Re-derived and compared at send time.
   */
  readonly orderKindId: number;

  constructor(facts: {
    intent?: "book" | "cancel";
    originalAmount?: string | null;
    bookingVersion?: string | null;
    childId: number;
    childExternalId: number;
    parentAccountId: number;
    mealAccountId: number;
    date: string;
    mealTypeId: number;
    mealTypeName: string | null;
    variantId: number;
    variantName: string | null;
    price: string;
    priorBookingId: number | null;
    authenticatedAccountId: number;
    vppBenutzerId: number;
    orderKindId: number;
  }) {
    this.intent = facts.intent ?? "book";
    this.originalAmount = facts.originalAmount ?? null;
    this.bookingVersion = facts.bookingVersion ?? null;
    this.childId = facts.childId;
    this.childExternalId = facts.childExternalId;
    this.parentAccountId = facts.parentAccountId;
    this.mealAccountId = facts.mealAccountId;
    this.date = facts.date;
    this.mealTypeId = facts.mealTypeId;
    this.mealTypeName = facts.mealTypeName;
    this.variantId = facts.variantId;
    this.variantName = facts.variantName;
    this.price = facts.price;
    this.priorBookingId = facts.priorBookingId;
    this.authenticatedAccountId = facts.authenticatedAccountId;
    this.vppBenutzerId = facts.vppBenutzerId;
    this.orderKindId = facts.orderKindId;
    Object.freeze(this);
  }
}

/** The technical fields rebuilt from the latest reads for one send; never stored in a preview. */
export interface MealOrderTechnicalFacts {
  vppBenutzerId: number;
  orderKindId: number;
  vppTechInfos: unknown;
  vppTechInfosSign: unknown;
}

export interface MealOrderDerivation {
  preview: MealOrderPreview;
  technical: MealOrderTechnicalFacts;
}

interface MealOrderDerivationInput {
  request: MealOrderPreviewRequest;
  children: readonly ChildSummary[];
  mealOrder: MealOrderData;
  account: { id: number; raw: Readonly<Record<string, unknown>> };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

/** Amounts may arrive as JSON numbers or as the decimal strings KitaPlus uses for prices. */
export function mealAmount(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const amount = String(value);
  return /^-?\d+(?:\.\d+)?$/.test(amount) ? amount : null;
}

export function activeMealOnDay(order: MealOrderData, date: string) {
  const days = order.days.filter((day) => day.date === date);
  const active: { mealType: MealType; variant: MealVariant }[] = [];
  let cancelled = false;
  const types = days.length === 1 ? days[0]?.mealTypes : null;
  if (!types) return { status: "unclear" } as const;
  for (const mealType of types) {
    if (mealType.variants === null) return { status: "unclear" } as const;
    for (const variant of mealType.variants) {
      if (variant.bookingState === "unknown" ||
          (variant.bookingState === "booked" && typeof variant.booking?.isCancelled !== "boolean")) {
        return { status: "unclear" } as const;
      }
      if (variant.booking?.isCancelled === false) active.push({ mealType, variant });
      if (variant.booking?.isCancelled === true) cancelled = true;
    }
  }
  const target = active[0];
  if (active.length > 1) return { status: "unclear" } as const;
  if (!target) return { status: cancelled ? "already-cancelled" : "none" } as const;
  const { mealType, variant } = target;
  const bookingId = positiveInteger(variant.booking?.raw.id);
  if (bookingId === null || positiveInteger(variant.id) === null) return { status: "unclear" } as const;
  const billing = mealType.raw.abrechnungsart;
  if ((billing !== 0 && billing !== "0") ||
      variant.isCancellable !== true || mealType.isCancellable === false) {
    return { status: "parent-app-required" } as const;
  }
  return { status: "cancellable", mealType, variant, bookingId } as const;
}

/**
 * An exact decimal string as its canonical plain decimal: optional sign, digits, no trailing
 * fractional zeros, no exponent. Two decimals denote the same monetary amount exactly when
 * their canonical forms are equal. Returns null for anything that is not a decimal string.
 */
function canonicalDecimal(value: string): string | null {
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(value);
  if (!match) return null;
  const negative = match[1] === "-";
  const digits = `${match[2]}${match[3] ?? ""}`;
  // Fractional digits after the decimal point: the printed fraction minus a positive exponent.
  const fractionDigits = (match[3]?.length ?? 0) - (match[4] === undefined ? 0 : Number(match[4]));
  let plain: string;
  if (fractionDigits <= 0) {
    plain = `${digits}${"0".repeat(-fractionDigits)}`;
  } else if (fractionDigits >= digits.length) {
    plain = `0.${"0".repeat(fractionDigits - digits.length)}${digits}`;
  } else {
    const cut = digits.length - fractionDigits;
    plain = `${digits.slice(0, cut)}.${digits.slice(cut)}`;
  }
  const [rawInteger, fraction] = plain.split(".");
  const integer = (rawInteger ?? "").replace(/^0+(?=\d)/, "");
  const trimmed = (fraction ?? "").replace(/0+$/, "");
  const canonical = `${negative ? "-" : ""}${integer}${trimmed === "" ? "" : `.${trimmed}`}`;
  return /^-0(?:\.0+)?$/.test(canonical) ? canonical.slice(1) : canonical;
}

/**
 * The wire `betrag` is a numeric JSON amount (the PWA model types `preis` as float), built from
 * the exact decimal price string only here. An emission whose nearest double is a different
 * monetary amount rejects instead of silently substituting a value.
 */
function wireBetrag(price: string): number {
  const amount = Number(price);
  const canonicalPrice = canonicalDecimal(price);
  if (
    !Number.isFinite(amount) ||
    canonicalPrice === null ||
    canonicalPrice !== canonicalDecimal(String(amount))
  ) {
    throw unsupported(
      MEAL_PATH,
      "the variant price cannot be emitted as a JSON number without changing its monetary value; the order is unsupported.",
    );
  }
  return amount;
}

function unsupported(endpoint: string, reason: string): UnexpectedResponseError {
  return new UnexpectedResponseError(endpoint, 200, reason);
}

/**
 * Derives and verifies every preview fact from three current upstream reads. Every check fails
 * closed: a missing availability field, an unknown booking state or a missing/ambiguous
 * `/benutzer/get_own` account entry is not permission to order. A cancelled prior booking is
 * the only supported re-order path and carries its booking id; an active booking means the
 * caller needs the separate cancellation flow, which this client never fakes as a new write.
 * The requested date must appear as exactly one day row, and no other variant on that day may
 * carry an active, ambiguous or unknown booking state: that closes the race where another
 * variant was booked after the caller inspected the day but before the send's fresh read. A
 * sibling meal type without a variant list hides those states and fails closed for the same
 * reason. An omitted `bestellung` only counts as unbooked where the read proves a complete,
 * orderable variant; incomplete replies stay unsupported.
 */
export function deriveMealOrder(input: MealOrderDerivationInput, intent: "book" | "cancel" = "book"): MealOrderDerivation {
  const { request } = input;

  const childMatches = input.children.filter((child) => child.id === request.childId);
  if (childMatches.length !== 1) {
    throw unsupported(
      PROFILE_PATH,
      "the profile carries no exactly one child with the requested childId.",
    );
  }
  const child = childMatches[0];
  if (!child) {
    throw unsupported(PROFILE_PATH, "the profile carries no exactly one child with the requested childId.");
  }
  if (child.raw.idExtern !== request.childExternalId) {
    throw unsupported(
      PROFILE_PATH,
      "the child's idExtern does not match the requested childExternalId.",
    );
  }
  if (child.vppActive === false) {
    throw unsupported(PROFILE_PATH, "the child is explicitly not VPP active.");
  }
  const elternkonto = isRecord(child.raw.elternkonto) ? child.raw.elternkonto : null;
  const mealAccountId = elternkonto ? positiveInteger(elternkonto.verpflegungskontoId) : null;
  if (mealAccountId === null) {
    throw unsupported(
      PROFILE_PATH,
      "the child's elternkonto carries no positive verpflegungskontoId; the meal account link is unsupported.",
    );
  }
  if (elternkonto && elternkonto.id !== request.parentAccountId) {
    throw unsupported(
      PROFILE_PATH,
      "the requested parentAccountId does not agree with the child's verified elternkonto id.",
    );
  }

  const row = input.mealOrder.row;
  if (!row) {
    throw unsupported(MEAL_PATH, "the order-data read returned no matching row.");
  }
  const orderKindId = positiveInteger(row.kindId);
  if (orderKindId === null) {
    throw unsupported(MEAL_PATH, "the matched order-data row carries no positive kindId.");
  }
  const accountRow = isRecord(row.verpflegungskonto) ? row.verpflegungskonto : null;
  if (!accountRow || positiveInteger(accountRow.id) !== mealAccountId) {
    throw unsupported(
      MEAL_PATH,
      "the order-data row's verpflegungskonto does not agree with the child's verified account link.",
    );
  }
  // The linked account's signed pair is the actual VPP authorization proof. It is adequate
  // because the documented PWA fixture and wire layer show the order carrying exactly these
  // two fields, read from the exactly-matched order-data row, and `vppTechInfosSign` binds
  // the proof to the matched account data and is verified upstream at send time. Absent or
  // explicitly null proof fails closed. No further per-child VPP key is required: the PWA
  // evidence never shows one (the documented send even carries `kindVppId: null`).
  if (
    accountRow.vppTechInfos === undefined ||
    accountRow.vppTechInfos === null ||
    accountRow.vppTechInfosSign === undefined ||
    accountRow.vppTechInfosSign === null
  ) {
    throw unsupported(
      MEAL_PATH,
      "the order-data row's verpflegungskonto carries no vppTechInfos/vppTechInfosSign; the order is unsupported.",
    );
  }

  const dayMatches = input.mealOrder.days.filter((candidate) => candidate.date === request.date);
  if (dayMatches.length > 1) {
    throw unsupported(
      MEAL_PATH,
      "the order-data read reports the requested date more than once; the day is ambiguous.",
    );
  }
  const day = dayMatches[0];
  if (intent === "book" && day?.orderingClosure) {
    throw unsupported(MEAL_PATH, "KitaPlus marks the requested date as closed for meal orders.");
  }
  if (!day || day.mealTypes === null) {
    throw unsupported(MEAL_PATH, "the order-data read carries no verified meal types for the requested date.");
  }
  const found = findVariant(day.mealTypes, request.variantId, MEAL_PATH);

  if (intent === "book" && found.mealType.isOrderable !== true) {
    throw unsupported(
      MEAL_PATH,
      "the meal type is not explicitly orderable; a missing availability field is not permission.",
    );
  }
  if (intent === "book" && found.variant.isOrderable !== true) {
    throw unsupported(
      MEAL_PATH,
      "the variant is not explicitly orderable; a missing availability field is not permission.",
    );
  }
  if (found.variant.price === null) {
    throw unsupported(MEAL_PATH, "the variant carries no exact price; the order is unsupported.");
  }
  // A price that cannot be emitted as a JSON number without changing its monetary value must
  // fail here too: no proposal may be approved for an unrepresentable betrag.
  wireBetrag(found.variant.price);

  const cancellation = intent === "cancel" ? activeMealOnDay(input.mealOrder, request.date) : null;
  if (cancellation && (child.raw.istGast === true || cancellation.status !== "cancellable" ||
      cancellation.variant.id !== request.variantId)) {
    throw unsupported(MEAL_PATH, "the selected single meal has no explicit, verified cancellation permission.");
  }
  let priorBookingId: number | null = cancellation?.status === "cancellable" ? cancellation.bookingId : null;
  if (found.variant.bookingState === "unknown") {
    throw unsupported(
      MEAL_PATH,
      "the variant's booking state is unknown; an unknown state is not permission to order.",
    );
  }
  if (!cancellation && found.variant.bookingState === "booked") {
    const booking = found.variant.booking;
    if (!booking || booking.isCancelled !== true) {
      throw unsupported(
        MEAL_PATH,
        "the variant already carries an active or unverifiably cancelled booking; cancellation is a separate write this client never sends as a new order.",
      );
    }
    priorBookingId = positiveInteger(booking.raw.id);
    if (priorBookingId === null) {
      throw unsupported(MEAL_PATH, "the cancelled prior booking carries no positive id.");
    }
  }

  // A different variant on the same day holding an active, ambiguous or unknown booking
  // means the day changed (or can never be verified) since the caller inspected it. Only
  // the known-cancelled state stays on the validated supported path; anything else fails
  // closed. A sibling meal type with no variant list hides those booking states entirely
  // and fails closed too: unreadable coverage is not permission.
  for (const mealType of day.mealTypes) {
    if (mealType.variants === null) {
      throw unsupported(
        MEAL_PATH,
        "another meal type on the target day carries no variant list; the day's other booking states cannot be verified.",
      );
    }
    for (const variant of mealType.variants) {
      if (variant.id === request.variantId) continue;
      if (variant.bookingState === "booked") {
        const booking = variant.booking;
        if (!booking || booking.isCancelled !== true) {
          throw unsupported(
            MEAL_PATH,
            "another variant on the target day carries an active or unverifiably cancelled booking; the day is no longer the inspected one.",
          );
        }
      } else if (variant.bookingState === "unknown") {
        throw unsupported(
          MEAL_PATH,
          "another variant on the target day carries an unknown booking state; the day cannot be verified.",
        );
      }
    }
  }

  const entries = input.account.raw.benutzerToElternkonto;
  if (!Array.isArray(entries)) {
    throw unsupported(
      OWN_PATH,
      "the account data carries no benutzerToElternkonto list; the VPP user link is unsupported.",
    );
  }
  const candidates: number[] = [];
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    const entryAccount = isRecord(entry.elternkonto) ? entry.elternkonto : null;
    if (!entryAccount || entryAccount.verpflegungskontoId !== mealAccountId) continue;
    // The account link id must agree with the final linked account: the entry's own
    // elternkonto is exactly the child's verified elternkonto.
    if (entryAccount.id !== request.parentAccountId) continue;
    if (entry.istVppAktiv === false || entryAccount.istVppAktiv === false) continue;
    const vppBenutzerId = positiveInteger(entry.vppBenutzerId);
    if (vppBenutzerId === null) continue;
    candidates.push(vppBenutzerId);
  }
  if (candidates.length === 0) {
    throw unsupported(
      OWN_PATH,
      "no account entry links the verified meal account with a positive vppBenutzerId and permitted VPP access.",
    );
  }
  if (candidates.length > 1) {
    throw unsupported(
      OWN_PATH,
      "more than one account entry links the verified meal account; the selection is ambiguous.",
    );
  }
  const vppBenutzerId = candidates[0];
  if (vppBenutzerId === undefined) {
    throw unsupported(
      OWN_PATH,
      "no account entry links the verified meal account with a positive vppBenutzerId and permitted VPP access.",
    );
  }

  const facts = {
    intent,
    originalAmount: cancellation ? mealAmount(found.variant.booking?.raw.betrag) : null,
    bookingVersion: cancellation && typeof found.variant.booking?.raw.bestellDatum === "string"
      ? found.variant.booking.raw.bestellDatum
      : null,
    childId: request.childId,
    childExternalId: request.childExternalId,
    parentAccountId: request.parentAccountId,
    mealAccountId,
    date: request.date,
    mealTypeId: requireId(found.mealType.id, MEAL_PATH, "meal type"),
    mealTypeName: found.mealType.name,
    variantId: request.variantId,
    variantName: found.variant.name,
    price: found.variant.price as string,
    priorBookingId,
    authenticatedAccountId: input.account.id,
    vppBenutzerId,
    orderKindId,
  };
  return {
    preview: new MealOrderPreview(facts),
    technical: {
      vppBenutzerId,
      orderKindId,
      vppTechInfos: accountRow.vppTechInfos,
      vppTechInfosSign: accountRow.vppTechInfosSign,
    },
  };
}

function requireId(value: number | null, endpoint: string, label: string): number {
  const id = positiveInteger(value);
  if (id === null) {
    throw unsupported(endpoint, `the selected ${label} carries no positive id.`);
  }
  return id;
}

function findVariant(
  mealTypes: readonly MealType[],
  variantId: number,
  endpoint: string,
): { mealType: MealType; variant: MealVariant } {
  let found: { mealType: MealType; variant: MealVariant } | null = null;
  let count = 0;
  for (const mealType of mealTypes) {
    if (mealType.variants === null) continue;
    for (const variant of mealType.variants) {
      if (variant.id === variantId) {
        count += 1;
        found = { mealType, variant };
      }
    }
  }
  if (count === 0) {
    throw unsupported(endpoint, "no offer for the requested date carries the approved variant.");
  }
  if (count > 1) {
    throw unsupported(endpoint, "the approved variant is reported more than once; the selection is ambiguous.");
  }
  return found as { mealType: MealType; variant: MealVariant };
}

/**
 * Compares a fresh derivation against the approved preview and builds the exact send form.
 * Any changed fact rejects before dispatch; the opaque payload is reconstructed only from
 * `fresh`, never from stored preview data. The wire keeps the PWA mapping for a new
 * non-guest order: `istAbbestellt=false`, `istGast=false`, the profile child id as `kindId`,
 * the child's `idExtern` as `kindKitaPlusId`, `kindVppId=null`, the verified meal account as
 * `verpflegungskontoId`, `abbestellerId=null`, the prior booking id or null as `id`, and the
 * verified `vppBenutzerId` as `benutzerId`. The exact decimal price stays a string in the
 * preview and becomes the numeric JSON `betrag` only here, rejecting an emission that would
 * change its monetary value. The urlencoded form cannot carry a JSON null, so the
 * empty `pin` value stands in for the PWA's initial `pin=null`; a `pinRequired` response
 * is a typed handoff, never a resend.
 */
export function buildMealOrderSendForm(
  preview: MealOrderPreview,
  fresh: MealOrderDerivation,
): URLSearchParams {
  const changed: string[] = [];
  const pairs: Array<[string, unknown, unknown]> = [
    ["intent", fresh.preview.intent, preview.intent],
    ["originalAmount", fresh.preview.originalAmount, preview.originalAmount],
    ["bookingVersion", fresh.preview.bookingVersion, preview.bookingVersion],
    ["childId", fresh.preview.childId, preview.childId],
    ["childExternalId", fresh.preview.childExternalId, preview.childExternalId],
    ["parentAccountId", fresh.preview.parentAccountId, preview.parentAccountId],
    ["mealAccountId", fresh.preview.mealAccountId, preview.mealAccountId],
    ["date", fresh.preview.date, preview.date],
    ["mealTypeId", fresh.preview.mealTypeId, preview.mealTypeId],
    ["mealTypeName", fresh.preview.mealTypeName, preview.mealTypeName],
    ["variantId", fresh.preview.variantId, preview.variantId],
    ["variantName", fresh.preview.variantName, preview.variantName],
    ["price", fresh.preview.price, preview.price],
    ["priorBookingId", fresh.preview.priorBookingId, preview.priorBookingId],
    ["authenticatedAccountId", fresh.preview.authenticatedAccountId, preview.authenticatedAccountId],
    ["vppBenutzerId", fresh.technical.vppBenutzerId, preview.vppBenutzerId],
    ["orderKindId", fresh.technical.orderKindId, preview.orderKindId],
  ];
  for (const [label, freshValue, previewValue] of pairs) {
    if (freshValue !== previewValue) changed.push(label);
  }
  if (changed.length > 0) {
    throw new MealOrderChangedError(changed);
  }

  const order = {
    id: fresh.preview.priorBookingId,
    datum: fresh.preview.date,
    istAbbestellt: fresh.preview.intent === "cancel",
    istGast: false,
    kindId: fresh.preview.childId,
    kindKitaPlusId: fresh.preview.childExternalId,
    kindVppId: null,
    verpflegungskontoId: fresh.preview.mealAccountId,
    bezeichnung: fresh.preview.variantName,
    betrag: wireBetrag(fresh.preview.price),
    varianteId: fresh.preview.variantId,
    benutzerId: fresh.preview.intent === "book" ? fresh.technical.vppBenutzerId : null,
    abbestellerId: fresh.preview.intent === "cancel" ? fresh.technical.vppBenutzerId : null,
    vppTechInfos: fresh.technical.vppTechInfos,
    vppTechInfosSign: fresh.technical.vppTechInfosSign,
  };
  const form = new URLSearchParams();
  form.set("kindId", String(preview.childId));
  form.set("elternkontoId", String(preview.parentAccountId));
  form.set("bestellungen", JSON.stringify([order]));
  form.set("pin", "");
  return form;
}
