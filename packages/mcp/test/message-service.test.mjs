import assert from "node:assert/strict";
import { test } from "node:test";
import { MessageService } from "../dist/message-service.js";
import {
  KitaPlusClient,
  MemorySessionStore,
  KitaPlusConfigError,
  InvalidInputError,
  UpstreamUnavailableError,
} from "kitaplus-client";
import {
  FakeTransport,
  makeSession,
  jsonResponse,
  queryOf,
  sendJson,
  startServer,
  NOW,
} from "../../client/test-support/upstream.mjs";

// NOW is 2027-01-15T08:00:00Z, i.e. 2027-01-15T09:00 in Europe/Berlin (winter time).

// ---------------------------------------------------------------------------
// Synthetic upstream helpers
// ---------------------------------------------------------------------------

function boardPost(id, datum, extra = {}) {
  return {
    id,
    einrichtungId: 10,
    projektgruppeId: null,
    datum,
    titel: `Beitrag ${id}`,
    text: null,
    ende: null,
    anhaenge: [],
    ...extra,
  };
}

function inboxItem(recipientId, messageId, datum, extra = {}, messageExtra = {}) {
  return {
    id: recipientId,
    kindId: 5,
    initialId: recipientId,
    nextId: null,
    abrufDatum: "2027-01-14T09:00:00",
    istBeantwortet: false,
    istGeloescht: false,
    istVerweigert: false,
    status: 0,
    nachricht: {
      id: messageId,
      einrichtungId: 10,
      initialId: messageId,
      previousId: null,
      datum,
      titel: `Nachricht ${messageId}`,
      text: null,
      istBestaetigungspflichtig: false,
      rueckmeldefrist: null,
      anhaenge: [],
      ...messageExtra,
    },
    ...extra,
  };
}

/**
 * Fake `/orga_nachrichten/index` and `/nachrichten/getNachrichten` upstream. Each
 * channel spec is `{ data, total, status?, respond?(query) }`.
 */
function messageUpstream(spec = {}) {
  const channels = {
    "/orga_nachrichten/index": spec.board ?? { data: [], total: 0 },
    "/nachrichten/getNachrichten": spec.inbox ?? { data: [], total: 0 },
  };
  return (request) => {
    const url = new URL(request.url);
    const channel = channels[url.pathname];
    if (!channel) return jsonResponse({ success: false, message: `unexpected path ${url.pathname}` }, 404);
    if (channel.respond) return channel.respond(queryOf(request), request);
    if (channel.status) return jsonResponse({ success: false, message: "synthetic failure" }, channel.status);
    return jsonResponse({ data: channel.data ?? [], total: channel.total ?? null });
  };
}

function serviceWith(handler, options = {}) {
  const transport = new FakeTransport(handler);
  const client = new KitaPlusClient({
    sessionStore: new MemorySessionStore(makeSession()),
    transport,
    now: () => NOW,
    retries: { maxRetries: 0 },
  });
  const service = new MessageService(client, { now: () => NOW, ...options });
  return { service, transport, client };
}

const JANUARY = { from: "2027-01-01", to: "2027-01-31" };

// ---------------------------------------------------------------------------
// Input validation before any request
// ---------------------------------------------------------------------------

test("invalid dates, reversed bounds and invalid filters fail before any request", async () => {
  const { service, transport } = serviceWith(messageUpstream());

  const cases = [
    [{ from: "2027-02-30", to: "2027-03-01" }, /not a real calendar date/],
    [{ from: "05.01.2027" }, /YYYY-MM-DD/],
    [{ from: "2027-01-05", to: "2027-01-04" }, /must not be after/],
    [{ source: "newsletter" }, /"source"/],
    [{ hasAttachments: "yes" }, /"hasAttachments"/],
    [{ query: 42 }, /"query"/],
  ];
  for (const [request, hint] of cases) {
    await assert.rejects(
      () => service.findCandidates(request),
      (error) => {
        assert.ok(error instanceof InvalidInputError, `expected InvalidInputError for ${JSON.stringify(request)}`);
        assert.equal(error.code, "invalid-input");
        assert.match(error.message, hint);
        return true;
      },
    );
  }
  assert.equal(transport.requests.length, 0, "invalid input must not send any request");

  assert.throws(() => new MessageService(null, { pageLimit: 0 }), KitaPlusConfigError);
  assert.throws(() => new MessageService(null, { maxPagesPerSource: 101 }), KitaPlusConfigError);
});

