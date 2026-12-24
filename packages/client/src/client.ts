import { createHash } from "node:crypto";
import { release as osRelease } from "node:os";
import {
  AttachmentInvalidError,
  AttachmentTooLargeError,
  AttachmentUnavailableError,
  InvalidInputError,
  KitaPlusConfigError,
  safeDiagnostic,
  LoginRejectedError,
  MaintenanceError,
  MealOrderChangedError,
  RateLimitedError,
  ReauthRequiredError,
  ResponseTooLargeError,
  SessionStateUncertainError,
  TransportError,
  TwoFactorRejectedError,
  UnexpectedResponseError,
  UpstreamRejectedError,
  UpstreamUnavailableError,
} from "./errors.js";
import { FetchTransport } from "./transport.js";
import type { HttpResponse, HttpTransport } from "./transport.js";
import {
  isExistingCalendarDate,
  parseAccount,
  parseAbsenceReports,
  parseBoardList,
  parseCalendarList,
  parseFacilitiesAndChildren,
  parseInboxList,
  parseMealAccounts,
  parseMealOrderData,
} from "./parse.js";
import { buildMealOrderSendForm, deriveMealOrder, mealAmount, MealOrderPreview } from "./meal-order.js";
import { MemorySessionStore } from "./session.js";
import type {
  AccountIdentity,
  AbsenceListResult,
  AbsenceReportRequest,
  AbsenceSendOutcome,
  AbsenceSendResult,
  AttachmentSource,
  BoardPost,
  CalendarEntry,
  CalendarMonthResult,
  ClientInfo,
  CollectOptions,
  CollectionResult,
  DownloadAttachmentOptions,
  DownloadedAttachment,
  FacilitiesAndChildren,
  InboxItem,
  KitaPlusClientOptions,
  LoginCredentials,
  LoginResult,
  MealAccountsResult,
  MealOrderData,
  MealOrderPreviewRequest,
  MealOrderRequest,
  MealOrderSendOutcome,
  MealOrderSendResult,
  PageOptions,
  PageInfo,
  PageResult,
  PersistedSession,
  SessionInfo,
  SessionStore,
  SourceInfo,
  TwoFactorMethod,
} from "./types.js";
import {
  KITAPLUS_API_ORIGIN,
  KITAPLUS_CLIENT_VERSION,
} from "./types.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_JSON_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const DEFAULT_REFRESH_MARGIN_MS = 60_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_MS = 250;
const DEFAULT_RETRY_MAX_MS = 2_000;
const MAX_PAGE_LIMIT = 100;
const DEFAULT_CALENDAR_LIMIT = 100;
const DEFAULT_LIST_LIMIT = 50;
const DEFAULT_MAX_PAGES = 100;
const MAX_PAGES = 1_000;

type JsonObject = Record<string, unknown>;

/**
 * Read-only KitaPlus client for the documented parent API.
 *
 * Authentication state lives behind `SessionStore`; parallel calls in one process and across
 * processes share one refresh rotation. The client never retries a login and never silently
 * replaces a rejected session with a new password login.
 */
export class KitaPlusClient {
  readonly sessionStore: SessionStore;
  readonly baseUrl: string;

  readonly #transport: HttpTransport;
  readonly #clientInfo: ClientInfo;
  readonly #locale: string | undefined;
  readonly #appHash: string | undefined;
  readonly #requestTimeoutMs: number;
  readonly #maxJsonResponseBytes: number;
  readonly #maxAttachmentBytes: number;
  readonly #refreshMarginMs: number;
  readonly #maxRetries: number;
  readonly #retryBaseMs: number;
  readonly #retryMaxMs: number;
  readonly #now: () => number;
  readonly #sleep: (milliseconds: number) => Promise<void>;

