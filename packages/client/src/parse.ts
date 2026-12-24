import { UnexpectedResponseError } from "./errors.js";
import type {
  AttachmentRef,
  BoardPost,
  CalendarEntry,
  ChildSummary,
  FacilitiesAndChildren,
  FacilitySummary,
  InboxItem,
  InboxMessage,
  MealAccount,
  MealBooking,
  MealBookingState,
  MealDay,
  MealType,
  MealVariant,
  NamedGroup,
  ParentAccountSummary,
  AbsenceReport,
} from "./types.js";

export interface ParseContext {
  endpoint: string;
  status: number;
}

export interface ParsedList<T> {
  items: T[];
  total: number | null;
}

export function parseCalendarList(body: Record<string, unknown>, context: ParseContext): ParsedList<CalendarEntry> {
  const data = requiredArray(body.data, context, "data");
  return {
    items: data.map((value, index) => parseCalendarEntry(value, context, `data[${index}]`)),
    total: optionalTotal(body.total, context),
  };
}

export function parseBoardList(body: Record<string, unknown>, context: ParseContext): ParsedList<BoardPost> {
  const data = requiredArray(body.data, context, "data");
  return {
    items: data.map((value, index) => parseBoardPost(value, context, `data[${index}]`)),
    total: optionalTotal(body.total, context),
  };
}

export function parseInboxList(body: Record<string, unknown>, context: ParseContext): ParsedList<InboxItem> {
  const data = requiredArray(body.data, context, "data");
  return {
    items: data.map((value, index) => parseInboxItem(value, context, `data[${index}]`, 0)),
    total: optionalTotal(body.total, context),
  };
}

export function parseAccount(
  body: Record<string, unknown>,
  context: ParseContext,
): { id: number; raw: Record<string, unknown> } {
  const data = requiredRecord(body.data, context, "data");
  const id = requiredNumber(data.id, context, "data.id");
  return { id, raw: data };
}

export function parseFacilitiesAndChildren(
  body: Record<string, unknown>,
  context: ParseContext,
): Omit<FacilitiesAndChildren, "source"> {
  const childrenRaw = requiredArray(body.kinder, context, "kinder");
  const groups = parseNamedGroups(body.gruppen, context, "gruppen");
  const projectGroups = parseNamedGroups(body.projektgruppen, context, "projektgruppen");
  const facilities = new Map<number, FacilitySummary>();
  const parentAccounts = new Map<string, ParentAccountSummary>();
  const children: ChildSummary[] = [];

  childrenRaw.forEach((value, index) => {
    const path = `kinder[${index}]`;
    const child = requiredRecord(value, context, path);
    const id = requiredNumber(child.id, context, `${path}.id`);
    const parent = optionalRecord(child.elternkonto);
    const facility = parent ? optionalRecord(parent.einrichtung) : undefined;
    const facilityId =
      optionalNumber(child.einrichtungId, context, `${path}.einrichtungId`) ??
      (facility ? optionalNumber(facility.id, context, `${path}.elternkonto.einrichtung.id`) : null);
    const parentAccountId = parent ? optionalNumber(parent.id, context, `${path}.elternkonto.id`) : null;
    const facilitySummary = facility ? parseFacility(facility, context, `${path}.elternkonto.einrichtung`) : null;

    if (facilitySummary) facilities.set(facilitySummary.id, facilitySummary);
    if (parent) {
      const key = `${parentAccountId ?? "null"}:${facilityId ?? "null"}`;
      if (!parentAccounts.has(key)) {
        parentAccounts.set(key, { id: parentAccountId, facilityId, raw: parent });
      }
    }

    children.push({
      id,
      facilityId,
      parentAccountId,
      firstName: optionalString(child.vorname, context, `${path}.vorname`),
      vppActive: optionalBoolean(child.istVppAktiv, context, `${path}.istVppAktiv`),
      groupNames: groupNames(child.kindToGruppes, "gruppe", context, `${path}.kindToGruppes`),
      projectGroupNames: groupNames(
        child.kindToProjektgruppen,
        "projektgruppe",
        context,
        `${path}.kindToProjektgruppen`,
      ),
      facility: facilitySummary,
      raw: child,
    });
  });

  return {
    children,
    facilities: [...facilities.values()],
    parentAccounts: [...parentAccounts.values()],
    groups,
    projectGroups,
  };
}

