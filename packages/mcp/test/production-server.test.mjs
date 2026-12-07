import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createProductionServer, mapToolError, MAX_ORIGINAL_BYTES } from "../dist/production-server.js";
import { CalendarService } from "../dist/calendar-service.js";
import { MealService } from "../dist/meal-service.js";
import { MessageService } from "../dist/message-service.js";
import {
  KitaPlusClient,
  MemorySessionStore,
  KitaPlusConfigError,
  AttachmentUnavailableError,
  UpstreamRejectedError,
} from "kitaplus-client";
import {
  FakeTransport,
  makeSession,
  jsonResponse,
  queryOf,
  NOW,
} from "../../client/test-support/upstream.mjs";

// NOW is 2027-01-15T08:00:00Z, i.e. 2027-01-15T09:00 in Europe/Berlin (winter time).

const KEY = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0";
const ACCOUNT = 73_451;
const TUNNEL_LIMIT_BYTES = 10 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Synthetic upstream and harness (shapes follow the existing service tests)
// ---------------------------------------------------------------------------

function entry(id, facilityId, startdatum, extra = {}) {
  return {
    id,
    einrichtungId: facilityId,
    name: `Termin ${id}`,
    startdatum,
    enddatum: startdatum,
    istSchliesstag: false,
    istFeiertag: false,
    beschreibung: null,
    ...extra,
  };
}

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

/**
 * Fake upstream for both services: account, calendar months, both message
 * channels and both download endpoints. `state.downloads` records every file
 * request so tests can prove a rejected reference never reaches a download.
 */
function upstreamHandler(state) {
  return (request) => {
    if (state.failWith) throw state.failWith;
    if (state.failStatus) return jsonResponse({ success: false, message: "synthetic failure" }, state.failStatus);
    const url = new URL(request.url);
    if (url.pathname === "/benutzer/get_own") {
      return jsonResponse({ success: true, data: { id: state.accountId, vorname: "Synthetic" } });
    }
    if (url.pathname === "/termin/getTermine") {
      const query = queryOf(request);
      const key = `${query.year}-${String(Number(query.month)).padStart(2, "0")}`;
      const spec = state.calendar[key] ?? { entries: [], total: 0 };
      return jsonResponse({ data: spec.entries, total: spec.total ?? null });
    }
    if (url.pathname === "/vpp/bestelldaten") {
      return jsonResponse({ success: true, data: state.mealData ?? [] });
    }
    if (url.pathname === "/vpp/verpflegungskonten") {
      return jsonResponse({ success: true, data: state.mealAccounts ?? [] });
    }
    const channel =
      url.pathname === "/orga_nachrichten/index" ? "board"
        : url.pathname === "/nachrichten/getNachrichten" ? "inbox"
          : null;
    if (channel !== null) {
      const current = state[channel];
      return jsonResponse({ data: current.data ?? [], total: current.total ?? null });
    }
    const fileChannel =
      url.pathname === "/orga_nachrichten/get_file" ? "board"
        : url.pathname === "/nachrichten/get_file" ? "inbox"
          : null;
    if (fileChannel !== null) {
      const id = Number(url.searchParams.get(fileChannel === "board" ? "orgAnhangId" : "anhangId"));
      state.downloads.push({ channel: fileChannel, id });
      const file = state.files[fileChannel]?.[id];
      if (!file) return jsonResponse({ success: false, message: "unknown attachment" }, 404);
      return jsonResponse({ success: true, data: file.data, filename: file.filename, type: file.type });
    }
    return jsonResponse({ success: false, message: `unexpected path ${url.pathname}` }, 404);
  };
}