  constructor(options: KitaPlusClientOptions = {}) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl ?? KITAPLUS_API_ORIGIN);
    this.#transport = options.transport ?? new FetchTransport();
    this.sessionStore = options.sessionStore ?? new MemorySessionStore();
    this.#clientInfo = { ...defaultClientInfo(), ...options.clientInfo };
    this.#locale = options.locale;
    this.#appHash = options.appHash;
    this.#requestTimeoutMs = positiveInteger(options.requestTimeoutMs, DEFAULT_TIMEOUT_MS);
    this.#maxJsonResponseBytes = positiveInteger(options.maxJsonResponseBytes, DEFAULT_MAX_JSON_BYTES);
    this.#maxAttachmentBytes = positiveInteger(options.maxAttachmentBytes, DEFAULT_MAX_ATTACHMENT_BYTES);
    this.#refreshMarginMs = nonNegativeInteger(options.refreshMarginMs, DEFAULT_REFRESH_MARGIN_MS);
    this.#maxRetries = nonNegativeInteger(options.retries?.maxRetries, DEFAULT_MAX_RETRIES);
    this.#retryBaseMs = nonNegativeInteger(options.retries?.baseDelayMs, DEFAULT_RETRY_BASE_MS);
    this.#retryMaxMs = positiveInteger(options.retries?.maxDelayMs, DEFAULT_RETRY_MAX_MS);
    this.#now = options.now ?? Date.now;
    this.#sleep =
      options.sleep ??
      ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  }

  // ---------------------------------------------------------------------------
  // Authentication and session
  // ---------------------------------------------------------------------------

  /**
   * Log in with the parent password. Without `authCode` a configured second factor is
   * returned as a challenge; calling again with the code completes the login.
   */
  async login(credentials: LoginCredentials): Promise<LoginResult> {
    const username = typeof credentials.username === "string" ? credentials.username.trim() : "";
    const password = typeof credentials.password === "string" ? credentials.password : "";
    const authCode = typeof credentials.authCode === "string" ? credentials.authCode.trim() : "";
    if (!username || !password) {
      throw new KitaPlusConfigError("A non-empty KitaPlus username and password are required.");
    }

    const path = "/app/login_check";
    const query: Record<string, string | number | boolean> = {};
    const locale = credentials.locale ?? this.#locale;
    if (locale) query["_locale"] = locale;
    const rememberMe = credentials.rememberMe ?? true;
    const requestBody = {
      username,
      password,
      rememberMe,
      authCode: authCode || null,
      clientInfo: this.#clientInfo,
    };

    // The login POST and the resulting store write share the same exclusion as a refresh.
    // A concurrent refresh therefore either completes before this login or sees the new
    // session afterwards; two writers cannot interleave their store mutations.
    return this.sessionStore.withExclusive(async () => {
      let response: HttpResponse;
      try {
        response = await this.#transport.request({
          method: "POST",
          url: this.#url(path, query),
          headers: this.#baseHeaders("application/json"),
          body: JSON.stringify(requestBody),
          timeoutMs: this.#requestTimeoutMs,
          maxResponseBytes: this.#maxJsonResponseBytes,
        });
      } catch (error) {
        if (error instanceof TransportError || error instanceof ResponseTooLargeError) throw error;
        throw new TransportError(undefined, safeDiagnostic(error));
      }

      const json = tryParseJson(response.body);
      const body = isRecord(json) ? json : undefined;

      if (body?.isWartungAktiv === true) throw new MaintenanceError();
      if (response.status === 429) {
        throw new RateLimitedError(
          path,
          response.status,
          parseRetryAfter(response.headers["retry-after"], this.#now()),
        );
      }
      if (response.status >= 500) throw new UpstreamUnavailableError(path, response.status);

      if (body?.twoFaRequired === true) {
        if (authCode) throw new TwoFactorRejectedError(response.status);
        const deliveryTime = scalarOrUndefined(body.twoFaDelivery);
        return {
          status: "two-factor-required" as const,
          challenge: {
            method: twoFactorMethod(body.twoFaMethod),
            ...(deliveryTime ? { deliveryTime } : {}),
          },
        };
      }

      if (response.status >= 400) throw new LoginRejectedError(response.status);
      if (body?.success === false) throw new LoginRejectedError(response.status);
      if (!body || typeof body.token !== "string" || body.token.length === 0) {
        throw new UnexpectedResponseError(path, response.status, "token must be a non-empty string.");
      }

      const session = this.#sessionFromAuthResponse(body, null, path, rememberMe);
      await this.sessionStore.write(session);
      return {
        status: "authenticated" as const,
        session: describeSession(session, this.#now()),
      };
    });
  }

  /** Explicit second step for TOTP or e-mail-code accounts. The password is sent again, as KitaPlus requires. */
  async completeTwoFactor(credentials: LoginCredentials & { authCode: string }): Promise<LoginResult> {
    if (!credentials.authCode || !credentials.authCode.trim()) {
      throw new KitaPlusConfigError("A non-empty one-time code is required.");
    }
    return this.login({ ...credentials, authCode: credentials.authCode.trim() });
  }

  /** Safe session status without tokens. Useful before a read or from a second process. */
  async getSessionInfo(): Promise<SessionInfo> {
    return this.sessionStore.withExclusive(async () => {
      const session = await this.#readSessionLocked();
      if (!session) {
        return {
          state: "missing",
          accessTokenExpiresAt: null,
          refreshTokenExpiresAt: null,
          rememberMe: false,
          canRefresh: false,
        };
      }
      return describeSession(session, this.#now());
    });
  }

  /** Remove the local session. No network logout is sent because its side effects are not documented. */
  async clearSession(): Promise<void> {
    await this.sessionStore.withExclusive(async () => {
      await this.sessionStore.clear();
    });
  }

  // ---------------------------------------------------------------------------
  // Read-only MVP
  // ---------------------------------------------------------------------------

  async getCalendarPage(
    year: number,
    month: number,
    options: PageOptions & { openEnd?: boolean } = {},
  ): Promise<PageResult<CalendarEntry>> {
    validateYearMonth(year, month);
    const paging = normalizePaging(options, DEFAULT_CALENDAR_LIMIT);
    const query: Record<string, string | number | boolean> = {
      month,
      year,
      openEnd: options.openEnd === false ? 0 : 1,
      page: paging.page,
      start: paging.start,
      limit: paging.limit,
    };
    const path = "/termin/getTermine";
    const { body, source } = await this.#authorizedJson(path, query, this.#maxJsonResponseBytes);
    const parsed = parseCalendarList(body, { endpoint: path, status: 200 });
    return {
      items: parsed.items,
      page: pageInfo(parsed.items.length, parsed.total, paging),
      source,
    };
  }

  /** Fetch all pages for one month and deduplicate by facility id + calendar id. */
  async getCalendarMonth(
    year: number,
    month: number,
    options: CollectOptions = {},
  ): Promise<CalendarMonthResult> {
    validateYearMonth(year, month);
    const collected = await this.#collectPages(
      (paging) => this.getCalendarPage(year, month, { ...paging, openEnd: options.openEnd }),
      options,
      (entry) => `${entry.facilityId ?? "null"}:${entry.id}`,
    );
    return { ...collected, year, month };
  }

  async getBoardPage(options: PageOptions = {}): Promise<PageResult<BoardPost>> {
    const paging = normalizePaging(options, DEFAULT_LIST_LIMIT);
    const path = "/orga_nachrichten/index";
    const query: Record<string, string | number | boolean> = {
      page: paging.page,
      start: paging.start,
      limit: paging.limit,
    };
    const { body, source } = await this.#authorizedJson(path, query, this.#maxJsonResponseBytes);
    const parsed = parseBoardList(body, { endpoint: path, status: 200 });
    return {
      items: parsed.items,
      page: pageInfo(parsed.items.length, parsed.total, paging),
      source,
    };
  }

  async getBoardPosts(options: CollectOptions = {}): Promise<CollectionResult<BoardPost>> {
    return this.#collectPages(
      (paging) => this.getBoardPage(paging),
      options,
      (post) => String(post.id),
    );
  }

  async getInboxPage(options: PageOptions = {}): Promise<PageResult<InboxItem>> {
    const paging = normalizePaging(options, DEFAULT_LIST_LIMIT);
    const path = "/nachrichten/getNachrichten";
    const query: Record<string, string | number | boolean> = {
      page: paging.page,
      start: paging.start,
      limit: paging.limit,
    };
    const { body, source } = await this.#authorizedJson(path, query, this.#maxJsonResponseBytes);
    const parsed = parseInboxList(body, { endpoint: path, status: 200 });
    return {
      items: parsed.items,
      page: pageInfo(parsed.items.length, parsed.total, paging),
      source,
    };
  }

  async getInboxMessages(options: CollectOptions = {}): Promise<CollectionResult<InboxItem>> {
    return this.#collectPages(
      (paging) => this.getInboxPage(paging),
      options,
      (item) => String(item.id),
    );
  }

  async getFacilitiesAndChildren(): Promise<FacilitiesAndChildren> {
    const path = "/benutzer/get_einrichtungen_kinder";
    const { body, source } = await this.#authorizedJson(path, {}, this.#maxJsonResponseBytes);
    return { ...parseFacilitiesAndChildren(body, { endpoint: path, status: 200 }), source };
  }

  async getAccountId(): Promise<AccountIdentity> {
    const path = "/benutzer/get_own";
    const { body, source } = await this.#authorizedJson(path, {}, this.#maxJsonResponseBytes);
    const parsed = parseAccount(body, { endpoint: path, status: 200 });
    return { id: parsed.id, raw: parsed.raw, source };
  }

  /**
   * Meal plan and booking status per day for one child.
   *
   * KitaPlus answers with one `data` row per child. The row whose `kindKitaPlusId` equals
   * `childExternalId` (the child's `idExtern`) is selected by exact match — never the first row,
   * never by `kindId` — because the pinned fixtures prove these are distinct id spaces (child.id
   * 9072, idExtern 9089, row kindId 9090, row kindKitaPlusId 9089). `childExternalId` is used for
   * row selection only: the query keeps the documented keys, including `kindId = childId`, and
   * never carries the external id. Zero or multiple matches fail closed as an
   * `UnexpectedResponseError`; empty `data` is a legitimate empty result with `row: null`.
   *
   * The selected original row is returned as `row` so later write stages can read account ids and
   * opaque signed fields. Days carry normalized strict `YYYY-MM-DD` dates; variants keep
   * `booking`/`bookingState` (`booked`, `none` for an explicit null or an omission on a proven
   * complete variant, `unknown` for an absent field on any other variant). Days and meal types with an explicit null or empty offer list are empty, while an
   * absent offer field is unknown coverage (`null`), never proof of no offers.
   */
  async getMealOrderData(request: MealOrderRequest): Promise<MealOrderData> {
    if (!Number.isInteger(request.childId) || request.childId <= 0) {
      throw new KitaPlusConfigError("childId must be a positive integer.");
    }
    if (!Number.isInteger(request.childExternalId) || request.childExternalId <= 0) {
      throw new KitaPlusConfigError("childExternalId must be a positive integer.");
    }
    if (!Number.isInteger(request.parentAccountId) || request.parentAccountId <= 0) {
      throw new KitaPlusConfigError("parentAccountId must be a positive integer.");
    }
    const from = strictDateOnly(request.from, "from");
    const to = strictDateOnly(request.to, "to");
    if (from > to) {
      throw new KitaPlusConfigError("from must not be after to.");
    }
    const path = "/vpp/bestelldaten";
    const query: Record<string, string | number | boolean> = {
      kindId: request.childId,
      elternkontoId: request.parentAccountId,
      startdatum: from,
      enddatum: to,
      ...(request.respectClosures ? {} : { ignoriereSchliesstage: 1 }),
    };
    const { body, source } = await this.#authorizedJson(path, query, this.#maxJsonResponseBytes);
    const parsed = parseMealOrderData(body, request.childExternalId, { endpoint: path, status: 200 });
    return { ...parsed, source };
  }

  /**
   * Meal (Verpflegung) accounts with their exact balance string. Bank connection data that the
   * response may contain stays in `raw` and is never projected. No currency is reported because
   * the verified responses carry none.
   */
  async listMealAccounts(): Promise<MealAccountsResult> {
    const path = "/vpp/verpflegungskonten";
    const { body, source } = await this.#authorizedJson(path, {}, this.#maxJsonResponseBytes);
    return { accounts: parseMealAccounts(body, { endpoint: path, status: 200 }), source };
  }

  /**
   * Builds the immutable verified preview of one new meal booking for exactly one child. All
   * technical fields are derived from three current reads — the profile (`idExtern` and the
   * child's `elternkonto.verpflegungskontoId` link), the order-data row matched by exact
   * `kindKitaPlusId`, and the `/benutzer/get_own` account entry whose nested
   * `benutzerToElternkonto` link carries the same verified meal-account id with a positive
   * `vppBenutzerId` — and the preview rejects when the exact child/account link, offer,
   * variant, day, orderability or price is missing, ambiguous or not explicitly permitted.
   * A cancelled prior booking is the only supported re-order path and carries its booking id;
   * an active booking or an unknown booking state is not permission. The opaque signed fields
   * are never part of the preview; they are rebuilt from the latest read at send time.
   */
  async prepareMealOrder(request: MealOrderPreviewRequest): Promise<MealOrderPreview> {
    return (await this.#deriveMealAction(this.#validatedMealOrderPreviewRequest(request), "book")).preview;
  }

  async prepareMealCancellation(request: MealOrderPreviewRequest): Promise<MealOrderPreview> {
    return (await this.#deriveMealAction(this.#validatedMealOrderPreviewRequest(request), "cancel")).preview;
  }

  async #deriveMealAction(request: MealOrderPreviewRequest, intent: MealOrderPreview["intent"]) {
    const profile = await this.getFacilitiesAndChildren();
    const mealOrder = await this.getMealOrderData({
      childId: request.childId,
      childExternalId: request.childExternalId,
      parentAccountId: request.parentAccountId,
      from: request.date,
      to: request.date,
      respectClosures: intent === "book",
    });
    const path = "/benutzer/get_own";
    const { body } = await this.#authorizedJson(path, {}, this.#maxJsonResponseBytes);
    const account = parseAccount(body, { endpoint: path, status: 200 });
    return deriveMealOrder({ request, children: profile.children, mealOrder, account }, intent);
  }

  /**
   * Sends exactly one new meal booking from a verified preview, as the PWA form does: a form
   * POST to `/vpp/bestellungen` with `kindId`, the linked `elternkontoId` (the child's
   * `elternkonto` id — never the authenticated `/benutzer/get_own` `data.id`), `pin` and
   * `bestellungen` as a JSON array holding the single order. The wire keeps the PWA mapping
   * for a new non-guest order: `istAbbestellt=false`, `istGast=false`, `kindVppId=null`,
   * `abbestellerId=null`, the prior booking id or null as `id`, and the verified
   * `vppBenutzerId` as `benutzerId`, with the private `vppTechInfos`/`vppTechInfosSign`
   * copied only from the verified linked order-data `verpflegungskonto`.
   *
   * Everything the child, account, offer, day, eligibility or price rejects here happens
   * before dispatch, so nothing was sent. The form goes out exactly once through the private
   * one-shot sender, which proves the session belongs to the preview's authenticated account
   * with the sending bearer first. A `pinRequired` response is the typed `pin-needed`
   * handoff; from then on there is no refresh, retry or replay. An unknown outcome raises
   * `UnexpectedResponseError`, which carries no result: derive the `getMealOrderData`
   * readback coordinates from the preview (`childId`, `childExternalId`, `parentAccountId`,
   * with the preview day as `from` and `to`) and verify the day instead of resending.
   * Each invocation attempts the dispatch exactly once; durable concurrency and idempotency
   * across clients or processes are owned by the application's approval ledger. An in-memory
   * consumed-instance guard cannot protect across those boundaries and is out of scope here.
   */
  async sendMealOrder(preview: MealOrderPreview): Promise<MealOrderSendResult> {
    if (!(preview instanceof MealOrderPreview) || preview.intent !== "book") {
      throw new KitaPlusConfigError(
        "sendMealOrder requires the preview instance returned by prepareMealOrder.",
      );
    }
    return this.#sendMealAction(preview);
  }

  async sendMealCancellation(preview: MealOrderPreview): Promise<MealOrderSendResult> {
    if (!(preview instanceof MealOrderPreview) || preview.intent !== "cancel") {
      throw new KitaPlusConfigError("sendMealCancellation requires a verified cancellation preview.");
    }
    return this.#sendMealAction(preview);
  }

  async #sendMealAction(preview: MealOrderPreview): Promise<MealOrderSendResult> {
    const request: MealOrderPreviewRequest = {
      childId: preview.childId,
      childExternalId: preview.childExternalId,
      parentAccountId: preview.parentAccountId,
      date: preview.date,
      variantId: preview.variantId,
    };
    const fresh = await this.#deriveMealAction(request, preview.intent).catch((error: unknown) => {
      if (preview.intent === "cancel" && error instanceof UnexpectedResponseError) {
        throw new MealOrderChangedError(["cancellation"]);
      }
      throw error;
    });
    const form = buildMealOrderSendForm(preview, fresh);

    const path = "/vpp/bestellungen";
    const response = await this.#sendOneShotForm(path, form, preview.authenticatedAccountId);
    const outcome = this.#classifyMealOrderSendResponse(path, response);
    return {
      outcome,
      source: { endpoint: path, method: "POST", query: {} },
      readback: {
        childId: preview.childId,
        childExternalId: preview.childExternalId,
        parentAccountId: preview.parentAccountId,
        from: preview.date,
        to: preview.date,
      },
    };
  }

  /** Complete, order-linked positive movements for the two possible accounting months. */
  async listMealCancellationCredits(preview: MealOrderPreview) {
    if (!(preview instanceof MealOrderPreview) || preview.intent !== "cancel" || preview.priorBookingId === null) {
      throw new KitaPlusConfigError("A cancellation preview is required to read linked credit movements.");
    }
    const nowMonth = new Intl.DateTimeFormat("sv-SE", {
      timeZone: "Europe/Berlin", year: "numeric", month: "2-digit",
    }).format(this.#now());
    const months = new Set([preview.date.slice(0, 7), nowMonth]);
    const credits = new Map<number, { id: number; amount: string; cancelled: boolean }>();
    const path = "/vpp/buchungen";
    for (const month of months) {
      const start = `${month}-01`;
      const [year, monthNumber] = month.split("-").map(Number) as [number, number];
      const last = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
      const { body } = await this.#authorizedJson(path, {
        elternkontoId: preview.parentAccountId, vppKontoId: preview.mealAccountId,
        startdatum: start, enddatum: `${month}-${last}`, page: 1, start: 0, limit: 100,
      }, this.#maxJsonResponseBytes);
      if (!isRecord(body) || !Array.isArray(body.data) || body.total !== body.data.length) return null;
      for (const row of body.data) {
        if (!isRecord(row) || !isRecord(row.bestellung) || row.bestellung.id !== preview.priorBookingId) continue;
        const amount = mealAmount(row.betrag);
        if (amount === null || typeof row.id !== "number" || !Number.isSafeInteger(row.id) || row.id <= 0) return null;
        if (amount.startsWith("-") || !/[1-9]/.test(amount)) continue;
        const entry = { id: row.id, amount, cancelled: row.bestellung.istAbbestellt === true };
        const earlier = credits.get(entry.id);
        if (earlier && (earlier.amount !== entry.amount || earlier.cancelled !== entry.cancelled)) return null;
        credits.set(entry.id, entry);
      }
    }
    return [...credits.values()];
  }

  #validatedMealOrderPreviewRequest(request: MealOrderPreviewRequest): MealOrderPreviewRequest {
    if (!Number.isInteger(request.childId) || request.childId <= 0) {
      throw new KitaPlusConfigError("childId must be a positive integer.");
    }
    if (!Number.isInteger(request.childExternalId) || request.childExternalId <= 0) {
      throw new KitaPlusConfigError("childExternalId must be a positive integer.");
    }
    if (!Number.isInteger(request.parentAccountId) || request.parentAccountId <= 0) {
      throw new KitaPlusConfigError("parentAccountId must be a positive integer.");
    }
    if (!Number.isInteger(request.variantId) || request.variantId <= 0) {
      throw new KitaPlusConfigError("variantId must be a positive integer.");
    }
    return { ...request, date: strictDateOnly(request.date, "date") };
  }

  /**
   * Classification of the one-shot order response. `pinRequired` is the documented PIN
   * handoff, explicit acceptance and documented rejection stay distinct, and everything
   * unrecognized is an unknown outcome: the booking may or may not have been recorded, so
   * the caller must re-check with `getMealOrderData` instead of resending.
   */
  #classifyMealOrderSendResponse(path: string, response: HttpResponse): MealOrderSendOutcome {
    const json = tryParseJson(response.body);
    const body = isRecord(json) ? json : undefined;
    if (body?.isWartungAktiv === true) throw new MaintenanceError();
    if (response.status === 429) {
      throw new RateLimitedError(
        path,
        response.status,
        parseRetryAfter(response.headers["retry-after"], this.#now()),
      );
    }
    if (response.status >= 500) throw new UpstreamUnavailableError(path, response.status);
    if (body) {
      // A 401/403 after dispatch contradicts a documented handoff: the write
      // state is uncertain, so the PIN flag is not trusted as proof that
      // nothing was written.
      const authRejected = response.status === 401 || response.status === 403;
      if (body.pinRequired === true && !authRejected) return "pin-needed";
      if (response.status >= 200 && response.status < 300 && body.success === true) return "accepted";
      if (
        body.success === false &&
        response.status >= 400 &&
        response.status < 500 &&
        !authRejected
      ) {
        return "rejected";
      }
    }
    throw new UnexpectedResponseError(
      path,
      response.status,
      "the response does not carry a documented send outcome; the booking may or may not have been recorded.",
    );
  }

  /**
   * Absence reports visible to the logged-in account. The endpoint reads a non-paginated store,
   * so the call takes no paging parameters and one response is the complete list; an empty
   * `data` is a valid empty result. Absent identity references, dates and status stay null.
   */
  async listAbsenceReports(): Promise<AbsenceListResult> {
    const path = "/abwesenheitsmeldung/getAbwesenheitsmeldungen";
    const { body, source } = await this.#authorizedJson(path, {}, this.#maxJsonResponseBytes);
    return { reports: parseAbsenceReports(body, { endpoint: path, status: 200 }), source };
  }

  /**
   * Submit one new full-day absence for exactly one child, as the PWA form does: an Ext form
   * with `startDatum`/`endDatum` as `DD.MM.YYYY`, `grund`, optional `sonstiges`, `grundText`
   * for reason `other` and `wirdNachmelden=0` for illness. `kindId` is a JSON array with the
   * single child id; `pin`, `abbestellungRequired` and `bestellungen` are always empty, because
   * this client never submits a PIN and never cancels a meal order. A PIN or a cancellation
   * requirement comes back as a distinct handoff outcome, never as an automatic retry.
   *
   * The form is dispatched exactly once through the private one-shot sender, which proves the
   * session belongs to `expectedAccountId` (the `/benutzer/get_own` `data.id` namespace) with the
   * same bearer first. After sending began the
   * request is never refreshed, retried or replayed; an unknown outcome raises an error and the
   * caller must re-check with `listAbsenceReports` instead of resending.
   */
  async sendAbsenceReport(request: AbsenceReportRequest): Promise<AbsenceSendResult> {
    if (!Number.isInteger(request.childId) || request.childId <= 0) {
      throw new KitaPlusConfigError("childId must be a positive integer.");
    }
    if (!Number.isInteger(request.expectedAccountId) || request.expectedAccountId <= 0) {
      throw new KitaPlusConfigError("expectedAccountId must be a positive integer.");
    }
    if (request.reason !== "illness" && request.reason !== "vacation" && request.reason !== "other") {
      throw new KitaPlusConfigError("reason must be 'illness', 'vacation' or 'other'.");
    }
    const startDate = strictDateOnly(request.startDate, "startDate");
    const endDate = strictDateOnly(request.endDate, "endDate");
    if (startDate > endDate) {
      throw new KitaPlusConfigError("startDate must not be after endDate.");
    }
    const comment = typeof request.comment === "string" ? request.comment.trim() : "";
    const reasonText = typeof request.reasonText === "string" ? request.reasonText.trim() : "";
    if (request.reason === "other" && !reasonText) {
      throw new KitaPlusConfigError("A non-empty reasonText is required for reason 'other'.");
    }

    const grund = request.reason === "illness" ? 1 : request.reason === "vacation" ? 2 : 3;
    const form = new URLSearchParams();
    form.set("startDatum", toGermanDate(startDate));
    form.set("endDatum", toGermanDate(endDate));
    form.set("grund", String(grund));
    if (comment) form.set("sonstiges", comment);
    if (request.reason === "other") form.set("grundText", reasonText);
    if (request.reason === "illness") form.set("wirdNachmelden", "0");
    form.set("kindId", JSON.stringify([request.childId]));
    form.set("pin", "");
    form.set("abbestellungRequired", "");
    form.set("bestellungen", "");

    const path = "/abwesenheitsmeldung/saveAbwesenheit";
    const response = await this.#sendOneShotForm(path, form, request.expectedAccountId);
    const outcome = this.#classifyOneShotFormResponse(path, response);
    return { outcome, source: { endpoint: path, method: "POST", query: {} } };
  }

  /**
   * Download an original attachment byte-for-byte. The returned bytes appear only after the
   * Base64, MIME type, filename and size have all been accepted; failures never expose partial bytes.
   */
  async downloadAttachment(
    source: AttachmentSource,
    attachmentId: number,
    options: DownloadAttachmentOptions = {},
  ): Promise<DownloadedAttachment> {
    if (source !== "board" && source !== "inbox") {
      throw new KitaPlusConfigError("source must be 'board' or 'inbox'.");
    }
    if (!Number.isInteger(attachmentId) || attachmentId <= 0) {
      throw new KitaPlusConfigError("attachmentId must be a positive integer.");
    }
    const maxBytes = Math.min(
      this.#maxAttachmentBytes,
      positiveInteger(options.maxBytes, this.#maxAttachmentBytes),
    );
    const path = source === "board" ? "/orga_nachrichten/get_file" : "/nachrichten/get_file";
    const query: Record<string, string | number | boolean> =
      source === "board" ? { orgAnhangId: attachmentId } : { anhangId: attachmentId };
    // Base64 is ~4/3 of the payload. The decoded length is checked again below.
    const transportLimit = Math.ceil((maxBytes * 4) / 3) + 4_096;
    let result: { body: JsonObject; source: SourceInfo };
    try {
      result = await this.#authorizedJson(path, query, transportLimit, true);
    } catch (error) {
      if (error instanceof ResponseTooLargeError) {
        throw new AttachmentTooLargeError(source, attachmentId, maxBytes);
      }
      throw error;
    }
    const { body, source: sourceInfo } = result;

    if (body.success === false) throw new AttachmentUnavailableError(source, attachmentId);
    const encoded = body.data;
    if (typeof encoded !== "string" || encoded.length === 0) {
      throw new AttachmentUnavailableError(source, attachmentId);
    }
    const filename = typeof body.filename === "string" ? body.filename.trim() : "";
    if (!filename) throw new AttachmentInvalidError(source, attachmentId, "filename is missing.");
    const mimeType = typeof body.type === "string" ? body.type.trim() : "";
    if (!mimeType) throw new AttachmentInvalidError(source, attachmentId, "MIME type is missing.");

    const compact = encoded.replace(/\s+/g, "");
    if (!isValidBase64(compact)) {
      throw new AttachmentInvalidError(source, attachmentId, "data is not valid Base64.");
    }
    const padding = compact.endsWith("==") ? 2 : compact.endsWith("=") ? 1 : 0;
    const decodedSize = (compact.length * 3) / 4 - padding;
    if (decodedSize > maxBytes) {
      throw new AttachmentTooLargeError(source, attachmentId, maxBytes);
    }

    const bytes = Buffer.from(compact, "base64");
    if (bytes.byteLength > maxBytes) {
      throw new AttachmentTooLargeError(source, attachmentId, maxBytes);
    }
    return {
      source,
      attachmentId,
      filename,
      mimeType,
      size: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytes,
      sourceInfo,
    };
  }

  // ---------------------------------------------------------------------------
  // Authorized transport, retries and token rotation
  // ---------------------------------------------------------------------------

  async #authorizedJson(
    path: string,
    query: Record<string, string | number | boolean>,
    maxResponseBytes: number,
    allowSuccessFalse = false,
  ): Promise<{ body: JsonObject; source: SourceInfo }> {
    let token = await this.#acquireAccessToken();
    let refreshed = false;
    let retries = 0;

    while (true) {
      let response: HttpResponse;
      try {
        response = await this.#transport.request({
          method: "GET",
          url: this.#url(path, query),
          headers: this.#authorizedHeaders(token),
          timeoutMs: this.#requestTimeoutMs,
          maxResponseBytes,
        });
      } catch (error) {
        if (!(error instanceof TransportError) && !(error instanceof ResponseTooLargeError)) {
          error = new TransportError(undefined, safeDiagnostic(error));
        }
        if (error instanceof TransportError && retries < this.#maxRetries) {
          retries += 1;
          await this.#sleep(this.#retryDelay(undefined, retries));
          continue;
        }
        throw error;
      }

      const json = tryParseJson(response.body);
      const body = isRecord(json) ? json : undefined;

      // Maintenance can arrive with any status, including a gateway's 401. Report it first.
      if (body?.isWartungAktiv === true) throw new MaintenanceError();

      if (response.status === 401 || response.status === 403) {
        if (!refreshed) {
          refreshed = true;
          token = await this.#refreshAfterRejection(token);
          continue;
        }
        throw new ReauthRequiredError("access-denied");
      }

      if (response.status === 429) {
        const retryAfter = parseRetryAfter(response.headers["retry-after"], this.#now());
        // A server wait above the local retry budget is not shortened. Return the typed
        // error immediately and let the caller decide when to try again.
        if (retryAfter !== undefined && retryAfter > this.#retryMaxMs) {
          throw new RateLimitedError(path, response.status, retryAfter);
        }
        if (retries < this.#maxRetries) {
          retries += 1;
          await this.#sleep(this.#retryDelay(retryAfter, retries));
          continue;
        }
        throw new RateLimitedError(path, response.status, retryAfter);
      }
      if (response.status >= 500) {
        const retryAfter = response.status === 503
          ? parseRetryAfter(response.headers["retry-after"], this.#now())
          : undefined;
        if (retries < this.#maxRetries && (retryAfter === undefined || retryAfter <= this.#retryMaxMs)) {
          retries += 1;
          await this.#sleep(this.#retryDelay(retryAfter, retries));
          continue;
        }
        throw new UpstreamUnavailableError(path, response.status, retryAfter);
      }
      if (response.status >= 300 && response.status < 400) {
        throw new UnexpectedResponseError(path, response.status, "redirects are not followed.");
      }
      if (response.status >= 400) throw new UpstreamRejectedError(path, response.status);
      if (!body) {
        throw new UnexpectedResponseError(path, response.status, "response body must be a JSON object.");
      }
      if (body.success === false && !allowSuccessFalse) {
        throw new UpstreamRejectedError(path, response.status);
      }
      return { body, source: { endpoint: path, method: "GET", query: { ...query } } };
    }
  }

  /**
   * Private one-shot mutation sender, kept for the later meal booking client as well. It gets a
   * fresh access token (refreshing first when the margin requires it), proves through
   * `/benutzer/get_own` with that same bearer that the session belongs to the expected
   * authenticated user account id, then transmits the form exactly once with that exact token. `#authorizedJson` must never be
   * used for sending: once the form dispatch began, no refresh, retry or replay is allowed,
   * because a second attempt could duplicate the write.
   */
  async #sendOneShotForm(
    path: string,
    form: URLSearchParams,
    expectedAccountId: number,
  ): Promise<HttpResponse> {
    const token = await this.#acquireAccessToken();
    await this.#proveAccountIdentity(token, expectedAccountId);

    let response: HttpResponse;
    try {
      response = await this.#transport.request({
        method: "POST",
        url: this.#url(path, {}),
        headers: {
          ...this.#authorizedHeaders(token),
          "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
        },
        body: form.toString(),
        timeoutMs: this.#requestTimeoutMs,
        maxResponseBytes: this.#maxJsonResponseBytes,
      });
    } catch (error) {
      if (error instanceof TransportError || error instanceof ResponseTooLargeError) throw error;
      throw new TransportError(undefined, safeDiagnostic(error));
    }
    return response;
  }

  /**
   * Bounded identity check with the exact bearer that will send the mutation. It runs a single
   * request without retries and fails closed before anything is transmitted; a mismatching
   * account means no write happened at all.
   */
  async #proveAccountIdentity(token: string, expectedAccountId: number): Promise<void> {
    const path = "/benutzer/get_own";
    let response: HttpResponse;
    try {
      response = await this.#transport.request({
        method: "GET",
        url: this.#url(path, {}),
        headers: this.#authorizedHeaders(token),
        timeoutMs: this.#requestTimeoutMs,
        maxResponseBytes: this.#maxJsonResponseBytes,
      });
    } catch (error) {
      if (error instanceof TransportError || error instanceof ResponseTooLargeError) throw error;
      throw new TransportError(undefined, safeDiagnostic(error));
    }

    const json = tryParseJson(response.body);
    const body = isRecord(json) ? json : undefined;
    if (body?.isWartungAktiv === true) throw new MaintenanceError();
    if (response.status === 401 || response.status === 403) {
      throw new ReauthRequiredError("access-denied");
    }
    if (response.status === 429) {
      throw new RateLimitedError(
        path,
        response.status,
        parseRetryAfter(response.headers["retry-after"], this.#now()),
      );
    }
    if (response.status >= 500) throw new UpstreamUnavailableError(path, response.status);
    if (response.status < 200 || response.status >= 300) {
      throw new UpstreamRejectedError(path, response.status);
    }
    if (!body) {
      throw new UnexpectedResponseError(path, response.status, "response body must be a JSON object.");
    }
    // An explicit `success:false` fails closed even when `data.id` would match:
    // the upstream denied the identity read, so the bearer is never proven.
    if (body.success === false) {
      throw new UpstreamRejectedError(path, response.status);
    }
    const account = parseAccount(body, { endpoint: path, status: response.status });
    if (account.id !== expectedAccountId) {
      throw new InvalidInputError(
        "The KitaPlus session belongs to a different account than expectedAccountId. Nothing was sent.",
      );
    }
  }

  /**
   * Classification of a response that arrived after the one-shot send began. The documented
   * handoff signals `pinNeeded` and `abbestellungNeeded` and explicit acceptance or rejection
   * stay distinct; everything unrecognized is an unknown outcome and never a guess. Raw upstream
   * error data is not exposed.
   */
  #classifyOneShotFormResponse(path: string, response: HttpResponse): AbsenceSendOutcome {
    const json = tryParseJson(response.body);
    const body = isRecord(json) ? json : undefined;
    if (body?.isWartungAktiv === true) throw new MaintenanceError();
    if (response.status === 429) {
      throw new RateLimitedError(
        path,
        response.status,
        parseRetryAfter(response.headers["retry-after"], this.#now()),
      );
    }
    if (response.status >= 500) throw new UpstreamUnavailableError(path, response.status);
    if (body) {
      // A 401/403 after dispatch contradicts a documented handoff: the write
      // state is uncertain, so the PIN/cancellation flags are not trusted as
      // proof that nothing was written.
      const authRejected = response.status === 401 || response.status === 403;
      if (body.pinNeeded === true && !authRejected) return "pin-needed";
      if (body.abbestellungNeeded === true && !authRejected) return "bestellung-cancellation-needed";
      if (response.status >= 200 && response.status < 300 && body.success === true) return "accepted";
      // An auth rejection after a just-proven bearer is contradictory for a mutation, so it
      // stays an unknown outcome instead of a documented rejection.
      if (
        body.success === false &&
        response.status >= 400 &&
        response.status < 500 &&
        response.status !== 401 &&
        response.status !== 403
      ) {
        return "rejected";
      }
    }
    throw new UnexpectedResponseError(
      path,
      response.status,
      "the response does not carry a documented send outcome.",
    );
  }

  async #acquireAccessToken(): Promise<string> {
    return this.sessionStore.withExclusive(async () => {
      const session = await this.#readSessionLocked();
      if (!session) throw new ReauthRequiredError("missing-session");
      assertSessionUsable(session);
      if (this.#needsRefresh(session)) {
        const refreshed = await this.#refreshLocked(session);
        return refreshed.tokens.accessToken;
      }
      return session.tokens.accessToken;
    });
  }

  async #refreshAfterRejection(usedToken: string): Promise<string> {
    return this.sessionStore.withExclusive(async () => {
      const session = await this.#readSessionLocked();
      if (!session) throw new ReauthRequiredError("missing-session");
      assertSessionUsable(session);
      if (session.tokens.accessToken !== usedToken) {
        return session.tokens.accessToken;
      }
      const refreshed = await this.#refreshLocked(session);
      return refreshed.tokens.accessToken;
    });
  }

  #needsRefresh(session: PersistedSession): boolean {
    const expiresAt = session.tokens.accessTokenExpiresAt;
    return (
      !session.tokens.accessToken ||
      expiresAt === null ||
      expiresAt - this.#now() <= this.#refreshMarginMs
    );
  }

  async #readSessionLocked(): Promise<PersistedSession | null> {
    const session = await this.sessionStore.read();
    if (session?.refreshState.kind !== "in-progress") return session;
    const uncertain: PersistedSession = {
      ...session,
      refreshState: { kind: "uncertain", at: this.#now(), reason: "interrupted" },
      updatedAt: this.#now(),
    };
    // Even if the marker cannot be rewritten, the caller must see the uncertain state and
    // must not send the possibly rotated refresh token again.
    await this.sessionStore.write(uncertain).catch(() => undefined);
    return uncertain;
  }

  async #refreshLocked(session: PersistedSession): Promise<PersistedSession> {
    const now = this.#now();
    if (!session.tokens.refreshToken) {
      const rejected: PersistedSession = {
        ...session,
        refreshState: { kind: "rejected", at: now, reason: "refresh-rejected" },
        updatedAt: now,
      };
      await this.sessionStore.write(rejected);
      throw new ReauthRequiredError("refresh-rejected");
    }
    if (
      session.tokens.refreshTokenExpiresAt !== null &&
      session.tokens.refreshTokenExpiresAt <= now
    ) {
      const rejected: PersistedSession = {
        ...session,
        refreshState: { kind: "rejected", at: now, reason: "refresh-expired" },
        updatedAt: now,
      };
      await this.sessionStore.write(rejected);
      throw new ReauthRequiredError("refresh-expired");
    }

    const inProgress: PersistedSession = {
      ...session,
      refreshState: { kind: "in-progress", startedAt: now },
      updatedAt: now,
    };
    await this.sessionStore.write(inProgress);

    const path = "/app/refresh_token";
    const form = new URLSearchParams();
    form.set("refresh_token", session.tokens.refreshToken);
    form.set("rememberMe", String(session.tokens.rememberMe));
    form.set("withUser", "false");
    form.set("clientInfo", JSON.stringify(this.#clientInfo));
    if (this.#appHash) form.set("appHash", this.#appHash);
    if (this.#locale) form.set("_locale", this.#locale);

    let response: HttpResponse;
    try {
      response = await this.#transport.request({
        method: "POST",
        url: this.#url(path, {}),
        headers: this.#baseHeaders("application/x-www-form-urlencoded;charset=UTF-8"),
        body: form.toString(),
        timeoutMs: this.#requestTimeoutMs,
        maxResponseBytes: this.#maxJsonResponseBytes,
      });
    } catch (error) {
      const reason = error instanceof ResponseTooLargeError ? "unexpected-response" : "transport";
      await this.#markUncertain(session, now, reason);
      throw new SessionStateUncertainError(reason);
    }

    const json = tryParseJson(response.body);
    const body = isRecord(json) ? json : undefined;

    if (body?.isWartungAktiv === true) {
      await this.#restoreIdle(session, now);
      throw new MaintenanceError();
    }
    if (response.status === 429) {
      await this.#restoreIdle(session, now);
      throw new RateLimitedError(
        path,
        response.status,
        parseRetryAfter(response.headers["retry-after"], this.#now()),
      );
    }
    if (response.status >= 500) {
      await this.#markUncertain(session, now, "server-error");
      throw new SessionStateUncertainError("server-error");
    }
    if (
      response.status === 400 ||
      response.status === 401 ||
      response.status === 403 ||
      response.status === 422 ||
      body?.success === false
    ) {
      const rejected: PersistedSession = {
        ...session,
        refreshState: { kind: "rejected", at: this.#now(), reason: "refresh-rejected" },
        updatedAt: this.#now(),
      };
      await this.sessionStore.write(rejected);
      throw new ReauthRequiredError("refresh-rejected");
    }
    if (response.status !== 200 || !body || typeof body.token !== "string" || !body.token) {
      await this.#markUncertain(session, now, "unexpected-response");
      throw new SessionStateUncertainError("unexpected-response");
    }

    let refreshed: PersistedSession;
    try {
      refreshed = this.#sessionFromAuthResponse(body, session, path, session.tokens.rememberMe);
    } catch {
      await this.#markUncertain(session, now, "unexpected-response");
      throw new SessionStateUncertainError("unexpected-response");
    }

    try {
      await this.sessionStore.write(refreshed);
    } catch {
      // The server may have accepted the rotation but the new pair was not stored safely.
      // Do not let the caller reuse the old refresh token.
      await this.#markUncertain(session, now, "unexpected-response");
      throw new SessionStateUncertainError("unexpected-response");
    }
    return refreshed;
  }

  async #markUncertain(
    session: PersistedSession,
    startedAt: number,
    reason: "transport" | "unexpected-response" | "server-error",
  ): Promise<void> {
    const uncertain: PersistedSession = {
      ...session,
      refreshState: { kind: "uncertain", at: this.#now(), reason },
      updatedAt: Math.max(startedAt, this.#now()),
    };
    await this.sessionStore.write(uncertain).catch(() => undefined);
  }

  async #restoreIdle(session: PersistedSession, now: number): Promise<void> {
    const idle: PersistedSession = {
      ...session,
      refreshState: { kind: "idle" },
      updatedAt: now,
    };
    await this.sessionStore.write(idle).catch(() => undefined);
  }

  #sessionFromAuthResponse(
    body: JsonObject,
    previous: PersistedSession | null,
    endpoint = "/app/login_check",
    fallbackRememberMe = true,
  ): PersistedSession {
    if (typeof body.token !== "string" || body.token.length === 0) {
      throw new UnexpectedResponseError(endpoint, 200, "token must be a non-empty string.");
    }
    const refreshToken =
      typeof body.refresh_token === "string" && body.refresh_token.length > 0
        ? body.refresh_token
        : previous?.tokens.refreshToken;
    if (!refreshToken) {
      throw new UnexpectedResponseError(endpoint, 200, "refresh_token must be a non-empty string.");
    }
    const now = this.#now();
    const accessTokenExpiresAt =
      jwtExpiryMs(body.token) ??
      relativeExpiry(body.token_ttl, now) ??
      absoluteExpiry(body.token_expiration) ??
      null;
    const refreshTokenExpiresAt =
      absoluteExpiry(body.refresh_token_expiration) ??
      relativeExpiry(body.refresh_token_ttl, now) ??
      previous?.tokens.refreshTokenExpiresAt ??
      null;
    const rememberMe =
      typeof body.rememberMe === "boolean"
        ? body.rememberMe
        : (previous?.tokens.rememberMe ?? fallbackRememberMe);
    return {
      version: 1,
      tokens: {
        accessToken: body.token,
        refreshToken,
        accessTokenExpiresAt,
        refreshTokenExpiresAt,
        rememberMe,
      },
      refreshState: { kind: "idle" },
      updatedAt: now,
    };
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  async #collectPages<T>(
    fetchPage: (paging: PageOptions) => Promise<PageResult<T>>,
    options: CollectOptions,
    keyOf: (item: T) => string,
  ): Promise<CollectionResult<T>> {
    const maxPages = clamp(options.maxPages ?? DEFAULT_MAX_PAGES, 1, MAX_PAGES);
    let next: PageOptions = { page: options.page, start: options.start, limit: options.limit };
    const pages: PageInfo[] = [];
    const collected: T[] = [];
    let total: number | null = null;
    let source: SourceInfo | null = null;
    let complete = false;
    const seen = new Set<string>();

    for (let index = 0; index < maxPages; index += 1) {
      const result = await fetchPage(next);
      source ??= result.source;
      pages.push(result.page);
      const before = collected.length;
      for (const item of result.items) {
        const key = keyOf(item);
        if (seen.has(key)) continue;
        seen.add(key);
        collected.push(item);
      }
      const totalChanged = total !== null && result.page.total !== null && total !== result.page.total;
      total ??= result.page.total;
      const end = result.page.start + result.items.length;
      const empty = result.items.length === 0;
      if (totalChanged || (total !== null && (end > total || (empty && end < total)))) break;
      if (!empty && collected.length === before) break;
      if (empty || end === total) {
        complete = true;
        break;
      }
      next = {
        page: result.page.page + 1,
        start: end,
        limit: result.page.limit,
      };
    }

    return {
      items: collected,
      pages,
      total,
      complete,
      truncated: !complete,
      source,
    };
  }

  #baseHeaders(contentType: string): Record<string, string> {
    return {
      accept: "application/json",
      "content-type": contentType,
      "user-agent": this.#clientInfo.userAgent,
    };
  }

  #authorizedHeaders(token: string): Record<string, string> {
    return {
      accept: "application/json",
      authorization: `Bearer ${token}`,
      "user-agent": this.#clientInfo.userAgent,
      "x-requested-with": "XMLHttpRequest",
    };
  }

  #url(path: string, query: Record<string, string | number | boolean>): string {
    if (!path.startsWith("/")) {
      throw new KitaPlusConfigError("KitaPlus API paths must start with '/'.");
    }
    const url = new URL(path, `${this.baseUrl}/`);
    if (url.origin !== this.baseUrl) {
      throw new KitaPlusConfigError("A KitaPlus request would leave the configured backend origin.");
    }
    for (const [key, value] of Object.entries(query)) {
      url.searchParams.set(key, String(value));
    }
    return url.toString();
  }

  #retryDelay(retryAfterMs: number | undefined, attempt: number): number {
    // The server's Retry-After is an actual wait recommendation. It is only used when it
    // fits the local retry budget; otherwise the caller receives RateLimitedError directly.
    if (retryAfterMs !== undefined) return Math.max(0, retryAfterMs);
    const exponential = this.#retryBaseMs * 2 ** Math.max(0, attempt - 1);
    return Math.min(Math.max(0, exponential), this.#retryMaxMs);
  }
}