// ---------------------------------------------------------------------------
// Both sources, distinct identities, deterministic order
// ---------------------------------------------------------------------------

test("board posts and inbox recipients stay distinct and sort deterministically", async () => {
  const { service } = serviceWith(messageUpstream({
    board: {
      data: [
        boardPost(3, "2027-01-10T08:00:00", { einrichtungId: 10 }),
        boardPost(1, "2027-01-10T09:00:00", { einrichtungId: 20 }),
      ],
      total: 2,
    },
    inbox: { data: [inboxItem(7, 7, "2027-01-10T09:00:00")], total: 1 },
  }));

  const result = await service.findCandidates(JANUARY);

  // Same publication instant: board before inbox, then dates descending.
  assert.deepEqual(
    result.candidates.map((candidate) => [candidate.source, candidate.board?.postId ?? candidate.inbox?.recipientId]),
    [["board", 1], ["inbox", 7], ["board", 3]],
  );
  assert.equal(result.coverage.status, "complete");
  assert.deepEqual(result.coverage.requested, {
    source: "all",
    query: null,
    from: "2027-01-01",
    to: "2027-01-31",
    hasAttachments: null,
    timeZone: "Europe/Berlin",
  });
  const boardCandidate = result.candidates.find((candidate) => candidate.source === "board");
  assert.deepEqual(boardCandidate.board, { postId: 1, facilityId: 20, projectGroupId: null });
  assert.equal(boardCandidate.inbox, null);
  const inboxCandidate = result.candidates.find((candidate) => candidate.source === "inbox");
  assert.deepEqual(inboxCandidate.inbox, { recipientId: 7, messageId: 7, childId: 5, facilityId: 10 });
  assert.equal(inboxCandidate.board, null);
});

test("source=board and source=inbox scan only their channel", async () => {
  const spec = {
    board: { data: [boardPost(1, "2027-01-10T08:00:00")], total: 1 },
    inbox: { data: [inboxItem(2, 2, "2027-01-10T08:00:00")], total: 1 },
  };
  const boardOnly = serviceWith(messageUpstream(spec));
  const boardResult = await boardOnly.service.findCandidates({ ...JANUARY, source: "board" });
  assert.deepEqual(boardResult.candidates.map((candidate) => candidate.source), ["board"]);
  assert.deepEqual(boardResult.coverage.sources.map((source) => source.source), ["board"]);
  assert.ok(boardOnly.transport.gets.every((request) => new URL(request.url).pathname === "/orga_nachrichten/index"));

  const inboxOnly = serviceWith(messageUpstream(spec));
  const inboxResult = await inboxOnly.service.findCandidates({ ...JANUARY, source: "inbox" });
  assert.deepEqual(inboxResult.candidates.map((candidate) => candidate.source), ["inbox"]);
  assert.deepEqual(inboxResult.coverage.sources.map((source) => source.source), ["inbox"]);
  assert.ok(inboxOnly.transport.gets.every((request) => new URL(request.url).pathname === "/nachrichten/getNachrichten"));
});

// ---------------------------------------------------------------------------
// Search: Unicode, title and filename matches on later pages
// ---------------------------------------------------------------------------

