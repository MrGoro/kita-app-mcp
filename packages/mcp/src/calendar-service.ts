/**
 * P3 calendar service: the business operation behind the planned `kita_list_events`
 * tool and the `kitaplus events` CLI command. CLI and MCP will expose this same
 * operation, so the result contract lives here and not in either surface.
 *
 * It reads public `getCalendarPage` results to preserve successful pages when a later
 * request fails. An empty page or a consistent `total` can prove the end of a month.
 *
 * Domain assumptions (month overflow, all-day boundary, DST wall-clock resolution) are
 * documented with their sources in docs/tool-schnittstelle.md and marked in the result
 * (`coverage.assumptions`, `items[].assumptions`).
 */

import { InvalidInputError, KitaPlusConfigError } from "kitaplus-client";
import type { CalendarEntry, KitaPlusClient } from "kitaplus-client";

export const CALENDAR_TIME_ZONE = "Europe/Berlin";
export const MAX_CALENDAR_WINDOW_DAYS = 93;
const CALENDAR_ENDPOINT = "/termin/getTermine";
const DEFAULT_MAX_PAGES_PER_MONTH = 10;
const DEFAULT_PAGE_LIMIT = 100;
const DAY_MS = 86_400_000;

export type CalendarEventTypeFilter = "event" | "closure" | "holiday";

export interface ListCalendarEventsRequest {
  /** First day of the window, `YYYY-MM-DD` in Europe/Berlin, inclusive. */
  from: string;
  /** Last day of the window, `YYYY-MM-DD` in Europe/Berlin, inclusive. */
  to: string;
  /** Optional filter. `event` means neither closure nor holiday is marked. */
  type?: CalendarEventTypeFilter | null;
}

export interface CalendarServiceOptions {
  /** Upper bound for page fetches of one month. Default 10 (1000 entries at limit 100). */
  maxPagesPerMonth?: number;
  /** Page size for `/termin/getTermine`. Default 100, the client maximum. */
  pageLimit?: number;
  /** Injectable clock for `asOf`. */
  now?: () => number;
}

/** Assumption flags on a single item; see docs/tool-schnittstelle.md. */
export type CalendarItemAssumption =
  | "all-day-boundary-assumed"
  | "date-only-treated-as-all-day"
  | "end-missing"
  | "end-before-start"
  | "dst-gap-shifted-forward"
  | "dst-ambiguous-first-occurrence";

export interface CalendarEventItem {
  /** Stable source reference within the parent profile: `calendar:<facilityId>:<entryId>`. */
  reference: string;
  facilityId: number | null;
  entryId: number;
  title: string | null;
  /** `closure` and `holiday` are separate source features; an entry marked as both is reported as `closure` here but matches both filters. */
  category: "event" | "closure" | "holiday";
  isClosureDay: boolean | null;
  isHoliday: boolean | null;
  allDay: boolean;
  /** Inclusive first calendar day in Europe/Berlin. */
  startDate: string;
  /** Inclusive last calendar day in Europe/Berlin. */
  endDate: string;
  /** ISO timestamp with a reliable UTC offset, e.g. `2026-06-14T14:00:00+02:00`. Only for timed entries. */
  start: string | null;
  /** ISO timestamp with a reliable UTC offset. Only for timed entries. */
  end: string | null;
  /** Raw `startdatum` as delivered by KitaPlus. */
  sourceStart: string | null;
  /** Raw `enddatum` as delivered by KitaPlus. */
  sourceEnd: string | null;
  /** Month page the entry was first seen on. */
  source: { endpoint: string; year: number; month: number };
  assumptions: CalendarItemAssumption[];
}

export type CalendarMonthStatus = "complete" | "partial" | "failed";

export interface CalendarMonthCoverage {
  year: number;
  month: number;
  /** `window` months cover the requested range, `boundary` months catch entries that start outside it but overlap it. */
  role: "window" | "boundary";
  status: CalendarMonthStatus;
  /** `null` when the end of the month was verified. */
  reason: string | null;
  pages: number;
  /** Entries seen for this month after per-facility deduplication. */
  entries: number;
}

export interface CalendarCoverageAssumption {
  code: string;
  detail: string;
}