function defaultClientInfo(): ClientInfo {
  return {
    userAgent: `kitaplus-client/${KITAPLUS_CLIENT_VERSION}`,
    geraetTyp: "desktop",
    geraet: "kitaplus-client",
    browser: "kitaplus-client",
    browserVersion: KITAPLUS_CLIENT_VERSION,
    os: process.platform,
    osVersion: osRelease(),
    cpu: process.arch,
    browserFingerprint: "kitaplus-client",
    features: "{}",
    appVersion: KITAPLUS_CLIENT_VERSION,
  };
}

function normalizeBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new KitaPlusConfigError("The KitaPlus base URL is not valid.");
  }
  if (url.username || url.password) {
    throw new KitaPlusConfigError("The KitaPlus base URL must not contain credentials.");
  }
  if (url.pathname !== "/" || url.search || url.hash) {
    throw new KitaPlusConfigError("The KitaPlus base URL must be an origin without a path.");
  }
  const loopback = isLoopbackHost(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new KitaPlusConfigError(
      "KitaPlus credentials are only sent to the official HTTPS backend or a loopback test server.",
    );
  }
  if (url.origin !== KITAPLUS_API_ORIGIN && !loopback) {
    throw new KitaPlusConfigError(
      "KitaPlus credentials are only sent to the official backend or a loopback test server.",
    );
  }
  return url.origin;
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

