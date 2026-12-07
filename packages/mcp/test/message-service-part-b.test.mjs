import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MessageService,
  DEFAULT_FIND_PAGE_SIZE,
  DEFAULT_MESSAGE_TEXT_LIMIT,
} from "../dist/message-service.js";
import { MessageTokenError, MessageSnapshotChangedError } from "../dist/message-tokens.js";
import {
  KitaPlusClient,
  MemorySessionStore,
  InvalidInputError,
  KitaPlusConfigError,
  AttachmentUnavailableError,
} from "kitaplus-client";
import {
  FakeTransport,
  makeSession,
  jsonResponse,
  queryOf,
  sendJson,
  sha256,
  startServer,
  NOW,
} from "../../client/test-support/upstream.mjs";

// NOW is 2027-01-15T08:00:00Z, i.e. 2027-01-15T09:00 in Europe/Berlin (winter time).
// Berlin midnight between 2027-01-15 and 2027-01-16 is 2027-01-15T23:00Z.

const KEY = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0";
const OTHER_KEY = "aa1e2d3c4b5a69788796a5b4c3d2e1f011223344556677889900112233445566";
const ACCOUNT = 73_451;

const JANUARY = { from: "2027-01-01", to: "2027-01-31" };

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

function attachment(id, name, extra = {}) {
  return { id, name, endung: "pdf", mimeType: "application/pdf", istDateiVorhanden: true, ...extra };
}

const FILE_A = Buffer.from("%PDF-1.4 synthetic original A\u00e4\u00f6\u00fc");
const FILE_B = Buffer.from("PNG\r\n\u001a\nsynthetic original B bytes");

function fileEntry(bytes, filename, type = "application/pdf") {
  return { data: bytes.toString("base64"), filename, type };
}

/**
 * Mutable fake upstream: account, both channels and both download endpoints.
 * `state` can be changed between calls to simulate a moving upstream.
 */
function handlerFor(state) {
  return (request) => {
    const url = new URL(request.url);
    state.requests.push({ method: request.method, path: url.pathname, query: queryOf(request) });
    if (url.pathname === "/benutzer/get_own") {
      return jsonResponse({ success: true, data: { id: state.accountId, vorname: "Synthetic" } });
    }
    const channel =
      url.pathname === "/orga_nachrichten/index" ? state.board
        : url.pathname === "/nachrichten/getNachrichten" ? state.inbox
          : null;
    if (channel !== null) {
      const current = typeof channel === "function" ? channel(queryOf(request)) : channel;
      if (current.status) return jsonResponse({ success: false, message: "synthetic failure" }, current.status);
      if (current.respond) return current.respond(queryOf(request));
      return jsonResponse({ data: current.data ?? [], total: current.total ?? null });
    }
    const fileChannel =
      url.pathname === "/orga_nachrichten/get_file" ? "board"
        : url.pathname === "/nachrichten/get_file" ? "inbox"
          : null;
    if (fileChannel !== null) {
      const id = Number(fileChannel === "board"
        ? url.searchParams.get("orgAnhangId")
        : url.searchParams.get("anhangId"));
      // A hook lets a test observe or alter state during the download itself.
      if (state.fileHook) state.fileHook(fileChannel, id);
      const file = (state.files[fileChannel] ?? {})[id];
      if (!file) return jsonResponse({ success: false, message: "unknown attachment" }, 404);
      return jsonResponse({ success: true, data: file.data, filename: file.filename, type: file.type });
    }
    return jsonResponse({ success: false, message: `unexpected path ${url.pathname}` }, 404);
  };
}

function clientFor(state) {
  return new KitaPlusClient({
    sessionStore: new MemorySessionStore(makeSession()),
    transport: new FakeTransport(handlerFor(state)),
    now: () => NOW,
    retries: { maxRetries: 0 },
  });
}

function partBService(spec = {}, options = {}) {
  const state = {
    accountId: spec.accountId ?? ACCOUNT,
    board: spec.board ?? { data: [], total: 0 },
    inbox: spec.inbox ?? { data: [], total: 0 },
    files: spec.files ?? {},
    fileHook: spec.fileHook ?? null,
    requests: [],
  };
  const clock = { now: spec.nowMs ?? NOW };
  const service = new MessageService(clientFor(state), {
    now: () => clock.now,
    installationKey: spec.installationKey === undefined ? KEY : spec.installationKey,
    ...options,
  });
  return { service, state, clock };
}

const filePaths = (state) => state.requests.filter((entry) => entry.path.endsWith("/get_file"));

function expectTokenError(promise, { kind, reason }) {
  return assert.rejects(promise, (error) => {
    assert.ok(error instanceof MessageTokenError, `expected MessageTokenError, got ${String(error)}`);
    assert.equal(error.code, kind === "cursor" ? "message-cursor-rejected" : "message-reference-rejected");
    assert.equal(error.tokenKind, kind);
    assert.equal(error.reason, reason);
    assert.ok(error.nextAction, "a rejected token always carries a next step");
    return true;
  });
}

// ---------------------------------------------------------------------------
// Paged find: default size, cursor continuation, mixed channels
// ---------------------------------------------------------------------------

