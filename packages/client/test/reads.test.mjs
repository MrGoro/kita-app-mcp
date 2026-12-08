import assert from "node:assert/strict";
import { test } from "node:test";
import {
  KitaPlusClient,
  KitaPlusConfigError,
  MemorySessionStore,
  ReauthRequiredError,
  UnexpectedResponseError,
  UpstreamRejectedError,
} from "kitaplus-client";
import {
  FakeTransport,
  FAR_FUTURE,
  NOW,
  accountHandler,
  jsonResponse,
  jwt,
  makeSession,
  queryOf,
  routes,
} from "../test-support/upstream.mjs";

function clientWith(handler, options = {}) {
  const store = options.store ?? new MemorySessionStore(makeSession());
  const transport = new FakeTransport(handler);
  const client = new KitaPlusClient({
    sessionStore: store,
    transport,
    now: () => NOW,
    ...(options.client ?? {}),
  });
  return { client, transport, store };
}

function calendarEntry(id, facilityId, startdatum, extra = {}) {
  return {
    id,
    einrichtungId: facilityId,
    name: `Termin ${id}`,
    startdatum,
    enddatum: startdatum,
    istSchliesstag: false,
    istFeiertag: false,
    beschreibung: `Beschreibung ${id}`,
    ...extra,
  };
}

test("calendar collection follows pages, preserves month boundaries and source information", async () => {
  const { client, transport } = clientWith((request) => {
    const query = queryOf(request);
    assert.equal(query.month, "1");
    assert.equal(query.year, "2026");
    assert.equal(query.openEnd, "1");
    assert.equal(query.limit, "2");
    if (query.start === "0") {
      return jsonResponse({
        data: [
          calendarEntry(1, 10, "2026-01-31T23:59:00"),
          calendarEntry(2, 10, "2026-02-01T00:00:00"),
        ],
        total: 3,
      });
    }
    assert.equal(query.start, "2");
    assert.equal(query.page, "2");
    return jsonResponse({
      data: [calendarEntry(3, 20, "2026-01-01T08:00:00", { istSchliesstag: true })],
      total: 3,
    });
  });

  const month = await client.getCalendarMonth(2026, 1, { limit: 2 });
  assert.equal(month.year, 2026);
  assert.equal(month.month, 1);
  assert.equal(month.items.length, 3);
  assert.equal(month.pages.length, 2);
  assert.equal(month.total, 3);
  assert.equal(month.complete, true);
  assert.equal(month.truncated, false);
  assert.equal(month.source.endpoint, "/termin/getTermine");
  assert.equal(month.source.method, "GET");
  assert.equal(month.source.query.month, 1);
  assert.equal(month.source.query.year, 2026);

  assert.equal(month.items[0].startsAt, "2026-01-31T23:59:00");
  assert.equal(month.items[1].startsAt, "2026-02-01T00:00:00");
  assert.equal(month.items[2].isClosureDay, true);
  assert.equal(month.items[2].isHoliday, false);
  assert.equal(month.items[0].facilityId, 10);
  assert.equal(month.items[2].facilityId, 20);
  assert.equal(transport.gets.length, 2);
  assert.equal(transport.posts.length, 0);
});

test("calendar entries keep holiday flags and unknown fields in raw", async () => {
  const { client } = clientWith((request) => {
    const query = queryOf(request);
    assert.equal(query.openEnd, "0");
    return jsonResponse({
      data: [
        calendarEntry(1, 10, "2026-05-01T00:00:00", {
          istFeiertag: true,
          istSchliesstag: false,
          zusatzFeld: { nested: true },
        }),
        calendarEntry(2, 10, "2026-05-02T00:00:00", { istSchliesstag: true, istFeiertag: false }),
      ],
    });
  });

  const page = await client.getCalendarPage(2026, 5, { openEnd: false });
  assert.equal(page.items[0].isHoliday, true);
  assert.equal(page.items[0].isClosureDay, false);
  assert.deepEqual(page.items[0].raw.zusatzFeld, { nested: true });
  assert.equal(page.items[1].isClosureDay, true);
  assert.equal(page.items[1].isHoliday, false);
  assert.equal(page.page.total, null);
  assert.equal(page.page.hasMore, null);
  assert.equal(page.page.nextStart, 2);
});