function twoFactorMethod(value: unknown): TwoFactorMethod {
  if (value === 1 || value === "1" || value === "TOTP" || value === "totp") return "totp";
  if (value === 2 || value === "2" || value === "EMAIL_CODE" || value === "email-code") return "email-code";
  return "unknown";
}

function describeSession(session: PersistedSession, now: number): SessionInfo {
  const refreshExpiresAt = session.tokens.refreshTokenExpiresAt;
  const canRefresh =
    Boolean(session.tokens.refreshToken) && (refreshExpiresAt === null || refreshExpiresAt > now);
  if (session.refreshState.kind === "uncertain") {
    return {
      state: "uncertain",
      accessTokenExpiresAt: session.tokens.accessTokenExpiresAt,
      refreshTokenExpiresAt: refreshExpiresAt,
      rememberMe: session.tokens.rememberMe,
      canRefresh: false,
    };
  }
  if (session.refreshState.kind === "rejected") {
    return {
      state: "refresh-rejected",
      accessTokenExpiresAt: session.tokens.accessTokenExpiresAt,
      refreshTokenExpiresAt: refreshExpiresAt,
      rememberMe: session.tokens.rememberMe,
      canRefresh: false,
    };
  }
  if (refreshExpiresAt !== null && refreshExpiresAt <= now) {
    return {
      state: "expired",
      accessTokenExpiresAt: session.tokens.accessTokenExpiresAt,
      refreshTokenExpiresAt: refreshExpiresAt,
      rememberMe: session.tokens.rememberMe,
      canRefresh: false,
    };
  }
  if (
    session.tokens.accessTokenExpiresAt === null ||
    session.tokens.accessTokenExpiresAt <= now
  ) {
    return {
      state: "needs-refresh",
      accessTokenExpiresAt: session.tokens.accessTokenExpiresAt,
      refreshTokenExpiresAt: refreshExpiresAt,
      rememberMe: session.tokens.rememberMe,
      canRefresh,
    };
  }
  return {
    state: "active",
    accessTokenExpiresAt: session.tokens.accessTokenExpiresAt,
    refreshTokenExpiresAt: refreshExpiresAt,
    rememberMe: session.tokens.rememberMe,
    canRefresh,
  };
}