test("findMessages pages the verified hits with the default size of 20 across both channels", async () => {
  const board = Array.from({ length: 15 }, (_, index) =>
    boardPost(100 + index, `2027-01-${String(31 - index).padStart(2, "0")}T10:00:00`),
  );
  const inbox = Array.from({ length: 10 }, (_, index) =>
    inboxItem(200 + index, 300 + index, `2027-01-${String(31 - index).padStart(2, "0")}T09:00:00`),
  );
  const { service, state } = partBService({
    board: { data: board, total: board.length },
    inbox: { data: inbox, total: inbox.length },
  });

  const reference = await service.findCandidates(JANUARY);
  const keyOf = (entry) => [entry.source, entry.board?.postId ?? entry.inbox?.recipientId];
  const expected = reference.candidates.map(keyOf);

  const page1 = await service.findMessages(JANUARY);
  assert.equal(page1.hits.length, DEFAULT_FIND_PAGE_SIZE);
  assert.ok(page1.nextCursor, "a remaining verified hit must issue a cursor");
  assert.match(page1.nextCursor, /^v1\./);
  assert.equal(page1.coverage.status, "complete");

  const page2 = await service.findMessages({ cursor: page1.nextCursor });
  assert.equal(page2.hits.length, expected.length - DEFAULT_FIND_PAGE_SIZE);
  assert.equal(page2.nextCursor, null, "no further verified hit means no cursor");
  assert.equal(page2.coverage.status, "complete");
  assert.deepEqual(page2.coverage.requested, page1.coverage.requested);

  const paged = [...page1.hits, ...page2.hits].map((hit) => keyOf(hit.candidate));
  assert.deepEqual(paged, expected, "pages continue the deterministic order of the full scan");

  // The serialized tokens stay opaque: no title, no raw account id in the clear.
  for (const token of [page1.nextCursor, page1.hits[0].messageRef]) {
    assert.ok(!token.includes("Beitrag"));
    assert.ok(!token.includes(String(ACCOUNT)));
  }
  assert.equal(state.requests.filter((entry) => entry.method === "POST").length, 0);
});

test("limit is validated from 1 to 50 and the page size stays fixed by the cursor", async () => {
  const { service } = partBService({
    board: {
      data: [
        boardPost(1, "2027-01-05T08:00:00"),
        boardPost(2, "2027-01-06T08:00:00"),
        boardPost(3, "2027-01-07T08:00:00"),
      ],
      total: 3,
    },
  });

  for (const limit of [0, 51, 2.5, "3"]) {
    await assert.rejects(
      () => service.findMessages({ ...JANUARY, limit }),
      (error) => error instanceof InvalidInputError && /"limit"/.test(error.message),
    );
  }

  const page1 = await service.findMessages({ ...JANUARY, limit: 2 });
  assert.deepEqual(page1.hits.map((hit) => hit.candidate.board.postId), [3, 2]);
  assert.ok(page1.nextCursor);

  await assert.rejects(
    () => service.findMessages({ cursor: page1.nextCursor, limit: 3 }),
    (error) => error instanceof InvalidInputError && /fixed by the cursor/.test(error.message),
  );

  const rest = await service.findMessages({ cursor: page1.nextCursor });
  assert.deepEqual(rest.hits.map((hit) => hit.candidate.board.postId), [1]);
  assert.equal(rest.nextCursor, null);
});

test("a cursor continues across fresh service instances that share the installation key", async () => {
  const spec = {
    board: {
      data: [
        boardPost(1, "2027-01-05T08:00:00"),
        boardPost(2, "2027-01-06T08:00:00"),
        boardPost(3, "2027-01-07T08:00:00"),
      ],
      total: 3,
    },
  };
  const first = partBService(spec);
  const page1 = await first.service.findMessages({ ...JANUARY, limit: 2 });

  // A second, fully independent instance (new client, new transport) with the same key.
  const second = partBService(spec);
  const page2 = await second.service.findMessages({ cursor: page1.nextCursor });
  assert.deepEqual(page2.hits.map((hit) => hit.candidate.board.postId), [1]);

  // The message references also survive the instance boundary.
  const detail = await second.service.getMessage({ messageRef: page1.hits[0].messageRef });
  assert.equal(detail.board.postId, 3);
});

// ---------------------------------------------------------------------------
// Token hygiene: foreign key, tampering, malformed input, foreign profile
// ---------------------------------------------------------------------------

test("a foreign installation key or an altered byte fails the cursor as tampered", async () => {
  const spec = { board: { data: [boardPost(1, "2027-01-05T08:00:00"), boardPost(2, "2027-01-06T08:00:00")], total: 2 } };
  const issuer = partBService(spec);
  const page1 = await issuer.service.findMessages({ ...JANUARY, limit: 1 });

  const foreign = partBService({ ...spec, installationKey: OTHER_KEY });
  await expectTokenError(foreign.service.findMessages({ cursor: page1.nextCursor }), {
    kind: "cursor",
    reason: "tampered",
  });

  const { service } = partBService(spec);
  const altered = `${page1.nextCursor.slice(0, 3)}${
    page1.nextCursor[3] === "A" ? "B" : "A"
  }${page1.nextCursor.slice(4)}`;
  await expectTokenError(service.findMessages({ cursor: altered }), { kind: "cursor", reason: "tampered" });
});

test("malformed cursors and references are recoverable rejections before any request", async () => {
  const { service, state } = partBService({
    board: { data: [boardPost(1, "2027-01-05T08:00:00"), boardPost(2, "2027-01-06T08:00:00")], total: 2 },
  });

  // The length bound rejects oversized input before any Base64 or cipher work.
  const oversized = `v1.${"A".repeat(3000)}`;
  for (const cursor of ["not-a-token", "v2.abcdefgh", "v1.short", "", oversized]) {
    await expectTokenError(service.findMessages({ cursor }), { kind: "cursor", reason: "malformed" });
  }
  await expectTokenError(service.getMessage({ messageRef: oversized }), {
    kind: "message",
    reason: "malformed",
  });
  assert.equal(state.requests.length, 0, "a malformed cursor is rejected before any request");

  await assert.rejects(
    () => service.findMessages({ ...JANUARY, source: "newsletter" }),
    (error) => error instanceof InvalidInputError,
  );
  assert.equal(state.requests.length, 0, "invalid filters fail before any request");

  // A message reference is not a cursor and vice versa: cross-kind use is rejected.
  const page = await service.findMessages({ ...JANUARY, limit: 1 });
  await expectTokenError(service.findMessages({ cursor: page.hits[0].messageRef }), {
    kind: "cursor",
    reason: "tampered",
  });
  await expectTokenError(service.getMessage({ messageRef: page.nextCursor }), {
    kind: "message",
    reason: "tampered",
  });
});

