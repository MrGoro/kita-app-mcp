/**
 * P3 message service, Part A: the application-level operation behind the planned
 * message-search tool and CLI command. CLI and MCP will expose this same operation,
 * so the result contract lives here and not in either surface.
 *
 * It scans the two message channels independently through the public `getBoardPage`
 * and `getInboxPage` methods, projects a searchable candidate list without bodies,
 * attachment bytes or upstream raw fields, and reports per-source coverage with
 * warnings and next actions. Part B builds cursors, opaque references, message
 * details and original bytes on top of the identities kept in these candidates.
 *
 * Domain decisions and their sources (docs/implementierung/09-mitteilungsdienst.md,
 * docs/kitaplus-api.md):
 * - Publication date filtering uses `datum` of the board post or the nested inbox
 *   message, never the inbox `abrufDatum` read timestamp.
 * - A pending confirmation exists only from the explicit pair
 *   `istBestaetigungspflichtig === true` and `istBeantwortet === false`; missing
 *   values stay unknown.
 * - Inbox rows explicitly marked deleted (`istGeloescht`) or draft (`istEntwurf`,
 *   currently only inside `raw`) are excluded. The draft flag is read as a checked
 *   boolean from `raw` only, because the client does not project it yet.
 * - Follow-up entries (`unterNachrichtToEmpfaengerList`) are never searched as
 *   standalone hits; the scope stays top-level and is reported in the coverage.
 * - A channel is called `module-unavailable` only with actual evidence: the first
 *   page of that channel was explicitly rejected upstream (HTTP 4xx or success:false,
 *   surfaced by the client as `UpstreamRejectedError`). Transport failures are not
 *   evidence of an absent module.
 */

import { InvalidInputError, KitaPlusConfigError, UpstreamRejectedError } from "kitaplus-client";
import type {
  AttachmentRef,
  BoardPost,
  InboxItem,
  KitaPlusClient,
} from "kitaplus-client";

export const MESSAGE_TIME_ZONE = "Europe/Berlin";
/** Default window: today and the previous 29 calendar days in Europe/Berlin. */
export const DEFAULT_MESSAGE_WINDOW_DAYS = 30;
/** Starting budget per channel: four pages à 50 rows, as in the Part A contract. */
const DEFAULT_MAX_PAGES_PER_SOURCE = 4;
const DEFAULT_PAGE_LIMIT = 50;
const DAY_MS = 86_400_000;

export type MessageSourceFilter = "all" | "board" | "inbox";
export type MessageCandidateSource = "board" | "inbox";
export type MessageMatchedField = "title" | "attachment";

export interface FindMessageCandidatesRequest {
  /** Channel selection. Default `all`. */
  source?: MessageSourceFilter | null;
  /** Optional search term over normalized titles and displayed attachment filenames. */
  query?: string | null;
  /** Inclusive first publication day, `YYYY-MM-DD` in Europe/Berlin. Open when omitted together with `to`. */
  from?: string | null;
  /** Inclusive last publication day, `YYYY-MM-DD` in Europe/Berlin. Open when omitted together with `from`. */
  to?: string | null;
  /** Require at least one attachment that is not explicitly marked missing. */
  hasAttachments?: boolean | null;
}

export interface MessageServiceOptions {
  /** Upper bound for page fetches of one channel. Default 4. */
  maxPagesPerSource?: number;
  /** Page size for the channel lists. Default 50, the documented starting value. */
  pageLimit?: number;
  /** Injectable business clock for the default window and `asOf`. */
  now?: () => number;
}

export interface MessageBoardIdentity {
  postId: number;
  facilityId: number | null;
  projectGroupId: number | null;
}

export interface MessageInboxIdentity {
  /** Recipient entry id. Two recipients of one message keep separate identities. */
  recipientId: number;
  messageId: number;
  /** Child of the recipient entry (`kindId`). */
  childId: number | null;
  facilityId: number | null;
}

export interface MessageAttachmentSummary {
  id: number;
  name: string | null;
  extension: string | null;
  mimeType: string | null;
  isAvailable: boolean | null;
  /** Filename as displayed, including the advertised extension. */
  displayedName: string | null;
}