export interface CalendarCoverage {
  requested: {
    from: string;
    to: string;
    timeZone: typeof CALENDAR_TIME_ZONE;
    filter: CalendarEventTypeFilter | null;
    maxDays: number;
  };
  /** Coverage of the queried month pages and the entries they produced. */
  status: "complete" | "partial";
  /** It is unverified whether KitaPlus lists every overlapping event in these months. */
  overlapCoverage: "unverified";
  months: CalendarMonthCoverage[];
  assumptions: CalendarCoverageAssumption[];
}

export interface CalendarWarning {
  code: string;
  message: string;
  /** Executable next step for the assistant or the user. */
  action: string | null;
  year?: number;
  month?: number;
}

export interface ListCalendarEventsResult {
  items: CalendarEventItem[];
  /** Fetch completion time as UTC ISO timestamp. */
  asOf: string;
  coverage: CalendarCoverage;
  /**
   * Always `null` for this operation: the window is refetched as a whole and the
   * service consumes the source pagination internally, so there is no genuine
   * continuation for the caller. Partial coverage names its next step in `warnings`.
   */
  nextCursor: null;
  warnings: CalendarWarning[];
}

interface WindowBounds {
  from: string;
  to: string;
  type: CalendarEventTypeFilter | null;
  fromStartMs: number;
  toExclusiveMs: number;
}

interface PlannedMonth {
  year: number;
  month: number;
  role: "window" | "boundary";
}

interface CollectedEntry {
  entry: CalendarEntry;
  year: number;
  month: number;
}

interface SourceTimestamp {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  hasTime: boolean;
}

interface ZonedInstant {
  instantMs: number;
  offsetMinutes: number;
  status: "ok" | "gap" | "ambiguous";
}