test("a normalized query matches an umlaut title and an attachment filename on a later page", async () => {
  const { data, total } = laterPages();
  const respond = (query) => {
    assert.equal(query.limit, "2");
    return jsonResponse({ data: Number(query.start) === 0 ? data.slice(0, 2) : data.slice(2), total });
  };
  const { service, transport } = serviceWith(
    messageUpstream({ board: { respond }, inbox: { data: [], total: 0 } }),
    { pageLimit: 2 },
  );

  // Query with a decomposed ü (u + combining diaeresis), extra spaces and capitals.
  const titleHit = await service.findCandidates({ ...JANUARY, query: " MU\u0308SLI " });
  assert.deepEqual(
    titleHit.candidates.map((candidate) => [candidate.title, candidate.matchedFields]),
    [["Müslifault", ["title"]], ["Winterfest Müsli", ["title", "attachment"]]],
  );
  assert.deepEqual(
    transport.gets
      .filter((request) => new URL(request.url).pathname === "/orga_nachrichten/index")
      .map((request) => queryOf(request).start)
      .sort(),
    ["0", "2"],
    "the match was only proven after reading both pages",
  );

  // The filename has no extension in the data; the advertised extension joins the
  // display name and matches case-insensitively.
  const fileHit = await service.findCandidates({ ...JANUARY, query: " ZETTEL.PDF " });
  assert.equal(fileHit.candidates.length, 1);
  assert.equal(fileHit.candidates[0].title, "Filet");
  assert.deepEqual(fileHit.candidates[0].matchedFields, ["attachment"]);
  assert.deepEqual(fileHit.candidates[0].attachments[0].displayedName, "Zettel.pdf");

  const both = await service.findCandidates({ ...JANUARY, query: "MÜSLI" });
  assert.deepEqual(
    both.candidates.map((candidate) => [candidate.title, candidate.matchedFields]),
    [["Müslifault", ["title"]], ["Winterfest Müsli", ["title", "attachment"]]],
  );
  assert.equal(both.coverage.status, "complete");
});

function laterPages() {
  return {
    total: 5,
    data: [
      boardPost(1, "2027-01-08T10:00:00", { titel: "Sommerfest" }),
      boardPost(2, "2027-01-07T10:00:00", { titel: "Elternabend" }),
      // Precomposed ü; matched by a query with a combining diaeresis after NFKC.
      boardPost(3, "2027-01-05T10:00:00", { titel: "Müslifault" }),
      // The name has no extension; the advertised extension must join the display name.
      boardPost(4, "2027-01-06T10:00:00", {
        titel: "Filet",
        anhaenge: [{ id: 90, name: "Zettel", endung: "pdf", mimeType: "application/pdf", istDateiVorhanden: true }],
      }),
      boardPost(5, "2027-01-04T10:00:00", {
        titel: "Winterfest Müsli",
        anhaenge: [{ id: 91, name: "Müsli", endung: "pdf" }],
      }),
    ],
  };
}

// ---------------------------------------------------------------------------
// Dates: Berlin rollover, publication date versus read timestamp, gaps
// ---------------------------------------------------------------------------

test("the Berlin publication day decides the window, not the UTC day or the read timestamp", async () => {
  const { service } = serviceWith(messageUpstream({
    board: {
      data: [
        // 00:30 on 2027-01-01 in Berlin is 2026-12-31T23:30Z: the UTC day is behind.
        boardPost(1, "2027-01-01T00:30:00"),
        boardPost(2, "2026-12-31T23:00:00"),
      ],
      total: 2,
    },
    inbox: {
      data: [
        // Published January 2, read January 20: the read timestamp must not filter.
        inboxItem(11, 111, "2027-01-02T08:00:00", { abrufDatum: "2027-01-20T09:00:00" }),
        // Published December 30, read inside the window: excluded by its publication day.
        inboxItem(12, 112, "2026-12-30T08:00:00", { abrufDatum: "2027-01-21T09:00:00" }),
      ],
      total: 2,
    },
  }));

  const result = await service.findCandidates({ from: "2027-01-01", to: "2027-01-03" });

  assert.deepEqual(
    result.candidates.map((candidate) => [candidate.source, candidate.publishedDate]),
    [["inbox", "2027-01-02"], ["board", "2027-01-01"]],
  );
  const rollover = result.candidates.find((candidate) => candidate.source === "board");
  assert.equal(rollover.publishedAt, "2027-01-01T00:30:00+01:00");
  assert.equal(rollover.sourcePublishedAt, "2027-01-01T00:30:00");
});

test("rows without a parseable publication date are skipped and reported as a gap", async () => {
  const { service } = serviceWith(messageUpstream({
    board: { data: [boardPost(1, null), boardPost(2, "not-a-date")], total: 2 },
    inbox: { data: [inboxItem(11, 111, "2027-01-05T08:00:00"), inboxItem(12, 112, null)], total: 2 },
  }));

  const result = await service.findCandidates(JANUARY);

  assert.deepEqual(result.candidates.map((candidate) => candidate.source), ["inbox"]);
  assert.equal(result.coverage.status, "partial");
  const board = result.coverage.sources.find((source) => source.source === "board");
  assert.equal(board.status, "partial");
  assert.equal(board.excludedUndated, 2);
  assert.ok(board.nextAction);
  const inbox = result.coverage.sources.find((source) => source.source === "inbox");
  assert.equal(inbox.excludedUndated, 1);
  assert.equal(result.coverage.excluded.undated, 3);
  const gap = result.warnings.find((warning) => warning.code === "undated-rows-skipped");
  assert.ok(gap);
  assert.equal(result.warnings.filter((warning) => warning.code === "undated-rows-skipped").length, 2);
});