test("a token issued for another parent profile is rejected as foreign-account", async () => {
  const { service, state } = partBService({
    board: { data: [boardPost(1, "2027-01-05T08:00:00"), boardPost(2, "2027-01-06T08:00:00")], total: 2 },
  });
  const page1 = await service.findMessages({ ...JANUARY, limit: 1 });
  const messageRef = page1.hits[0].messageRef;

  state.accountId = ACCOUNT + 1;
  await expectTokenError(service.findMessages({ cursor: page1.nextCursor }), {
    kind: "cursor",
    reason: "foreign-account",
  });
  await expectTokenError(service.getMessage({ messageRef }), {
    kind: "message",
    reason: "foreign-account",
  });
  // The domain error keeps the account identity opaque: no ids in the message.
  await assert.rejects(service.findMessages({ cursor: page1.nextCursor }), (error) => {
    assert.ok(!String(error.message).includes(String(ACCOUNT)));
    assert.ok(!String(error.message).includes(String(ACCOUNT + 1)));
    return true;
  });
});

test("an account change mid-search or mid-download stops issuance and byte release", async () => {
  const switchAccount = { fn: null };
  const { service, state } = partBService({
    board: {
      respond: () => {
        switchAccount.fn?.("board");
        return jsonResponse({
          data: [
            boardPost(1, "2027-01-11T08:00:00", {
              text: "Vertraulicher Text der Gruppe eins",
              anhaenge: [attachment(90, "Zettel")],
            }),
            boardPost(2, "2027-01-10T08:00:00"),
          ],
          total: 2,
        });
      },
    },
    files: { board: { 90: fileEntry(FILE_A, "Zettel.pdf") } },
    fileHook: () => switchAccount.fn?.("file"),
  });

  // A profile switch during the candidate scan mints no cursors or references.
  switchAccount.fn = () => { state.accountId = ACCOUNT + 1; };
  await expectTokenError(service.findMessages(JANUARY), { kind: "message", reason: "foreign-account" });

  // The same holds for a continuation already bound to its cursor account.
  state.accountId = ACCOUNT;
  switchAccount.fn = null;
  const page1 = await service.findMessages({ ...JANUARY, limit: 1 });
  assert.ok(page1.nextCursor);
  switchAccount.fn = () => { state.accountId = ACCOUNT + 1; };
  await expectTokenError(service.findMessages({ cursor: page1.nextCursor }), {
    kind: "cursor",
    reason: "foreign-account",
  });

  // A profile switch during the download refuses to release the bytes.
  state.accountId = ACCOUNT;
  switchAccount.fn = (channel) => { if (channel === "file") state.accountId = ACCOUNT + 1; };
  const found = await service.findMessages(JANUARY);
  const detail = await service.getMessage({ messageRef: found.hits[0].messageRef });
  await expectTokenError(
    service.getAttachment({
      messageRef: detail.messageRef,
      attachmentRef: detail.attachments[0].attachmentRef,
    }),
    { kind: "message", reason: "foreign-account" },
  );
  assert.equal(state.accountId, ACCOUNT + 1, "the switch happened during the download");

  // A profile switch during the detail re-read withholds the body text.
  state.accountId = ACCOUNT;
  switchAccount.fn = () => { state.accountId = ACCOUNT + 1; };
  await assert.rejects(service.getMessage({ messageRef: found.hits[0].messageRef }), (error) => {
    assert.ok(error instanceof MessageTokenError, `expected MessageTokenError, got ${String(error)}`);
    assert.equal(error.tokenKind, "message");
    assert.equal(error.reason, "foreign-account");
    // Neither foreign body text nor account identities leak in the domain error.
    assert.ok(!String(error.message).includes("Vertraulich"));
    assert.ok(!String(error.message).includes(String(ACCOUNT)));
    assert.ok(!String(error.message).includes(String(ACCOUNT + 1)));
    return true;
  });
  assert.equal(state.accountId, ACCOUNT + 1, "the switch happened during the re-read");
});

test("expired cursors and references are rejected with an expiry next step", async () => {
  const { service, clock } = partBService(
    { board: { data: [boardPost(1, "2027-01-05T08:00:00"), boardPost(2, "2027-01-06T08:00:00")], total: 2 } },
    { tokenTtlMs: 1000 },
  );

  const page1 = await service.findMessages({ ...JANUARY, limit: 1 });
  const detail = await service.getMessage({ messageRef: page1.hits[0].messageRef });
  assert.equal(detail.source, "board");

  clock.now += 1000;
  await expectTokenError(service.findMessages({ cursor: page1.nextCursor }), { kind: "cursor", reason: "expired" });
  await expectTokenError(service.getMessage({ messageRef: page1.hits[0].messageRef }), {
    kind: "message",
    reason: "expired",
  });
});

// ---------------------------------------------------------------------------
// Filter binding and snapshot binding
// ---------------------------------------------------------------------------