export function parseAttachmentList(
  value: unknown,
  context: ParseContext,
  path: string,
): AttachmentRef[] {
  if (value === undefined || value === null) return [];
  const list = requiredArray(value, context, path);
  return list.map((item, index) => parseAttachment(item, context, `${path}[${index}]`));
}

/**
 * Meal plan and booking status per day. KitaPlus returns one `data` row per child; the row whose
 * `kindKitaPlusId` equals `childExternalId` is selected exactly — never the first row, never by
 * `kindId` — because the pinned fixtures show these are distinct id spaces. Zero or multiple
 * matches fail closed as an unexpected response; an empty `data` is a valid result without bookings.
 */
export function parseMealOrderData(
  body: Record<string, unknown>,
  childExternalId: number,
  context: ParseContext,
): { days: MealDay[]; row: Record<string, unknown> | null } {
  const data = requiredArray(body.data, context, "data");
  if (data.length === 0) return { days: [], row: null };
  const matches: Array<{ index: number; row: Record<string, unknown> }> = [];
  for (let index = 0; index < data.length; index += 1) {
    const row = requiredRecord(data[index], context, `data[${index}]`);
    if (row.kindKitaPlusId === childExternalId) matches.push({ index, row });
  }
  const selected = matches[0];
  if (!selected) {
    throw new UnexpectedResponseError(
      context.endpoint,
      context.status,
      "data contains no row whose kindKitaPlusId matches the requested child.",
    );
  }
  if (matches.length > 1) {
    throw new UnexpectedResponseError(
      context.endpoint,
      context.status,
      "data contains more than one row whose kindKitaPlusId matches the requested child.",
    );
  }
  const { index, row } = selected;
  const path = `data[${index}]`;
  const days = optionalArray(row.tage, context, `${path}.tage`);
  return {
    row,
    days: days.map((value, dayIndex) => parseMealDay(value, context, `${path}.tage[${dayIndex}]`)),
  };
}

export function parseMealAccounts(body: Record<string, unknown>, context: ParseContext): MealAccount[] {
  const data = requiredArray(body.data, context, "data");
  return data.map((value, index) => {
    const account = requiredRecord(value, context, `data[${index}]`);
    return {
      id: requiredNumber(account.id, context, `data[${index}].id`),
      isActive: optionalBoolean(account.istAktiv, context, `data[${index}].istAktiv`),
      balance: optionalDecimal(account.kontostand, context, `data[${index}].kontostand`),
      raw: account,
    };
  });
}

/**
 * Absence reports from `GET /abwesenheitsmeldung/getAbwesenheitsmeldungen`. The controller reads
 * a non-paginated store, so there is no `total` and an empty `data` is a valid, complete result.
 * Only the evidenced row fields are projected; absent identity references, dates and status stay
 * null instead of being guessed.
 */
export function parseAbsenceReports(body: Record<string, unknown>, context: ParseContext): AbsenceReport[] {
  const data = requiredArray(body.data, context, "data");
  return data.map((value, index) => {
    const path = `data[${index}]`;
    const report = requiredRecord(value, context, path);
    return {
      id: requiredNumber(report.id, context, `${path}.id`),
      reason: optionalChoiceNumber(report.grund, [1, 2, 3], context, `${path}.grund`),
      startDate: parseAbsenceDate(report.startdatum, context, `${path}.startdatum`),
      endDate: parseAbsenceDate(report.enddatum, context, `${path}.enddatum`),
      status: optionalChoiceNumber(report.status, [3, 4], context, `${path}.status`),
      childId: optionalReferenceId(report.kind, context, `${path}.kind`),
      facilityId: optionalReferenceId(report.einrichtung, context, `${path}.einrichtung`),
      raw: report,
    };
  });
}

/**
 * An evidenced absence day as `YYYY-MM-DD` (optionally `YYYY-MM-DDT00:00:00`) or German
 * `DD.MM.YYYY`, normalized to the strict existing local date. Missing or null stays null;
 * any other shape is unexpected and never guessed.
 */
