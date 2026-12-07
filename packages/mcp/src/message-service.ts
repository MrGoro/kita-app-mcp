/**
 * P3 message service: the application-level operations behind the planned
 * message-search tool and CLI command. CLI and MCP will expose these same
 * operations, so the result contract lives here and not in either surface.
 *
 * Part A scans the two message channels independently through the public
 * `getBoardPage` and `getInboxPage` methods, projects a searchable candidate
 * list without bodies, attachment bytes or upstream raw fields, and reports
 * per-source coverage with warnings and next actions.
 *
 * Part B builds on those identities: `findMessages` pages the verified hit list
 * with versioned authenticated cursors, `getMessage` resolves an opaque message
 * reference against a bounded re-read of the visible source and returns the body
 * as plain text, and `getAttachment` downloads the original bytes only after the
 * message, channel and attachment were all confirmed. Cursors and references are
 * opaque AES-256-GCM tokens under the private installation key (message-tokens.ts);
 * runtime key provisioning and the host file channel stay part of P4.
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
 * - A channel that rejects its first page is reported `failed` with a
 *   `fetch-failed:<code>` reason. The client carries no specific marker that
 *   separates a disabled module from a generic rejection, so the service never
 *   claims module-unavailable; transport failures stay failed too.
 */

import {
  AttachmentUnavailableError,
  InvalidInputError,
  KitaPlusConfigError,
} from "kitaplus-client";
import type {
  AttachmentRef,
  BoardPost,
  InboxItem,
  KitaPlusClient,
} from "kitaplus-client";
import { createHash } from "node:crypto";
import {
  MessageSnapshotChangedError,
  MessageTokenCodec,
  MessageTokenError,
} from "./message-tokens.js";
import type {
  CursorTokenPayload,
  MessageRefPayload,
  MessageTokenSourceFilter,
} from "./message-tokens.js";

export const MESSAGE_TIME_ZONE = "Europe/Berlin";
/** Default window: today and the previous 29 calendar days in Europe/Berlin. */
export const DEFAULT_MESSAGE_WINDOW_DAYS = 30;
/** Starting budget per channel: four pages à 50 rows, as in the Part A contract. */
const DEFAULT_MAX_PAGES_PER_SOURCE = 4;
const DEFAULT_PAGE_LIMIT = 50;
/** Page size of the paged find operation: 20 hits, at most 50 per page. */
export const DEFAULT_FIND_PAGE_SIZE = 20;
const MAX_FIND_PAGE_SIZE = 50;
/** Default lifetime of issued cursors and references. */
export const DEFAULT_TOKEN_TTL_MS = 30 * 60 * 1000;
/** Explicit plain-text budget of one message detail. */
export const DEFAULT_MESSAGE_TEXT_LIMIT = 20_000;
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
  /**
   * Private installation key for the Part B cursors and references, at least 32
   * bytes as a Buffer, a hex string or a Base64 string. Required by `findMessages`,
   * `getMessage` and `getAttachment`; Part A's `findCandidates` works without it.
   * Runtime key provisioning is part of P4.
   */
  installationKey?: Buffer | Uint8Array | string | null;
  /** Lifetime of issued cursors and references in milliseconds. Default 30 minutes. */
  tokenTtlMs?: number;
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
  /** `empty-page`, `consistent-total`, `repeated-page`, `inconsistent-total`, `page-limit` or `fetch-failed:<code>`. */
  reason: string | null;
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
   * internally and reports the inspected slice. `findMessages` adds the real
   * continuation.
   */
  nextCursor: null;
}

// ---------------------------------------------------------------------------
// Part B: paged find, references, detail and original download
// ---------------------------------------------------------------------------

export interface FindMessagesRequest extends FindMessageCandidatesRequest {
  /** Hits per page: integer from 1 to 50. Default 20. */
  limit?: number | null;
  /** Opaque cursor issued by a previous `findMessages` page. */
  cursor?: string | null;
}

/** One verified hit of a page, paired with its opaque message reference. */
export interface MessageHit {
  candidate: MessageCandidate;
  /** Versioned, authenticated, expiring reference. Opaque to models and CLI. */
  messageRef: string;
  /**
   * Opaque references for the downloadable attachments of this message, paired
   * with `messageRef`, so an unambiguous original can be opened directly.
   * Attachments explicitly marked missing are excluded.
   */
  attachments: MessageAttachmentDetail[];
}

