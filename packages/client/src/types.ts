/** Public wire-level types of the read-only KitaPlus client. */

import type { HttpTransport } from "./transport.js";

export const KITAPLUS_API_ORIGIN = "https://eappbroker.kitaplus.de";
export const KITAPLUS_CLIENT_VERSION = "0.1.0";

export type TwoFactorMethod = "totp" | "email-code" | "unknown";

export interface ClientInfo {
  userAgent: string;
  geraetTyp: string;
  geraet: string;
  browser: string;
  browserVersion: string;
  os: string;
  osVersion: string;
  cpu: string;
  browserFingerprint: string;
  features: string;
  appVersion?: string;
  bildschirmBreite?: number;
  bildschirmHoehe?: number;
}

export interface LoginCredentials {
  username: string;
  password: string;
  /** Optional TOTP or e-mail code. It is never persisted. */
  authCode?: string | null;
  rememberMe?: boolean;
  locale?: string;
}

export interface TwoFactorChallenge {
  method: TwoFactorMethod;
  /** Delivery time supplied by KitaPlus for an e-mail code, when present. */
  deliveryTime?: string;
}

export interface SessionInfo {
  state: "missing" | "active" | "needs-refresh" | "expired" | "refresh-rejected" | "uncertain";
  accessTokenExpiresAt: number | null;
  refreshTokenExpiresAt: number | null;
  rememberMe: boolean;
  canRefresh: boolean;
}

export interface AuthenticatedLogin {
  status: "authenticated";
  session: SessionInfo;
}

export interface TwoFactorLogin {
  status: "two-factor-required";
  challenge: TwoFactorChallenge;
}

export type LoginResult = AuthenticatedLogin | TwoFactorLogin;

export interface PersistedSessionTokens {
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresAt: number | null;
  refreshTokenExpiresAt: number | null;
  rememberMe: boolean;
}

export type RefreshState =
  | { kind: "idle" }
  | { kind: "in-progress"; startedAt: number }
  | {
      kind: "uncertain";
      at: number;
      reason: "transport" | "unexpected-response" | "server-error" | "interrupted";
    }
  | { kind: "rejected"; at: number; reason: "refresh-rejected" | "refresh-expired" };

/** The complete persisted session. Access and refresh tokens are secrets. */
export interface PersistedSession {
  version: 1;
  tokens: PersistedSessionTokens;
  refreshState: RefreshState;
  updatedAt: number;
}

/**
 * Injectable persistence contract. `read`, `write` and `clear` are only called inside
 * `withExclusive`, which must serialize read-refresh-write cycles across processes.
 */
export interface SessionStore {
  read(): Promise<PersistedSession | null>;
  write(session: PersistedSession): Promise<void>;
  clear(): Promise<void>;
  withExclusive<T>(operation: () => Promise<T>): Promise<T>;
}

export interface PageOptions {
  page?: number;
  start?: number;
  limit?: number;
}

export interface CalendarOptions extends PageOptions {
  /** KitaPlus' `openEnd` flag. Defaults to true, as in the Home Assistant client. */
  openEnd?: boolean;
}

export interface CollectOptions extends CalendarOptions {
  /** Safety bound for automatic page collection. Defaults to 100. */
  maxPages?: number;
}

export interface SourceInfo {
  endpoint: string;
  method: "GET" | "POST";
  query: Record<string, string | number | boolean>;
}

export interface PageInfo {
  page: number;
  start: number;
  limit: number;
  total: number | null;
  /** true = more entries are proven, false = end reached, null = upstream did not say. */
  hasMore: boolean | null;
  /** Cursor for the next request when `hasMore` is true or unknown. */
  nextStart: number | null;
}

export interface PageResult<T> {
  items: T[];
  page: PageInfo;
  source: SourceInfo;
}

export interface CollectionResult<T> {
  items: T[];
  pages: PageInfo[];
  total: number | null;
  /** true = end proven, false = stopped by `maxPages`, null = no page was read. */
  complete: boolean | null;
  truncated: boolean;
  source: SourceInfo | null;
}