function parseAbsenceDate(value: unknown, context: ParseContext, path: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new UnexpectedResponseError(context.endpoint, context.status, `${path} must be a string.`);
  }
  let day: string | undefined;
  const iso = /^(\d{4}-\d{2}-\d{2})(?:T00:00:00)?$/.exec(value);
  if (iso) {
    day = iso[1];
  } else {
    const german = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(value);
    if (german) day = `${german[3]}-${german[2]}-${german[1]}`;
  }
  if (!day || !isExistingCalendarDate(day)) {
    throw new UnexpectedResponseError(
      context.endpoint,
      context.status,
      `${path} must be a date as YYYY-MM-DD or DD.MM.YYYY.`,
    );
  }
  return day;
}

/** One of the documented enum numbers; absent or null stays null, anything else is unexpected. */
function optionalChoiceNumber<T extends number>(
  value: unknown,
  allowed: readonly T[],
  context: ParseContext,
  path: string,
): T | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !allowed.includes(value as T)) {
    throw new UnexpectedResponseError(
      context.endpoint,
      context.status,
      `${path} must be one of ${allowed.join(", ")}.`,
    );
  }
  return value as T;
}

/**
 * A reference to a child or facility. The evidenced shapes are a bare id and a record carrying
 * `id`; anything else is unexpected, never guessed.
 */
function optionalReferenceId(value: unknown, context: ParseContext, path: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new UnexpectedResponseError(context.endpoint, context.status, `${path} must be a number.`);
    }
    return value;
  }
  if (typeof value === "object" && !Array.isArray(value) && "id" in value) {
    return optionalNumber((value as Record<string, unknown>).id, context, `${path}.id`);
  }
  throw new UnexpectedResponseError(
    context.endpoint,
    context.status,
    `${path} must be a number or an object with an id.`,
  );
}

function parseMealDay(value: unknown, context: ParseContext, path: string): MealDay {
  const day = requiredRecord(value, context, path);
  const meals = offersArray(day.mahlzeitArten, context, `${path}.mahlzeitArten`);
  const closure = day.schliesstag == null
    ? null
    : requiredRecord(day.schliesstag, context, `${path}.schliesstag`);
  return {
    date: parseWireDate(day.datum, context, `${path}.datum`),
    ...(closure ? { orderingClosure: { reason: optionalString(closure.name, context, `${path}.schliesstag.name`) } } : {}),
    mealTypes:
      meals === null
        ? null
        : meals.map((meal, index) => parseMealType(meal, context, `${path}.mahlzeitArten[${index}]`)),
    raw: day,
  };
}

/**
 * An explicit null or empty list means KitaPlus reported no offers for this day or meal type.
 * A missing field is unknown coverage, returned as null, never proof of no offers. A present
 * non-null non-array value is a schema error.
 */
function offersArray(value: unknown, context: ParseContext, path: string): unknown[] | null {
  if (value === undefined) return null;
  if (value === null) return [];
  return requiredArray(value, context, path);
}

/**
 * A wire day value as `YYYY-MM-DD` or `YYYY-MM-DDT00:00:00`, normalized to the strict existing
 * date. Missing or null stays null; anything else is unexpected, never guessed.
 */
function parseWireDate(value: unknown, context: ParseContext, path: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new UnexpectedResponseError(context.endpoint, context.status, `${path} must be a string.`);
  }
  const match = /^(\d{4}-\d{2}-\d{2})(?:T00:00:00)?$/.exec(value);
  const day = match ? match[1] : undefined;
  if (!day || !isExistingCalendarDate(day)) {
    throw new UnexpectedResponseError(
      context.endpoint,
      context.status,
      `${path} must be a date as YYYY-MM-DD or YYYY-MM-DDT00:00:00.`,
    );
  }
  return day;
}

/**
 * Exact Gregorian calendar check for a `YYYY-MM-DD` string. Avoids the `Date.UTC` pitfall where
 * years 0001–0099 map to 1901–1999, so the accepted range really is 0001–9999.
 */