function harness(spec = {}) {
  const state = {
    accountId: spec.accountId ?? ACCOUNT,
    calendar: spec.calendar ?? {},
    board: spec.board ?? { data: [], total: 0 },
    inbox: spec.inbox ?? { data: [], total: 0 },
    files: spec.files ?? {},
    downloads: [],
    mealData: spec.mealData ?? null,
    mealAccounts: spec.mealAccounts ?? null,
    failWith: spec.failWith ?? null,
    failStatus: spec.failStatus ?? null,
  };
  const transport = new FakeTransport(upstreamHandler(state));
  const client = new KitaPlusClient({
    sessionStore: new MemorySessionStore(makeSession()),
    transport,
    now: () => NOW,
    retries: { maxRetries: 0 },
  });
  const services = {
    calendar: new CalendarService(client, { now: () => NOW }),
    messages: new MessageService(client, { now: () => NOW, installationKey: KEY }),
    meals: new MealService(client, { now: () => NOW, installationKey: KEY }),
  };
  return { state, transport, services };
}

/** Connect the official client to the production factory over the in-memory SDK transport. */
async function connectedClient(t, services) {
  const server = createProductionServer("0.1.0-test", services);
  const client = new Client({ name: "production-server-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

function parseFailure(result) {
  assert.equal(result.isError, true);
  const failure = JSON.parse(result.content[0].text);
  assert.deepEqual(Object.keys(failure).sort(), ["action", "code", "message"]);
  assert.equal(typeof failure.message, "string");
  assert.ok(failure.message.length > 0);
  assert.ok(failure.action === null || typeof failure.action === "string");
  return failure;
}

/** Recursively collect all object keys of a response so raw DTO fields can be excluded. */
function collectKeys(value, keys = new Set()) {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, keys);
  } else if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      keys.add(key);
      collectKeys(child, keys);
    }
  }
  return keys;
}

const FORBIDDEN_KEYS = [
  "accountId", "board", "inbox", "postId", "recipientId", "messageId",
  "childId", "facilityId", "attachmentId", "sourcePublishedAt", "endpoint",
  "raw", "password", "token", "reference",
];

function assertNoLeakyFields(value) {
  const keys = collectKeys(value);
  for (const forbidden of FORBIDDEN_KEYS) {
    assert.ok(!keys.has(forbidden), `response must not expose "${forbidden}"`);
  }
}

/** Every non-attachment success keeps a compact JSON text block identical to structuredContent. */
function assertTextMatchesStructured(result) {
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
}

const PDF_BYTES = Buffer.from("%PDF-1.4 synthetic original A\u00e4\u00f6\u00fc");
const DOCX_BYTES = Buffer.from("PK\u0003\u0004 synthetic Word original B bytes");

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

test("the production catalog exposes exactly the six read tools with safe metadata", async (t) => {
  const { services } = harness();
  const client = await connectedClient(t, services);

  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map((tool) => tool.name),
    [
      "kita_list_events",
      "kita_find_messages",
      "kita_get_message",
      "kita_get_attachment",
      "kita_list_meal_bookings",
      "kita_get_meal_balance",
    ],
  );
  assert.ok(!tools.some((tool) => tool.name === "kita_test_get_original"), "the fixture tool stays out of the catalog");

  for (const tool of tools) {
    assert.ok(tool.description && tool.description.length > 40, `${tool.name} needs a usable description`);
    assert.deepEqual(tool.annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    });
    assert.ok(tool.inputSchema, `${tool.name} needs an input schema`);
    assert.ok(tool.outputSchema, `${tool.name} needs a declared output schema`);
  }
  // Each description tells the model when to call this tool instead of the others.
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool.description]));
  assert.match(byName.kita_list_events, /kita_find_messages/);
  // The attachment description names both places the file reference can come from.
  assert.match(byName.kita_get_attachment, /attachment_ref/);
  assert.match(byName.kita_get_attachment, /Suche/);
  assert.match(byName.kita_get_attachment, /Nachrichtendetail/);
  assert.match(byName.kita_find_messages, /kita_get_message/);
  assert.match(byName.kita_get_message, /kita_find_messages/);
  // The meal tools point at each other for the other question kind.
  assert.match(byName.kita_list_meal_bookings, /kita_get_meal_balance/);
  assert.match(byName.kita_get_meal_balance, /kita_list_meal_bookings/);
});