function assertSessionUsable(session: PersistedSession): void {
  if (session.refreshState.kind === "uncertain") {
    throw new SessionStateUncertainError(session.refreshState.reason);
  }
  if (session.refreshState.kind === "rejected") {
    throw new ReauthRequiredError(session.refreshState.reason);
  }
}

function pageInfo(returned: number, total: number | null, paging: { page: number; start: number; limit: number }): PageInfo {
  const end = paging.start + returned;
  let hasMore: boolean | null;
  if (total !== null) hasMore = end < total;
  else if (returned === 0) hasMore = false;
  else hasMore = null;
  return {
    page: paging.page,
    start: paging.start,
    limit: paging.limit,
    total,
    hasMore,
    nextStart: hasMore === false ? null : end,
  };
}

function normalizePaging(options: PageOptions, defaultLimit: number): { page: number; start: number; limit: number } {
  const limit = clamp(options.limit ?? defaultLimit, 1, MAX_PAGE_LIMIT);
  const page = options.page === undefined ? undefined : clamp(options.page, 1, 1_000_000);
  const start = options.start === undefined ? undefined : Math.max(0, Math.floor(options.start));
  if (page !== undefined && start !== undefined) return { page, start, limit };
  if (start !== undefined) return { page: Math.floor(start / limit) + 1, start, limit };
  const resolvedPage = page ?? 1;
  return { page: resolvedPage, start: (resolvedPage - 1) * limit, limit };
}