test("calendar collection deduplicates ids per facility but keeps different facilities apart", async () => {
  const { client } = clientWith((request) => {
    const query = queryOf(request);
    if (query.start === "0") {
      return jsonResponse({
        data: [calendarEntry(1, 10, "2026-06-01T08:00:00"), calendarEntry(1, 20, "2026-06-01T09:00:00")],
        total: 3,
      });
    }
    return jsonResponse({
      data: [calendarEntry(1, 10, "2026-06-01T08:00:00"), calendarEntry(2, 10, "2026-06-02T08:00:00")],
      total: 3,
    });
  });

  const month = await client.getCalendarMonth(2026, 6, { limit: 2 });
  assert.equal(month.items.length, 3);
  assert.deepEqual(
    month.items.map((entry) => `${entry.facilityId}:${entry.id}`),
    ["10:1", "20:1", "10:2"],
  );
});

test("without total a short page is followed until an empty page confirms the end", async () => {
  const posts = [
    { id: 1, titel: "A", text: "a" },
    { id: 2, titel: "B", text: "b" },
    { id: 3, titel: "C", text: "c" },
  ];
  const { client, transport } = clientWith((request) => {
    const query = queryOf(request);
    const start = Number(query.start);
    const limit = Number(query.limit);
    return jsonResponse({ data: posts.slice(start, start + limit) });
  });

  const board = await client.getBoardPosts({ limit: 2 });
  assert.equal(board.items.length, 3);
  assert.equal(board.total, null);
  assert.equal(board.complete, true);
  assert.equal(board.pages.length, 3);
  assert.equal(board.pages[1].hasMore, null);
  assert.deepEqual(
    transport.gets.map((request) => queryOf(request).start),
    ["0", "2", "3"],
  );
});

test("a repeated inbox page cannot prove completeness by reaching total", async () => {
  const { client } = clientWith(() => jsonResponse({ data: [{ id: 1 }], total: 2 }));
  const inbox = await client.getInboxMessages({ limit: 1 });
  assert.equal(inbox.items.length, 1);
  assert.equal(inbox.pages.length, 2);
  assert.equal(inbox.complete, false);
});

test("maxPages bounds collection and reports truncation", async () => {
  const { client, transport } = clientWith((request) => {
    const query = queryOf(request);
    const start = Number(query.start);
    return jsonResponse({
      data: [
        { id: start + 1, titel: "A" },
        { id: start + 2, titel: "B" },
      ],
      total: 100,
    });
  });

  const board = await client.getBoardPosts({ limit: 2, maxPages: 3 });
  assert.equal(board.pages.length, 3);
  assert.equal(board.truncated, true);
  assert.equal(board.complete, false);
  assert.equal(board.items.length, 6);
  assert.equal(transport.gets.length, 3);
});

test("an empty page is a valid, complete result", async () => {
  const { client } = clientWith(() => jsonResponse({ data: [], total: 0 }));
  const inbox = await client.getInboxMessages();
  assert.deepEqual(inbox.items, []);
  assert.equal(inbox.total, 0);
  assert.equal(inbox.complete, true);
  assert.equal(inbox.pages.length, 1);
  assert.equal(inbox.pages[0].nextStart, null);
});

test("board posts and attachments keep ids and optional fields apart", async () => {
  const { client, transport } = clientWith(() =>
    jsonResponse({
      data: [
        {
          id: 11,
          einrichtungId: 10,
          projektgruppeId: null,
          datum: "2026-07-01T10:00:00",
          titel: "Sommerfest",
          text: "Bitte anmelden",
          ende: "2026-07-10T10:00:00",
          anhaenge: [
            {
              id: 101,
              name: "Flyer",
              endung: "pdf",
              mimeType: "application/pdf",
              istDateiVorhanden: true,
              extra: "ignored but kept",
            },
            { id: 102, istDateiVorhanden: false },
          ],
          unbekannt: 42,
        },
      ],
      total: 1,
    }),
  );

  const page = await client.getBoardPage({ limit: 5 });
  assert.equal(page.items.length, 1);
  const post = page.items[0];
  assert.equal(post.id, 11);
  assert.equal(post.facilityId, 10);
  assert.equal(post.projectGroupId, null);
  assert.equal(post.title, "Sommerfest");
  assert.equal(post.attachments.length, 2);
  assert.equal(post.attachments[0].id, 101);
  assert.equal(post.attachments[0].extension, "pdf");
  assert.equal(post.attachments[0].isAvailable, true);
  assert.equal(post.attachments[1].name, null);
  assert.equal(post.attachments[1].isAvailable, false);
  assert.equal(post.raw.unbekannt, 42);
  assert.equal(queryOf(transport.gets[0]).limit, "5");
});