// ---------------------------------------------------------------------------
// kita_list_events
// ---------------------------------------------------------------------------

test("kita_list_events projects items, coverage and warnings without raw fields", async (t) => {
  const { services, transport } = harness({
    calendar: {
      "2027-01": {
        entries: [
          entry(1, 10, "2027-01-12T10:00:00"),
          entry(2, 10, "2027-01-20", { istSchliesstag: true, enddatum: "2027-01-22" }),
        ],
        total: 2,
      },
    },
  });
  const client = await connectedClient(t, services);

  const result = await client.callTool({
    name: "kita_list_events",
    arguments: { from: "2027-01-01", to: "2027-01-31" },
  });
  assert.equal(result.isError, undefined);
  const { structuredContent } = result;
  assert.equal(result.content.length, 1);
  assertTextMatchesStructured(result);
  assert.equal(structuredContent.items.length, 2);

  const timed = structuredContent.items.find((item) => item.category === "event");
  assert.equal(timed.title, "Termin 1");
  assert.equal(timed.allDay, false);
  assert.equal(timed.startDate, "2027-01-12");
  assert.match(timed.start, /T10:00:00/);
  // Source month/year replace the unused service reference with raw ids.
  assert.equal(timed.sourceYear, 2027);
  assert.equal(timed.sourceMonth, 1);
  assert.ok(!("reference" in timed));
  const closure = structuredContent.items.find((item) => item.category === "closure");
  assert.equal(closure.isClosureDay, true);
  assert.equal(closure.endDate, "2027-01-22");

  assert.equal(structuredContent.coverage.status, "complete");
  assert.equal(structuredContent.coverage.overlapCoverage, "unverified");
  assert.ok(structuredContent.coverage.months.length >= 2);
  assert.equal(structuredContent.next_cursor, null);
  assert.deepEqual(structuredContent.warnings, []);
  assert.ok(structuredContent.as_of);
  assertNoLeakyFields(structuredContent);
  assert.ok(!JSON.stringify(result).includes(String(ACCOUNT)));
  assert.ok(!JSON.stringify(result).includes("calendar:10:"));
  assert.ok(transport.gets.length >= 1, "the calendar month was actually fetched");
});

test("calendar warnings never expose raw facility or entry ids", async (t) => {
  const { services } = harness({
    calendar: {
      "2027-01": {
        entries: [entry(9, 10, "unlesbar")],
        total: 1,
      },
    },
  });
  const client = await connectedClient(t, services);

  const result = await client.callTool({
    name: "kita_list_events",
    arguments: { from: "2027-01-01", to: "2027-01-31" },
  });
  assert.equal(result.isError, undefined);
  const { structuredContent } = result;
  assert.equal(structuredContent.items.length, 0);
  const warning = structuredContent.warnings.find((item) => item.code === "entry-dates-unparseable");
  assert.ok(warning, "the excluded entry stays visible as a warning");
  assert.ok(!/\d/.test(warning.message), `warning names no raw ids: ${warning.message}`);
  assertNoLeakyFields(structuredContent);
});

test("kita_list_events rejects bad input safely without touching the upstream", async (t) => {
  const { services, transport } = harness();
  const client = await connectedClient(t, services);

  // Schema-level rejection: wrong date format, wrong filter, unknown extra field.
  for (const args of [
    { from: "not-a-date", to: "2027-01-31" },
    { from: "2027-01-01", to: "2027-01-31", type: "foo" },
    { from: "2027-01-01", to: "2027-01-31", evil: true },
  ]) {
    const result = await client.callTool({ name: "kita_list_events", arguments: args });
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.match(result.content[0].text, /Input validation error/);
  }
  assert.equal(transport.requests.length, 0, "schema-rejected input must not send any request");

  // Domain-level rejection: a well-formed but impossible calendar date.
  const invalid = await client.callTool({
    name: "kita_list_events",
    arguments: { from: "2027-02-30", to: "2027-03-01" },
  });
  const failure = parseFailure(invalid);
  assert.equal(failure.code, "invalid_input");
  assert.match(failure.message, /real calendar date/);
  assert.equal(transport.requests.length, 0);
});