export function isExistingCalendarDate(value: string): boolean {
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (year < 1 || year > 9999 || month < 1 || month > 12) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day >= 1 && day <= (daysInMonth[month - 1] ?? 0);
}

function parseMealType(value: unknown, context: ParseContext, path: string): MealType {
  const mealType = requiredRecord(value, context, path);
  const variants = offersArray(mealType.varianten, context, `${path}.varianten`);
  const isOrderable = optionalBoolean(mealType.istBestellbar, context, `${path}.istBestellbar`);
  return {
    id: optionalNumber(mealType.id, context, `${path}.id`),
    name: optionalString(mealType.name, context, `${path}.name`),
    isOrderable,
    isCancellable: optionalBoolean(mealType.istAbbestellbar, context, `${path}.istAbbestellbar`),
    variants:
      variants === null
        ? null
        : variants.map((variant, index) =>
            parseMealVariant(variant, context, `${path}.varianten[${index}]`, isOrderable),
          ),
    raw: mealType,
  };
}

function parseMealVariant(
  value: unknown,
  context: ParseContext,
  path: string,
  mealTypeIsOrderable: boolean | null,
): MealVariant {
  const variant = requiredRecord(value, context, path);
  const id = optionalNumber(variant.id, context, `${path}.id`);
  const name = optionalString(variant.name, context, `${path}.name`);
  const price = optionalDecimal(variant.preis, context, `${path}.preis`);
  const isOrderable = optionalBoolean(variant.istBestellbar, context, `${path}.istBestellbar`);
  const isCancellable = optionalBoolean(variant.istAbbestellbar, context, `${path}.istAbbestellbar`);
  const { booking, bookingState } = parseMealBooking(
    variant.bestellung,
    { id, price, isOrderable },
    mealTypeIsOrderable,
    context,
    `${path}.bestellung`,
  );
  return {
    id,
    name,
    price,
    isOrderable,
    isCancellable,
    booking,
    bookingState,
    raw: variant,
  };
}

/**
 * A `bestellung` record is projected with `requiredRecord`; a corrupt value is never dropped.
 * An explicit null stays the distinct `none` state. An absent field derives `none` only on the
 * proven production shape: `GET /vpp/bestelldaten` omits `bestellung` on every unbooked day of
 * an otherwise complete reply (orderable meal type and variant, positive id, exact price) and
 * the PWA keys an unbooked variant off the presence of the object. Anywhere else — an
 * incomplete, ambiguous or unrecognized variant — an absence stays the conservative `unknown`
 * and is never read as proof that nothing is booked.
 */
function parseMealBooking(
  value: unknown,
  variant: { id: number | null; price: string | null; isOrderable: boolean | null },
  mealTypeIsOrderable: boolean | null,
  context: ParseContext,
  path: string,
): { booking: MealBooking | null; bookingState: MealBookingState } {
  if (value === undefined) {
    const provenUnbooked =
      mealTypeIsOrderable === true &&
      variant.isOrderable === true &&
      variant.id !== null &&
      Number.isInteger(variant.id) &&
      variant.id > 0 &&
      variant.price !== null;
    return { booking: null, bookingState: provenUnbooked ? "none" : "unknown" };
  }
  if (value === null) return { booking: null, bookingState: "none" };
  const booking = requiredRecord(value, context, path);
  return {
    booking: {
      isCancelled: optionalBoolean(booking.istAbbestellt, context, `${path}.istAbbestellt`),
      raw: booking,
    },
    bookingState: "booked",
  };
}

function parseCalendarEntry(value: unknown, context: ParseContext, path: string): CalendarEntry {
  const entry = requiredRecord(value, context, path);
  return {
    id: requiredNumber(entry.id, context, `${path}.id`),
    facilityId: optionalNumber(entry.einrichtungId, context, `${path}.einrichtungId`),
    name: optionalString(entry.name, context, `${path}.name`),
    startsAt: optionalString(entry.startdatum, context, `${path}.startdatum`),
    endsAt: optionalString(entry.enddatum, context, `${path}.enddatum`),
    isClosureDay: optionalBoolean(entry.istSchliesstag, context, `${path}.istSchliesstag`),
    isHoliday: optionalBoolean(entry.istFeiertag, context, `${path}.istFeiertag`),
    description: optionalString(entry.beschreibung, context, `${path}.beschreibung`),
    raw: entry,
  };
}