export interface CalendarMonthResult extends CollectionResult<CalendarEntry> {
  year: number;
  month: number;
}

export interface AttachmentRef {
  id: number;
  name: string | null;
  extension: string | null;
  mimeType: string | null;
  isAvailable: boolean | null;
  raw: Readonly<Record<string, unknown>>;
}

export interface CalendarEntry {
  id: number;
  facilityId: number | null;
  name: string | null;
  /** Raw KitaPlus local timestamp, for example `2026-06-14T14:00:00`. No timezone conversion. */
  startsAt: string | null;
  endsAt: string | null;
  isClosureDay: boolean | null;
  isHoliday: boolean | null;
  description: string | null;
  raw: Readonly<Record<string, unknown>>;
}

export interface BoardPost {
  id: number;
  facilityId: number | null;
  projectGroupId: number | null;
  date: string | null;
  title: string | null;
  text: string | null;
  endsAt: string | null;
  attachments: AttachmentRef[];
  raw: Readonly<Record<string, unknown>>;
}

export interface InboxMessage {
  id: number;
  facilityId: number | null;
  initialId: number | null;
  previousId: number | null;
  date: string | null;
  title: string | null;
  text: string | null;
  requiresConfirmation: boolean | null;
  type: number | null;
  allowParentReply: boolean | null;
  replyDeadline: string | null;
  attachments: AttachmentRef[];
  raw: Readonly<Record<string, unknown>>;
}

export interface InboxItem {
  id: number;
  kindId: number | null;
  initialId: number | null;
  nextId: number | null;
  readAt: string | null;
  answered: boolean | null;
  deleted: boolean | null;
  refused: boolean | null;
  status: number | null;
  message: InboxMessage | null;
  followUps: InboxItem[];
  raw: Readonly<Record<string, unknown>>;
}

export interface FacilitySummary {
  id: number;
  externalId: number | null;
  name: string | null;
  postInboxActive: boolean | null;
  calendarActive: boolean | null;
  vppActive: boolean | null;
  raw: Readonly<Record<string, unknown>>;
}

export interface ParentAccountSummary {
  id: number | null;
  facilityId: number | null;
  raw: Readonly<Record<string, unknown>>;
}

export interface ChildSummary {
  id: number;
  facilityId: number | null;
  parentAccountId: number | null;
  firstName: string | null;
  vppActive: boolean | null;
  groupNames: string[];
  projectGroupNames: string[];
  facility: FacilitySummary | null;
  raw: Readonly<Record<string, unknown>>;
}

export interface NamedGroup {
  id: number;
  name: string | null;
  raw: Readonly<Record<string, unknown>>;
}

export interface FacilitiesAndChildren {
  children: ChildSummary[];
  facilities: FacilitySummary[];
  parentAccounts: ParentAccountSummary[];
  groups: NamedGroup[];
  projectGroups: NamedGroup[];
  source: SourceInfo;
}

export interface AccountIdentity {
  id: number;
  source: SourceInfo;
  raw: Readonly<Record<string, unknown>>;
}

export interface MealOrderRequest {
  childId: number;
  /**
   * The child's KitaPlus external id (`idExtern` from the parent app child list). Used only to
   * select the matching `data` row; it is never sent as a query parameter.
   */
  childExternalId: number;
  parentAccountId: number;
  /** Start day as `YYYY-MM-DD`. */
  from: string;
  /** End day as `YYYY-MM-DD`. */
  to: string;
  /** Use the ordering view, which reports closure days instead of unrestricted meal data. */
  respectClosures?: boolean;
}

/**
 * How KitaPlus reported a variant's booking:
 * `booked` = a `bestellung` record was sent, `none` = `bestellung` was an explicit null or was
 * omitted on a proven complete variant (orderable meal type and variant, positive id, exact
 * price — production omits the field on every unbooked day and the PWA keys off the object's
 * presence), `unknown` = the field is absent on any other variant. An absence on an incomplete
 * or unrecognized variant is never read as proof that nothing is booked.
 */