const BERLIN_FORMAT = new Intl.DateTimeFormat("en-US", {
  timeZone: CALENDAR_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

export class CalendarService {
  readonly #client: KitaPlusClient;
  readonly #maxPagesPerMonth: number;
  readonly #pageLimit: number;
  readonly #now: () => number;

  constructor(client: KitaPlusClient, options: CalendarServiceOptions = {}) {
    this.#client = client;
    this.#maxPagesPerMonth = boundedInteger(
      options.maxPagesPerMonth,
      DEFAULT_MAX_PAGES_PER_MONTH,
      1,
      1_000,
      "maxPagesPerMonth",
    );
    this.#pageLimit = boundedInteger(options.pageLimit, DEFAULT_PAGE_LIMIT, 1, 100, "pageLimit");
    this.#now = options.now ?? Date.now;
  }

  /**
   * List events, closure days and holidays whose range overlaps the inclusive window.
   * Invalid dates, a wrong filter or an oversized window throw `InvalidInputError`
   * before any request is sent. A fetch that failed for every month rethrows the first
   * typed client error; a single failed month keeps the proven results as a partial answer.
   */
  async listEvents(request: ListCalendarEventsRequest): Promise<ListCalendarEventsResult> {
    const window = parseWindow(request);
    const months = planMonths(window);
    const warnings: CalendarWarning[] = [];
    const monthCoverages: CalendarMonthCoverage[] = [];
    const collected = new Map<string, CollectedEntry>();
    let fetchedAnyMonth = false;
    let firstError: unknown;

    for (const planned of months) {
      try {
        const month = await this.#collectMonth(planned);
        fetchedAnyMonth = true;
        monthCoverages.push(month.coverage);
        for (const item of month.entries) {
          const key = `${item.entry.facilityId ?? "null"}:${item.entry.id}`;
          if (!collected.has(key)) collected.set(key, item);
        }
        if (month.coverage.status !== "complete") {
          warnings.push(...monthWarnings(planned, month.coverage));
        }
      } catch (error) {
        firstError ??= error;
        monthCoverages.push({
          year: planned.year,
          month: planned.month,
          role: planned.role,
          status: "failed",
          reason: `fetch-failed:${errorCodeOf(error)}`,
          pages: 0,
          entries: 0,
        });
        warnings.push({
          code: "month-fetch-failed",
          message: `KitaPlus did not deliver month ${monthLabel(planned.year, planned.month)} (${errorCodeOf(error)}).`,
          action: "Repeat the call; the window stays partial until this month is delivered.",
          year: planned.year,
          month: planned.month,
        });
      }
    }

    // A fetch that failed as a whole must stay an error, not an empty success.
    if (!fetchedAnyMonth && firstError !== undefined) throw firstError;

    const items: CalendarEventItem[] = [];
    let skippedEntries = false;
    for (const item of collected.values()) {
      const built = buildItem(item, window);
      if (built.warning) {
        warnings.push(built.warning);
        skippedEntries = true;
      }
      if (built.item && matchesFilter(built.item, window.type)) items.push(built.item);
    }
    items.sort(compareItems);

    return {
      items,
      asOf: new Date(this.#now()).toISOString(),
      coverage: buildCoverage(window, monthCoverages, items, skippedEntries),
      nextCursor: null,
      warnings,
    };
  }

  /**
   * Fetch one month page by page until its end is proven. The end is proven when the
   * announced `total` was consumed or an empty page ended the list. A page limit or a
   * repeated page stops the month as `partial` without claiming completeness.
   */
  async #collectMonth(planned: PlannedMonth): Promise<{
    coverage: CalendarMonthCoverage;
    entries: CollectedEntry[];
  }> {
    const { year, month } = planned;
    const seen = new Set<string>();
    const entries: CollectedEntry[] = [];
    let start = 0;
    let received = 0;
    let pages = 0;
    let total: number | null = null;
    let endProven = false;
    let reason: string | null = null;

    for (;;) {
      let page;
      try {
        page = await this.#client.getCalendarPage(year, month, { start, limit: this.#pageLimit });
      } catch (error) {
        if (pages === 0) throw error;
        reason = `fetch-failed:${errorCodeOf(error)}`;
        break;
      }
      pages += 1;
      const totalChanged = total !== null && page.page.total !== null && total !== page.page.total;
      total ??= page.page.total;
      const returned = page.items.length;
      let fresh = 0;
      for (const entry of page.items) {
        const key = `${entry.facilityId ?? "null"}:${entry.id}`;
        if (!seen.has(key)) {
          seen.add(key);
          entries.push({ entry, year, month });
          fresh += 1;
        }
      }
      received += returned;

      if (totalChanged || (total !== null && (received > total || (returned === 0 && received < total)))) {
        reason = "inconsistent-total";
        break;
      }
      if (returned > 0 && fresh === 0) {
        reason = "repeated-page";
        break;
      }
      if (returned === 0 || received === total) {
        endProven = true;
        break;
      }
      if (pages >= this.#maxPagesPerMonth) {
        reason = "page-limit";
        break;
      }
      start += returned;
    }

    return {
      coverage: {
        year,
        month,
        role: planned.role,
        status: endProven && reason === null ? "complete" : "partial",
        reason,
        pages,
        entries: entries.length,
      },
      entries,
    };
  }
}

// ---------------------------------------------------------------------------
// Window validation and month planning
// ---------------------------------------------------------------------------

function parseWindow(request: ListCalendarEventsRequest): WindowBounds {
  const from = parseCalendarDate(request.from, "from");
  const to = parseCalendarDate(request.to, "to");
  const [fromYear, fromMonth, fromDay] = ymdParts(from);
  const [toYear, toMonth, toDay] = ymdParts(to);
  const fromDays = Math.floor(Date.UTC(fromYear, fromMonth - 1, fromDay) / DAY_MS);
  const toDays = Math.floor(Date.UTC(toYear, toMonth - 1, toDay) / DAY_MS);
  if (fromDays > toDays) {
    throw new InvalidInputError(`"from" (${from}) must not be after "to" (${to}).`);
  }
  const days = toDays - fromDays + 1;
  if (days > MAX_CALENDAR_WINDOW_DAYS) {
    throw new InvalidInputError(
      `The calendar window must not exceed ${MAX_CALENDAR_WINDOW_DAYS} inclusive days in ${CALENDAR_TIME_ZONE}; ${days} were requested. Split the range into several calls.`,
    );
  }
  const type = request.type ?? null;
  if (type !== null && type !== "event" && type !== "closure" && type !== "holiday") {
    throw new InvalidInputError(`"type" must be one of "event", "closure" or "holiday".`);
  }
  const nextDay = new Date(Date.UTC(toYear, toMonth - 1, toDay + 1));
  return {
    from,
    to,
    type,
    fromStartMs: wallTimeToInstant([fromYear, fromMonth, fromDay, 0, 0, 0]).instantMs,
    toExclusiveMs: wallTimeToInstant([
      nextDay.getUTCFullYear(), nextDay.getUTCMonth() + 1, nextDay.getUTCDate(), 0, 0, 0,
    ]).instantMs,
  };
}

function parseCalendarDate(value: unknown, field: string): string {
  if (
    typeof value !== "string" ||
    !/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(value)
  ) {
    throw new InvalidInputError(`"${field}" must be a date in YYYY-MM-DD format.`);
  }
  const [year, month, day] = ymdParts(value);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    throw new InvalidInputError(`"${field}" (${value}) is not a real calendar date.`);
  }
  return value;
}