function parseBoardPost(value: unknown, context: ParseContext, path: string): BoardPost {
  const post = requiredRecord(value, context, path);
  return {
    id: requiredNumber(post.id, context, `${path}.id`),
    facilityId: optionalNumber(post.einrichtungId, context, `${path}.einrichtungId`),
    projectGroupId: optionalNumber(post.projektgruppeId, context, `${path}.projektgruppeId`),
    date: optionalString(post.datum, context, `${path}.datum`),
    title: optionalString(post.titel, context, `${path}.titel`),
    text: optionalString(post.text, context, `${path}.text`),
    endsAt: optionalString(post.ende, context, `${path}.ende`),
    attachments: parseAttachmentList(post.anhaenge, context, `${path}.anhaenge`),
    raw: post,
  };
}

function parseInboxItem(value: unknown, context: ParseContext, path: string, depth: number): InboxItem {
  if (depth > 20) {
    throw new UnexpectedResponseError(context.endpoint, context.status, `${path} is nested too deeply.`);
  }
  const item = requiredRecord(value, context, path);
  const messageValue = optionalRecord(item.nachricht);
  const followUpsValue = item.unterNachrichtToEmpfaengerList;
  let followUps: InboxItem[] = [];
  if (followUpsValue !== undefined && followUpsValue !== null) {
    const list = requiredArray(followUpsValue, context, `${path}.unterNachrichtToEmpfaengerList`);
    followUps = list.map((entry, index) =>
      parseInboxItem(entry, context, `${path}.unterNachrichtToEmpfaengerList[${index}]`, depth + 1),
    );
  }
  return {
    id: requiredNumber(item.id, context, `${path}.id`),
    kindId: optionalNumber(item.kindId, context, `${path}.kindId`),
    initialId: optionalNumber(item.initialId, context, `${path}.initialId`),
    nextId: optionalNumber(item.nextId, context, `${path}.nextId`),
    readAt: optionalString(item.abrufDatum, context, `${path}.abrufDatum`),
    answered: optionalBoolean(item.istBeantwortet, context, `${path}.istBeantwortet`),
    deleted: optionalBoolean(item.istGeloescht, context, `${path}.istGeloescht`),
    refused: optionalBoolean(item.istVerweigert, context, `${path}.istVerweigert`),
    status: optionalNumber(item.status, context, `${path}.status`),
    message: messageValue ? parseInboxMessage(messageValue, context, `${path}.nachricht`) : null,
    followUps,
    raw: item,
  };
}

function parseInboxMessage(value: Record<string, unknown>, context: ParseContext, path: string): InboxMessage {
  return {
    id: requiredNumber(value.id, context, `${path}.id`),
    facilityId: optionalNumber(value.einrichtungId, context, `${path}.einrichtungId`),
    initialId: optionalNumber(value.initialId, context, `${path}.initialId`),
    previousId: optionalNumber(value.previousId, context, `${path}.previousId`),
    date: optionalString(value.datum, context, `${path}.datum`),
    title: optionalString(value.titel, context, `${path}.titel`),
    text: optionalString(value.text, context, `${path}.text`),
    requiresConfirmation: optionalBoolean(
      value.istBestaetigungspflichtig,
      context,
      `${path}.istBestaetigungspflichtig`,
    ),
    type: optionalNumber(value.typ, context, `${path}.typ`),
    allowParentReply: optionalBoolean(value.erlaubeAntwortEltern, context, `${path}.erlaubeAntwortEltern`),
    replyDeadline: optionalString(value.rueckmeldefrist, context, `${path}.rueckmeldefrist`),
    attachments: parseAttachmentList(value.anhaenge, context, `${path}.anhaenge`),
    raw: value,
  };
}