test("a continuation may not change the pinned filters", async () => {
  const { service } = partBService({
    board: {
      data: [
        boardPost(3, "2027-01-05T10:00:00", { titel: "Müslifault" }),
        boardPost(5, "2027-01-06T10:00:00", { titel: "Winterfest Müsli" }),
        boardPost(7, "2027-01-07T10:00:00", { titel: "Elternabend" }),
      ],
      total: 3,
    },
  });

  const page1 = await service.findMessages({ ...JANUARY, query: "Müsli", limit: 1 });
  assert.deepEqual(page1.hits.map((hit) => hit.candidate.title), ["Winterfest Müsli"]);
  // The search text itself never appears in the serialized cursor.
  assert.ok(!page1.nextCursor.includes("Müsli"));

  for (const changed of [
    { query: "Winterfest" },
    { from: "2027-01-02" },
    { to: "2027-01-30" },
    { source: "board" },
    { hasAttachments: true },
  ]) {
    await expectTokenError(service.findMessages({ cursor: page1.nextCursor, ...changed }), {
      kind: "cursor",
      reason: "filter-changed",
    });
  }

  // The same filter re-stated in another spelling continues fine.
  const page2 = await service.findMessages({ cursor: page1.nextCursor, query: " MÜSLI " });
  assert.deepEqual(page2.hits.map((hit) => hit.candidate.title), ["Müslifault"]);
  assert.equal(page2.nextCursor, null);
});

test("a changed verified slice stops the continuation with a snapshot error", async () => {
  const spec = {
    board: {
      data: [
        boardPost(1, "2027-01-05T08:00:00"),
        boardPost(2, "2027-01-06T08:00:00"),
        boardPost(3, "2027-01-07T08:00:00"),
      ],
      total: 3,
    },
  };
  const added = partBService(spec);
  const page1 = await added.service.findMessages({ ...JANUARY, limit: 2 });

  // A new message inside the window changes the verified slice.
  added.state.board.data = [
    boardPost(4, "2027-01-08T08:00:00"),
    ...added.state.board.data,
  ];
  added.state.board.total += 1;
  await assert.rejects(
    () => added.service.findMessages({ cursor: page1.nextCursor }),
    (error) => {
      assert.ok(error instanceof MessageSnapshotChangedError);
      assert.equal(error.code, "message-snapshot-changed");
      assert.ok(error.nextAction);
      return true;
    },
  );

  // A deleted message changes it the same way.
  const removed = partBService(spec);
  const first = await removed.service.findMessages({ ...JANUARY, limit: 2 });
  removed.state.board.data = removed.state.board.data.filter((post) => post.id !== 3);
  removed.state.board.total -= 1;
  await assert.rejects(
    () => removed.service.findMessages({ cursor: first.nextCursor }),
    (error) => error instanceof MessageSnapshotChangedError,
  );
});

test("findMessages hits carry paired file references and the fingerprint covers hit metadata", async () => {
  const { service, state } = partBService({
    board: {
      data: [
        boardPost(1, "2027-01-11T08:00:00", {
          anhaenge: [attachment(90, "Zettel"), attachment(92, "Fehlt", { istDateiVorhanden: false })],
        }),
        boardPost(2, "2027-01-10T08:00:00"),
      ],
      total: 2,
    },
    files: { board: { 90: fileEntry(FILE_A, "Zettel.pdf") } },
  });

  const found = await service.findMessages(JANUARY);
  const hit = found.hits[0];
  // The explicitly missing attachment gets no file reference; the real one does.
  assert.deepEqual(hit.attachments.map((entry) => entry.id), [90]);
  assert.match(hit.attachments[0].attachmentRef, /^v1\./);
  // The unambiguous original opens directly from the hit, without getMessage.
  const file = await service.getAttachment({
    messageRef: hit.messageRef,
    attachmentRef: hit.attachments[0].attachmentRef,
  });
  assert.ok(Buffer.from(file.bytes).equals(FILE_A));
  assert.deepEqual(filePaths(state).map((entry) => entry.query.orgAnhangId), ["90"]);

  // Title and file metadata changes are detected by the cursor fingerprint,
  // without any hit text entering the token payload.
  const original = state.board.data;
  const cursorPage = await service.findMessages({ ...JANUARY, limit: 1 });
  const changes = [
    (post) => ({ ...post, titel: "Neu" }),
    (post) => ({ ...post, anhaenge: [{ ...post.anhaenge[0], endung: "txt" }] }),
    (post) => ({ ...post, anhaenge: [{ ...post.anhaenge[0], istDateiVorhanden: false }] }),
  ];
  for (const change of changes) {
    state.board.data = original.map((post) => (post.id === 1 ? change(post) : post));
    await assert.rejects(
      () => service.findMessages({ cursor: cursorPage.nextCursor }),
      (error) => error instanceof MessageSnapshotChangedError,
    );
  }
  // The unchanged slice still continues.
  state.board.data = original;
  const rest = await service.findMessages({ cursor: cursorPage.nextCursor });
  assert.deepEqual(rest.hits.map((entry) => entry.candidate.board.postId), [2]);
});

test("the pinned relative window survives the Berlin midnight rollover", async () => {
  const berlinMidnight = Date.UTC(2027, 0, 15, 23, 0); // 2027-01-16T00:00+01:00
  const { service, clock } = partBService(
    {
      nowMs: berlinMidnight - 60 * 60 * 1000, // 2027-01-15T22:00Z = 23:00 Berlin on January 15
      board: {
        data: [
          boardPost(1, "2027-01-15T10:00:00"),
          boardPost(2, "2027-01-15T09:00:00"),
          boardPost(3, "2027-01-15T08:00:00"),
          // Published on the new Berlin day; outside the window pinned at 23:00.
          boardPost(4, "2027-01-16T08:00:00"),
        ],
        total: 4,
      },
    },
    // The clock jumps across midnight; keep the tokens alive for the test.
    { tokenTtlMs: 6 * 60 * 60 * 1000 },
  );

  const page1 = await service.findMessages({ limit: 2 });
  assert.deepEqual([page1.coverage.requested.from, page1.coverage.requested.to], ["2026-12-17", "2027-01-15"]);
  assert.equal(page1.hits.length, 2);

  // Cross midnight: "today" is now 2027-01-16, but the cursor keeps its window.
  clock.now = berlinMidnight + 90 * 60 * 1000;
  const page2 = await service.findMessages({ cursor: page1.nextCursor });
  assert.deepEqual([page2.coverage.requested.from, page2.coverage.requested.to], ["2026-12-17", "2027-01-15"]);
  assert.deepEqual(page2.hits.map((hit) => hit.candidate.board.postId), [3]);
  assert.equal(page2.nextCursor, null);

  // A fresh search after midnight does include the new day.
  const fresh = await service.findMessages({ limit: 50 });
  assert.equal(fresh.coverage.requested.to, "2027-01-16");
  assert.equal(fresh.hits.length, 4);
});