test("inbox messages expose the nested message and follow-up chain", async () => {
  const { client } = clientWith(() =>
    jsonResponse({
      data: [
        {
          id: 1,
          kindId: 5,
          initialId: 1,
          nextId: null,
          abrufDatum: "2026-07-02T09:00:00",
          istBeantwortet: false,
          istGeloescht: false,
          istVerweigert: false,
          status: 0,
          nachricht: {
            id: 500,
            einrichtungId: 10,
            initialId: 500,
            previousId: null,
            datum: "2026-07-02T08:00:00",
            titel: "Elternbrief",
            text: "Inhalt",
            istBestaetigungspflichtig: true,
            typ: 3,
            erlaubeAntwortEltern: true,
            rueckmeldefrist: "2026-07-09T08:00:00",
            anhaenge: [{ id: 900, name: "Brief", endung: "pdf", type: "application/pdf" }],
          },
          unterNachrichtToEmpfaengerList: [
            {
              id: 2,
              kindId: 5,
              nachricht: { id: 501, titel: "Antwort", text: "Folge" },
            },
          ],
        },
      ],
      total: 1,
    }),
  );

  const page = await client.getInboxPage();
  const item = page.items[0];
  assert.equal(item.id, 1);
  assert.equal(item.message.id, 500);
  assert.equal(item.message.title, "Elternbrief");
  assert.equal(item.message.requiresConfirmation, true);
  assert.equal(item.message.allowParentReply, true);
  assert.equal(item.message.replyDeadline, "2026-07-09T08:00:00");
  assert.equal(item.message.attachments[0].id, 900);
  assert.equal(item.followUps.length, 1);
  assert.equal(item.followUps[0].id, 2);
  assert.equal(item.followUps[0].message.title, "Antwort");
});

test("facilities and two children with different mappings are returned separately", async () => {
  const { client, transport } = clientWith(() =>
    jsonResponse({
      kinder: [
        {
          id: 1,
          vorname: "Anna",
          istVppAktiv: true,
          einrichtungId: 10,
          elternkonto: {
            id: 100,
            einrichtung: {
              id: 10,
              idExtern: 1000,
              istKalenderAktiv: true,
              istPosteingangAktiv: true,
              currentStammdaten: { name: "Kita Nord" },
            },
          },
          kindToGruppes: [{ gruppe: { id: 1, name: "  Krippe  " } }],
          kindToProjektgruppen: [{ projektgruppe: { id: 2, name: "Musik" } }],
          unbekannt: "bleibt",
        },
        {
          id: 2,
          vorname: "Ben",
          elternkonto: {
            id: 200,
            einrichtung: {
              id: 20,
              istVppAktiv: false,
              currentStammdaten: { name: "Kita Süd" },
            },
          },
          kindToGruppes: [{ gruppe: { id: 3, name: "Elementar" } }],
        },
        {
          id: 3,
          elternkonto: { id: 100, einrichtung: { id: 10, currentStammdaten: { name: "Kita Nord" } } },
        },
      ],
      gruppen: [{ id: 1, name: "Krippe" }],
      projektgruppen: [{ id: 2, name: "Musik" }],
      verpflegungskonten: [{ id: 9 }],
    }),
  );

  const data = await client.getFacilitiesAndChildren();
  assert.equal(data.children.length, 3);
  assert.equal(data.facilities.length, 2);
  assert.equal(data.parentAccounts.length, 2);
  assert.equal(data.groups.length, 1);
  assert.equal(data.projectGroups.length, 1);
  assert.equal(data.source.endpoint, "/benutzer/get_einrichtungen_kinder");
  assert.deepEqual(
    data.children.map((child) => [child.id, child.facilityId, child.parentAccountId]),
    [
      [1, 10, 100],
      [2, 20, 200],
      [3, 10, 100],
    ],
  );
  assert.equal(data.children[0].firstName, "Anna");
  assert.equal(data.children[0].vppActive, true);
  assert.equal(data.children[0].facility.name, "Kita Nord");
  assert.deepEqual(data.children[0].groupNames, ["Krippe"]);
  assert.deepEqual(data.children[0].projectGroupNames, ["Musik"]);
  assert.equal(data.children[0].raw.unbekannt, "bleibt");
  assert.equal(data.children[1].vppActive, null, "missing optional boolean stays unknown");
  assert.equal(data.children[2].firstName, null);
  assert.equal(transport.gets.length, 1);
});