// ---------------------------------------------------------------------------
// Inbox recipients, confirmations, draft and deleted rows
// ---------------------------------------------------------------------------

test("two recipients of one inbox message keep their own identity and confirmation status", async () => {
  const { service } = serviceWith(messageUpstream({
    board: { data: [], total: 0 },
    inbox: {
      data: [
        inboxItem(21, 200, "2027-01-05T08:00:00", { istBeantwortet: false }, { istBestaetigungspflichtig: true }),
        inboxItem(22, 200, "2027-01-05T08:00:00", { istBeantwortet: true }, { istBestaetigungspflichtig: true }),
      ],
      total: 2,
    },
  }));

  const result = await service.findCandidates(JANUARY);

  assert.equal(result.candidates.length, 2);
  const [first, second] = result.candidates;
  assert.deepEqual([first.inbox.recipientId, second.inbox.recipientId], [21, 22]);
  assert.equal(first.inbox.messageId, 200);
  assert.equal(second.inbox.messageId, 200);
  // The confirmation status belongs to the recipient row, not to the shared message.
  assert.equal(first.pendingConfirmation, true);
  assert.equal(second.pendingConfirmation, false);
});

test("pending confirmation exists only from explicit confirmation and unanswered flags", async () => {
  const { service } = serviceWith(messageUpstream({
    inbox: {
      data: [
        inboxItem(1, 1, "2027-01-05T08:00:00", { istBeantwortet: false }, { istBestaetigungspflichtig: true }),
        inboxItem(2, 2, "2027-01-05T08:00:00", { istBeantwortet: true }, { istBestaetigungspflichtig: true }),
        inboxItem(3, 3, "2027-01-05T08:00:00", { istBeantwortet: null }, { istBestaetigungspflichtig: true }),
        inboxItem(4, 4, "2027-01-05T08:00:00", { istBeantwortet: null }, { istBestaetigungspflichtig: false }),
        inboxItem(5, 5, "2027-01-05T08:00:00", { istBeantwortet: false }, { istBestaetigungspflichtig: null }),
      ],
      total: 5,
    },
  }));

  const result = await service.findCandidates(JANUARY);
  assert.deepEqual(
    result.candidates.map((candidate) => candidate.pendingConfirmation),
    [true, false, null, false, null],
  );
});

test("rows explicitly marked deleted or draft are excluded, nested follow-ups are not searched", async () => {
  const { service } = serviceWith(messageUpstream({
    inbox: {
      data: [
        inboxItem(1, 1, "2027-01-05T08:00:00", { istGeloescht: true }),
        inboxItem(2, 2, "2027-01-05T08:00:00", { istEntwurf: true }),
        inboxItem(3, 3, "2027-01-05T08:00:00", { istEntwurf: false }),
        inboxItem(4, 4, "2027-01-05T08:00:00", { istEntwurf: "yes" }),
        {
          ...inboxItem(5, 5, "2027-01-05T08:00:00"),
          unterNachrichtToEmpfaengerList: [
            { id: 6, kindId: 5, nachricht: { id: 501, datum: "2027-01-05T09:00:00", titel: "Folge ohne Suche" } },
          ],
        },
      ],
      total: 5,
    },
  }));

  const result = await service.findCandidates(JANUARY);

  // Only the plain draft-false row, the non-boolean draft row and the top-level row remain.
  assert.deepEqual(result.candidates.map((candidate) => candidate.inbox.recipientId), [3, 4, 5]);
  const inbox = result.coverage.sources.find((source) => source.source === "inbox");
  assert.equal(inbox.excludedDraftOrDeleted, 2);
  assert.equal(result.coverage.excluded.draftOrDeleted, 2);
  // The follow-up row is not a candidate but bounds the search scope visibly.
  assert.deepEqual(result.coverage.scope, { topLevelOnly: true, followUpsSearched: false, followUpsSeen: 1 });
  const followUpQuery = await service.findCandidates({ ...JANUARY, query: "folge ohne suche" });
  assert.equal(followUpQuery.candidates.length, 0, "a follow-up title must not create a hit");
});