// ---------------------------------------------------------------------------
// Coverage on every page, including the exhausted cursor
// ---------------------------------------------------------------------------

test("a bounded coverage stays visible on every page including the last", async () => {
  const { service } = partBService(
    {
      board: {
        // Fresh rows on every request and no total: only the page budget ends the scan.
        respond: ({ start }) => jsonResponse({
          data: [
            boardPost(Number(start) + 1, "2027-01-05T08:00:00"),
            boardPost(Number(start) + 2, "2027-01-06T08:00:00"),
          ],
        }),
      },
    },
    { maxPagesPerSource: 1, pageLimit: 2 },
  );

  const page1 = await service.findMessages({ ...JANUARY, limit: 1 });
  assert.equal(page1.coverage.status, "partial");
  assert.equal(page1.coverage.sources[0].reason, "page-limit");
  assert.ok(page1.warnings.some((warning) => warning.code === "source-page-limit"));
  assert.ok(page1.nextCursor);

  const page2 = await service.findMessages({ cursor: page1.nextCursor });
  assert.equal(page2.hits.length, 1);
  assert.equal(page2.nextCursor, null, "the exhausted cursor still reports its coverage");
  assert.equal(page2.coverage.status, "partial");
  assert.equal(page2.coverage.sources[0].reason, "page-limit");
  assert.ok(page2.coverage.sources[0].nextAction);
  assert.ok(page2.warnings.some((warning) => warning.code === "source-page-limit"));
});

// ---------------------------------------------------------------------------
// Detail: plain text, metadata, current row, text budget
// ---------------------------------------------------------------------------

test("the detail body is plain text with paragraphs and line breaks, without active markup", async () => {
  const { service } = partBService({
    board: {
      data: [
        boardPost(1, "2027-01-10T08:00:00", {
          titel: "Winterfest",
          text:
            "<p>Erster &amp; zweiter Absatz</p>" +
            "<p>Zweite Zeile<br>dritte Zeile</p>" +
            "<ul><li>Erster Punkt</li><li>Zweiter Punkt</li></ul>" +
            "<script>böser Code();</script>" +
            "<strong>Wichtig&#33;</strong>",
          anhaenge: [attachment(90, "Programm")],
        }),
      ],
      total: 1,
    },
    inbox: {
      data: [
        inboxItem(21, 200, "2027-01-11T08:00:00", {}, {
          text: "Krankmeldung\r\nzweite Zeile\n\ndritter Absatz",
        }),
      ],
      total: 1,
    },
  });

  const board = await service.findMessages(JANUARY);
  const boardDetail = await service.getMessage({
    messageRef: board.hits.find((hit) => hit.candidate.source === "board").messageRef,
  });
  assert.equal(boardDetail.source, "board");
  assert.equal(boardDetail.text, [
    "Erster & zweiter Absatz",
    "",
    "Zweite Zeile",
    "dritte Zeile",
    "",
    "• Erster Punkt",
    "• Zweiter Punkt",
    "",
    "Wichtig!",
  ].join("\n"));
  assert.ok(!boardDetail.text.includes("<"));
  assert.ok(!boardDetail.text.includes("böser Code"));
  assert.equal(boardDetail.title, "Winterfest");
  assert.equal(boardDetail.publishedDate, "2027-01-10");
  assert.equal(boardDetail.publishedAt, "2027-01-10T08:00:00+01:00");
  assert.deepEqual(boardDetail.board, { postId: 1, facilityId: 10, projectGroupId: null });
  assert.equal(boardDetail.attachments.length, 1);
  assert.equal(boardDetail.attachments[0].displayedName, "Programm.pdf");
  assert.match(boardDetail.attachments[0].attachmentRef, /^v1\./);
  assert.ok(boardDetail.resolvedAt);

  // The inbox body keeps plain line breaks and paragraphs.
  const inbox = await service.findMessages({ ...JANUARY, source: "inbox" });
  const inboxDetail = await service.getMessage({ messageRef: inbox.hits[0].messageRef });
  assert.equal(inboxDetail.text, "Krankmeldung\nzweite Zeile\n\ndritter Absatz");
  assert.equal(inboxDetail.sourcePublishedAt, "2027-01-11T08:00:00");
  assert.equal(inboxDetail.pendingConfirmation, false);
  assert.equal(inboxDetail.answered, false);

  // The projection carries no upstream raw records.
  const serialized = JSON.stringify(inboxDetail);
  assert.ok(!serialized.includes('"raw"'));
  assert.ok(!serialized.includes("abrufDatum"));
});

