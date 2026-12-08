import assert from "node:assert/strict";
import { test } from "node:test";
import {
  KitaPlusClient,
  KitaPlusConfigError,
  MemorySessionStore,
  RateLimitedError,
  ReauthRequiredError,
  TransportError,
  TransportTimeoutError,
  UnexpectedResponseError,
  UpstreamRejectedError,
  UpstreamUnavailableError,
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

const ABSENCE_GET = "/abwesenheitsmeldung/getAbwesenheitsmeldungen";
const ABSENCE_SAVE = "/abwesenheitsmeldung/saveAbwesenheit";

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

function formOf(request) {
  return Object.fromEntries(new URLSearchParams(request.body));
}

function formKeys(request) {
  return [...new URLSearchParams(request.body).keys()];
}

function bearerOf(request) {
  return request.headers.authorization;
}

function absenceRow(overrides = {}) {
  return {
    id: 55,
    grund: 1,
    startdatum: "01.02.2026",
    enddatum: "2026-02-03",
    status: 3,
    kind: 9072,
    einrichtung: { id: 12 },
    ...overrides,
  };
}

function saveRoutes(extra = {}) {
  return routes({
    "/benutzer/get_own": accountHandler(),
    [ABSENCE_SAVE]: () => jsonResponse({ success: true }),
    ...extra,
  });
}

const VALID = { childId: 9072, expectedAccountId: 7, reason: "illness", startDate: "2026-02-01", endDate: "2026-02-03" };

// ---------------------------------------------------------------------------
// Read path
// ---------------------------------------------------------------------------

test("absence list parses the evidenced row fields and normalizes both date shapes", async () => {
  const { client } = clientWith(routes({
    [ABSENCE_GET]: () => jsonResponse({
      data: [
        absenceRow(),
        absenceRow({ id: 56, grund: 2, status: 4, kind: { id: 9073 }, einrichtung: null, enddatum: null }),
        absenceRow({ id: 57, grund: 3, status: null, kind: undefined, startdatum: undefined }),
      ],
    }),
  }));
  const result = await client.listAbsenceReports();
  assert.equal(result.source.endpoint, ABSENCE_GET);
  assert.equal(result.source.method, "GET");
  assert.deepEqual(result.reports.map((report) => [report.id, report.reason, report.status]), [
    [55, 1, 3],
    [56, 2, 4],
    [57, 3, null],
  ]);
  assert.equal(result.reports[0].startDate, "2026-02-01");
  assert.equal(result.reports[0].endDate, "2026-02-03");
  assert.equal(result.reports[0].childId, 9072);
  assert.equal(result.reports[0].facilityId, 12);
  assert.equal(result.reports[1].endDate, null);
  assert.equal(result.reports[1].childId, 9073);
  assert.equal(result.reports[1].facilityId, null);
  assert.equal(result.reports[2].startDate, null);
  assert.equal(result.reports[2].childId, null);
});

test("an empty absence data list is a valid empty result", async () => {
  const { client, transport } = clientWith(routes({ [ABSENCE_GET]: () => jsonResponse({ data: [] }) }));
  const result = await client.listAbsenceReports();
  assert.deepEqual(result.reports, []);
  assert.equal(transport.gets.length, 1);
  assert.equal(queryOf(transport.requests[0]).page, undefined);
});

test("absence rows fail closed on unaudited shapes without inventing values", async () => {
  const cases = [
    [{ data: {} }, "data must be an array."],
    [{ data: [absenceRow({ grund: 9 })] }, "grund must be one of 1, 2, 3."],
    [{ data: [absenceRow({ status: 1 })] }, "status must be one of 3, 4."],
    [{ data: [absenceRow({ startdatum: "01.02.2026 08:00" })] }, "must be a date as YYYY-MM-DD or DD.MM.YYYY."],
    [{ data: [absenceRow({ enddatum: "31.02.2026" })] }, "must be a date as YYYY-MM-DD or DD.MM.YYYY."],
    [{ data: [absenceRow({ kind: "9072" })] }, "must be a number or an object with an id."],
  ];
  for (const [body, reason] of cases) {
    const { client } = clientWith(routes({ [ABSENCE_GET]: () => jsonResponse(body) }));
    await assert.rejects(client.listAbsenceReports(), (error) => {
      assert.ok(error instanceof UnexpectedResponseError);
      assert.match(error.message, new RegExp(reason.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      return true;
    });
  }
});

// ---------------------------------------------------------------------------
// Write path: exact wire shape and ordering
// ---------------------------------------------------------------------------

test("illness send posts the exact one-child form and proves the account first", async () => {
  const seen = [];
  const { client, transport } = clientWith(routes({
    "/app/refresh_token": () => jsonResponse({ success: false }, 500),
    "/benutzer/get_own": (request) => {
      seen.push(["get_own", bearerOf(request)]);
      return jsonResponse({ success: true, data: { id: 7 } });
    },
    [ABSENCE_SAVE]: (request) => {
      seen.push(["save", bearerOf(request)]);
      return jsonResponse({ success: true });
    },
  }));
  const result = await client.sendAbsenceReport({
    ...VALID,
    comment: "  Gripp  ",
  });

  assert.equal(result.outcome, "accepted");
  assert.deepEqual(result.source, { endpoint: ABSENCE_SAVE, method: "POST", query: {} });
  assert.deepEqual(seen.map(([name]) => name), ["get_own", "save"]);
  assert.equal(seen[0][1], seen[1][1]);

  const post = transport.posts[0];
  assert.equal(post.method, "POST");
  assert.equal(new URL(post.url).pathname, ABSENCE_SAVE);
  assert.equal(post.headers["content-type"], "application/x-www-form-urlencoded;charset=UTF-8");
  assert.equal(post.headers["x-requested-with"], "XMLHttpRequest");
  assert.deepEqual(formOf(post), {
    startDatum: "01.02.2026",
    endDatum: "03.02.2026",
    grund: "1",
    sonstiges: "Gripp",
    wirdNachmelden: "0",
    kindId: "[9072]",
    pin: "",
    abbestellungRequired: "",
    bestellungen: "",
  });
  assert.deepEqual(formKeys(post), [
    "startDatum",
    "endDatum",
    "grund",
    "sonstiges",
    "wirdNachmelden",
    "kindId",
    "pin",
    "abbestellungRequired",
    "bestellungen",
  ]);
  // The client never submits a PIN and never cancels a meal order.
  assert.equal(transport.posts.length, 1);
});

test("vacation and other sends carry only the fields the form evidence shows", async () => {
  const bodies = [];
  const { client, transport } = clientWith(saveRoutes({
    [ABSENCE_SAVE]: (request) => {
      bodies.push(formOf(request));
      return jsonResponse({ success: true });
    },
  }));
  await client.sendAbsenceReport({ ...VALID, reason: "vacation" });
  await client.sendAbsenceReport({ ...VALID, reason: "other", reasonText: "Umzug", comment: "Nachtrag" });

  assert.deepEqual(bodies[0], {
    startDatum: "01.02.2026",
    endDatum: "03.02.2026",
    grund: "2",
    kindId: "[9072]",
    pin: "",
    abbestellungRequired: "",
    bestellungen: "",
  });
  assert.deepEqual(bodies[1], {
    startDatum: "01.02.2026",
    endDatum: "03.02.2026",
    grund: "3",
    sonstiges: "Nachtrag",
    grundText: "Umzug",
    kindId: "[9072]",
    pin: "",
    abbestellungRequired: "",
    bestellungen: "",
  });
  assert.equal(transport.posts.length, 2);
});

test("input validation rejects bad requests before any network call", async () => {
  const { client, transport } = clientWith(routes({}));
  const bad = [
    { ...VALID, childId: 0 },
    { ...VALID, childId: 1.5 },
    { ...VALID, expectedAccountId: -1 },
    { ...VALID, reason: "holiday" },
    { ...VALID, startDate: "2026-02-30" },
    { ...VALID, endDate: "2026-2-3" },
    { ...VALID, startDate: "2026-02-04" },
    { ...VALID, reason: "other" },
    { ...VALID, reason: "other", reasonText: "   " },
  ];
  for (const request of bad) {
    await assert.rejects(client.sendAbsenceReport(request), KitaPlusConfigError);
  }
  assert.equal(transport.requests.length, 0);
});

// ---------------------------------------------------------------------------
// Write path: outcomes stay distinct
// ---------------------------------------------------------------------------

test("pinNeeded and abbestellungNeeded are distinct handoff outcomes", async () => {
  const { client: pinClient, transport: pinTransport } = clientWith(saveRoutes({
    [ABSENCE_SAVE]: () => jsonResponse({ pinNeeded: true }),
  }));
  const pin = await pinClient.sendAbsenceReport(VALID);
  assert.equal(pin.outcome, "pin-needed");
  assert.equal(pinTransport.posts.length, 1);

  const { client: cancelClient, transport: cancelTransport } = clientWith(saveRoutes({
    [ABSENCE_SAVE]: () => jsonResponse({ abbestellungNeeded: true }),
  }));
  const cancel = await cancelClient.sendAbsenceReport(VALID);
  assert.equal(cancel.outcome, "bestellung-cancellation-needed");
  assert.equal(cancelTransport.posts.length, 1);
});

test("an explicit rejection stays distinct from acceptance and from unknown responses", async () => {
  const { client: rejectClient, transport: rejectTransport } = clientWith(saveRoutes({
    [ABSENCE_SAVE]: () => jsonResponse({ success: false }, 400),
  }));
  const rejected = await rejectClient.sendAbsenceReport(VALID);
  assert.equal(rejected.outcome, "rejected");
  assert.equal(rejectTransport.posts.length, 1);

  const unknownBodies = [
    jsonResponse({}),
    jsonResponse({ success: "yes" }),
    jsonResponse("<html>gateway</html>", 200, { "content-type": "text/html" }),
    jsonResponse({ success: true }, 409),
  ];
  for (const response of unknownBodies) {
    const { client, transport } = clientWith(saveRoutes({ [ABSENCE_SAVE]: () => response }));
    await assert.rejects(client.sendAbsenceReport(VALID), UnexpectedResponseError);
    assert.equal(transport.posts.length, 1);
  }
});

// ---------------------------------------------------------------------------
// Write path: wrong principal means no write
// ---------------------------------------------------------------------------

test("a session for another account fails before anything is sent", async () => {
  const { client, transport } = clientWith(routes({
    "/benutzer/get_own": () => jsonResponse({ success: true, data: { id: 8 } }),
    [ABSENCE_SAVE]: () => jsonResponse({ success: true }),
  }));
  await assert.rejects(client.sendAbsenceReport(VALID), (error) => {
    assert.equal(error.code, "invalid-input");
    return true;
  });
  assert.equal(transport.posts.length, 0);
  assert.equal(transport.gets.length, 1);
});

// ---------------------------------------------------------------------------
// Write path: one POST attempt only, never a replay
// ---------------------------------------------------------------------------

test("401 after the send began is reported once without refresh or replay", async () => {
  const { client, transport } = clientWith(saveRoutes({
    [ABSENCE_SAVE]: () => jsonResponse({ success: false }, 401),
  }));
  await assert.rejects(client.sendAbsenceReport(VALID), UnexpectedResponseError);
  assert.equal(transport.posts.length, 1);
  assert.equal(transport.requests.filter((request) => new URL(request.url).pathname === "/app/refresh_token").length, 0);
});

test("an identity response that explicitly denies fails closed even when the id matches", async () => {
  const { client, transport } = clientWith(routes({
    "/benutzer/get_own": () => jsonResponse({ success: false, data: { id: 7 } }),
    [ABSENCE_SAVE]: () => jsonResponse({ success: true }),
  }));
  await assert.rejects(client.sendAbsenceReport(VALID), UpstreamRejectedError);
  assert.equal(transport.posts.length, 0);
});

test("401/403 after dispatch stays uncertain even with a PIN or cancellation flag", async () => {
  const cases = [
    [401, { success: false, pinNeeded: true }],
    [403, { success: false, abbestellungNeeded: true }],
  ];
  for (const [status, body] of cases) {
    const { client, transport } = clientWith(saveRoutes({
      [ABSENCE_SAVE]: () => jsonResponse(body, status),
    }));
    await assert.rejects(client.sendAbsenceReport(VALID), UnexpectedResponseError);
    assert.equal(transport.posts.length, 1);
    assert.equal(transport.requests.length, 2); // one identity GET and exactly one POST, no refresh or replay
  }
});

test("429, 5xx, network failure and timeout each attempt the POST exactly once", async () => {
  const failing = [
    [() => jsonResponse({ success: false }, 429, { "retry-after": "120" }), RateLimitedError],
    [() => jsonResponse({ success: false }, 503), UpstreamUnavailableError],
    [() => { throw new Error("socket hang up ECONNRESET"); }, TransportError],
    [() => { throw new TransportTimeoutError(); }, TransportTimeoutError],
  ];
  for (const [response, expected] of failing) {
    const { client, transport } = clientWith(saveRoutes({ [ABSENCE_SAVE]: response }));
    await assert.rejects(client.sendAbsenceReport(VALID), expected);
    assert.equal(transport.posts.length, 1);
  }
});

test("the sender refreshes an expiring token first and sends only with the fresh bearer", async () => {
  const store = new MemorySessionStore(
    makeSession({ tokens: { accessTokenExpiresAt: NOW + 1_000 } }),
  );
  const freshToken = jwt(FAR_FUTURE);
  const seen = [];
  const { client, transport } = clientWith(routes({
    "/app/refresh_token": () => jsonResponse({ token: freshToken, refresh_token: "refresh-token-new", token_ttl: 3600 }),
    "/benutzer/get_own": (request) => {
      seen.push(bearerOf(request));
      return jsonResponse({ success: true, data: { id: 7 } });
    },
    [ABSENCE_SAVE]: (request) => {
      seen.push(bearerOf(request));
      return jsonResponse({ success: true });
    },
  }), { store });
  const result = await client.sendAbsenceReport(VALID);
  assert.equal(result.outcome, "accepted");
  // The pre-refresh token must never be sent, and the form is posted exactly once.
  assert.ok(!seen.includes(`Bearer ${makeSession().tokens.accessToken}`));
  assert.deepEqual(seen, [`Bearer ${freshToken}`, `Bearer ${freshToken}`]);
  assert.equal(transport.posts.filter((request) => new URL(request.url).pathname !== "/app/refresh_token").length, 1);
});

test("identity-check failures stop before the form is dispatched", async () => {
  const cases = [
    [() => jsonResponse({ success: false }, 401), ReauthRequiredError],
    [() => jsonResponse({ success: false }, 429), RateLimitedError],
    [() => jsonResponse({ success: false }, 500), UpstreamUnavailableError],
  ];
  for (const [response, expected] of cases) {
    const { client, transport } = clientWith(routes({
      "/benutzer/get_own": response,
      [ABSENCE_SAVE]: () => jsonResponse({ success: true }),
    }));
    await assert.rejects(client.sendAbsenceReport(VALID), expected);
    assert.equal(transport.posts.length, 0);
  }
});