// ---------------------------------------------------------------------------
// has_attachments filter
// ---------------------------------------------------------------------------

test("has_attachments counts only attachments that are not explicitly missing", async () => {
  const { service } = serviceWith(messageUpstream({
    inbox: {
      data: [
        inboxItem(1, 1, "2027-01-05T08:00:00", {}, {
          anhaenge: [{ id: 11, name: "Flyer", endung: "pdf", istDateiVorhanden: false }],
        }),
        inboxItem(2, 2, "2027-01-05T08:00:00", {}, {
          anhaenge: [{ id: 12, name: "Brief", endung: "pdf" }],
        }),
        inboxItem(3, 3, "2027-01-05T08:00:00"),
      ],
      total: 3,
    },
  }));

  const withAttachments = await service.findCandidates({ ...JANUARY, hasAttachments: true });
  assert.deepEqual(withAttachments.candidates.map((candidate) => candidate.inbox.recipientId), [2]);
  assert.equal(withAttachments.candidates[0].attachmentCount, 1);

  const all = await service.findCandidates(JANUARY);
  assert.deepEqual(
    all.candidates.map((candidate) => candidate.attachmentCount),
    [0, 1, 0],
  );
});

// ---------------------------------------------------------------------------
// Empty results: complete, bounded and failed
// ---------------------------------------------------------------------------

test("a fully scanned empty result is complete and warning-free", async () => {
  const { service } = serviceWith(messageUpstream({}));
  const result = await service.findCandidates(JANUARY);
  assert.deepEqual(result.candidates, []);
  assert.equal(result.coverage.status, "complete");
  assert.ok(result.coverage.sources.every((source) => source.status === "complete" && source.reason === "empty-page"));
  assert.deepEqual(result.warnings, []);
  assert.equal(result.nextCursor, null);
});

test("a bounded slice without matches stays empty but partial", async () => {
  const { service } = serviceWith(messageUpstream({
    // The channel repeats its page; the repeated title never matches the query.
    board: {
      respond: () => jsonResponse({ data: [boardPost(1, "2027-01-05T08:00:00", { titel: "Sommerfest" })], total: 2 }),
    },
  }), { pageLimit: 1 });

  const result = await service.findCandidates({ ...JANUARY, query: "Winterfest" });
  assert.deepEqual(result.candidates, []);
  assert.equal(result.coverage.status, "partial");
  const board = result.coverage.sources.find((source) => source.source === "board");
  assert.equal(board.reason, "repeated-page");
  assert.ok(board.nextAction);
  assert.ok(result.warnings.some((warning) => warning.code === "source-repeated-page"));
});

test("a repeated page that would reach the total by row count is not treated as complete", async () => {
  const { service } = serviceWith(messageUpstream({
    board: {
      // Ignores `start`: counting repeated rows would appear to reach total 4.
      respond: () => jsonResponse({
        data: [boardPost(1, "2027-01-05T08:00:00"), boardPost(2, "2027-01-06T08:00:00")],
        total: 4,
      }),
    },
  }), { pageLimit: 2 });

  const result = await service.findCandidates(JANUARY);
  const board = result.coverage.sources.find((source) => source.source === "board");
  assert.equal(board.reason, "repeated-page");
  assert.equal(board.status, "partial");
  assert.equal(board.total, 4);
  assert.equal(result.coverage.status, "partial");
  assert.equal(result.candidates.length, 2);
});

test("conflicting totals stop the scan as partial", async () => {
  const { service } = serviceWith(messageUpstream({
    board: {
      respond: ({ start }) => start === "0"
        ? jsonResponse({ data: [boardPost(1, "2027-01-05T08:00:00"), boardPost(2, "2027-01-06T08:00:00")], total: 5 })
        : jsonResponse({ data: [boardPost(3, "2027-01-07T08:00:00"), boardPost(4, "2027-01-08T08:00:00")], total: 7 }),
    },
  }), { pageLimit: 2 });

  const result = await service.findCandidates(JANUARY);
  const board = result.coverage.sources.find((source) => source.source === "board");
  assert.equal(board.reason, "inconsistent-total");
  assert.equal(board.status, "partial");
  assert.ok(board.nextAction);
});