test("inbox messages follow a second page and report the total", async () => {
  const { client, transport } = clientWith((request) => {
    const query = queryOf(request);
    if (query.start === "0") {
      assert.equal(query.limit, "2");
      return jsonResponse({
        data: [
          { id: 1, nachricht: { id: 101, titel: "Erste", text: "A" } },
          { id: 2, nachricht: { id: 102, titel: "Zweite", text: "B" } },
        ],
        total: 3,
      });
    }
    assert.equal(query.start, "2");
    assert.equal(query.page, "2");
    return jsonResponse({
      data: [{ id: 3, nachricht: { id: 103, titel: "Dritte", text: "C" } }],
      total: 3,
    });
  });

  const inbox = await client.getInboxMessages({ limit: 2 });
  assert.equal(inbox.items.length, 3);
  assert.equal(inbox.pages.length, 2);
  assert.equal(inbox.total, 3);
  assert.equal(inbox.complete, true);
  assert.deepEqual(
    inbox.items.map((item) => item.id),
    [1, 2, 3],
  );
  assert.equal(transport.gets.length, 2);
});

test("adjacent months are requested separately and keep their own dates", async () => {
  const calls = [];
  const { client, transport } = clientWith((request) => {
    const query = queryOf(request);
    calls.push(`${query.year}-${query.month}`);
    const month = Number(query.month);
    const year = Number(query.year);
    return jsonResponse({
      data: [
        {
          id: year * 100 + month,
          einrichtungId: 10,
          startdatum: `${year}-${String(month).padStart(2, "0")}-01T08:00:00`,
        },
      ],
      total: 1,
    });
  });

  const december = await client.getCalendarMonth(2026, 12);
  const january = await client.getCalendarMonth(2027, 1);
  assert.deepEqual(calls, ["2026-12", "2027-1"]);
  assert.equal(december.items[0].startsAt, "2026-12-01T08:00:00");
  assert.equal(january.items[0].startsAt, "2027-01-01T08:00:00");
  assert.equal(december.month, 12);
  assert.equal(january.month, 1);
  assert.equal(transport.gets.length, 2);
});

test("the account id is read from the documented data object", async () => {
  const { client } = clientWith(routes({ "/benutzer/get_own": accountHandler() }));
  const account = await client.getAccountId();
  assert.equal(account.id, 7);
  assert.equal(account.source.endpoint, "/benutzer/get_own");
  assert.equal(account.raw.vorname, "Synthetic");
});

test("unknown fields do not invalidate valid responses", async () => {
  const { client } = clientWith(() =>
    jsonResponse({
      data: [
        {
          id: 1,
          brandNeuesFeld: { deep: [1, 2, 3] },
          name: "Termin",
          einrichtungId: 10,
          startdatum: "2026-08-01T08:00:00",
        },
      ],
      total: 1,
      neuerZaehler: 99,
    }),
  );
  const page = await client.getCalendarPage(2026, 8);
  assert.equal(page.items[0].id, 1);
  assert.deepEqual(page.items[0].raw.brandNeuesFeld, { deep: [1, 2, 3] });
});

test("missing required data and unexpected JSON produce typed errors", async () => {
  const cases = [
    {
      body: "this is not json",
      check: (error) => error instanceof UnexpectedResponseError && /JSON object/.test(error.message),
    },
    {
      body: [],
      check: (error) => error instanceof UnexpectedResponseError && /JSON object/.test(error.message),
    },
    {
      body: { data: {} },
      check: (error) => error instanceof UnexpectedResponseError && /data must be an array/.test(error.message),
    },
    {
      body: { data: [{ name: "no id" }] },
      check: (error) => error instanceof UnexpectedResponseError && /data\[0\]\.id/.test(error.message),
    },
    {
      body: { success: false, message: "not allowed private text" },
      check: (error) =>
        error instanceof UpstreamRejectedError &&
        error.message === "KitaPlus rejected /termin/getTermine (HTTP 200).",
    },
  ];

  for (const testCase of cases) {
    const { client } = clientWith(() => jsonResponse(testCase.body));
    await assert.rejects(client.getCalendarPage(2026, 8), testCase.check);
  }
});