// ---------------------------------------------------------------------------
// kita_find_messages
// ---------------------------------------------------------------------------

function messageHarness(extra = {}) {
  return harness({
    board: {
      data: [
        boardPost(101, "2027-01-12T10:00:00", {
          titel: "Speiseplan",
          text: "<p>Text des Beitrags</p>",
          anhaenge: [attachment(55, "Speiseplan", { mimeType: "application/pdf" })],
        }),
        boardPost(102, "2027-01-11T09:00:00", { titel: "Wunschzettel" }),
      ],
      total: 2,
    },
    inbox: {
      data: [
        inboxItem(201, 301, "2027-01-10T08:30:00", {}, {
          titel: "Folienvorschlag",
          text: "Bitte Rückmeldung geben",
          anhaenge: [attachment(66, "Folie")],
        }),
      ],
      total: 1,
    },
    files: {
      board: { 55: { data: PDF_BYTES.toString("base64"), filename: "Speiseplan.pdf", type: "application/pdf" } },
      inbox: { 66: { data: DOCX_BYTES.toString("base64"), filename: "Folie.docx", type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" } },
    },
    ...extra,
  });
}

test("kita_find_messages applies the documented defaults and reports honest coverage", async (t) => {
  const { services } = messageHarness();
  const client = await connectedClient(t, services);

  const result = await client.callTool({ name: "kita_find_messages", arguments: {} });
  assert.equal(result.isError, undefined);
  const { structuredContent } = result;
  assertTextMatchesStructured(result);

  // Default user query: all sources, no term, the recent window.
  assert.equal(structuredContent.coverage.requested.source, "all");
  assert.equal(structuredContent.coverage.requested.query, null);
  assert.match(structuredContent.coverage.requested.from, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(structuredContent.coverage.requested.timeZone, "Europe/Berlin");
  assert.equal(structuredContent.hits.length, 3);
  assert.equal(structuredContent.next_cursor, null);
  assert.equal(structuredContent.coverage.status, "complete");
  assert.deepEqual(
    structuredContent.coverage.sources.map((source) => source.status).sort(),
    ["complete", "complete"],
  );
  assert.ok(structuredContent.as_of);
  assert.deepEqual(structuredContent.warnings, []);

  const hit = structuredContent.hits.find((entry) => entry.source === "board" && entry.attachmentCount === 1);
  assert.equal(hit.title, "Speiseplan");
  assert.match(hit.publishedAt, /T10:00:00/);
  assert.equal(hit.attachments[0].displayedName, "Speiseplan.pdf");
  assert.ok(hit.message_ref.startsWith("v1."));
  assert.ok(hit.attachments[0].attachment_ref.startsWith("v1."));
  assert.deepEqual(hit.matchedFields, []);
  assertNoLeakyFields(structuredContent);
  assert.ok(!JSON.stringify(result).includes(String(ACCOUNT)));
});

test("kita_find_messages filters, pages with a cursor and rejects an altered filter", async (t) => {
  const board = Array.from({ length: 5 }, (_, index) =>
    boardPost(10 + index, `2027-01-${String(15 - index).padStart(2, "0")}T08:00:00`),
  );
  const { services } = harness({ board: { data: board, total: board.length } });
  const client = await connectedClient(t, services);

  // has_attachments narrows to visible messages with an attachment.
  const none = await client.callTool({ name: "kita_find_messages", arguments: { has_attachments: true } });
  assert.equal(none.structuredContent.hits.length, 0);

  // Paging with the default query: each cursor continues the same verified
  // slice with the same page size (the cursor carries the limit).
  const page1 = await client.callTool({ name: "kita_find_messages", arguments: { limit: 2 } });
  assert.equal(page1.structuredContent.hits.length, 2);
  const cursor = page1.structuredContent.next_cursor;
  assert.ok(cursor && cursor.startsWith("v1."));

  const page2 = await client.callTool({ name: "kita_find_messages", arguments: { cursor } });
  assert.equal(page2.structuredContent.hits.length, 2);
  const cursor2 = page2.structuredContent.next_cursor;
  assert.ok(cursor2 && cursor2.startsWith("v1."));
  assert.notEqual(cursor2, cursor);

  const page3 = await client.callTool({ name: "kita_find_messages", arguments: { cursor: cursor2 } });
  assert.equal(page3.structuredContent.hits.length, 1);
  assert.equal(page3.structuredContent.next_cursor, null);

  // An altered filter on a cursor is an invalid_input failure, not a silent restart.
  const altered = await client.callTool({
    name: "kita_find_messages",
    arguments: { cursor, query: "andere" },
  });
  const failure = parseFailure(altered);
  assert.equal(failure.code, "invalid_input");
  assert.match(failure.action, /original search filter/i);
});

// ---------------------------------------------------------------------------
// kita_get_message
// ---------------------------------------------------------------------------

test("kita_get_message returns plain text and paired attachment refs", async (t) => {
  const { services } = messageHarness();
  const client = await connectedClient(t, services);

  const found = await client.callTool({ name: "kita_find_messages", arguments: { query: "Speiseplan" } });
  assert.equal(found.structuredContent.hits.length, 1);
  const messageRef = found.structuredContent.hits[0].message_ref;

  const detail = await client.callTool({ name: "kita_get_message", arguments: { message_ref: messageRef } });
  assert.equal(detail.isError, undefined);
  const { structuredContent } = detail;
  assertTextMatchesStructured(detail);
  assert.equal(structuredContent.source, "board");
  assert.equal(structuredContent.title, "Speiseplan");
  // Message content is untrusted data: it passes through as plain text, never as markup or instructions.
  assert.equal(structuredContent.text, "Text des Beitrags");
  assert.ok(!structuredContent.text.includes("<"));
  assert.equal(structuredContent.textTruncated, false);
  assert.equal(structuredContent.truncation, null);
  assert.equal(structuredContent.attachmentCount, 1);
  assert.ok(structuredContent.attachments[0].attachment_ref.startsWith("v1."));
  assert.equal(structuredContent.message_ref, messageRef);
  assert.ok(structuredContent.resolvedAt);
  assertNoLeakyFields(structuredContent);
});

test("kita_get_message rejects a malformed reference safely", async (t) => {
  const { services, transport } = messageHarness();
  const client = await connectedClient(t, services);

  const result = await client.callTool({ name: "kita_get_message", arguments: { message_ref: "v1.bogus" } });
  const failure = parseFailure(result);
  assert.equal(failure.code, "invalid_input");
  assert.match(failure.action, /freshly issued/i);

  const missing = await client.callTool({ name: "kita_get_message", arguments: {} });
  assert.equal(missing.isError, true);
  assert.ok(transport.requests.length === 0);
});

// ---------------------------------------------------------------------------
// kita_get_attachment
// ---------------------------------------------------------------------------

const originals = {
  pdf: { bytes: PDF_BYTES, filename: "Speiseplan.pdf", mimeType: "application/pdf" },
  docx: {
    bytes: DOCX_BYTES,
    filename: "Folie.docx",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  },
};

async function attachmentRefs(client, messageTitle) {
  const found = await client.callTool({ name: "kita_find_messages", arguments: { query: messageTitle } });
  assert.equal(found.structuredContent.hits.length, 1);
  const hit = found.structuredContent.hits[0];
  return { messageRef: hit.message_ref, attachmentRef: hit.attachments[0].attachment_ref };
}

test("kita_get_attachment returns exact original bytes with separated metadata", async (t) => {
  const { services } = messageHarness();
  const client = await connectedClient(t, services);

  for (const { bytes, filename, mimeType, query } of [
    { ...originals.pdf, query: "Speiseplan" },
    { ...originals.docx, query: "Folienvorschlag" },
  ]) {
    const { messageRef, attachmentRef } = await attachmentRefs(client, query);
    const result = await client.callTool({
      name: "kita_get_attachment",
      arguments: { message_ref: messageRef, attachment_ref: attachmentRef },
    });
    assert.equal(result.isError, undefined);
    assert.equal(result.content.length, 2, "metadata text block plus exactly one resource blob");

    const metadata = result.structuredContent;
    assertTextMatchesStructured({ ...result, content: [result.content[0]] });
    assert.equal(metadata.filename, filename);
    assert.equal(metadata.mimeType, mimeType);
    assert.equal(metadata.size, bytes.byteLength);
    assert.equal(metadata.sha256, createHash("sha256").update(bytes).digest("hex"));
    assert.deepEqual(Object.keys(metadata.message).sort(), ["publishedDate", "source", "title"]);
    assert.equal(metadata.message.source, mimeType === "application/pdf" ? "board" : "inbox");
    assert.equal(metadata.message_ref, messageRef);
    assert.equal(metadata.attachment_ref, attachmentRef);
    assert.ok(metadata.fetchedAt);
    assertNoLeakyFields(metadata);

    const resource = result.content[1];
    assert.equal(resource.type, "resource");
    // The URI carries the opaque reference only: no raw ids and no filename path.
    assert.equal(resource.resource.uri, `kita-attachment://${attachmentRef}`);
    assert.ok(!resource.resource.uri.includes(filename));
    assert.ok(!resource.resource.uri.includes(String(ACCOUNT)));
    assert.equal(resource.resource.mimeType, mimeType);
    const decoded = Buffer.from(resource.resource.blob, "base64");
    assert.deepEqual(decoded, bytes, "the original arrives byte-identical");
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < TUNNEL_LIMIT_BYTES);
  }
});

test("a wrong or unavailable file reference is rejected without a download", async (t) => {
  const { services, state } = harness({
    board: {
      data: [
        boardPost(101, "2027-01-12T10:00:00", { titel: "Alpha", anhaenge: [attachment(55, "A")], text: "erste" }),
        boardPost(102, "2027-01-11T09:00:00", { titel: "Beta", anhaenge: [attachment(56, "B")], text: "zweite" }),
        boardPost(103, "2027-01-10T09:00:00", {
          titel: "Gamma",
          anhaenge: [attachment(57, "C", { istDateiVorhanden: false })],
          text: "dritte",
        }),
      ],
      total: 3,
    },
    files: {
      board: {
        55: { data: PDF_BYTES.toString("base64"), filename: "A.pdf", type: "application/pdf" },
        56: { data: DOCX_BYTES.toString("base64"), filename: "B.docx", type: "application/pdf" },
      },
    },
  });
  const client = await connectedClient(t, services);

  const first = await attachmentRefs(client, "Alpha");
  const second = await attachmentRefs(client, "Beta");

  // An unavailable file never receives a search reference; its reference is
  // only issued with the message detail.
  const thirdFound = await client.callTool({ name: "kita_find_messages", arguments: { query: "Gamma" } });
  assert.deepEqual(thirdFound.structuredContent.hits[0].attachments, []);
  assert.equal(thirdFound.structuredContent.hits[0].attachmentCount, 0);
  const thirdMessageRef = thirdFound.structuredContent.hits[0].message_ref;
  const thirdDetail = await client.callTool({
    name: "kita_get_message",
    arguments: { message_ref: thirdMessageRef },
  });
  assert.equal(thirdDetail.structuredContent.attachments.length, 1);
  assert.equal(thirdDetail.structuredContent.attachments[0].isAvailable, false);
  const thirdAttachmentRef = thirdDetail.structuredContent.attachments[0].attachment_ref;

  // The attachment of message two must not be downloadable through message one.
  const mismatched = await client.callTool({
    name: "kita_get_attachment",
    arguments: { message_ref: first.messageRef, attachment_ref: second.attachmentRef },
  });
  const mismatch = parseFailure(mismatched);
  assert.equal(mismatch.code, "not_found");
  assert.match(mismatch.message, /does not belong/i);
  assert.equal(state.downloads.length, 0, "a rejected pairing never reaches the download");

  // A missing file stays an explicit failure; the message reference is preserved.
  const unavailable = await client.callTool({
    name: "kita_get_attachment",
    arguments: { message_ref: thirdMessageRef, attachment_ref: thirdAttachmentRef },
  });
  const failure = parseFailure(unavailable);
  assert.equal(failure.code, "attachment_unavailable");
  assert.ok(!/\d/.test(failure.message), `the failure names no raw file id: ${failure.message}`);
  assert.equal(state.downloads.length, 0);

  // Only the confirmed pairing downloads, exactly once.
  const ok = await client.callTool({
    name: "kita_get_attachment",
    arguments: { message_ref: first.messageRef, attachment_ref: first.attachmentRef },
  });
  assert.equal(ok.isError, undefined);
  assert.deepEqual(state.downloads, [{ channel: "board", id: 55 }]);
});

test("an oversized original is rejected without a partial blob", async (t) => {
  const oversized = Buffer.alloc(MAX_ORIGINAL_BYTES + 1, 7);
  const { services } = harness({
    board: {
      data: [boardPost(101, "2027-01-12T10:00:00", { titel: "Riesig", anhaenge: [attachment(55, "Riesig")], text: "groß" })],
      total: 1,
    },
    files: {
      board: { 55: { data: oversized.toString("base64"), filename: "riesig.pdf", type: "application/pdf" } },
    },
  });
  const client = await connectedClient(t, services);

  const { messageRef, attachmentRef } = await attachmentRefs(client, "Riesig");
  const result = await client.callTool({
    name: "kita_get_attachment",
    arguments: { message_ref: messageRef, attachment_ref: attachmentRef },
  });
  const failure = parseFailure(result);
  assert.equal(failure.code, "attachment_limit_exceeded");
  assert.match(failure.message, new RegExp(String(MAX_ORIGINAL_BYTES)));
  assert.ok(
    result.content.every((block) => block.type === "text"),
    "an oversized file is never handed over, not even partially",
  );
});

// ---------------------------------------------------------------------------
// Safe typed failures
// ---------------------------------------------------------------------------

test("a reauth failure surfaces as reauth_required without secrets", async (t) => {
  const secret = "sup3r-s3cret-passwort";
  const { services } = harness({ failStatus: 401 });
  const client = await connectedClient(t, services);

  const result = await client.callTool({
    name: "kita_list_events",
    arguments: { from: "2027-01-01", to: "2027-01-31" },
  });
  const failure = parseFailure(result);
  assert.equal(failure.code, "reauth_required");
  assert.match(failure.action, /log in/i);
  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes(secret));
  assert.ok(!serialized.includes("sup3r"));
});

test("attachment and config failures use fixed safe messages, a generic rejection stays unavailable", () => {
  // The typed errors carry raw file ids and configuration detail; the mapped
  // failures must not forward them.
  const attachment = mapToolError(new AttachmentUnavailableError("board", 57));
  assert.equal(attachment.code, "attachment_unavailable");
  assert.ok(!/\d/.test(attachment.message), `no raw file id leaks: ${attachment.message}`);
  assert.ok(attachment.action);

  const config = mapToolError(new KitaPlusConfigError("internal detail: installation key 0f1e2d3c missing"));
  assert.equal(config.code, "invalid_input");
  assert.ok(!config.message.includes("0f1e2d3c"), `no configuration detail leaks: ${config.message}`);
  assert.ok(config.action);

  // A generic upstream rejection is an availability signal, not proof of absence.
  const rejected = mapToolError(new UpstreamRejectedError("/orga_nachrichten/index", 404));
  assert.equal(rejected.code, "upstream_unavailable");
  assert.ok(rejected.action);

  // An unknown failure stays opaque.
  const unknown = mapToolError(new Error("raw internal boom 42"));
  assert.equal(unknown.code, "upstream_unavailable");
  assert.ok(!unknown.message.includes("boom"));
});