test("a short page with an old date does not stop the scan; the empty page proves the end", async () => {
  const { service } = serviceWith(messageUpstream({
    board: {
      respond: ({ start }) => {
        if (start === "0") return jsonResponse({ data: [boardPost(1, "2020-06-01T10:00:00")] });
        if (start === "1") return jsonResponse({ data: [boardPost(2, "2027-01-05T10:00:00")] });
        return jsonResponse({ data: [] });
      },
    },
  }), { pageLimit: 2 });

  const result = await service.findCandidates({ from: "2000-01-01", to: "2030-12-31" });
  const board = result.coverage.sources.find((source) => source.source === "board");
  assert.equal(board.status, "complete");
  assert.equal(board.reason, "empty-page");
  assert.equal(board.pagesRead, 3);
  // Newest first across the inspected slice.
  assert.deepEqual(result.candidates.map((candidate) => candidate.board.postId), [2, 1]);
});

test("the scan cap bounds each channel and reports the bounded next action", async () => {
  const { service } = serviceWith(messageUpstream({
    // Fresh rows forever and no `total`: only the page budget ends the scan.
    board: {
      respond: ({ start }) => jsonResponse({
        data: [boardPost(Number(start) + 1, "2027-01-05T08:00:00"), boardPost(Number(start) + 2, "2027-01-06T08:00:00")],
      }),
    },
  }), { pageLimit: 2, maxPagesPerSource: 2 });

  const result = await service.findCandidates(JANUARY);
  const board = result.coverage.sources.find((source) => source.source === "board");
  assert.equal(board.reason, "page-limit");
  assert.equal(board.status, "partial");
  assert.equal(board.pagesRead, 2);
  assert.match(board.nextAction ?? "", /bounded slice/i);
  assert.ok(result.warnings.some((warning) => warning.code === "source-page-limit"));
  assert.equal(result.candidates.length, 4);
  assert.equal(result.coverage.status, "partial");
});

// ---------------------------------------------------------------------------
// Failure isolation
// ---------------------------------------------------------------------------

test("hits already read survive a later page failure and a failed second channel", async () => {
  const { service, transport } = serviceWith(messageUpstream({
    board: {
      respond: ({ start }) => start === "0"
        ? jsonResponse({ data: [boardPost(1, "2027-01-05T08:00:00"), boardPost(2, "2027-01-06T08:00:00")], total: 4 })
        : jsonResponse({ success: false }, 503),
    },
    inbox: { status: 500 },
  }), { pageLimit: 2 });

  const result = await service.findCandidates(JANUARY);

  assert.deepEqual(result.candidates.map((candidate) => candidate.board.postId), [2, 1]);
  const board = result.coverage.sources.find((source) => source.source === "board");
  assert.deepEqual([board.status, board.reason, board.pagesRead, board.rowsRead], ["partial", "fetch-failed:upstream-unavailable", 1, 2]);
  const inbox = result.coverage.sources.find((source) => source.source === "inbox");
  assert.deepEqual([inbox.status, inbox.reason], ["failed", "fetch-failed:upstream-unavailable"]);
  assert.equal(result.coverage.status, "partial");
  assert.ok(result.warnings.some((warning) => warning.code === "source-fetch-failed"));
  assert.ok(board.nextAction && inbox.nextAction);
  assert.equal(transport.posts.length, 0, "a search never sends a business POST");
});

test("a generic first-page rejection stays failed without claiming a disabled module", async () => {
  const { service } = serviceWith(messageUpstream({
    board: { data: [boardPost(1, "2027-01-05T08:00:00")], total: 1 },
    inbox: { respond: () => jsonResponse({ success: false, message: "Modul deaktiviert" }) },
  }));

  const result = await service.findCandidates(JANUARY);

  // The client carries no specific upstream marker, so a rejection is only a
  // failed/unknown fetch, never evidence of a disabled module.
  const inbox = result.coverage.sources.find((source) => source.source === "inbox");
  assert.equal(inbox.status, "failed");
  assert.equal(inbox.reason, "fetch-failed:upstream-rejected");
  assert.match(inbox.nextAction ?? "", /KitaPlus app/);
  assert.ok(result.warnings.some((entry) => entry.code === "source-fetch-failed"));
  assert.ok(!result.warnings.some((entry) => entry.code === "source-module-unavailable"));
  // The proven board hits stay.
  assert.deepEqual(result.candidates.map((candidate) => candidate.source), ["board"]);
});