test("the request log contains only documented GETs and auth POSTs", async () => {
  const store = new MemorySessionStore(
    makeSession({
      tokens: {
        accessToken: "expired-access",
        accessTokenExpiresAt: NOW - 1_000,
        refreshTokenExpiresAt: FAR_FUTURE,
      },
    }),
  );
  const transport = new FakeTransport((request) => {
    const path = new URL(request.url).pathname;
    if (path === "/app/refresh_token") {
      return jsonResponse({
        success: true,
        token: jwt(FAR_FUTURE),
        refresh_token: "new-refresh",
        refresh_token_expiration: Math.floor(FAR_FUTURE / 1000),
      });
    }
    switch (path) {
      case "/termin/getTermine":
        return jsonResponse({ data: [], total: 0 });
      case "/orga_nachrichten/index":
        return jsonResponse({ data: [], total: 0 });
      case "/nachrichten/getNachrichten":
        return jsonResponse({ data: [], total: 0 });
      case "/benutzer/get_einrichtungen_kinder":
        return jsonResponse({ kinder: [], gruppen: [], projektgruppen: [] });
      case "/benutzer/get_own":
        return jsonResponse({ success: true, data: { id: 7 } });
      default:
        return jsonResponse({ success: false }, 404);
    }
  });
  const client = new KitaPlusClient({ sessionStore: store, transport, now: () => NOW });

  await client.getCalendarMonth(2026, 9);
  await client.getBoardPosts();
  await client.getInboxMessages();
  await client.getFacilitiesAndChildren();
  await client.getAccountId();

  const allowedPosts = new Set(["/app/login_check", "/app/refresh_token"]);
  for (const request of transport.requests) {
    if (request.method === "POST") {
      assert.ok(allowedPosts.has(new URL(request.url).pathname), `unexpected POST ${request.url}`);
    } else {
      assert.equal(request.method, "GET");
    }
  }
  assert.equal(transport.posts.length, 1, "only the refresh POST is expected here");
});