function parseAttachment(value: unknown, context: ParseContext, path: string): AttachmentRef {
  const attachment = requiredRecord(value, context, path);
  return {
    id: requiredNumber(attachment.id, context, `${path}.id`),
    name: optionalString(attachment.name, context, `${path}.name`),
    extension: optionalString(attachment.endung, context, `${path}.endung`),
    mimeType: optionalString(attachment.mimeType, context, `${path}.mimeType`),
    isAvailable: optionalBoolean(attachment.istDateiVorhanden, context, `${path}.istDateiVorhanden`),
    raw: attachment,
  };
}

function parseFacility(value: Record<string, unknown>, context: ParseContext, path: string): FacilitySummary {
  const stammdaten = optionalRecord(value.currentStammdaten);
  return {
    id: requiredNumber(value.id, context, `${path}.id`),
    externalId: optionalNumber(value.idExtern, context, `${path}.idExtern`),
    name: stammdaten ? optionalString(stammdaten.name, context, `${path}.currentStammdaten.name`) : null,
    postInboxActive: optionalBoolean(value.istPosteingangAktiv, context, `${path}.istPosteingangAktiv`),
    calendarActive: optionalBoolean(value.istKalenderAktiv, context, `${path}.istKalenderAktiv`),
    vppActive: optionalBoolean(value.istVppAktiv, context, `${path}.istVppAktiv`),
    raw: value,
  };
}

function parseNamedGroups(value: unknown, context: ParseContext, path: string): NamedGroup[] {
  if (value === undefined || value === null) return [];
  const list = requiredArray(value, context, path);
  return list.map((entry, index) => {
    const groupPath = `${path}[${index}]`;
    const group = requiredRecord(entry, context, groupPath);
    return {
      id: requiredNumber(group.id, context, `${groupPath}.id`),
      name: optionalString(group.name, context, `${groupPath}.name`),
      raw: group,
    };
  });
}

function groupNames(
  value: unknown,
  key: "gruppe" | "projektgruppe",
  context: ParseContext,
  path: string,
): string[] {
  if (value === undefined || value === null) return [];
  const list = requiredArray(value, context, path);
  const names: string[] = [];
  for (const [index, entry] of list.entries()) {
    const link = requiredRecord(entry, context, `${path}[${index}]`);
    const group = optionalRecord(link[key]);
    const name = group ? optionalString(group.name, context, `${path}[${index}].${key}.name`) : null;
    const trimmed = name?.trim();
    if (trimmed) names.push(trimmed);
  }
  return names;
}

function requiredArray(value: unknown, context: ParseContext, path: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new UnexpectedResponseError(context.endpoint, context.status, `${path} must be an array.`);
  }
  return value;
}

function requiredRecord(value: unknown, context: ParseContext, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new UnexpectedResponseError(context.endpoint, context.status, `${path} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function optionalRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function optionalArray(value: unknown, context: ParseContext, path: string): unknown[] {
  if (value === undefined || value === null) return [];
  return requiredArray(value, context, path);
}

function requiredNumber(value: unknown, context: ParseContext, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new UnexpectedResponseError(context.endpoint, context.status, `${path} must be a number.`);
  }
  return value;
}

function optionalNumber(value: unknown, context: ParseContext, path: string): number | null {
  if (value === undefined || value === null) return null;
  return requiredNumber(value, context, path);
}

function optionalString(value: unknown, context: ParseContext, path: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new UnexpectedResponseError(context.endpoint, context.status, `${path} must be a string.`);
  }
  return value;
}

function optionalBoolean(value: unknown, context: ParseContext, path: string): boolean | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "boolean") {
    throw new UnexpectedResponseError(context.endpoint, context.status, `${path} must be a boolean.`);
  }
  return value;
}

/**
 * A decimal value exactly as KitaPlus sent it, for example `"25.00"` or `"0.00"`. The string is
 * kept verbatim; a value that is not a decimal string is an unexpected response, not a guess.
 */
function optionalDecimal(value: unknown, context: ParseContext, path: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !/^-?\d+(?:\.\d+)?$/.test(value)) {
    throw new UnexpectedResponseError(context.endpoint, context.status, `${path} must be a decimal string.`);
  }
  return value;
}

function optionalTotal(value: unknown, context: ParseContext): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new UnexpectedResponseError(context.endpoint, context.status, "total must be a non-negative integer.");
  }
  return value;
}