test("a transport failure is not evidence of an absent module", async () => {
  const { service } = serviceWith((request) => {
    const url = new URL(request.url);
    if (url.pathname === "/orga_nachrichten/index") throw new Error("synthetic transport failure");
    return jsonResponse({ data: [inboxItem(1, 1, "2027-01-05T08:00:00")], total: 1 });
  });

  const result = await service.findCandidates(JANUARY);
  const board = result.coverage.sources.find((source) => source.source === "board");
  assert.equal(board.status, "failed");
  assert.equal(board.reason, "fetch-failed:transport");
});

test("every selected channel failing on its first page is a typed error", async () => {
  const { service } = serviceWith(messageUpstream({
    board: { status: 503 },
    inbox: { status: 503 },
  }));

  await assert.rejects(
    () => service.findCandidates(JANUARY),
    (error) => error instanceof UpstreamUnavailableError && error.code === "upstream-unavailable",
  );
});

// ---------------------------------------------------------------------------
// Projection hygiene: no bodies, no raw records, no attachment downloads
// ---------------------------------------------------------------------------

test("the candidate projection carries no bodies, raw fields or attachment bytes", async () => {
  const { service, transport } = serviceWith(messageUpstream({
    board: {
      data: [boardPost(1, "2027-01-05T08:00:00", {
        text: "GEHEIMER BRIEFTEXT",
        geheimFeld: { intern: "RAWGEHEIMNIS" },
        anhaenge: [{ id: 11, name: "Flyer", endung: "pdf", istDateiVorhanden: true, geheimesFeld: "ANHANGRAUFELD" }],
      })],
      total: 1,
    },
    inbox: {
      data: [inboxItem(21, 200, "2027-01-05T08:00:00", {}, {
        text: "NACHRICHTSTEXT GEHEIM",
        rueckmeldefrist: "2027-01-09T08:00:00",
      })],
      total: 1,
    },
  }));

  const result = await service.findCandidates(JANUARY);
  const serialized = JSON.stringify(result);
  for (const secret of ["GEHEIMER BRIEFTEXT", "NACHRICHTSTEXT", "RAWGEHEIMNIS", "ANHANGRAUFELD", "geheimFeld", "raw"]) {
    assert.ok(!serialized.includes(secret), `the projection leaked ${secret}`);
  }
  const candidate = result.candidates.find((entry) => entry.source === "board");
  assert.equal("text" in candidate, false);
  assert.equal("raw" in candidate, false);
  assert.equal("raw" in candidate.attachments[0], false);
  // The structured reply deadline is normalized metadata, kept apart from any text.
  const inbox = result.candidates.find((entry) => entry.source === "inbox");
  assert.equal(inbox.replyDeadline, "2027-01-09T08:00:00+01:00");
  // No search ever downloads an attachment.
  assert.ok(transport.gets.every((request) => !new URL(request.url).pathname.endsWith("/get_file")));
  assert.equal(transport.posts.length, 0);
});

// ---------------------------------------------------------------------------
// Default window
// ---------------------------------------------------------------------------

test("without explicit bounds the window is today and the previous 29 Berlin days", async () => {
  const { service } = serviceWith(messageUpstream({
    board: {
      data: [
        boardPost(1, "2026-12-16T12:00:00"), // 30 days ago: outside.
        boardPost(2, "2026-12-17T00:00:00"), // exactly 29 days ago: inside.
        boardPost(3, "2027-01-15T23:59:00"), // today: inside.
        boardPost(4, "2027-01-16T00:00:00"), // tomorrow: outside.
      ],
      total: 4,
    },
  }));

  const result = await service.findCandidates();
  assert.deepEqual([result.coverage.requested.from, result.coverage.requested.to], ["2026-12-17", "2027-01-15"]);
  assert.deepEqual(result.candidates.map((candidate) => candidate.board.postId), [3, 2]);

  // Exactly one explicit bound keeps the other side open.
  const open = serviceWith(messageUpstream({ board: { data: [boardPost(5, "2027-06-01T08:00:00")], total: 1 } }));
  const openResult = await open.service.findCandidates({ from: "2027-01-10" });
  assert.equal(openResult.coverage.requested.to, null);
  assert.equal(openResult.candidates.length, 1);
});