test("a long body hits the explicit text budget instead of a silent truncation", async () => {
  const { service } = partBService({
    board: {
      data: [boardPost(1, "2027-01-10T08:00:00", { text: "x".repeat(DEFAULT_MESSAGE_TEXT_LIMIT + 500) })],
      total: 1,
    },
  });

  const found = await service.findMessages(JANUARY);
  const detail = await service.getMessage({ messageRef: found.hits[0].messageRef });
  assert.equal(detail.textTruncated, true);
  assert.equal(detail.text.length, DEFAULT_MESSAGE_TEXT_LIMIT);
  assert.equal(detail.truncation.reason, "text-limit-exceeded");
  assert.equal(detail.truncation.limit, DEFAULT_MESSAGE_TEXT_LIMIT);
  assert.equal(detail.truncation.textLength, DEFAULT_MESSAGE_TEXT_LIMIT + 500);
  assert.match(detail.truncation.action, /not implemented/i);

  const short = await partBService({
    board: { data: [boardPost(2, "2027-01-10T08:00:00", { text: "kurz" })], total: 1 },
  });
  const shortFound = await short.service.findMessages(JANUARY);
  const shortDetail = await short.service.getMessage({ messageRef: shortFound.hits[0].messageRef });
  assert.equal(shortDetail.textTruncated, false);
  assert.equal(shortDetail.truncation, null);
  assert.equal(shortDetail.text, "kurz");
});

test("the detail resolves from the current visible row, not from a cached copy", async () => {
  const { service, state } = partBService({
    board: {
      data: [boardPost(1, "2027-01-10T08:00:00", { titel: "Alt", text: "alter Text" })],
      total: 1,
    },
  });
  const found = await service.findMessages(JANUARY);
  const messageRef = found.hits[0].messageRef;

  state.board.data = [boardPost(1, "2027-01-10T08:00:00", { titel: "Neu", text: "neuer Text" })];
  const detail = await service.getMessage({ messageRef });
  assert.equal(detail.title, "Neu");
  assert.equal(detail.text, "neuer Text");
});

test("a stale or deleted reference recovers with a not-visible error and no download", async () => {
  const { service, state } = partBService({
    board: {
      data: [
        boardPost(1, "2027-01-10T08:00:00", { anhaenge: [attachment(90, "Programm")] }),
        boardPost(2, "2027-01-11T08:00:00"),
      ],
      total: 2,
    },
    files: { board: { 90: fileEntry(FILE_A, "Programm.pdf") } },
  });
  const found = await service.findMessages(JANUARY);
  // The newer post 2 sorts first; the referenced message is the older post 1.
  const post1Ref = found.hits.find((hit) => hit.candidate.board?.postId === 1).messageRef;
  const detail = await service.getMessage({ messageRef: post1Ref });

  // The message disappears from the channel upstream.
  state.board.data = state.board.data.filter((post) => post.id !== 1);
  state.board.total = 1;
  await expectTokenError(service.getMessage({ messageRef: post1Ref }), {
    kind: "message",
    reason: "not-visible",
  });
  await expectTokenError(
    service.getAttachment({ messageRef: post1Ref, attachmentRef: detail.attachments[0].attachmentRef }),
    { kind: "message", reason: "not-visible" },
  );

  // An inbox row explicitly marked deleted becomes invisible the same way.
  const deletedCase = partBService({
    inbox: { data: [inboxItem(21, 200, "2027-01-10T08:00:00")], total: 1 },
  });
  const deletedFound = await deletedCase.service.findMessages(JANUARY);
  deletedCase.state.inbox.data = [{ ...deletedCase.state.inbox.data[0], istGeloescht: true }];
  await expectTokenError(deletedCase.service.getMessage({ messageRef: deletedFound.hits[0].messageRef }), {
    kind: "message",
    reason: "not-visible",
  });

  // An inbox draft becomes invisible the same way.
  const inboxCase = partBService({
    inbox: { data: [inboxItem(21, 200, "2027-01-10T08:00:00")], total: 1 },
  });
  const inboxFound = await inboxCase.service.findMessages(JANUARY);
  inboxCase.state.inbox.data = [{ ...inboxCase.state.inbox.data[0], istEntwurf: true }];
  await expectTokenError(inboxCase.service.getMessage({ messageRef: inboxFound.hits[0].messageRef }), {
    kind: "message",
    reason: "not-visible",
  });

  assert.equal(filePaths(state).length, 0, "no rejected lookup ever downloads");
});

// ---------------------------------------------------------------------------
// Attachments: same names, exact originals, both channels, wrong pairings
// ---------------------------------------------------------------------------

test("two attachments with the same name keep distinct references and download exactly", async () => {
  const { service, state } = partBService({
    board: {
      data: [
        boardPost(1, "2027-01-10T08:00:00", {
          anhaenge: [attachment(90, "Zettel"), attachment(91, "Zettel")],
        }),
      ],
      total: 1,
    },
    inbox: {
      data: [
        inboxItem(21, 200, "2027-01-11T08:00:00", {}, {
          anhaenge: [attachment(55, "Zettel")],
        }),
      ],
      total: 1,
    },
    files: {
      board: {
        90: fileEntry(FILE_A, "Zettel.pdf"),
        91: fileEntry(FILE_B, "Zettel.pdf", "image/png"),
      },
      inbox: { 55: fileEntry(FILE_A, "Zettel.pdf") },
    },
  });

  const found = await service.findMessages(JANUARY);
  const boardDetail = await service.getMessage({
    messageRef: found.hits.find((hit) => hit.candidate.source === "board").messageRef,
  });
  assert.equal(boardDetail.attachments.length, 2);
  assert.equal(boardDetail.attachments[0].displayedName, boardDetail.attachments[1].displayedName);
  assert.notEqual(boardDetail.attachments[0].attachmentRef, boardDetail.attachments[1].attachmentRef);

  const first = await service.getAttachment({
    messageRef: boardDetail.messageRef,
    attachmentRef: boardDetail.attachments[0].attachmentRef,
  });
  const second = await service.getAttachment({
    messageRef: boardDetail.messageRef,
    attachmentRef: boardDetail.attachments[1].attachmentRef,
  });
  assert.ok(Buffer.from(first.bytes).equals(FILE_A));
  assert.ok(Buffer.from(second.bytes).equals(FILE_B));
  assert.equal(first.sha256, sha256(FILE_A));
  assert.equal(second.sha256, sha256(FILE_B));
  assert.equal(first.filename, "Zettel.pdf");
  assert.equal(first.mimeType, "application/pdf");
  assert.equal(first.size, FILE_A.byteLength);
  assert.equal(second.mimeType, "image/png");
  assert.equal(first.message.source, "board");
  assert.equal(first.message.board.postId, 1);
  assert.ok(!Buffer.from(first.bytes).equals(Buffer.from(second.bytes)));

  const inboxFound = await service.findMessages({ ...JANUARY, source: "inbox" });
  const inboxDetail = await service.getMessage({ messageRef: inboxFound.hits[0].messageRef });
  const inboxFile = await service.getAttachment({
    messageRef: inboxDetail.messageRef,
    attachmentRef: inboxDetail.attachments[0].attachmentRef,
  });
  assert.ok(Buffer.from(inboxFile.bytes).equals(FILE_A));
  assert.equal(inboxFile.sha256, sha256(FILE_A));
  assert.equal(inboxFile.source, "inbox");

  // Documented download parameters, one call per confirmed pairing, never a POST.
  const downloads = filePaths(state);
  assert.equal(downloads.length, 3);
  assert.deepEqual(downloads.map((entry) => entry.query.orgAnhangId ?? entry.query.anhangId), ["90", "91", "55"]);
  assert.equal(downloads[2].path, "/nachrichten/get_file");
  assert.equal(state.requests.filter((entry) => entry.method === "POST").length, 0);
});