test("meal orders select the data row by exact kindKitaPlusId match, never by order or kindId", async () => {
  const { client, transport } = clientWith(() =>
    jsonResponse({
      success: true,
      data: [
        {
          kindId: 9111,
          kindKitaPlusId: 9088,
          verpflegungskonto: { id: 9086, istAktiv: true, kontostand: "10.00" },
          tage: [
            {
              datum: "2026-06-11T00:00:00",
              mahlzeitArten: [
                { id: 9999, name: "Falsches Kind", varianten: [{ id: 9998, name: "nicht zeigen" }] },
              ],
            },
          ],
        },
        {
          kindId: 9090,
          kindKitaPlusId: 9089,
          verpflegungskonto: { id: 9087, istAktiv: true, kontostand: "25.00" },
          tage: [
            {
              datum: "2026-06-11T00:00:00",
              mahlzeitArten: [
                {
                  id: 9094,
                  name: "Mittagessen",
                  istBestellbar: true,
                  istAbbestellbar: true,
                  varianten: [
                    {
                      id: 9093,
                      name: "Nudeln",
                      preis: "3.85",
                      istBestellbar: true,
                      istAbbestellbar: true,
                      bestellung: {
                        id: 9099,
                        datum: "2026-06-11",
                        istAbbestellt: false,
                        bestellDatum: "2026-06-06T19:08:55",
                        betrag: "3.85",
                      },
                    },
                    {
                      id: 9095,
                      name: "Brot",
                      preis: "2.50",
                      bestellung: { id: 9100, datum: "2026-06-11", istAbbestellt: true },
                    },
                    {
                      id: 9096,
                      name: "Suppe",
                      bestellung: { id: 9101, datum: "2026-06-11" },
                    },
                    { id: 9097, name: "Obst", bestellung: null },
                    { id: 9098, name: "Kuchen" },
                    { id: 9103, name: "Salat", preis: "1.90", istBestellbar: true },
                    { id: 9104, name: "Reis", preis: "2.10" },
                  ],
                },
                { id: 9102, name: "Kleines Mittagessen" },
                {
                  id: 9106,
                  name: "Brotzeit",
                  istBestellbar: false,
                  varianten: [{ id: 9107, name: "Belag", preis: "1.20", istBestellbar: true }],
                },
              ],
            },
            { datum: "2026-06-16", mahlzeitArten: null },
            { datum: "2026-06-17", mahlzeitArten: [] },
            { datum: "2026-06-18" },
          ],
        },
      ],
    }),
  );

  const result = await client.getMealOrderData({
    childId: 9072,
    childExternalId: 9089,
    parentAccountId: 9087,
    from: "2026-06-11",
    to: "2026-06-30",
  });

  assert.equal(transport.gets.length, 1);
  assert.equal(transport.gets[0].method, "GET");
  assert.equal(new URL(transport.gets[0].url).pathname, "/vpp/bestelldaten");
  assert.deepEqual(queryOf(transport.gets[0]), {
    kindId: "9072",
    elternkontoId: "9087",
    startdatum: "2026-06-11",
    enddatum: "2026-06-30",
    ignoriereSchliesstage: "1",
  });
  assert.equal(
    "kindKitaPlusId" in queryOf(transport.gets[0]),
    false,
    "the external id is used for selection only and never sent",
  );
  assert.equal(result.source.endpoint, "/vpp/bestelldaten");
  assert.equal(result.source.query.ignoriereSchliesstage, 1);

  assert.equal(result.row.kindKitaPlusId, 9089, "the selected original row is kept as raw");
  assert.equal(result.row.kindId, 9090, "the row keeps its own kindId, which is not the query kindId");
  assert.equal(result.row.verpflegungskonto.id, 9087, "the row keeps account data for later stages");

  assert.equal(result.days.length, 4, "days come from the matching row, not the first one");
  assert.equal(result.days[0].date, "2026-06-11", "T00:00:00 wire values normalize to a strict date");
  assert.equal(result.days[0].raw.datum, "2026-06-11T00:00:00", "raw keeps the wire value");
  const variants = result.days[0].mealTypes[0].variants;
  assert.equal(result.days[0].mealTypes[0].name, "Mittagessen");
  assert.equal(variants[0].bookingState, "booked");
  assert.equal(variants[0].booking.isCancelled, false, "istAbbestellt false is an active booking");
  assert.equal(variants[1].bookingState, "booked");
  assert.equal(variants[1].booking.isCancelled, true, "istAbbestellt true is a canceled booking");
  assert.equal(variants[2].bookingState, "booked");
  assert.equal(variants[2].booking.isCancelled, null, "a bestellung without the flag stays unknown");
  assert.equal(variants[3].bookingState, "none", "an explicit null bestellung is the none state");
  assert.equal(variants[3].booking, null);
  assert.equal(
    variants[4].bookingState,
    "unknown",
    "an absent bestellung on an incomplete variant is unknown, not proof of none",
  );
  assert.equal(variants[4].booking, null);
  assert.equal(
    variants[5].bookingState,
    "none",
    "an omitted bestellung on a proven complete variant is the none state, as the PWA reads it",
  );
  assert.equal(variants[5].booking, null);
  assert.equal(
    variants[6].bookingState,
    "unknown",
    "an omitted bestellung without an explicit orderable flag stays unknown",
  );
  assert.equal(variants[0].price, "3.85");
  assert.equal(variants[0].name, "Nudeln");
  assert.equal(variants[0].raw.bestellung.bestellDatum, "2026-06-06T19:08:55");
  assert.equal(variants[1].isOrderable, null, "unobserved optional fields stay null");
  assert.equal(variants[4].price, null);
  assert.equal(
    result.days[0].mealTypes[1].variants,
    null,
    "an absent varianten field is unknown coverage, not empty",
  );
  assert.equal("currency" in variants[0], false, "no currency is synthesized");
  assert.equal(result.days[1].date, "2026-06-16");
  assert.deepEqual(result.days[1].mealTypes, [], "an explicit null mahlzeitArten means no offers");
  assert.equal(result.days[2].date, "2026-06-17");
  assert.deepEqual(result.days[2].mealTypes, [], "an empty mahlzeitArten list means no offers");
  assert.equal(result.days[3].date, "2026-06-18");
  assert.equal(
    result.days[3].mealTypes,
    null,
    "an absent mahlzeitArten field is unknown coverage, not empty",
  );
  assert.equal(
    result.days[0].mealTypes[0].variants[0].bookingState,
    "booked",
    "earlier active results survive a subsequent incomplete day",
  );
  assert.equal(
    result.days[0].mealTypes[2].variants[0].bookingState,
    "unknown",
    "an omitted bestellung on a meal type that is not orderable stays unknown",
  );
});