// ---------------------------------------------------------------------------
// Real client over the loopback fake upstream
// ---------------------------------------------------------------------------

test("the real client fetches both channel queries over HTTP with documented parameters", async () => {
  const server = await startServer((record, response) => {
    if (record.path === "/orga_nachrichten/index") {
      return sendJson(response, {
        data: [
          {
            id: 42,
            einrichtungId: 7,
            projektgruppeId: null,
            datum: "2027-01-05T10:00:00",
            titel: "Winterfest",
            text: "Bitte anmelden",
            ende: "2027-01-06T20:00:00",
            anhaenge: [{ id: 90, name: "Programm", endung: "pdf", mimeType: "application/pdf", istDateiVorhanden: true }],
          },
        ],
        total: 1,
      });
    }
    if (record.path === "/nachrichten/getNachrichten") {
      return sendJson(response, {
        data: [
          {
            id: 21,
            kindId: 5,
            initialId: 21,
            nextId: null,
            abrufDatum: "2027-01-06T09:00:00",
            istBeantwortet: false,
            istGeloescht: false,
            istVerweigert: false,
            status: 0,
            nachricht: {
              id: 200,
              einrichtungId: 7,
              initialId: 200,
              previousId: null,
              datum: "2027-01-06T08:00:00",
              titel: "Entschuldigung",
              text: "Krankmeldung",
              istBestaetigungspflichtig: true,
              typ: 3,
              erlaubeAntwortEltern: true,
              rueckmeldefrist: "2027-01-08T08:00:00",
              anhaenge: [],
            },
          },
        ],
        total: 1,
      });
    }
    return sendJson(response, { success: false, message: `unexpected path ${record.path}` }, 404);
  });

  try {
    const client = new KitaPlusClient({
      baseUrl: server.baseUrl,
      sessionStore: new MemorySessionStore(makeSession()),
      now: () => NOW,
    });
    const service = new MessageService(client, { now: () => NOW });
    const result = await service.findCandidates(JANUARY);

    assert.equal(server.requests.length, 2, "only the two channel first pages were fetched");
    for (const record of server.requests) {
      assert.equal(record.method, "GET");
      assert.ok(["/orga_nachrichten/index", "/nachrichten/getNachrichten"].includes(record.path));
      assert.equal(record.query.start, "0");
      assert.equal(record.query.limit, "50");
      assert.equal(record.query.page, "1");
      assert.ok(record.headers.authorization?.startsWith("Bearer "), "request carries the session token");
    }
    assert.ok(server.requests.some((record) => record.path === "/orga_nachrichten/index"));
    assert.ok(server.requests.some((record) => record.path === "/nachrichten/getNachrichten"));

    // Newest first: the inbox message of January 6 above the board post of January 5.
    assert.deepEqual(
      result.candidates.map((candidate) => [candidate.source, candidate.title]),
      [["inbox", "Entschuldigung"], ["board", "Winterfest"]],
    );
    const inbox = result.candidates[0];
    assert.deepEqual(inbox.inbox, { recipientId: 21, messageId: 200, childId: 5, facilityId: 7 });
    assert.equal(inbox.pendingConfirmation, true);
    assert.equal(inbox.answered, false);
    assert.equal(inbox.replyDeadline, "2027-01-08T08:00:00+01:00");
    const board = result.candidates[1];
    assert.equal(board.endsAt, "2027-01-06T20:00:00+01:00");
    assert.equal(board.attachmentCount, 1);
    assert.equal(board.attachments[0].displayedName, "Programm.pdf");
    assert.equal(result.coverage.status, "complete");
    assert.deepEqual(result.warnings, []);
    const serialized = JSON.stringify(result);
    assert.ok(!serialized.includes("Bitte anmelden"));
    assert.ok(!serialized.includes("Krankmeldung"));
  } finally {
    await server.close();
  }
});