function ymdParts(value: string): [number, number, number] {
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  return [year, month, day];
}

function planMonths(window: WindowBounds): PlannedMonth[] {
  const [fromYear, fromMonth] = ymdParts(window.from);
  const [toYear, toMonth] = ymdParts(window.to);
  const windowMonths: PlannedMonth[] = [];
  let year = fromYear;
  let month = fromMonth;
  while (year * 100 + month <= toYear * 100 + toMonth) {
    windowMonths.push({ year, month, role: "window" });
    ({ year, month } = shiftMonth(year, month, 1));
  }
  const before = shiftMonth(fromYear, fromMonth, -1);
  const after = shiftMonth(toYear, toMonth, 1);
  if (before.year < 1 || after.year > 9999) {
    throw new InvalidInputError(
      "The calendar window plus its boundary months exceeds the supported year range.",
    );
  }
  return [{ ...before, role: "boundary" }, ...windowMonths, { ...after, role: "boundary" }];
}

function shiftMonth(year: number, month: number, delta: number): { year: number; month: number } {
  const total = year * 12 + (month - 1) + delta;
  return { year: Math.floor(total / 12), month: (total % 12) + 1 };
}

function monthLabel(year: number, month: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}`;
}

// ---------------------------------------------------------------------------
// Item building: all-day data, overlaps, filters, assumptions
// ---------------------------------------------------------------------------

function buildItem(
  item: CollectedEntry,
  window: WindowBounds,
): { item: CalendarEventItem | null; warning: CalendarWarning | null } {
  const entry = item.entry;
  const start = parseSourceTimestamp(entry.startsAt);
  if (!start) {
    return {
      item: null,
      warning: {
        code: "entry-dates-unparseable",
        message: `Calendar entry ${entry.facilityId ?? "unknown-facility"}/${entry.id} has an unreadable start date and was excluded.`,
        action: "Verify the entry in the KitaPlus app.",
      },
    };
  }
  const end = parseSourceTimestamp(entry.endsAt);
  const range = buildRange(start, end);

  const overlaps = range.startInstant === null || range.endInstant === null
    ? range.startDate <= window.to && range.endDate >= window.from
    : range.startInstant < window.toExclusiveMs &&
      (range.startInstant === range.endInstant
        ? range.startInstant >= window.fromStartMs
        : range.endInstant > window.fromStartMs);
  if (!overlaps) return { item: null, warning: null };

  const category =
    entry.isClosureDay === true ? "closure" : entry.isHoliday === true ? "holiday" : "event";
  return {
    item: {
      reference: `calendar:${entry.facilityId ?? "null"}:${entry.id}`,
      facilityId: entry.facilityId,
      entryId: entry.id,
      title: entry.name,
      category,
      isClosureDay: entry.isClosureDay,
      isHoliday: entry.isHoliday,
      allDay: range.allDay,
      startDate: range.startDate,
      endDate: range.endDate,
      start: range.startText,
      end: range.endText,
      sourceStart: entry.startsAt,
      sourceEnd: entry.endsAt,
      source: { endpoint: CALENDAR_ENDPOINT, year: item.year, month: item.month },
      assumptions: range.assumptions,
    },
    warning: null,
  };
}

interface BuiltRange {
  allDay: boolean;
  startDate: string;
  endDate: string;
  /** Only set for timed ranges; a timed range always has both instants. */
  startInstant: number | null;
  endInstant: number | null;
  /** ISO timestamp with reliable UTC offset; only set for timed ranges. */
  startText: string | null;
  endText: string | null;
  assumptions: CalendarItemAssumption[];
}

/**
 * Turn the raw KitaPlus timestamps into a normalized range. All-day data stays
 * calendar dates; timed data resolves to instants with a reliable Europe/Berlin
 * offset. Unproven interpretations are flagged in `assumptions` (see docs).
 */
function buildRange(start: SourceTimestamp, end: SourceTimestamp | null): BuiltRange {
  const assumptions: CalendarItemAssumption[] = [];

  if (!start.hasTime) {
    // A date without a time component is calendar data (assumption, see docs).
    const startDate = dateKey(start);
    let endDate = end ? dateKey(end) : startDate;
    if (endDate < startDate) {
      assumptions.push("end-before-start");
      endDate = startDate;
    }
    return {
      allDay: true,
      startDate,
      endDate,
      startInstant: null,
      endInstant: null,
      startText: null,
      endText: null,
      assumptions: [...assumptions, "date-only-treated-as-all-day"],
    };
  }

  if (start.hour === 0 && start.minute === 0 && start.second === 0 && end) {
    // Midnight starts follow the documented all-day heuristics (see docs).
    const startDate = dateKey(start);
    if (end.hour === 0 && end.minute === 0 && end.second === 0) {
      let endDate = startDate;
      if (dateKey(end) > startDate) {
        // Midnight to midnight spans whole days; the end is exclusive.
        endDate = addDays(dateKey(end), -1);
      } else if (dateKey(end) < startDate) {
        assumptions.push("end-before-start");
      }
      return {
        allDay: true,
        startDate,
        endDate,
        startInstant: null,
        endInstant: null,
        startText: null,
        endText: null,
        assumptions: [...assumptions, "all-day-boundary-assumed"],
      };
    }
    if (end.hour === 23 && end.minute === 59) {
      const endDay = dateKey(end);
      let endDate = endDay;
      if (endDay < startDate) {
        assumptions.push("end-before-start");
        endDate = startDate;
      }
      return {
        allDay: true,
        startDate,
        endDate,
        startInstant: null,
        endInstant: null,
        startText: null,
        endText: null,
        assumptions: [...assumptions, "all-day-boundary-assumed"],
      };
    }
    // Midnight start with a daytime end stays timed.
  }

  if (start.hour === 0 && start.minute === 0 && start.second === 0 && !end) {
    // A bare midnight start with no end is treated as all-day for that day.
    const startDate = dateKey(start);
    return {
      allDay: true,
      startDate,
      endDate: startDate,
      startInstant: null,
      endInstant: null,
      startText: null,
      endText: null,
      assumptions: [...assumptions, "all-day-boundary-assumed", "end-missing"],
    };
  }

  const startZoned = wallTimeToInstant([start.year, start.month, start.day, start.hour, start.minute, start.second]);
  if (startZoned.status === "gap") assumptions.push("dst-gap-shifted-forward");
  if (startZoned.status === "ambiguous") assumptions.push("dst-ambiguous-first-occurrence");
  const startInstant = startZoned.instantMs;
  const startText = formatZoned(startZoned);
  const startDate = dateKeyFromInstant(startInstant);

  if (!end) {
    assumptions.push("end-missing");
    return {
      allDay: false,
      startDate,
      endDate: startDate,
      startInstant,
      endInstant: startInstant,
      startText,
      endText: startText,
      assumptions,
    };
  }

  const endZoned = wallTimeToInstant([end.year, end.month, end.day, end.hour, end.minute, end.second]);
  if (endZoned.status === "gap") assumptions.push("dst-gap-shifted-forward");
  if (endZoned.status === "ambiguous") assumptions.push("dst-ambiguous-first-occurrence");
  const endBeforeStart = endZoned.instantMs < startInstant;
  if (endBeforeStart) assumptions.push("end-before-start");
  const endInstant = endBeforeStart ? startInstant : endZoned.instantMs;
  return {
    allDay: false,
    startDate,
    endDate: dateKeyFromInstant(endInstant > startInstant ? endInstant - 1_000 : endInstant),
    startInstant,
    endInstant,
    startText,
    endText: endBeforeStart ? startText : formatZoned(endZoned),
    assumptions,
  };
}

function matchesFilter(item: CalendarEventItem, type: CalendarEventTypeFilter | null): boolean {
  if (type === "closure") return item.isClosureDay === true;
  if (type === "holiday") return item.isHoliday === true;
  if (type === "event") return item.isClosureDay !== true && item.isHoliday !== true;
  return true;
}

/** Stable order: start, end, facility, entry id. All-day entries sort by their calendar date. */
function compareItems(left: CalendarEventItem, right: CalendarEventItem): number {
  const dateOrder = left.startDate.localeCompare(right.startDate);
  if (dateOrder !== 0) return dateOrder;
  if (left.allDay !== right.allDay) return left.allDay ? -1 : 1;
  if (left.start && right.start) {
    const timeOrder = Date.parse(left.start) - Date.parse(right.start);
    if (timeOrder !== 0) return timeOrder;
  }
  const leftEnd = left.endDate.localeCompare(right.endDate);
  if (leftEnd !== 0) return leftEnd;
  const leftFacility = left.facilityId ?? -1;
  const rightFacility = right.facilityId ?? -1;
  if (leftFacility !== rightFacility) return leftFacility - rightFacility;
  return left.entryId - right.entryId;
}

function parseSourceTimestamp(value: string | null): SourceTimestamp | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  const hour = match[4] === undefined ? 0 : Number(match[4]);
  const minute = match[5] === undefined ? 0 : Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  if (hour > 23 || minute > 59 || second > 59) return null;
  return { year, month, day, hour, minute, second, hasTime: match[4] !== undefined };
}

// ---------------------------------------------------------------------------
// Coverage assembly
// ---------------------------------------------------------------------------

function monthWarnings(
  planned: PlannedMonth,
  coverage: CalendarMonthCoverage,
): CalendarWarning[] {
  if (coverage.status === "complete") return [];
  if (coverage.reason === "page-limit") {
    return [
      {
        code: "month-page-limit",
        message: `Month ${monthLabel(planned.year, planned.month)} stopped at the page limit; its end is not proven.`,
        action: "Verify the affected month in the KitaPlus app.",
        year: planned.year,
        month: planned.month,
      },
    ];
  }
  if (coverage.reason === "repeated-page") {
    return [
      {
        code: "month-repeated-page",
        message: `Month ${monthLabel(planned.year, planned.month)} repeated a page; its end is not proven.`,
        action: "Repeat the call or verify the month manually in the KitaPlus app.",
        year: planned.year,
        month: planned.month,
      },
    ];
  }
  if (coverage.reason === "inconsistent-total") {
    return [{
      code: "month-inconsistent-total",
      message: `Month ${monthLabel(planned.year, planned.month)} reported conflicting page totals.`,
      action: "Repeat the call or verify the month in the KitaPlus app.",
      year: planned.year,
      month: planned.month,
    }];
  }
  return [
    {
      code: "month-incomplete",
      message: `Month ${monthLabel(planned.year, planned.month)} is incomplete (${coverage.reason ?? "unknown"}).`,
      action: "Repeat the call; the window stays partial until this month is proven.",
      year: planned.year,
      month: planned.month,
    },
  ];
}

function buildCoverage(
  window: WindowBounds,
  monthCoverages: CalendarMonthCoverage[],
  items: CalendarEventItem[],
  skippedEntries: boolean,
): CalendarCoverage {
  const months = monthCoverages;
  const assumptions: CalendarCoverageAssumption[] = [
    {
      code: "month-overflow",
      detail:
        "The window months plus one boundary month on each side are fetched. It is unproven whether KitaPlus lists an entry on every month page it overlaps; an entry that started further back and still overlaps the window can be missed. Source: docs/kitaplus-api.md (Home Assistant fetches the current and the following month).",
    },
  ];
  if (items.some((item) => item.assumptions.some(isAllDayAssumption))) {
    assumptions.push({
      code: "all-day-boundary",
      detail:
        "All-day entries were recognized by the documented midnight/23:59 heuristics; the exact all-day boundary is unproven and flagged per item. Source: docs/kitaplus-api.md (Home Assistant interprets midnight-to-midnight or 23:59 as all-day).",
    });
  }
  if (items.some((item) => item.assumptions.some(isDstAssumption))) {
    assumptions.push({
      code: "dst-wall-clock",
      detail:
        "A nonexistent local time was shifted forward and a repeated local time used its first occurrence; affected items are flagged. Source: docs/tool-schnittstelle.md (calendar assumptions).",
    });
  }
  return {
    requested: {
      from: window.from,
      to: window.to,
      timeZone: CALENDAR_TIME_ZONE,
      filter: window.type,
      maxDays: MAX_CALENDAR_WINDOW_DAYS,
    },
    status: !skippedEntries && months.every((coverage) => coverage.status === "complete") ? "complete" : "partial",
    overlapCoverage: "unverified",
    months,
    assumptions,
  };
}

function isAllDayAssumption(assumption: CalendarItemAssumption): boolean {
  return (
    assumption === "all-day-boundary-assumed" ||
    assumption === "date-only-treated-as-all-day" ||
    assumption === "end-missing"
  );
}

function isDstAssumption(assumption: CalendarItemAssumption): boolean {
  return (
    assumption === "dst-gap-shifted-forward" || assumption === "dst-ambiguous-first-occurrence"
  );
}

// ---------------------------------------------------------------------------
// Europe/Berlin wall-clock handling
// ---------------------------------------------------------------------------

/**
 * Resolve a Europe/Berlin wall-clock time to an instant with a reliable UTC offset.
 * A nonexistent time (spring-forward gap) is shifted forward and reported with the
 * offset in effect afterwards. A repeated time (fall-back) uses its first occurrence.
 */
function wallTimeToInstant(parts: [number, number, number, number, number, number]): ZonedInstant {
  const [year, month, day, hour, minute, second] = parts;
  const asUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  const offsets = new Set<number>([
    offsetMinutesAt(asUtc - DAY_MS),
    offsetMinutesAt(asUtc),
    offsetMinutesAt(asUtc + DAY_MS),
  ]);
  const valid: { instantMs: number; offsetMinutes: number }[] = [];
  for (const offset of offsets) {
    const instantMs = asUtc - offset * 60_000;
    if (sameWallClock(instantMs, parts)) valid.push({ instantMs, offsetMinutes: offset });
  }
  if (valid.length === 1) {
    return { ...valid[0] as { instantMs: number; offsetMinutes: number }, status: "ok" };
  }
  if (valid.length > 1) {
    valid.sort((left, right) => left.instantMs - right.instantMs);
    // Ambiguous: the first occurrence, which is the daylight-saving offset.
    return { ...valid[0] as { instantMs: number; offsetMinutes: number }, status: "ambiguous" };
  }
  // Gap: shift forward using the offset in effect before the transition.
  const before = offsetMinutesAt(asUtc - DAY_MS);
  const instantMs = asUtc - before * 60_000;
  return { instantMs, offsetMinutes: offsetMinutesAt(instantMs), status: "gap" };
}

function offsetMinutesAt(instantMs: number): number {
  const wall = wallPartsAt(instantMs);
  return (Date.UTC(wall[0], wall[1] - 1, wall[2], wall[3], wall[4], wall[5]) - instantMs) / 60_000;
}

function sameWallClock(instantMs: number, parts: [number, number, number, number, number, number]): boolean {
  const wall = wallPartsAt(instantMs);
  return (
    wall[0] === parts[0] &&
    wall[1] === parts[1] &&
    wall[2] === parts[2] &&
    wall[3] === parts[3] &&
    wall[4] === parts[4] &&
    wall[5] === parts[5]
  );
}

function wallPartsAt(instantMs: number): [number, number, number, number, number, number] {
  const parts: Record<string, string> = {};
  for (const part of BERLIN_FORMAT.formatToParts(new Date(instantMs))) {
    if (part.type !== "literal") parts[part.type] = part.value;
  }
  return [
    Number(parts.year),
    Number(parts.month),
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
  ];
}

function formatZoned(zoned: ZonedInstant): string {
  const wall = wallPartsAt(zoned.instantMs);
  const sign = zoned.offsetMinutes < 0 ? "-" : "+";
  const absolute = Math.abs(zoned.offsetMinutes);
  const offset = `${sign}${String(Math.floor(absolute / 60)).padStart(2, "0")}:${String(absolute % 60).padStart(2, "0")}`;
  return `${String(wall[0]).padStart(4, "0")}-${String(wall[1]).padStart(2, "0")}-${String(wall[2]).padStart(2, "0")}T${String(wall[3]).padStart(2, "0")}:${String(wall[4]).padStart(2, "0")}:${String(wall[5]).padStart(2, "0")}${offset}`;
}

function dateKey(parts: SourceTimestamp): string {
  return `${String(parts.year).padStart(4, "0")}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
}

function dateKeyFromInstant(instantMs: number): string {
  const wall = wallPartsAt(instantMs);
  return `${String(wall[0]).padStart(4, "0")}-${String(wall[1]).padStart(2, "0")}-${String(wall[2]).padStart(2, "0")}`;
}

function addDays(date: string, delta: number): string {
  const [year, month, day] = ymdParts(date);
  const shifted = new Date(Date.UTC(year, month - 1, day) + delta * DAY_MS);
  return shifted.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------

function errorCodeOf(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return "unknown";
}

function boundedInteger(
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
  name: string,
): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new KitaPlusConfigError(`${name} must be an integer from ${minimum} to ${maximum}.`);
  }
  return value;
}