function validateYearMonth(year: number, month: number): void {
  if (!Number.isInteger(year) || year < 1 || year > 9999) {
    throw new KitaPlusConfigError("year must be an integer from 1 to 9999.");
  }
  if (!Number.isInteger(month) || month < 1 || month > 12) {
    throw new KitaPlusConfigError("month must be an integer from 1 to 12.");
  }
}

/** A strict, existing `YYYY-MM-DD` calendar date. Anything else is a caller error, not a KitaPlus problem. */
function strictDateOnly(value: string, label: string): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !isExistingCalendarDate(value)) {
    throw new KitaPlusConfigError(`${label} must be an existing calendar date in YYYY-MM-DD form.`);
  }
  return value;
}

/** A strict `YYYY-MM-DD` date as the zero-padded German `DD.MM.YYYY` the Ext form expects. */
function toGermanDate(value: string): string {
  const [year, month, day] = value.split("-");
  return `${day}.${month}.${year}`;
}

function tryParseJson(body: Uint8Array): unknown {
  if (body.byteLength === 0) return undefined;
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidBase64(value: string): boolean {
  if (value.length === 0 || value.length % 4 !== 0) return false;
  let padding = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x3d) {
      // '=' may only appear in the final one or two positions.
      padding += 1;
      if (padding > 2 || index < value.length - 2) return false;
      continue;
    }
    if (padding > 0) return false;
    const base64 =
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a) ||
      (code >= 0x30 && code <= 0x39) ||
      code === 0x2b ||
      code === 0x2f;
    if (!base64) return false;
  }
  // The modulo-4 check plus padding position rules also reject impossible combinations
  // such as a single trailing '=' after only two data characters.
  return true;
}

function scalarOrUndefined(value: unknown): string | undefined {
  if (typeof value === "string" && value) return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function jwtExpiryMs(token: string): number | null {
  const parts = token.split(".");
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as { exp?: unknown };
    return typeof payload.exp === "number" && Number.isFinite(payload.exp) ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

function relativeExpiry(value: unknown, now: number): number | null {
  const seconds =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\d+$/.test(value.trim())
        ? Number(value.trim())
        : Number.NaN;
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return now + seconds * 1000;
}

function absoluteExpiry(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value > 1_000_000_000_000 ? value : value * 1000;
  }
  if (typeof value === "string" && value.trim()) {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      const number = Number(trimmed);
      return number > 1_000_000_000_000 ? number : number * 1000;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function parseRetryAfter(value: string | undefined, now: number): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1000;
  }
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(0, date - now);
  return undefined;
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}

function nonNegativeInteger(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : fallback;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(Math.max(Math.floor(value), minimum), maximum);
}