export type MealBookingState = "booked" | "none" | "unknown";

export interface MealBooking {
  /** `false` = active booking, `true` = canceled. null = KitaPlus gave no usable flag. */
  isCancelled: boolean | null;
  raw: Readonly<Record<string, unknown>>;
}

export interface MealVariant {
  id: number | null;
  name: string | null;
  /** Exact price as the decimal string KitaPlus sent, for example `"3.85"`. No currency is inferred. */
  price: string | null;
  isOrderable: boolean | null;
  isCancellable: boolean | null;
  /** The booking record, or null. `bookingState` tells booked, none (explicit null or an omitted field on a proven complete variant) and unknown (absent elsewhere) apart. */
  booking: MealBooking | null;
  bookingState: MealBookingState;
  raw: Readonly<Record<string, unknown>>;
}

export interface MealType {
  id: number | null;
  name: string | null;
  isOrderable: boolean | null;
  isCancellable: boolean | null;
  /** `null` when `varianten` is absent (unknown coverage). An explicit null or empty list is empty (no offers). */
  variants: MealVariant[] | null;
  raw: Readonly<Record<string, unknown>>;
}

export interface MealDay {
  /** Strict `YYYY-MM-DD` day, normalized from wire values such as `2026-06-11T00:00:00`. null without `datum`. */
  date: string | null;
  /** KitaPlus explicitly blocks orders for this day. The reason is optional. */
  orderingClosure?: { reason: string | null };
  /** `null` when `mahlzeitArten` is absent (unknown coverage). An explicit null or empty list is empty (no offers). */
  mealTypes: MealType[] | null;
  raw: Readonly<Record<string, unknown>>;
}

export interface MealOrderData {
  days: MealDay[];
  /**
   * The original `data` row selected by exact `kindKitaPlusId` match, for later stages that read
   * account ids and opaque signed fields. null only for legitimately empty `data`.
   */
  row: Readonly<Record<string, unknown>> | null;
  source: SourceInfo;
}

/**
 * The approved facts of one new meal booking. The client re-derives and re-verifies every
 * technical field from current upstream reads when the preview is built and again when the
 * order is sent; nothing else about the order is accepted from the caller.
 */
export interface MealOrderPreviewRequest {
  childId: number;
  /** The child's KitaPlus external id (`idExtern`); selects the exact order-data row. */
  childExternalId: number;
  /** The child's linked `elternkonto` id, never the authenticated Benutzer account id. */
  parentAccountId: number;
  /** The order day as strict `YYYY-MM-DD`. */
  date: string;
  /** The explicitly approved variant id within that day's offers. */
  variantId: number;
}

/**
 * The documented outcomes of the single meal-order dispatch. `pin-needed` is a typed handoff:
 * nothing was saved until the user confirms a PIN. An unknown or ambiguous response is not a
 * result at all: it raises `UnexpectedResponseError`, which carries no result, so the caller
 * must derive the `getMealOrderData` readback coordinates from the preview (`childId`,
 * `childExternalId`, `parentAccountId`, with the preview day as `from` and `to`) and re-check
 * the day instead of resending. Every invocation attempts the dispatch exactly once; durable
 * concurrency and idempotency across clients or processes are owned by the application's
 * approval ledger — an in-memory consumed-instance guard cannot protect across those
 * boundaries and is out of scope.
 */
export type MealOrderSendOutcome = "accepted" | "rejected" | "pin-needed";

export interface MealOrderSendResult {
  outcome: MealOrderSendOutcome;
  source: SourceInfo;
  /** The exact `getMealOrderData` parameters that verify the day after the send. */
  readback: MealOrderRequest;
}

export interface MealAccount {
  id: number;
  isActive: boolean | null;
  /**
   * Exact balance as the decimal string KitaPlus sent, including `"0.00"`. The response carries no
   * verified currency, so none is reported.
   */
  balance: string | null;
  raw: Readonly<Record<string, unknown>>;
}