export interface FindMessagesResult {
  hits: MessageHit[];
  /** Page build time as UTC ISO timestamp. */
  asOf: string;
  /** Coverage of the re-read slice; present on every page, including the last. */
  coverage: MessageCoverage;
  warnings: MessageWarning[];
  /** Only set when another verified hit exists beyond this page. */
  nextCursor: string | null;
}

export interface GetMessageRequest {
  /** Opaque message reference from a `findMessages` hit. */
  messageRef: string;
}

export interface MessageAttachmentDetail extends MessageAttachmentSummary {
  /** Opaque reference pairing this attachment with its message. */
  attachmentRef: string;
}

export interface MessageTextTruncation {
  limit: number;
  /** Length of the plain text before truncation. */
  textLength: number;
  reason: "text-limit-exceeded";
  action: string;
}

export interface GetMessageResult {
  source: MessageCandidateSource;
  board: MessageBoardIdentity | null;
  inbox: MessageInboxIdentity | null;
  title: string | null;
  /** Publication day in Europe/Berlin; `null` when the row carries no parseable date. */
  publishedDate: string | null;
  /** Publication instant with a reliable Europe/Berlin offset; `null` when undated. */
  publishedAt: string | null;
  sourcePublishedAt: string | null;
  endsAt: string | null;
  replyDeadline: string | null;
  pendingConfirmation: boolean | null;
  answered: boolean | null;
  /** Message body as plain text: paragraphs and line breaks kept, no active markup. */
  text: string | null;
  textTruncated: boolean;
  /** Set only when the text budget was exceeded; never a silent truncation. */
  truncation: MessageTextTruncation | null;
  attachments: MessageAttachmentDetail[];
  attachmentCount: number;
  messageRef: string;
  /** Re-read completion time as UTC ISO timestamp. */
  resolvedAt: string;
}

export interface GetAttachmentRequest {
  /** Opaque message reference of the message that carries the attachment. */
  messageRef: string;
  /** Opaque attachment reference from the message detail. */
  attachmentRef: string;
}

/** Structured metadata plus the complete, unmodified original bytes. */
export interface GetAttachmentResult {
  source: MessageCandidateSource;
  attachmentId: number;
  filename: string;
  mimeType: string;
  size: number;
  /** SHA-256 hex digest of the exact returned bytes. */
  sha256: string;
  bytes: Uint8Array;
  /** Reference to the carrying message, confirmed before the download. */
  message: {
    source: MessageCandidateSource;
    board: MessageBoardIdentity | null;
    inbox: MessageInboxIdentity | null;
    title: string | null;
    publishedDate: string | null;
  };
  messageRef: string;
  attachmentRef: string;
  /** Download completion time as UTC ISO timestamp. */
  fetchedAt: string;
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
  endProven: boolean;
  rows: RawRow[];
  followUpsSeen: number;
}