test("meal order selection needs exactly one matching row and fails safely otherwise", async () => {
  const request = {
    childId: 9072,
    childExternalId: 9089,
    parentAccountId: 9087,
    from: "2026-06-01",
    to: "2026-06-07",
  };

  const empty = clientWith(() => jsonResponse({ success: true, data: [] }));
  const emptyResult = await empty.client.getMealOrderData(request);
  assert.deepEqual(emptyResult.days, []);
  assert.equal(emptyResult.row, null, "legitimately empty data has no row");

  const noMatch = clientWith(() =>
    jsonResponse({
      success: true,
      data: [
        { kindId: 9111, kindKitaPlusId: 9088, tage: [] },
        { kindId: 9112, kindKitaPlusId: "9089", tage: [] },
      ],
    }),
  );
  await assert.rejects(
    noMatch.client.getMealOrderData(request),
    (error) =>
      error instanceof UnexpectedResponseError &&
      /no row whose kindKitaPlusId matches/.test(error.message),
    "a different or type-mismatched external id never matches, not even by order",
  );

  const duplicates = clientWith(() =>
    jsonResponse({
      success: true,
      data: [
        { kindId: 9113, kindKitaPlusId: 9089, tage: [] },
        { kindId: 9114, kindKitaPlusId: 9089, tage: [] },
      ],
    }),
  );
  await assert.rejects(
    duplicates.client.getMealOrderData(request),
    (error) =>
      error instanceof UnexpectedResponseError && /more than one row/.test(error.message),
  );
});

test("meal order input is validated before any request leaves the client", async () => {
  const valid = {
    childId: 9072,
    childExternalId: 9089,
    parentAccountId: 9087,
    from: "2026-06-01",
    to: "2026-06-07",
  };
  const invalid = [
    { ...valid, childId: 0 },
    { ...valid, childId: 1.5 },
    { ...valid, childExternalId: 0 },
    { ...valid, childExternalId: 2.5 },
    { ...valid, parentAccountId: -3 },
    { ...valid, from: "2026-6-1" },
    { ...valid, from: "2026-02-30" },
    { ...valid, from: "0001-02-29" },
    { ...valid, from: "2026-06-01T00:00:00" },
    { ...valid, to: "2026-05-31" },
  ];

  for (const input of invalid) {
    const { client, transport } = clientWith(() => jsonResponse({ data: [] }));
    await assert.rejects(
      client.getMealOrderData(input),
      (error) => error instanceof KitaPlusConfigError,
    );
    assert.equal(transport.requests.length, 0);
  }
});

test("meal order input accepts the whole 0001-9999 year range without Date.UTC shifting", async () => {
  for (const from of ["0001-01-01", "0099-12-31", "0004-02-29"]) {
    const { client } = clientWith(() => jsonResponse({ success: true, data: [] }));
    const result = await client.getMealOrderData({
      childId: 9072,
      childExternalId: 9089,
      parentAccountId: 9087,
      from,
      to: from,
    });
    assert.deepEqual(result.days, []);
  }
});

test("malformed meal order responses produce typed errors", async () => {
  const valid = {
    childId: 9072,
    childExternalId: 9089,
    parentAccountId: 9087,
    from: "2026-06-01",
    to: "2026-06-07",
  };
  const day = (fields) => ({ kindKitaPlusId: 9089, tage: [fields] });
  const cases = [
    {
      body: { data: {} },
      check: (error) =>
        error instanceof UnexpectedResponseError && /data must be an array/.test(error.message),
    },
    {
      body: { data: ["no object"] },
      check: (error) =>
        error instanceof UnexpectedResponseError && /data\[0\] must be an object/.test(error.message),
    },
    {
      body: { data: [{ kindKitaPlusId: 9089, tage: { not: "an array" } }] },
      check: (error) =>
        error instanceof UnexpectedResponseError && /data\[0\]\.tage must be an array/.test(error.message),
    },
    {
      body: { data: [day({ datum: "11.06.2026", mahlzeitArten: [] })] },
      check: (error) =>
        error instanceof UnexpectedResponseError &&
        /data\[0\]\.tage\[0\]\.datum must be a date as YYYY-MM-DD/.test(error.message),
    },
    {
      body: { data: [day({ datum: "2026-02-30T00:00:00", mahlzeitArten: [] })] },
      check: (error) =>
        error instanceof UnexpectedResponseError &&
        /data\[0\]\.tage\[0\]\.datum must be a date as YYYY-MM-DD/.test(error.message),
    },
    {
      body: { data: [day({ datum: "2026-06-01", mahlzeitArten: "none" })] },
      check: (error) =>
        error instanceof UnexpectedResponseError &&
        /data\[0\]\.tage\[0\]\.mahlzeitArten must be an array/.test(error.message),
    },
    {
      body: { data: [day({ datum: "2026-06-01", mahlzeitArten: [{ id: 1, varianten: 5 }] })] },
      check: (error) =>
        error instanceof UnexpectedResponseError &&
        /mahlzeitArten\[0\]\.varianten must be an array/.test(error.message),
    },
    {
      body: {
        data: [
          day({
            datum: "2026-06-01",
            mahlzeitArten: [{ varianten: [{ id: 2, bestellung: "ja" }] }],
          }),
        ],
      },
      check: (error) =>
        error instanceof UnexpectedResponseError &&
        /bestellung must be an object/.test(error.message),
    },
    {
      body: {
        data: [
          day({
            datum: "2026-06-01",
            mahlzeitArten: [{ varianten: [{ bestellung: { istAbbestellt: "ja" } }] }],
          }),
        ],
      },
      check: (error) =>
        error instanceof UnexpectedResponseError &&
        /data\[0\]\.tage\[0\]\.mahlzeitArten\[0\]\.varianten\[0\]\.bestellung\.istAbbestellt must be a boolean/.test(
          error.message,
        ),
    },
    {
      body: { success: false },
      check: (error) =>
        error instanceof UpstreamRejectedError && /rejected \/vpp\/bestelldaten/.test(error.message),
    },
  ];

  for (const testCase of cases) {
    const { client } = clientWith(() => jsonResponse(testCase.body));
    await assert.rejects(client.getMealOrderData(valid), testCase.check);
  }
});