export interface MessageCandidate {
  source: MessageCandidateSource;
  /** Set for board posts, `null` for inbox recipients. */
  board: MessageBoardIdentity | null;
  /** Set for inbox recipients, `null` for board posts. */
  inbox: MessageInboxIdentity | null;
  title: string | null;
  /** Publication day in Europe/Berlin, `YYYY-MM-DD`. Always present: undated rows are excluded. */
  publishedDate: string;
  /** Publication instant with a reliable Europe/Berlin offset. */
  publishedAt: string;
  /** Raw `datum` as delivered by KitaPlus. */
  sourcePublishedAt: string | null;
  /** End of the board display, normalized; `null` for inbox rows or when unparseable. */
  endsAt: string | null;
  /** Structured reply deadline of the inbox message, normalized; `null` when missing. */
  replyDeadline: string | null;
  /** Only from explicit confirmation and answered flags; `null` stays unknown. Board rows: `null`. */
  pendingConfirmation: boolean | null;
  /** Inbox answered flag; `null` stays unknown. Board rows: `null`. */
  answered: boolean | null;
  attachments: MessageAttachmentSummary[];
  /** Attachments that are not explicitly marked missing. */
  attachmentCount: number;
  /** Which searchable fields matched the query. Empty when no query was given. */
  matchedFields: MessageMatchedField[];
}

export type MessageSourceStatus = "complete" | "partial" | "failed";

export interface MessageSourceCoverage {
  source: MessageCandidateSource;
  status: MessageSourceStatus;
  pagesRead: number;
  /** Upstream rows read for this channel, including excluded rows. */
  rowsRead: number;
  /** Last consistent `total`, or `null` when the upstream never said. */
  total: number | null;
  /** `empty-page`, `consistent-total`, `repeated-page`, `inconsistent-total`, `page-limit`, `module-unavailable` or `fetch-failed:<code>`. */
  reason: string | null;
  /** Evidence for calling the channel module-unavailable; `null` without evidence. */
  moduleEvidence: string | null;
  /** Nested follow-up rows observed but not searched. */
  followUpsSeen: number;
  /** Rows without a parseable publication date, skipped while the date filter is active. */
  excludedUndated: number;
  /** Rows explicitly marked deleted or draft. */
  excludedDraftOrDeleted: number;
  /** Next action when the coverage is bounded or unavailable; `null` when complete. */
  nextAction: string | null;
}

export interface MessageCoverage {
  requested: {
    source: MessageSourceFilter;
    /** Normalized search term, or `null` when no term was given. */
    query: string | null;
    from: string | null;
    to: string | null;
    hasAttachments: boolean | null;
    timeZone: typeof MESSAGE_TIME_ZONE;
  };
  /** `complete` only when every selected channel is complete and no undated gap remains. */
  status: "complete" | "partial";
  /** Searchable rows are the top-level channel entries only. */
  scope: {
    topLevelOnly: true;
    followUpsSearched: false;
    followUpsSeen: number;
  };
  excluded: {
    undated: number;
    draftOrDeleted: number;
  };
  sources: MessageSourceCoverage[];
}

export interface MessageWarning {
  code: string;
  message: string;
  /** Executable next step for the assistant or the user. */
  action: string | null;
}

export interface FindMessageCandidatesResult {
  candidates: MessageCandidate[];
  /** Scan completion time as UTC ISO timestamp. */
  asOf: string;
  coverage: MessageCoverage;
  warnings: MessageWarning[];
  /**
   * Always `null` for this operation: Part A consumes the source pagination
   * internally and reports the inspected slice. Part B adds the real continuation.
   */
  nextCursor: null;
}

interface RawRow {
  source: MessageCandidateSource;
  /** Deduplication key within one channel. */
  key: string;
  post: BoardPost | null;
  item: InboxItem | null;
}

interface SourceScan {
  source: MessageCandidateSource;
  pagesRead: number;
  rowsRead: number;
  total: number | null;
  reason: string | null;
  /** Evidence for `module-unavailable`; only from an explicit first-page rejection. */
  moduleEvidence: string | null;
  endProven: boolean;
  rows: RawRow[];
  followUpsSeen: number;
}

interface CandidateDraft {
  candidate: MessageCandidate;
  /** Instant for the deterministic sort. */
  instantMs: number;
}

interface ZonedInstant {
  instantMs: number;
  offsetMinutes: number;
}