test("a wrong pairing is rejected before the download endpoint is reached", async () => {
  const { service, state } = partBService({
    board: {
      data: [
        boardPost(1, "2027-01-10T08:00:00", { anhaenge: [attachment(90, "Programm")] }),
        boardPost(2, "2027-01-11T08:00:00", { anhaenge: [attachment(91, "Sonstiges")] }),
      ],
      total: 2,
    },
    inbox: {
      data: [inboxItem(21, 200, "2027-01-12T08:00:00", {}, { anhaenge: [attachment(55, "Brief")] })],
      total: 1,
    },
    files: {
      board: { 90: fileEntry(FILE_A, "Programm.pdf"), 91: fileEntry(FILE_B, "Sonstiges.pdf") },
      inbox: { 55: fileEntry(FILE_A, "Brief.pdf") },
    },
  });

  const found = await service.findMessages(JANUARY);
  const byPost = (postId) => found.hits.find((hit) => hit.candidate.board?.postId === postId).messageRef;
  const detailA = await service.getMessage({ messageRef: byPost(1) });
  const detailB = await service.getMessage({ messageRef: byPost(2) });
  const inboxFound = await service.findMessages({ ...JANUARY, source: "inbox" });
  const detailInbox = await service.getMessage({ messageRef: inboxFound.hits[0].messageRef });
  const refA = detailA.attachments[0].attachmentRef;

  // The file of message 1 paired with the message reference of message 2.
  await expectTokenError(
    service.getAttachment({ messageRef: byPost(2), attachmentRef: refA }),
    { kind: "attachment", reason: "attachment-mismatch" },
  );
  // The board file paired with an inbox message.
  await expectTokenError(
    service.getAttachment({ messageRef: detailInbox.messageRef, attachmentRef: refA }),
    { kind: "attachment", reason: "attachment-mismatch" },
  );
  // The message reference alone must not permit a file read.
  await assert.rejects(
    () => service.getAttachment({ messageRef: detailA.messageRef }),
    (error) => error instanceof InvalidInputError,
  );
  await assert.rejects(
    () => service.getAttachment({ attachmentRef: refA }),
    (error) => error instanceof InvalidInputError,
  );

  // The attachment disappears from the message between detail and download.
  state.board.data = state.board.data.map((post) =>
    post.id === 1 ? { ...post, anhaenge: [] } : post,
  );
  await expectTokenError(
    service.getAttachment({ messageRef: detailA.messageRef, attachmentRef: refA }),
    { kind: "attachment", reason: "attachment-mismatch" },
  );

  // An attachment explicitly marked missing is unavailable, still without a download.
  const missing = partBService({
    board: {
      data: [boardPost(3, "2027-01-13T08:00:00", { anhaenge: [attachment(92, "Fehlt", { istDateiVorhanden: false })] })],
      total: 1,
    },
  });
  const missingFound = await missing.service.findMessages(JANUARY);
  const missingDetail = await missing.service.getMessage({ messageRef: missingFound.hits[0].messageRef });
  await assert.rejects(
    () => missing.service.getAttachment({
      messageRef: missingDetail.messageRef,
      attachmentRef: missingDetail.attachments[0].attachmentRef,
    }),
    (error) => error instanceof AttachmentUnavailableError && error.code === "attachment-unavailable",
  );

  assert.equal(filePaths(state).length, 0, "no negative lookup reaches the download endpoint");
  assert.equal(filePaths(missing.state).length, 0);
  assert.equal(state.requests.filter((entry) => entry.method === "POST").length, 0);
});