interface SearchRun {
  plan: RequestPlan;
  /** Verified hits in the deterministic order. */
  drafts: CandidateDraft[];
  sourceCoverages: MessageSourceCoverage[];
  warnings: MessageWarning[];
  followUpsSeen: number;
  complete: boolean;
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
  readonly #codec: MessageTokenCodec | null;
  readonly #tokenTtlMs: number;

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
    this.#tokenTtlMs = boundedInteger(
      options.tokenTtlMs,
      DEFAULT_TOKEN_TTL_MS,
      1,
      24 * 60 * 60 * 1000,
      "tokenTtlMs",
    );
    this.#codec =
      options.installationKey === undefined || options.installationKey === null
        ? null
        : new MessageTokenCodec(options.installationKey);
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
    const run = await this.#runSearch(parseRequest(request, this.#now));
    return {
      candidates: run.drafts.map((draft) => draft.candidate),
      asOf: new Date(this.#now()).toISOString(),
      coverage: buildCoverage(run),
      warnings: run.warnings,
      nextCursor: null,
    };
  }

  /**
   * Part B find: the same bounded scan, paged over the verified hits. The first
   * call pins the effective window (including resolved relative defaults) and
   * binds the filter, the account and a fingerprint of the ordered hits and
   * coverage into an authenticated cursor. The search is bound to one parent
   * profile: the account is read before and after the candidate scan and no
   * reference is minted across a profile change. A continuation re-reads the
   * same bounded slice and rejects altered filters (`MessageTokenError`, reason
   * `filter-changed`) or a changed verified slice (`MessageSnapshotChangedError`).
   * `nextCursor` appears only while another verified hit exists; coverage and
   * warnings are reported on every page, including the exhausted one.
   */
  async findMessages(request: FindMessagesRequest = {}): Promise<FindMessagesResult> {
    const codec = this.#requireCodec();
    if (request.cursor !== undefined && request.cursor !== null) {
      return this.#continueSearch(codec, request);
    }

    const limit = parsePageLimit(request.limit);
    const plan = parseRequest(request, this.#now);
    const accountBefore = await this.#currentAccountId();
    const run = await this.#runSearch(plan);
    const accountId = await this.#currentAccountId();
    if (accountId !== accountBefore) {
      // No cursors or references are minted across an account change.
      throw new MessageTokenError(
        "message",
        "foreign-account",
        "The parent profile changed during the search; no cursors or references were issued. Run a new search in the current profile.",
      );
    }
    return this.#buildPage({
      codec,
      accountId: run.drafts.length === 0 ? null : accountId,
      plan,
      run,
      offset: 0,
      limit,
    });
  }

  /**
   * Part B detail: resolve an opaque message reference against a bounded re-read
   * of its channel. The reference is bound to the account and the concrete row
   * identity; the current visible row provides the body and the metadata, never
   * a cached copy. The account is rechecked after the re-read: a profile change
   * withholds the detail instead of exposing foreign text. Body text is plain
   * text without active markup.
   */
  async getMessage(request: GetMessageRequest): Promise<GetMessageResult> {
    const codec = this.#requireCodec();
    if (typeof request?.messageRef !== "string" || request.messageRef === "") {
      throw new InvalidInputError(`"messageRef" must be a non-empty string token.`);
    }
    const ref = codec.decodeMessageRef(request.messageRef, this.#now());
    await this.#assertAccount(ref.acct, "message");

    const scan = await this.#scanSource(ref.source);
    const row = findVisibleRow(scan.rows, ref.source, refIdentity(ref));
    if (!row || isRowDeletedOrDraft(row)) {
      throw new MessageTokenError(
        "message",
        "not-visible",
        `The referenced message is not visible in the bounded re-read of the ${ref.source} channel${
          scan.reason ? ` (${scan.reason})` : ""
        }.`,
      );
    }
    // Final account recheck: a profile change during the re-read withholds the detail.
    await this.#assertAccount(ref.acct, "message");
    return buildMessageDetail(
      codec,
      row,
      ref,
      request.messageRef,
      this.#now(),
      this.#now() + this.#tokenTtlMs,
    );
  }

  /**
   * Part B original download: confirms account, message identity and the
   * attachment-to-message pairing against the current visible row, rechecks the
   * account after the lookup and again after the download, and only then calls
   * the client download endpoint once. Returns the complete, unmodified bytes
   * with filename, MIME type, size and SHA-256. No file is written and no read
   * state is changed. A rejected pairing never reaches the download, and bytes
   * are not released if the account changed during the download.
   */
  async getAttachment(request: GetAttachmentRequest): Promise<GetAttachmentResult> {
    const codec = this.#requireCodec();
    if (typeof request?.messageRef !== "string" || request.messageRef === "") {
      throw new InvalidInputError(`"messageRef" must be a non-empty string token.`);
    }
    if (typeof request?.attachmentRef !== "string" || request.attachmentRef === "") {
      throw new InvalidInputError(`"attachmentRef" must be a non-empty string token.`);
    }
    const ref = codec.decodeMessageRef(request.messageRef, this.#now());
    const attachment = codec.decodeAttachmentRef(request.attachmentRef, this.#now());

    // The attachment reference must pair with exactly this message.
    if (
      attachment.acct !== ref.acct ||
      attachment.source !== ref.source ||
      !sameReferenceIdentity(ref, attachment)
    ) {
      throw new MessageTokenError(
        "attachment",
        "attachment-mismatch",
        `The attachment reference does not belong to this message.`,
      );
    }
    await this.#assertAccount(ref.acct, "message");

    const scan = await this.#scanSource(ref.source);
    const row = findVisibleRow(scan.rows, ref.source, refIdentity(ref));
    if (!row || isRowDeletedOrDraft(row)) {
      throw new MessageTokenError(
        "message",
        "not-visible",
        `The referenced message is not visible in the bounded re-read of the ${ref.source} channel${
          scan.reason ? ` (${scan.reason})` : ""
        }.`,
      );
    }
    const attachments = row.post ? row.post.attachments : row.item?.message?.attachments ?? [];
    const current = attachments.find((entry) => entry.id === attachment.attachmentId);
    if (!current) {
      throw new MessageTokenError(
        "attachment",
        "attachment-mismatch",
        `The referenced attachment is no longer part of this message.`,
      );
    }
    if (current.isAvailable === false) {
      throw new AttachmentUnavailableError(ref.source, attachment.attachmentId);
    }

    // Only after message, channel and attachment were all confirmed, and after a
    // final account recheck: one download. Bytes are released only while the
    // profile is still the one the token was issued for.
    await this.#assertAccount(ref.acct, "message");
    const downloaded = await this.#client.downloadAttachment(ref.source, attachment.attachmentId);
    await this.#assertAccount(ref.acct, "message");
    const message = detailIdentity(row);
    return {
      source: downloaded.source,
      attachmentId: downloaded.attachmentId,
      filename: downloaded.filename,
      mimeType: downloaded.mimeType,
      size: downloaded.size,
      sha256: downloaded.sha256,
      bytes: downloaded.bytes,
      message: { source: message.source, board: message.board, inbox: message.inbox, title: message.title, publishedDate: message.publishedDate },
      messageRef: request.messageRef,
      attachmentRef: request.attachmentRef,
      fetchedAt: new Date(this.#now()).toISOString(),
    };
  }

  /**
   * Scan both channels of the plan, project and order the hits, build coverage
   * and warnings. Shared by `findCandidates` and `findMessages`.
   */
  async #runSearch(plan: RequestPlan): Promise<SearchRun> {
    const sources: MessageCandidateSource[] =
      plan.source === "board" ? ["board"] : plan.source === "inbox" ? ["inbox"] : ["board", "inbox"];

    const scans: SourceScan[] = [];
    const firstPageErrors: { source: MessageCandidateSource; error: unknown }[] = [];
    for (const source of sources) {
      try {
        scans.push(await this.#scanSource(source));
      } catch (error) {
        firstPageErrors.push({ source, error });
        scans.push({
          source,
          pagesRead: 0,
          rowsRead: 0,
          total: null,
          reason: `fetch-failed:${errorCodeOf(error)}`,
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

    return { plan, drafts, sourceCoverages, warnings, followUpsSeen, complete };
  }

  /** Validate the account binding and build the continuation plan from the cursor. */
  async #continueSearch(codec: MessageTokenCodec, request: FindMessagesRequest): Promise<FindMessagesResult> {
    const cursor = codec.decodeCursor(request.cursor, this.#now());
    await this.#assertAccount(cursor.acct, "cursor");
    const plan = continuationPlan(codec, request, cursor);
    const run = await this.#runSearch(plan);
    // The continuation must stay bound to the same parent profile as its cursor.
    await this.#assertAccount(cursor.acct, "cursor");

    const snapshot = snapshotFingerprint(codec, run.drafts, run.sourceCoverages);
    if (snapshot !== cursor.snapshot) {
      throw new MessageSnapshotChangedError();
    }
    return this.#buildPage({
      codec,
      accountId: cursor.acct,
      plan,
      run,
      offset: cursor.offset,
      limit: cursor.limit,
    });
  }

  /** Cut the verified hit list into one page and issue cursors and references. */
  #buildPage(args: {
    codec: MessageTokenCodec;
    accountId: number | null;
    plan: RequestPlan;
    run: SearchRun;
    offset: number;
    limit: number;
  }): FindMessagesResult {
    const { codec, accountId, plan, run, offset, limit } = args;
    const page = run.drafts.slice(offset, offset + limit);
    const hasMore = offset + page.length < run.drafts.length;
    const nowMs = this.#now();
    const expiresAtMs = nowMs + this.#tokenTtlMs;

    const hits: MessageHit[] = page.map((draft) => {
      if (accountId === null) {
        // Unreachable in practice: a non-empty page always issues references.
        throw new KitaPlusConfigError("A hit page needs an account binding for its references.");
      }
      const candidate = draft.candidate;
      const board = candidate.board
        ? { postId: candidate.board.postId, facilityId: candidate.board.facilityId }
        : null;
      const inbox = candidate.inbox
        ? { recipientId: candidate.inbox.recipientId, messageId: candidate.inbox.messageId }
        : null;
      const messageRef = codec.encodeMessageRef(
        {
          acct: accountId,
          source: candidate.source,
          board: board ?? undefined,
          inbox: inbox ?? undefined,
        },
        expiresAtMs,
      );
      return {
        candidate,
        messageRef,
        // Explicitly missing attachments never receive a file reference.
        attachments: issueAttachmentRefs(
          codec,
          accountId,
          candidate.source,
          board,
          inbox,
          candidate.attachments.filter((attachment) => attachment.isAvailable !== false),
          expiresAtMs,
        ),
      };
    });

    let nextCursor: string | null = null;
    if (hasMore && accountId !== null) {
      nextCursor = codec.encodeCursor(
        {
          acct: accountId,
          source: plan.source as MessageTokenSourceFilter,
          queryFingerprint: queryBindingFingerprint(codec, plan),
          snapshot: snapshotFingerprint(codec, run.drafts, run.sourceCoverages),
          offset: offset + limit,
          limit,
          from: plan.from,
          to: plan.to,
          hasAttachments: plan.hasAttachments,
        },
        expiresAtMs,
      );
    }

    return {
      hits,
      asOf: new Date(nowMs).toISOString(),
      coverage: buildCoverage(run),
      warnings: run.warnings,
      nextCursor,
    };
  }

  async #currentAccountId(): Promise<number> {
    const account = await this.#client.getAccountId();
    return account.id;
  }

  /** Fail with a recoverable error when the token belongs to another profile. Account ids stay opaque. */
  async #assertAccount(accountId: number, kind: "cursor" | "message"): Promise<void> {
    const current = await this.#currentAccountId();
    if (current !== accountId) {
      throw new MessageTokenError(
        kind,
        "foreign-account",
        `The token was issued for another parent profile. Run a new search in the current profile.`,
      );
    }
  }

  #requireCodec(): MessageTokenCodec {
    if (!this.#codec) {
      throw new KitaPlusConfigError(
        "This message service was created without an installation key; cursors and references need one.",
      );
    }
    return this.#codec;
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
        // A failure of the first page propagates; the caller decides whether it
        // fails every channel or only one. Later failures keep the rows so far.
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

    return { source, pagesRead: pages, rowsRead, total, reason, endProven, rows, followUpsSeen };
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
// Part B: paging, filter binding, snapshot fingerprint
// ---------------------------------------------------------------------------

function parsePageLimit(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_FIND_PAGE_SIZE;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_FIND_PAGE_SIZE) {
    throw new InvalidInputError(`"limit" must be an integer from 1 to ${MAX_FIND_PAGE_SIZE}.`);
  }
  return value;
}

/**
 * Build the continuation plan from the pinned cursor bindings. Omitted filters
 * keep the cursor values (the window survives a Berlin midnight rollover); an
 * altered filter is a recoverable rejection. The recomputed fingerprint covers
 * every bound at once, so no filter can slip through unnoticed.
 */
function continuationPlan(
  codec: MessageTokenCodec,
  request: FindMessagesRequest,
  cursor: CursorTokenPayload,
): RequestPlan {
  if (request.limit !== undefined && request.limit !== null && request.limit !== cursor.limit) {
    throw new InvalidInputError(
      `"limit" is fixed by the cursor (${cursor.limit}); omit it or start a new search.`,
    );
  }
  if (request.source !== undefined && request.source !== null && request.source !== cursor.source) {
    throw new MessageTokenError(
      "cursor",
      "filter-changed",
      `The continuation changed "source"; only the pinned filter may continue.`,
    );
  }
  if (request.query !== undefined && request.query !== null && typeof request.query !== "string") {
    throw new InvalidInputError(`"query" must be a string.`);
  }
  if (
    request.hasAttachments !== undefined &&
    request.hasAttachments !== null &&
    typeof request.hasAttachments !== "boolean"
  ) {
    throw new InvalidInputError(`"hasAttachments" must be a boolean.`);
  }

  const query = request.query ? normalizeText(request.query) : "";
  const plan: RequestPlan = {
    source: cursor.source,
    query: query || null,
    from: parseOptionalDate(request.from, "from") ?? cursor.from,
    to: parseOptionalDate(request.to, "to") ?? cursor.to,
    hasAttachments: request.hasAttachments ?? cursor.hasAttachments,
  };
  if (plan.from !== null && plan.to !== null && plan.from > plan.to) {
    throw new InvalidInputError(`"from" (${plan.from}) must not be after "to" (${plan.to}).`);
  }
  if (queryBindingFingerprint(codec, plan) !== cursor.queryFingerprint) {
    throw new MessageTokenError(
      "cursor",
      "filter-changed",
      `The continuation changed a pinned search filter; only the original filter may continue.`,
    );
  }
  return plan;
}

/** HMAC fingerprint of the effective filter binding; the search text itself stays out. */
function queryBindingFingerprint(codec: MessageTokenCodec, plan: RequestPlan): string {
  return codec.bindingFingerprint(
    JSON.stringify([plan.source, plan.query ?? "", plan.from, plan.to, plan.hasAttachments]),
  );
}

/**
 * HMAC fingerprint of the ordered verified hits and the coverages. The full
 * projected hit metadata is compared (title, status flags, attachment file
 * metadata and identities), but only as a fingerprint: no hit text enters the
 * token payload.
 */
function snapshotFingerprint(
  codec: MessageTokenCodec,
  drafts: CandidateDraft[],
  sourceCoverages: MessageSourceCoverage[],
): string {
  const canonical = JSON.stringify({
    hits: drafts.map((draft) => draft.candidate),
    sources: sourceCoverages.map((coverage) => [
      coverage.source,
      coverage.status,
      coverage.reason,
      coverage.pagesRead,
      coverage.rowsRead,
      coverage.total,
      coverage.excludedUndated,
      coverage.excludedDraftOrDeleted,
      coverage.followUpsSeen,
    ]),
    followUpsSeen: sourceCoverages.reduce((sum, coverage) => sum + coverage.followUpsSeen, 0),
  });
  return codec.bindingFingerprint(canonical);
}

function buildCoverage(run: SearchRun): MessageCoverage {
  return {
    requested: {
      source: run.plan.source,
      query: run.plan.query,
      from: run.plan.from,
      to: run.plan.to,
      hasAttachments: run.plan.hasAttachments,
      timeZone: MESSAGE_TIME_ZONE,
    },
    status: run.complete ? "complete" : "partial",
    scope: {
      topLevelOnly: true,
      followUpsSearched: false,
      followUpsSeen: run.followUpsSeen,
    },
    excluded: {
      undated: run.sourceCoverages.reduce((sum, coverage) => sum + coverage.excludedUndated, 0),
      draftOrDeleted: run.sourceCoverages.reduce((sum, coverage) => sum + coverage.excludedDraftOrDeleted, 0),
    },
    sources: run.sourceCoverages,
  };
}

// ---------------------------------------------------------------------------
// Part B: reference resolution against the current visible rows
// ---------------------------------------------------------------------------

function refIdentity(
  ref: {
    board?: { postId: number; facilityId: number | null } | undefined;
    inbox?: { recipientId: number; messageId: number } | undefined;
  },
): { postId: number; facilityId: number | null } | { recipientId: number; messageId: number } {
  if (ref.board) return { postId: ref.board.postId, facilityId: ref.board.facilityId };
  const inbox = ref.inbox;
  if (!inbox) {
    // Unreachable: the token codec validates exactly one channel identity.
    throw new KitaPlusConfigError("The token carries no channel identity.");
  }
  return { recipientId: inbox.recipientId, messageId: inbox.messageId };
}

function findVisibleRow(
  rows: RawRow[],
  source: MessageCandidateSource,
  identity: { postId: number; facilityId: number | null } | { recipientId: number; messageId: number },
): RawRow | null {
  for (const row of rows) {
    if (row.source !== source) continue;
    if ("postId" in identity) {
      // The same post id can exist in more than one facility: both must match.
      if (row.post && row.post.id === identity.postId && row.post.facilityId === identity.facilityId) {
        return row;
      }
    } else if (
      row.item &&
      row.item.id === identity.recipientId &&
      row.item.message?.id === identity.messageId
    ) {
      return row;
    }
  }
  return null;
}

/** The Part A exclusion rule, re-checked while resolving a reference. */
function isRowDeletedOrDraft(row: RawRow): boolean {
  if (!row.item) return false;
  const draft = typeof row.item.raw.istEntwurf === "boolean" ? (row.item.raw.istEntwurf as boolean) : null;
  return row.item.deleted === true || draft === true;
}

/** Both references must bind the same account, channel and row identity. */
function sameReferenceIdentity(
  left: { acct: number; source: MessageCandidateSource; board?: { postId: number; facilityId: number | null }; inbox?: { recipientId: number; messageId: number } },
  right: { acct: number; source: MessageCandidateSource; board?: { postId: number; facilityId: number | null }; inbox?: { recipientId: number; messageId: number } },
): boolean {
  if (left.source !== right.source) return false;
  if (Boolean(left.board) !== Boolean(right.board)) return false;
  if (left.board && right.board) {
    return left.board.postId === right.board.postId && left.board.facilityId === right.board.facilityId;
  }
  if (left.inbox && right.inbox) {
    return left.inbox.recipientId === right.inbox.recipientId && left.inbox.messageId === right.inbox.messageId;
  }
  return false;
}

interface DetailIdentity {
  source: MessageCandidateSource;
  board: MessageBoardIdentity | null;
  inbox: MessageInboxIdentity | null;
  title: string | null;
  publishedDate: string | null;
}

function detailIdentity(row: RawRow): DetailIdentity {
  if (row.post) {
    const published = parseSourceTimestamp(row.post.date);
    return {
      source: "board",
      board: { postId: row.post.id, facilityId: row.post.facilityId, projectGroupId: row.post.projectGroupId },
      inbox: null,
      title: row.post.title,
      publishedDate: published ? dateKey(published) : null,
    };
  }
  const message = row.item?.message ?? null;
  const published = message ? parseSourceTimestamp(message.date) : null;
  return {
    source: "inbox",
    board: null,
    inbox: row.item
      ? {
          recipientId: row.item.id,
          messageId: message?.id ?? 0,
          childId: row.item.kindId,
          facilityId: message?.facilityId ?? null,
        }
      : null,
    title: message?.title ?? null,
    publishedDate: published ? dateKey(published) : null,
  };
}

// ---------------------------------------------------------------------------
// Part B: message detail projection and plain-text body
// ---------------------------------------------------------------------------

function buildMessageDetail(
  codec: MessageTokenCodec,
  row: RawRow,
  ref: MessageRefPayload,
  messageRef: string,
  nowMs: number,
  expiresAtMs: number,
): GetMessageResult {
  const identity = detailIdentity(row);
  const sourceAttachments: AttachmentRef[] = row.post
    ? row.post.attachments
    : row.item?.message?.attachments ?? [];
  const attachments = issueAttachmentRefs(
    codec,
    ref.acct,
    identity.source,
    identity.board ? { postId: identity.board.postId, facilityId: identity.board.facilityId } : null,
    identity.inbox ? { recipientId: identity.inbox.recipientId, messageId: identity.inbox.messageId } : null,
    sourceAttachments.map(summarizeAttachment),
    expiresAtMs,
  );
  const rawText = row.post ? row.post.text : row.item?.message?.text;
  const fullText = typeof rawText === "string" ? htmlToPlain(rawText) : null;
  const textTruncated = fullText !== null && fullText.length > DEFAULT_MESSAGE_TEXT_LIMIT;
  const text = textTruncated ? fullText.slice(0, DEFAULT_MESSAGE_TEXT_LIMIT) : fullText;

  const published = row.post
    ? parseSourceTimestamp(row.post.date)
    : row.item?.message
      ? parseSourceTimestamp(row.item.message.date)
      : null;

  return {
    source: identity.source,
    board: identity.board,
    inbox: identity.inbox,
    title: identity.title,
    publishedDate: identity.publishedDate,
    publishedAt: published ? formatZoned(wallTimeToInstant(published)) : null,
    sourcePublishedAt: (row.post ? row.post.date : row.item?.message?.date) ?? null,
    endsAt: row.post ? parseEndsAt(row.post.endsAt) : null,
    replyDeadline: row.item?.message ? parseEndsAt(row.item.message.replyDeadline) : null,
    pendingConfirmation: row.item
      ? pendingConfirmationOf(row.item.message?.requiresConfirmation ?? null, row.item.answered)
      : null,
    answered: row.item?.answered ?? null,
    text,
    textTruncated,
    truncation: textTruncated
      ? {
          limit: DEFAULT_MESSAGE_TEXT_LIMIT,
          textLength: fullText.length,
          reason: "text-limit-exceeded",
          action:
            "The body reached the explicit text limit and was cut. Continuation of long bodies is not implemented in this version; review the full message in the KitaPlus app.",
        }
      : null,
    attachments,
    attachmentCount: attachments.filter((attachment) => attachment.isAvailable !== false).length,
    messageRef,
    resolvedAt: new Date(nowMs).toISOString(),
  };
}

/**
 * Shared file-reference issuance for message detail and find hits: one opaque,
 * correctly paired reference per attachment, bound to account, channel and the
 * concrete row identity of the carrying message.
 */
function issueAttachmentRefs(
  codec: MessageTokenCodec,
  acct: number,
  source: MessageCandidateSource,
  board: { postId: number; facilityId: number | null } | null,
  inbox: { recipientId: number; messageId: number } | null,
  attachments: MessageAttachmentSummary[],
  expiresAtMs: number,
): MessageAttachmentDetail[] {
  return attachments.map((attachment) => ({
    ...attachment,
    attachmentRef: codec.encodeAttachmentRef(
      {
        acct,
        source,
        board: board ? { postId: board.postId, facilityId: board.facilityId } : undefined,
        inbox: inbox ? { recipientId: inbox.recipientId, messageId: inbox.messageId } : undefined,
        attachmentId: attachment.id,
      },
      expiresAtMs,
    ),
  }));
}

/**
 * Message body as plain text: paragraphs and line breaks survive, active markup
 * does not. HTML block ends become paragraph breaks, `<br>` a line break, list
 * items a bullet; any remaining tag is removed and entities decoded once, after
 * the tag pass, so decoded markup never re-enters as text structure. Text
 * without markup only gets normalized line endings.
 */
function htmlToPlain(raw: string): string {
  if (!/<[a-z!/]/i.test(raw)) return raw.replace(/\r\n?/g, "\n");
  const text = decodeEntities(
    raw
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, "")
      .replace(/<br\s*\/?\s*>/gi, "\n")
      .replace(/<li[^>]*>/gi, "\u2022 ")
      .replace(/<\/li\s*>/gi, "\n")
      .replace(/<\/(?:p|div|h[1-6]|ul|ol|table|thead|tbody|tr|blockquote|section|article|header|footer|aside|main)\s*>/gi, "\n\n")
      .replace(/<[^>]*>/g, ""),
  );
  const lines = text.replace(/\r\n?/g, "\n").split("\n").map((line) => line.trim());
  const out: string[] = [];
  let pendingBlank = false;
  for (const line of lines) {
    if (line === "") {
      if (out.length > 0) pendingBlank = true;
      continue;
    }
    if (pendingBlank) out.push("");
    pendingBlank = false;
    out.push(line);
  }
  return out.join("\n");
}

function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => codePointToString(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => codePointToString(Number(dec)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function codePointToString(codePoint: number): string {
  if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return "";
  try {
    return String.fromCodePoint(codePoint);
  } catch {
    return "";
  }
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
    followUpsSeen: scan.followUpsSeen,
    excludedUndated,
    excludedDraftOrDeleted,
    nextAction: nextActionFor(status, scan.reason),
  };
}

function nextActionFor(status: MessageSourceStatus, reason: string | null): string | null {
  if (status === "complete") return null;
  if (status === "failed") {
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
        code: "source-fetch-failed",
        message: `The ${channel} channel failed on its first page (${coverage.reason}).`,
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