interface SourceTimestamp {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const BERLIN_FORMAT = new Intl.DateTimeFormat("en-US", {
  timeZone: MESSAGE_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

export class MessageService {
  readonly #client: KitaPlusClient;
  readonly #maxPagesPerSource: number;
  readonly #pageLimit: number;
  readonly #now: () => number;

  constructor(client: KitaPlusClient, options: MessageServiceOptions = {}) {
    this.#client = client;
    this.#maxPagesPerSource = boundedInteger(
      options.maxPagesPerSource,
      DEFAULT_MAX_PAGES_PER_SOURCE,
      1,
      100,
      "maxPagesPerSource",
    );
    this.#pageLimit = boundedInteger(options.pageLimit, DEFAULT_PAGE_LIMIT, 1, 100, "pageLimit");
    this.#now = options.now ?? Date.now;
  }

  /**
   * Scan both message channels and return the searchable candidates of the inspected
   * slice. Invalid dates, reversed bounds or invalid filters throw `InvalidInputError`
   * before any request is sent. Hits already read stay in the result when a later
   * page or the other channel fails; a failure of every selected channel on its first
   * page rethrows the first typed client error instead of an empty success.
   */
  async findCandidates(
    request: FindMessageCandidatesRequest = {},
  ): Promise<FindMessageCandidatesResult> {
    const plan = parseRequest(request, this.#now);
    const sources: MessageCandidateSource[] =
      plan.source === "board" ? ["board"] : plan.source === "inbox" ? ["inbox"] : ["board", "inbox"];

    const scans: SourceScan[] = [];
    const firstPageErrors: { source: MessageCandidateSource; error: unknown }[] = [];
    for (const source of sources) {
      try {
        scans.push(await this.#scanSource(source));
      } catch (error) {
        firstPageErrors.push({ source, error });
        const evidence = moduleEvidenceOf(error);
        scans.push({
          source,
          pagesRead: 0,
          rowsRead: 0,
          total: null,
          reason: evidence ? "module-unavailable" : `fetch-failed:${errorCodeOf(error)}`,
          moduleEvidence: evidence,
          endProven: false,
          rows: [],
          followUpsSeen: 0,
        });
      }
    }

    // Every selected channel failing on its first page is an error, not an empty success.
    const first = firstPageErrors[0];
    if (first && firstPageErrors.length === sources.length) throw first.error;

    const undatedBySource = new Map<MessageCandidateSource, number>(sources.map((source) => [source, 0]));
    const draftBySource = new Map<MessageCandidateSource, number>(sources.map((source) => [source, 0]));
    const drafts: CandidateDraft[] = [];
    for (const scan of scans) {
      for (const row of scan.rows) {
        const built = buildCandidate(row, plan, undatedBySource, draftBySource);
        if (built) drafts.push(built);
      }
    }
    drafts.sort(compareDrafts);

    const sourceCoverages = scans.map((scan) =>
      buildSourceCoverage(scan, undatedBySource, draftBySource),
    );
    const warnings = buildWarnings(sourceCoverages);
    const followUpsSeen = scans.reduce((sum, scan) => sum + scan.followUpsSeen, 0);
    const complete =
      sourceCoverages.every((coverage) => coverage.status === "complete") &&
      [...undatedBySource.values()].every((count) => count === 0);

    return {
      candidates: drafts.map((draft) => draft.candidate),
      asOf: new Date(this.#now()).toISOString(),
      coverage: {
        requested: {
          source: plan.source,
          query: plan.query,
          from: plan.from,
          to: plan.to,
          hasAttachments: plan.hasAttachments,
          timeZone: MESSAGE_TIME_ZONE,
        },
        status: complete ? "complete" : "partial",
        scope: {
          topLevelOnly: true,
          followUpsSearched: false,
          followUpsSeen,
        },
        excluded: {
          undated: [...undatedBySource.values()].reduce((sum, count) => sum + count, 0),
          draftOrDeleted: [...draftBySource.values()].reduce((sum, count) => sum + count, 0),
        },
        sources: sourceCoverages,
      },
      warnings,
      nextCursor: null,
    };
  }

  /**
   * Fetch one channel page by page from offset 0. A short page or an old date never
   * ends the scan; the end is proven only by an empty page without a conflicting
   * `total` or by reaching a consistent `total` with progress. A repeated page, a
   * conflicting total or the page budget stops the scan as partial. A failure after
   * the first page keeps the rows read so far.
   */
  async #scanSource(source: MessageCandidateSource): Promise<SourceScan> {
    const seen = new Set<string>();
    const rows: RawRow[] = [];
    let start = 0;
    let pages = 0;
    let rowsRead = 0;
    let followUpsSeen = 0;
    let total: number | null = null;
    let reason: string | null = null;
    let endProven = false;

    for (;;) {
      let page;
      try {
        page = source === "board"
          ? await this.#client.getBoardPage({ start, limit: this.#pageLimit })
          : await this.#client.getInboxPage({ start, limit: this.#pageLimit });
      } catch (error) {
        // A failure of the first page propagates; the caller decides whether it is
        // total or one-channel evidence. Later failures keep the rows read so far.
        if (pages === 0) throw error;
        reason = `fetch-failed:${errorCodeOf(error)}`;
        break;
      }
      pages += 1;
      const totalChanged = total !== null && page.page.total !== null && total !== page.page.total;
      total ??= page.page.total;
      const returned = page.items.length;
      rowsRead += returned;
      let fresh = 0;
      for (const row of toRawRows(source, page.items)) {
        if (seen.has(row.key)) continue;
        seen.add(row.key);
        rows.push(row);
        fresh += 1;
        if (row.item) followUpsSeen += row.item.followUps.length;
      }

      if (totalChanged) {
        reason = "inconsistent-total";
        break;
      }
      // A repeated page ends the scan even when counting its rows would appear to
      // reach the announced total.
      if (returned > 0 && fresh === 0) {
        reason = "repeated-page";
        break;
      }
      if (returned === 0) {
        if (total === null || rowsRead === total) {
          endProven = true;
          reason = "empty-page";
        } else {
          // Rows announced but never delivered contradict the empty page.
          reason = "inconsistent-total";
        }
        break;
      }
      if (total !== null) {
        if (rowsRead > total) {
          reason = "inconsistent-total";
          break;
        }
        if (rowsRead === total) {
          endProven = true;
          reason = "consistent-total";
          break;
        }
      }
      if (pages >= this.#maxPagesPerSource) {
        reason = "page-limit";
        break;
      }
      start += returned;
    }

    return { source, pagesRead: pages, rowsRead, total, reason, moduleEvidence: null, endProven, rows, followUpsSeen };
  }
}

// ---------------------------------------------------------------------------
// Request validation and default window
// ---------------------------------------------------------------------------

interface RequestPlan {
  source: MessageSourceFilter;
  query: string | null;
  from: string | null;
  to: string | null;
  hasAttachments: boolean | null;
}

function parseRequest(request: FindMessageCandidatesRequest, now: () => number): RequestPlan {
  const source = request.source ?? "all";
  if (source !== "all" && source !== "board" && source !== "inbox") {
    throw new InvalidInputError(`"source" must be one of "all", "board" or "inbox".`);
  }

  if (request.query !== undefined && request.query !== null && typeof request.query !== "string") {
    throw new InvalidInputError(`"query" must be a string.`);
  }
  const query = request.query ? normalizeText(request.query) : "";

  const from = parseOptionalDate(request.from, "from");
  const to = parseOptionalDate(request.to, "to");
  if (from !== null && to !== null && from > to) {
    throw new InvalidInputError(`"from" (${from}) must not be after "to" (${to}).`);
  }
  let effectiveFrom = from;
  let effectiveTo = to;
  if (from === null && to === null) {
    // Without explicit bounds: today and the previous 29 calendar days in Europe/Berlin.
    const today = dateKeyFromInstant(now());
    effectiveFrom = addDays(today, -(DEFAULT_MESSAGE_WINDOW_DAYS - 1));
    effectiveTo = today;
  }

  if (
    request.hasAttachments !== undefined &&
    request.hasAttachments !== null &&
    typeof request.hasAttachments !== "boolean"
  ) {
    throw new InvalidInputError(`"hasAttachments" must be a boolean.`);
  }

  return {
    source,
    query: query || null,
    from: effectiveFrom,
    to: effectiveTo,
    hasAttachments: request.hasAttachments ?? null,
  };
}

function parseOptionalDate(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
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

// ---------------------------------------------------------------------------
// Row projection: identities, exclusions, filters, matched fields
// ---------------------------------------------------------------------------

function toRawRows(source: MessageCandidateSource, items: unknown[]): RawRow[] {
  if (source === "board") {
    return (items as BoardPost[]).map((post) => ({
      source,
      key: `${post.facilityId ?? "null"}:${post.id}`,
      post,
      item: null,
    }));
  }
  return (items as InboxItem[]).map((item) => ({
    source,
    key: `recipient:${item.id}`,
    post: null,
    item,
  }));
}

function buildCandidate(
  row: RawRow,
  plan: RequestPlan,
  undatedBySource: Map<MessageCandidateSource, number>,
  draftBySource: Map<MessageCandidateSource, number>,
): CandidateDraft | null {
  if (row.post) {
    const post = row.post;
    const published = parseSourceTimestamp(post.date);
    if (!published) {
      undatedBySource.set(row.source, (undatedBySource.get(row.source) ?? 0) + 1);
      return null;
    }
    const publishedDate = dateKey(published);
    if (!inWindow(publishedDate, plan)) return null;
    return finalize({
      source: row.source,
      board: { postId: post.id, facilityId: post.facilityId, projectGroupId: post.projectGroupId },
      inbox: null,
      title: post.title,
      publishedDate,
      publishedAt: formatZoned(wallTimeToInstant(published)),
      sourcePublishedAt: post.date,
      endsAt: parseEndsAt(post.endsAt),
      replyDeadline: null,
      pendingConfirmation: null,
      answered: null,
      attachments: post.attachments,
      published,
    }, plan);
  }

  const item = row.item;
  if (!item) return null;
  // Explicit deleted or draft rows never become candidates. The draft flag is only
  // available inside `raw` until the client projects it; read the checked boolean.
  const draft = typeof item.raw.istEntwurf === "boolean" ? (item.raw.istEntwurf as boolean) : null;
  if (item.deleted === true || draft === true) {
    draftBySource.set(row.source, (draftBySource.get(row.source) ?? 0) + 1);
    return null;
  }
  const message = item.message;
  const published = message ? parseSourceTimestamp(message.date) : null;
  if (!published) {
    undatedBySource.set(row.source, (undatedBySource.get(row.source) ?? 0) + 1);
    return null;
  }
  const publishedDate = dateKey(published);
  if (!inWindow(publishedDate, plan)) return null;
  return finalize({
    source: row.source,
    board: null,
    inbox: {
      recipientId: item.id,
      messageId: message?.id ?? 0,
      childId: item.kindId,
      facilityId: message?.facilityId ?? null,
    },
    title: message?.title ?? null,
    publishedDate,
    publishedAt: formatZoned(wallTimeToInstant(published)),
    sourcePublishedAt: message?.date ?? null,
    endsAt: null,
    replyDeadline: message ? parseEndsAt(message.replyDeadline) : null,
    pendingConfirmation: pendingConfirmationOf(message?.requiresConfirmation ?? null, item.answered),
    answered: item.answered,
    attachments: message?.attachments ?? [],
    published,
  }, plan);
}

function finalize(
  base: {
    source: MessageCandidateSource;
    board: MessageBoardIdentity | null;
    inbox: MessageInboxIdentity | null;
    title: string | null;
    publishedDate: string;
    publishedAt: string;
    sourcePublishedAt: string | null;
    endsAt: string | null;
    replyDeadline: string | null;
    pendingConfirmation: boolean | null;
    answered: boolean | null;
    attachments: AttachmentRef[];
    published: SourceTimestamp;
  },
  plan: RequestPlan,
): CandidateDraft | null {
  const attachments = base.attachments.map(summarizeAttachment);
  const attachmentCount = attachments.filter((attachment) => attachment.isAvailable !== false).length;
  if (plan.hasAttachments === true && attachmentCount === 0) return null;

  const matchedFields: MessageMatchedField[] = [];
  const query = plan.query;
  if (query) {
    const titleHit = base.title !== null && normalizeText(base.title).includes(query);
    const attachmentHit = attachments.some((attachment) =>
      attachment.displayedName !== null && normalizeText(attachment.displayedName).includes(query),
    );
    if (!titleHit && !attachmentHit) return null;
    if (titleHit) matchedFields.push("title");
    if (attachmentHit) matchedFields.push("attachment");
  }

  return {
    candidate: {
      source: base.source,
      board: base.board,
      inbox: base.inbox,
      title: base.title,
      publishedDate: base.publishedDate,
      publishedAt: base.publishedAt,
      sourcePublishedAt: base.sourcePublishedAt,
      endsAt: base.endsAt,
      replyDeadline: base.replyDeadline,
      pendingConfirmation: base.pendingConfirmation,
      answered: base.answered,
      attachments,
      attachmentCount,
      matchedFields,
    },
    instantMs: wallTimeToInstant(base.published).instantMs,
  };
}

/**
 * Pending confirmation only from the explicit pair `requiresConfirmation === true`
 * and `answered === false`. A missing value stays unknown (`null`).
 */
function pendingConfirmationOf(
  requiresConfirmation: boolean | null,
  answered: boolean | null,
): boolean | null {
  if (requiresConfirmation === null) return null;
  if (requiresConfirmation === false) return false;
  if (answered === null) return null;
  return answered === false;
}

function summarizeAttachment(attachment: AttachmentRef): MessageAttachmentSummary {
  const name = attachment.name?.trim() || null;
  const extension = attachment.extension?.trim() || null;
  const displayedName = name
    ? extension
      ? `${name}.${extension}`
      : name
    : extension;
  return {
    id: attachment.id,
    name: attachment.name,
    extension: attachment.extension,
    mimeType: attachment.mimeType,
    isAvailable: attachment.isAvailable,
    displayedName,
  };
}

function inWindow(publishedDate: string, plan: RequestPlan): boolean {
  if (plan.from !== null && publishedDate < plan.from) return false;
  if (plan.to !== null && publishedDate > plan.to) return false;
  return true;
}

/**
 * Deterministic order across channels: publication instant descending, then the
 * source (`board` before `inbox`), then facility/child id ascending (`null` first),
 * then the primary row id (`postId` or `recipientId`) ascending.
 */
function compareDrafts(left: CandidateDraft, right: CandidateDraft): number {
  if (left.instantMs !== right.instantMs) return right.instantMs - left.instantMs;
  const leftCandidate = left.candidate;
  const rightCandidate = right.candidate;
  if (leftCandidate.source !== rightCandidate.source) {
    return leftCandidate.source === "board" ? -1 : 1;
  }
  const leftScope = leftCandidate.board ? leftCandidate.board.facilityId : leftCandidate.inbox?.childId ?? null;
  const rightScope = rightCandidate.board ? rightCandidate.board.facilityId : rightCandidate.inbox?.childId ?? null;
  const scopeOrder = (leftScope ?? -1) - (rightScope ?? -1);
  if (scopeOrder !== 0) return scopeOrder;
  const leftId = leftCandidate.board ? leftCandidate.board.postId : leftCandidate.inbox?.recipientId ?? 0;
  const rightId = rightCandidate.board ? rightCandidate.board.postId : rightCandidate.inbox?.recipientId ?? 0;
  return leftId - rightId;
}

// ---------------------------------------------------------------------------
// Coverage and warnings
// ---------------------------------------------------------------------------

function buildSourceCoverage(
  scan: SourceScan,
  undatedBySource: Map<MessageCandidateSource, number>,
  draftBySource: Map<MessageCandidateSource, number>,
): MessageSourceCoverage {
  const excludedUndated = undatedBySource.get(scan.source) ?? 0;
  const excludedDraftOrDeleted = draftBySource.get(scan.source) ?? 0;
  const status: MessageSourceStatus =
    scan.pagesRead === 0
      ? "failed"
      : scan.endProven && excludedUndated === 0
        ? "complete"
        : "partial";
  return {
    source: scan.source,
    status,
    pagesRead: scan.pagesRead,
    rowsRead: scan.rowsRead,
    total: scan.total,
    reason: scan.reason,
    moduleEvidence: scan.moduleEvidence,
    followUpsSeen: scan.followUpsSeen,
    excludedUndated,
    excludedDraftOrDeleted,
    nextAction: nextActionFor(status, scan.reason),
  };
}

function nextActionFor(status: MessageSourceStatus, reason: string | null): string | null {
  if (status === "complete") return null;
  if (status === "failed" || reason === "module-unavailable") {
    return "Check whether this channel is active for the account in the KitaPlus app, then repeat the search.";
  }
  switch (reason) {
    case "page-limit":
      return "The search inspected a bounded slice of pages; older messages beyond it are not covered. Narrow the search or repeat it.";
    case "repeated-page":
      return "Upstream repeated a page; repeat the search or verify the channel in the KitaPlus app.";
    case "inconsistent-total":
      return "Upstream reported conflicting totals; repeat the search or verify the channel in the KitaPlus app.";
    default:
      return "Repeat the search; the channel stays partial until its pages are delivered.";
  }
}

function buildWarnings(sourceCoverages: MessageSourceCoverage[]): MessageWarning[] {
  const warnings: MessageWarning[] = [];
  for (const coverage of sourceCoverages) {
    const channel = coverage.source === "board" ? "board" : "inbox";
    if (coverage.status === "failed") {
      warnings.push({
        code:
          coverage.reason === "module-unavailable"
            ? "source-module-unavailable"
            : "source-fetch-failed",
        message:
          coverage.reason === "module-unavailable"
            ? `The ${channel} channel rejected its first page and is treated as unavailable (${coverage.moduleEvidence}).`
            : `The ${channel} channel failed on its first page (${coverage.reason}).`,
        action: coverage.nextAction,
      });
    } else if (coverage.reason === "page-limit") {
      warnings.push({
        code: "source-page-limit",
        message: `The ${channel} channel stopped at the page budget; its end is not proven.`,
        action: coverage.nextAction,
      });
    } else if (coverage.reason === "repeated-page") {
      warnings.push({
        code: "source-repeated-page",
        message: `The ${channel} channel repeated a page; its end is not proven.`,
        action: coverage.nextAction,
      });
    } else if (coverage.reason === "inconsistent-total") {
      warnings.push({
        code: "source-inconsistent-total",
        message: `The ${channel} channel reported conflicting page totals.`,
        action: coverage.nextAction,
      });
    } else if (coverage.reason !== null && coverage.reason !== "empty-page" && coverage.reason !== "consistent-total") {
      warnings.push({
        code: "source-fetch-failed",
        message: `The ${channel} channel stopped early (${coverage.reason}).`,
        action: coverage.nextAction,
      });
    }
    if (coverage.excludedUndated > 0) {
      warnings.push({
        code: "undated-rows-skipped",
        message: `${coverage.excludedUndated} ${channel} row(s) without a parseable publication date were skipped while the date filter is active.`,
        action: "Verify the affected rows in the KitaPlus app.",
      });
    }
  }
  return warnings;
}

/** Only an explicit upstream rejection is evidence of an absent module. */
function moduleEvidenceOf(error: unknown): string | null {
  if (error instanceof UpstreamRejectedError) {
    return `module-unavailable:upstream-rejected:http-${error.status}`;
  }
  return null;
}

function errorCodeOf(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return "unknown";
}

// ---------------------------------------------------------------------------
// Text normalization and displayed filenames
// ---------------------------------------------------------------------------

/** NFKC, collapsed whitespace and lowercase, per the Part A search contract. */
function normalizeText(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

// ---------------------------------------------------------------------------
// Europe/Berlin wall-clock handling
// ---------------------------------------------------------------------------

function parseEndsAt(value: string | null): string | null {
  const parsed = parseSourceTimestamp(value);
  return parsed ? formatZoned(wallTimeToInstant(parsed)) : null;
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
  return { year, month, day, hour, minute, second };
}

/** Resolve a Europe/Berlin wall-clock time to an instant; a gap shifts forward. */
function wallTimeToInstant(parts: SourceTimestamp): ZonedInstant {
  const tuple: [number, number, number, number, number, number] = [
    parts.year, parts.month, parts.day, parts.hour, parts.minute, parts.second,
  ];
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  const offsets = new Set<number>([
    offsetMinutesAt(asUtc - DAY_MS),
    offsetMinutesAt(asUtc),
    offsetMinutesAt(asUtc + DAY_MS),
  ]);
  const valid: ZonedInstant[] = [];
  for (const offset of offsets) {
    const instantMs = asUtc - offset * 60_000;
    if (sameWallClock(instantMs, tuple)) valid.push({ instantMs, offsetMinutes: offset });
  }
  if (valid.length >= 1) {
    // Ambiguous times use their first (daylight-saving) occurrence.
    valid.sort((left, right) => left.instantMs - right.instantMs);
    return valid[0] as ZonedInstant;
  }
  // Gap: shift forward using the offset in effect before the transition.
  const before = offsetMinutesAt(asUtc - DAY_MS);
  const instantMs = asUtc - before * 60_000;
  return { instantMs, offsetMinutes: offsetMinutesAt(instantMs) };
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

function ymdParts(value: string): [number, number, number] {
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  return [year, month, day];
}

function addDays(date: string, delta: number): string {
  const [year, month, day] = ymdParts(date);
  const shifted = new Date(Date.UTC(year, month - 1, day) + delta * DAY_MS);
  return shifted.toISOString().slice(0, 10);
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