test("board references resolve the exact row when one post id lives in two facilities", async () => {
  const { service, state } = partBService({
    board: {
      data: [
        boardPost(42, "2027-01-11T08:00:00", {
          einrichtungId: 1,
          text: "Facility eins",
          anhaenge: [attachment(90, "Zettel")],
        }),
        boardPost(42, "2027-01-10T08:00:00", {
          einrichtungId: 2,
          text: "Facility zwei",
          anhaenge: [attachment(91, "Zettel")],
        }),
      ],
      total: 2,
    },
    files: { board: { 90: fileEntry(FILE_A, "Zettel.pdf"), 91: fileEntry(FILE_B, "Zettel.pdf") } },
  });

  const found = await service.findMessages(JANUARY);
  assert.deepEqual(found.hits.map((hit) => hit.candidate.board?.facilityId), [1, 2]);

  // Independent resolution: each reference opens its own facility's row.
  const detail1 = await service.getMessage({ messageRef: found.hits[0].messageRef });
  assert.equal(detail1.board.postId, 42);
  assert.equal(detail1.board.facilityId, 1);
  assert.equal(detail1.text, "Facility eins");
  const detail2 = await service.getMessage({ messageRef: found.hits[1].messageRef });
  assert.equal(detail2.board.postId, 42);
  assert.equal(detail2.board.facilityId, 2);
  assert.equal(detail2.text, "Facility zwei");

  // The attachment of facility 2 paired with the message of facility 1 never
  // reaches the download endpoint.
  await expectTokenError(
    service.getAttachment({
      messageRef: found.hits[0].messageRef,
      attachmentRef: detail2.attachments[0].attachmentRef,
    }),
    { kind: "attachment", reason: "attachment-mismatch" },
  );
  assert.equal(filePaths(state).length, 0);

  // Each confirmed pairing downloads its exact original.
  const file1 = await service.getAttachment({
    messageRef: found.hits[0].messageRef,
    attachmentRef: detail1.attachments[0].attachmentRef,
  });
  const file2 = await service.getAttachment({
    messageRef: found.hits[1].messageRef,
    attachmentRef: detail2.attachments[0].attachmentRef,
  });
  assert.ok(Buffer.from(file1.bytes).equals(FILE_A));
  assert.ok(Buffer.from(file2.bytes).equals(FILE_B));
  assert.equal(file1.sha256, sha256(FILE_A));
  assert.equal(file2.sha256, sha256(FILE_B));
  assert.equal(file1.message.board.facilityId, 1);
  assert.equal(file2.message.board.facilityId, 2);
  assert.deepEqual(filePaths(state).map((entry) => entry.query.orgAnhangId), ["90", "91"]);
});

// ---------------------------------------------------------------------------
// Key provisioning shape
// ---------------------------------------------------------------------------

test("the paged operations need an installation key; Part A keeps working without one", async () => {
  const { service } = partBService({
    installationKey: null,
    board: { data: [boardPost(1, "2027-01-10T08:00:00")], total: 1 },
  });

  const candidates = await service.findCandidates(JANUARY);
  assert.equal(candidates.candidates.length, 1);

  await assert.rejects(
    () => service.findMessages(JANUARY),
    (error) => error instanceof KitaPlusConfigError && /installation key/.test(error.message),
  );
  await assert.rejects(
    () => service.getMessage({ messageRef: "v1.abc" }),
    KitaPlusConfigError,
  );
  await assert.rejects(
    () => service.getAttachment({ messageRef: "v1.abc", attachmentRef: "v1.def" }),
    KitaPlusConfigError,
  );
  assert.throws(
    () => new MessageService(null, { installationKey: "zu-kurz" }),
    KitaPlusConfigError,
  );
});

// ---------------------------------------------------------------------------
// Real client over the loopback fake upstream
// ---------------------------------------------------------------------------

test("the real client runs find, detail and original download over HTTP", async () => {
  const server = await startServer((record, response) => {
    if (record.path === "/benutzer/get_own") {
      return sendJson(response, { success: true, data: { id: 4711, vorname: "Synthetic" } });
    }
    if (record.path === "/orga_nachrichten/index") {
      return sendJson(response, {
        data: [
          {
            id: 42,
            einrichtungId: 7,
            projektgruppeId: null,
            datum: "2027-01-05T10:00:00",
            titel: "Winterfest",
            text: "<p>Bitte <strong>anmelden</strong></p>",
            ende: null,
            anhaenge: [{ id: 90, name: "Programm", endung: "pdf", mimeType: "application/pdf", istDateiVorhanden: true }],
          },
        ],
        total: 1,
      });
    }
    if (record.path === "/nachrichten/getNachrichten") {
      return sendJson(response, { data: [], total: 0 });
    }
    if (record.path === "/orga_nachrichten/get_file") {
      return sendJson(response, {
        success: true,
        data: FILE_A.toString("base64"),
        filename: "Programm.pdf",
        type: "application/pdf",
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
    const service = new MessageService(client, { now: () => NOW, installationKey: KEY });

    const page = await service.findMessages(JANUARY);
    assert.equal(page.hits.length, 1);
    assert.equal(page.nextCursor, null);

    const detail = await service.getMessage({ messageRef: page.hits[0].messageRef });
    assert.equal(detail.text, "Bitte anmelden");

    const original = await service.getAttachment({
      messageRef: page.hits[0].messageRef,
      attachmentRef: detail.attachments[0].attachmentRef,
    });
    assert.ok(Buffer.from(original.bytes).equals(FILE_A));
    assert.equal(original.sha256, sha256(FILE_A));
    assert.equal(original.filename, "Programm.pdf");
    assert.equal(original.mimeType, "application/pdf");
    assert.equal(original.message.title, "Winterfest");

    // Every call is a GET on a documented path; the download used the board parameter.
    for (const record of server.requests) {
      assert.equal(record.method, "GET");
      assert.ok([
        "/benutzer/get_own",
        "/orga_nachrichten/index",
        "/nachrichten/getNachrichten",
        "/orga_nachrichten/get_file",
      ].includes(record.path), `unexpected path ${record.path}`);
      assert.ok(record.headers.authorization?.startsWith("Bearer "));
    }
    assert.ok(server.requests.some((record) => record.path === "/orga_nachrichten/get_file" && record.query.orgAnhangId === "90"));
    // The account was resolved exactly once per token-issuing operation group.
    assert.equal(server.requests.filter((record) => record.path === "/benutzer/get_own").length >= 2, true);
  } finally {
    await server.close();
  }
});