export interface MealAccountsResult {
  accounts: MealAccount[];
  source: SourceInfo;
}

export type AttachmentSource = "board" | "inbox";

/** Documented `grund` values of the absence form: illness, vacation, other. */
export type AbsenceReason = "illness" | "vacation" | "other";

export interface AbsenceReport {
  id: number;
  /** `1` = illness, `2` = vacation, `3` = other. null when the field was absent or null. */
  reason: 1 | 2 | 3 | null;
  /** Strict `YYYY-MM-DD`, normalized from wire values `YYYY-MM-DD` and `DD.MM.YYYY`. null when absent. */
  startDate: string | null;
  /** Strict `YYYY-MM-DD`. null when absent. */
  endDate: string | null;
  /** `3` = sent, `4` = seen. null when the field was absent or null. */
  status: 3 | 4 | null;
  /** Id of the `kind` reference. null when the reference was absent or null. */
  childId: number | null;
  /** Id of the `einrichtung` reference. null when the reference was absent or null. */
  facilityId: number | null;
  raw: Readonly<Record<string, unknown>>;
}

export interface AbsenceListResult {
  reports: AbsenceReport[];
  source: SourceInfo;
}

export interface AbsenceReportRequest {
  /** Exactly one child; the positive KitaPlus child id sent as `kindId`. */
  childId: number;
  /**
   * The expected authenticated user account id: the `data.id` namespace of `/benutzer/get_own`,
   * never a child's linked `elternkonto` id. It is verified through `/benutzer/get_own` with the
   * same bearer before anything is sent, so a session for another account cannot submit.
   */
  expectedAccountId: number;
  reason: AbsenceReason;
  /** Start day as `YYYY-MM-DD`; sent as `DD.MM.YYYY`. */
  startDate: string;
  /** End day as `YYYY-MM-DD`; sent as `DD.MM.YYYY`. */
  endDate: string;
  /** Free comment, sent as `sonstiges` when non-empty. */
  comment?: string;
  /** Reason text sent as `grundText`; required for reason `other` and sent only then. */
  reasonText?: string;
}

/**
 * Result of the single absence submission. `pin-needed` and
 * `bestellung-cancellation-needed` are distinct handoff outcomes: nothing was saved until the
 * user confirms a PIN or a meal-order cancellation. An unknown or ambiguous response is not a
 * result at all; it raises `UnexpectedResponseError`, and the caller must re-check instead of
 * resending.
 */
export type AbsenceSendOutcome = "accepted" | "rejected" | "pin-needed" | "bestellung-cancellation-needed";

export interface AbsenceSendResult {
  outcome: AbsenceSendOutcome;
  source: SourceInfo;
}

export interface DownloadAttachmentOptions {
  /** Requested upper bound. The client never allows more than its configured maximum. */
  maxBytes?: number;
}

export interface DownloadedAttachment {
  source: AttachmentSource;
  attachmentId: number;
  filename: string;
  mimeType: string;
  size: number;
  sha256: string;
  bytes: Uint8Array;
  sourceInfo: SourceInfo;
}

export interface RetryOptions {
  /** Retries after the first attempt. Defaults to 2. */
  maxRetries?: number;
  /** Base delay in milliseconds. Defaults to 250. */
  baseDelayMs?: number;
  /** Upper bound for a single wait. Defaults to 2000. */
  maxDelayMs?: number;
}

export interface KitaPlusClientOptions {
  /** Only the official HTTPS origin or a loopback HTTP origin (synthetic tests) is accepted. */
  baseUrl?: string;
  transport?: HttpTransport;
  sessionStore?: SessionStore;
  clientInfo?: Partial<ClientInfo>;
  locale?: string;
  appHash?: string;
  requestTimeoutMs?: number;
  maxJsonResponseBytes?: number;
  maxAttachmentBytes?: number;
  refreshMarginMs?: number;
  retries?: RetryOptions;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
}