test("meal accounts keep exact decimal balances, including zero, and drop bank data from the projection", async () => {
  const { client, transport } = clientWith(() =>
    jsonResponse({
      success: true,
      data: [
        {
          id: 9087,
          istAktiv: true,
          kontostand: "0.00",
          iban: "DE00000000000000000000",
          bankkontoStatus: 0,
          einrichtungId: 9000,
        },
        { id: 9088, istAktiv: false, kontostand: "25.00" },
        { id: 9089 },
      ],
    }),
  );

  const result = await client.listMealAccounts();
  assert.equal(transport.gets.length, 1);
  assert.equal(new URL(transport.gets[0].url).pathname, "/vpp/verpflegungskonten");
  assert.equal(result.source.endpoint, "/vpp/verpflegungskonten");
  assert.equal(result.accounts.length, 3);
  assert.equal(result.accounts[0].id, 9087);
  assert.equal(result.accounts[0].isActive, true);
  assert.equal(result.accounts[0].balance, "0.00", "a zero balance is kept as sent");
  assert.equal("iban" in result.accounts[0], false, "bank data stays out of the projection");
  assert.equal(result.accounts[0].raw.iban, "DE00000000000000000000");
  assert.equal(result.accounts[1].isActive, false);
  assert.equal(result.accounts[1].balance, "25.00");
  assert.equal(result.accounts[2].isActive, null);
  assert.equal(result.accounts[2].balance, null);
});

test("malformed meal account responses produce typed errors", async () => {
  const cases = [
    {
      body: { data: [{ id: 1, kontostand: 25.0 }] },
      check: (error) =>
        error instanceof UnexpectedResponseError && /data\[0\]\.kontostand must be a decimal string/.test(error.message),
    },
    {
      body: { data: [{ id: 1, istAktiv: "true" }] },
      check: (error) =>
        error instanceof UnexpectedResponseError && /data\[0\]\.istAktiv must be a boolean/.test(error.message),
    },
    {
      body: { data: [{ kontostand: "1.00" }] },
      check: (error) =>
        error instanceof UnexpectedResponseError && /data\[0\]\.id must be a number/.test(error.message),
    },
    {
      body: { data: null },
      check: (error) =>
        error instanceof UnexpectedResponseError && /data must be an array/.test(error.message),
    },
    {
      body: { success: false },
      check: (error) =>
        error instanceof UpstreamRejectedError && /rejected \/vpp\/verpflegungskonten/.test(error.message),
    },
  ];

  for (const testCase of cases) {
    const { client } = clientWith(() => jsonResponse(testCase.body));
    await assert.rejects(client.listMealAccounts(), testCase.check);
  }
});

test("a session rejected after one rotation requires a new login", async () => {
  const store = new MemorySessionStore(makeSession());
  const transport = new FakeTransport((request) => {
    if (new URL(request.url).pathname === "/app/refresh_token") {
      return jsonResponse({ success: true, token: "rotated-access", refresh_token: "rotated-refresh" });
    }
    return jsonResponse({ success: false }, 401);
  });
  const client = new KitaPlusClient({ sessionStore: store, transport, now: () => NOW });

  await assert.rejects(
    client.getAccountId(),
    (error) => error instanceof ReauthRequiredError && error.reason === "access-denied",
  );
  assert.equal(transport.posts.length, 1, "the access token is refreshed exactly once");
  assert.equal(transport.gets.length, 2);
});
