import assert from "node:assert/strict";
import { test } from "node:test";
import { CalendarService } from "../dist/calendar-service.js";
import {
  KitaPlusClient,
  MemorySessionStore,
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

// ---------------------------------------------------------------------------
// Synthetic upstream helpers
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

/**
 * Fake `/termin/getTermine` upstream. `pages` maps `YYYY-MM` to
 * `{ entries, total, status?, respond?(query) }`. Months without an entry
 * answer an empty, complete page.
 */
function pagesUpstream(pages) {
  return (request) => {
    const query = queryOf(request);
    const key = `${query.year}-${String(Number(query.month)).padStart(2, "0")}`;
    const spec = pages[key] ?? { entries: [], total: 0 };
    if (spec.respond) return spec.respond(query, request);
    if (spec.status) return jsonResponse({ success: false, message: "synthetic failure" }, spec.status);
    return jsonResponse({ data: spec.entries, total: spec.total ?? null });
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
  const service = new CalendarService(client, { now: () => NOW, ...options });
  return { service, transport, client };
}

function monthKeys(transport) {
  return transport.gets.map((request) => {
    const query = queryOf(request);
    return `${query.year}-${String(Number(query.month)).padStart(2, "0")}`;
  });
}

// ---------------------------------------------------------------------------
// Window validation
// ---------------------------------------------------------------------------

test("invalid dates, order, oversized windows and filters fail as invalid_input before any request", async () => {
  const { service, transport } = serviceWith(pagesUpstream({}));

  const cases = [
    { from: "2026-13-01", to: "2026-12-31", hint: /YYYY-MM-DD/ },
    { from: "2026-02-30", to: "2026-03-01", hint: /not a real calendar date/ },
    { from: "2026-06-12", to: "2026-06-10", hint: /must not be after/ },
    { from: "2026-01-01", to: "2026-04-04", hint: /must not exceed 93/ },
    { from: "2026-06-10", to: "2026-06-12", type: "foo", hint: /"type"/ },
  ];
  for (const request of cases) {
    await assert.rejects(
      () => service.listEvents(request),
      (error) => {
        assert.ok(error instanceof InvalidInputError, `expected InvalidInputError for ${JSON.stringify(request)}`);
        assert.equal(error.code, "invalid-input");
        assert.match(error.message, request.hint);
        return true;
      },
    );
  }
  assert.equal(transport.requests.length, 0, "invalid input must not send any request");

  // Exactly 93 inclusive days is still valid.
  const ok = await service.listEvents({ from: "2026-01-01", to: "2026-04-03" });
  assert.equal(ok.items.length, 0);
  assert.equal(ok.coverage.status, "complete");
  assert.equal(ok.coverage.overlapCoverage, "unverified");
});

// ---------------------------------------------------------------------------
// Window semantics: months, overlap, sorting
// ---------------------------------------------------------------------------

test("a window across the year change fetches its window and boundary months in order", async () => {
  const { service, transport } = serviceWith(
    pagesUpstream({
      "2026-12": {
        entries: [entry(1, 10, "2026-12-30T10:00:00")],
        total: 1,
      },
      "2027-01": {
        entries: [entry(2, 10, "2027-01-02T14:00:00")],
        total: 1,
      },
    }),
  );

  const result = await service.listEvents({ from: "2026-12-28", to: "2027-01-04" });

  assert.deepEqual(monthKeys(transport), ["2026-11", "2026-12", "2027-01", "2027-02"]);
  assert.deepEqual(
    result.coverage.months.map((month) => [month.year, month.month, month.role, month.status]),
    [
      [2026, 11, "boundary", "complete"],
      [2026, 12, "window", "complete"],
      [2027, 1, "window", "complete"],
      [2027, 2, "boundary", "complete"],
    ],
  );
  assert.equal(result.items.length, 2);
  assert.equal(result.items[0].reference, "calendar:10:1");
  assert.equal(result.items[0].start, "2026-12-30T10:00:00+01:00");
  assert.equal(result.items[1].reference, "calendar:10:2");
  assert.equal(result.items[1].start, "2027-01-02T14:00:00+01:00");
  assert.equal(result.nextCursor, null);
  assert.equal(result.asOf, new Date(NOW).toISOString());
  assert.deepEqual(result.warnings, []);
});

test("multi-day entries overlap the window at their edges and outside entries stay out", async () => {
  const { service } = serviceWith(
    pagesUpstream({
      "2026-06": {
        entries: [
          // Timed multi-day event crossing the window start.
          entry(1, 10, "2026-06-08T08:00:00", { enddatum: "2026-06-11T18:00:00" }),
          // Date-only calendar data inside the window.
          { ...entry(2, 10, "2026-06-11"), startdatum: "2026-06-11", enddatum: "2026-06-11" },
          // Midnight-to-midnight run: whole days June 9-12, end exclusive.
          entry(3, 10, "2026-06-09T00:00:00", { enddatum: "2026-06-13T00:00:00" }),
          // Entirely before the window.
          entry(4, 10, "2026-06-01T09:00:00", { enddatum: "2026-06-05T17:00:00" }),
          // Entirely after the window.
          entry(5, 10, "2026-06-15T09:00:00", { enddatum: "2026-06-16T17:00:00" }),
          // Unreadable start date: excluded with a warning.
          entry(6, 10, "not-a-date"),
        ],
        total: 6,
      },
    }),
  );

  const result = await service.listEvents({ from: "2026-06-10", to: "2026-06-12" });

  assert.deepEqual(result.items.map((item) => item.entryId), [1, 3, 2]);
  assert.equal(result.coverage.status, "partial");
  const timed = result.items.find((item) => item.entryId === 1);
  assert.equal(timed.allDay, false);
  assert.equal(timed.start, "2026-06-08T08:00:00+02:00");
  assert.equal(timed.end, "2026-06-11T18:00:00+02:00");
  const midnight = result.items.find((item) => item.entryId === 3);
  assert.equal(midnight.allDay, true);
  assert.equal(midnight.startDate, "2026-06-09");
  assert.equal(midnight.endDate, "2026-06-12");
  assert.ok(midnight.assumptions.includes("all-day-boundary-assumed"));
  const dateOnly = result.items.find((item) => item.entryId === 2);
  assert.equal(dateOnly.allDay, true);
  assert.ok(dateOnly.assumptions.includes("date-only-treated-as-all-day"));
  assert.equal(
    result.warnings.filter((warning) => warning.code === "entry-dates-unparseable").length,
    1,
  );
});

test("a timed event ending at midnight does not overlap the next day, unlike a point event", async () => {
  const { service } = serviceWith(pagesUpstream({
    "2026-06": {
      entries: [
        entry(1, 10, "2026-06-09T18:00:00", { enddatum: "2026-06-10T00:00:00" }),
        entry(2, 10, "2026-06-10T00:00:00", { enddatum: "2026-06-10T00:00:00" }),
      ],
      total: 2,
    },
  }));
  const result = await service.listEvents({ from: "2026-06-10", to: "2026-06-10" });
  assert.deepEqual(result.items.map((item) => item.entryId), [2]);
  const previous = await service.listEvents({ from: "2026-06-09", to: "2026-06-09" });
  assert.equal(previous.items[0].endDate, "2026-06-09");
});

test("entries sort deterministically by start, end, facility and entry id", async () => {
  const { service } = serviceWith(
    pagesUpstream({
      "2026-06": {
        entries: [
          entry(1, 10, "2026-06-05T10:00:00"),
          { ...entry(2, 10, "2026-06-02"), startdatum: "2026-06-02", enddatum: "2026-06-02" },
          entry(3, 10, "2026-06-05T08:00:00"),
          entry(4, 20, "2026-06-05T08:00:00"),
          entry(5, 10, "2026-06-02T01:00:00"),
        ],
        total: 5,
      },
    }),
  );

  const result = await service.listEvents({ from: "2026-06-01", to: "2026-06-30" });
  assert.deepEqual(result.items.map((item) => item.entryId), [2, 5, 3, 4, 1]);
});

// ---------------------------------------------------------------------------
// DST handling
// ---------------------------------------------------------------------------

test("spring-forward gaps shift forward and fall-back hours use the first occurrence", async () => {
  const { service } = serviceWith(
    pagesUpstream({
      "2026-03": {
        entries: [
          // 02:30 does not exist on 2026-03-29 in Europe/Berlin.
          entry(1, 10, "2026-03-29T02:30:00", { enddatum: "2026-03-29T04:00:00" }),
          // Ordinary summer time.
          entry(2, 10, "2026-03-30T12:00:00"),
        ],
        total: 2,
      },
      "2026-10": {
        entries: [
          // 02:30 happens twice on 2026-10-25 in Europe/Berlin.
          entry(3, 10, "2026-10-25T02:30:00"),
          // Ordinary winter time.
          entry(4, 10, "2026-10-26T12:00:00"),
        ],
        total: 2,
      },
    }),
  );

  const spring = await service.listEvents({ from: "2026-03-29", to: "2026-03-31" });
  const gap = spring.items.find((item) => item.entryId === 1);
  assert.equal(gap.start, "2026-03-29T03:30:00+02:00");
  assert.equal(gap.end, "2026-03-29T04:00:00+02:00");
  assert.ok(gap.assumptions.includes("dst-gap-shifted-forward"));
  assert.equal(spring.items.find((item) => item.entryId === 2).start, "2026-03-30T12:00:00+02:00");
  assert.ok(
    spring.coverage.assumptions.some((assumption) => assumption.code === "dst-wall-clock"),
  );

  const autumn = await service.listEvents({ from: "2026-10-25", to: "2026-10-26" });
  const ambiguous = autumn.items.find((item) => item.entryId === 3);
  assert.equal(ambiguous.start, "2026-10-25T02:30:00+02:00");
  assert.ok(ambiguous.assumptions.includes("dst-ambiguous-first-occurrence"));
  assert.equal(autumn.items.find((item) => item.entryId === 4).start, "2026-10-26T12:00:00+01:00");
});

// ---------------------------------------------------------------------------
// Closure days and holidays stay separate features
// ---------------------------------------------------------------------------

test("an entry marked closure and holiday keeps both flags and matches both filters", async () => {
  const { service } = serviceWith(
    pagesUpstream({
      "2026-06": {
        entries: [
          entry(1, 10, "2026-06-11", { istSchliesstag: true, istFeiertag: true }),
          entry(2, 10, "2026-06-12", { istFeiertag: true }),
          entry(3, 10, "2026-06-12T09:00:00"),
        ],
        total: 3,
      },
    }),
  );

  const all = await service.listEvents({ from: "2026-06-10", to: "2026-06-12" });
  const both = all.items.find((item) => item.entryId === 1);
  assert.equal(both.category, "closure");
  assert.equal(both.isClosureDay, true);
  assert.equal(both.isHoliday, true);
  assert.equal(all.items.find((item) => item.entryId === 2).category, "holiday");
  assert.equal(all.items.find((item) => item.entryId === 3).category, "event");

  const closures = await service.listEvents({ from: "2026-06-10", to: "2026-06-12", type: "closure" });
  assert.deepEqual(closures.items.map((item) => item.entryId), [1]);

  const holidays = await service.listEvents({ from: "2026-06-10", to: "2026-06-12", type: "holiday" });
  assert.deepEqual(holidays.items.map((item) => item.entryId), [1, 2]);

  const events = await service.listEvents({ from: "2026-06-10", to: "2026-06-12", type: "event" });
  assert.deepEqual(events.items.map((item) => item.entryId), [3]);
});

// ---------------------------------------------------------------------------
// Deduplication by facility + source id
// ---------------------------------------------------------------------------

test("duplicate ids dedupe within a facility but survive in different facilities and months", async () => {
  const { service } = serviceWith(
    pagesUpstream({
      "2026-06": {
        // Page 1: ids 1 and 2 at facility 10. Page 2 repeats id 1 (upstream duplicate)
        // and adds id 1 at facility 20. `total` counts upstream rows, not unique ids.
        respond: (query) => {
          if (query.start === "0") {
            return jsonResponse({
              data: [entry(1, 10, "2026-06-10T08:00:00"), entry(2, 10, "2026-06-11T08:00:00")],
              total: 4,
            });
          }
          return jsonResponse({
            data: [entry(1, 10, "2026-06-10T08:00:00"), entry(1, 20, "2026-06-10T08:00:00")],
            total: 4,
          });
        },
      },
    }),
  );

  const result = await service.listEvents({ from: "2026-06-10", to: "2026-06-12" });
  assert.deepEqual(result.items.map((item) => item.reference), [
    "calendar:10:1",
    "calendar:20:1",
    "calendar:10:2",
  ]);
  assert.equal(result.coverage.status, "complete");

  // The same source id listed on two month pages collapses to one item.
  const crossMonth = serviceWith(
    pagesUpstream({
      "2026-12": {
        entries: [entry(5, 10, "2026-12-31T18:00:00", { enddatum: "2027-01-01T01:00:00" })],
        total: 1,
      },
      "2027-01": {
        entries: [entry(5, 10, "2026-12-31T18:00:00", { enddatum: "2027-01-01T01:00:00" })],
        total: 1,
      },
    }),
  );
  const merged = await crossMonth.service.listEvents({ from: "2026-12-31", to: "2027-01-02" });
  assert.equal(merged.items.length, 1);
  assert.equal(merged.items[0].reference, "calendar:10:5");
  assert.deepEqual(merged.items[0].source, { endpoint: "/termin/getTermine", year: 2026, month: 12 });
});

// ---------------------------------------------------------------------------
// Empty, fully-checked window
// ---------------------------------------------------------------------------

test("an empty window is reported complete and distinct from a failed fetch", async () => {
  const { service } = serviceWith(pagesUpstream({}));
  const result = await service.listEvents({ from: "2026-06-10", to: "2026-06-12" });

  assert.deepEqual(result.items, []);
  assert.equal(result.coverage.status, "complete");
  assert.equal(result.coverage.months.length, 3);
  assert.ok(result.coverage.months.every((month) => month.status === "complete"));
  assert.deepEqual(result.warnings, []);
  assert.equal(result.nextCursor, null);
});

// ---------------------------------------------------------------------------
// Failed and unproven month fetches
// ---------------------------------------------------------------------------

test("a failed month keeps confirmed hits and reports partial coverage with a next step", async () => {
  const { service } = serviceWith(
    pagesUpstream({
      "2026-05": {
        // Late-May event that still overlaps the window start.
        entries: [entry(1, 10, "2026-05-31T22:00:00", { enddatum: "2026-06-01T01:00:00" })],
        total: 1,
      },
      "2026-06": { status: 400 },
    }),
  );

  const result = await service.listEvents({ from: "2026-06-01", to: "2026-06-02" });

  assert.equal(result.coverage.status, "partial");
  const june = result.coverage.months.find((month) => month.year === 2026 && month.month === 6);
  assert.equal(june.status, "failed");
  assert.equal(june.reason, "fetch-failed:upstream-rejected");
  assert.deepEqual(result.items.map((item) => item.entryId), [1]);
  const warning = result.warnings.find((entry2) => entry2.code === "month-fetch-failed");
  assert.ok(warning);
  assert.equal(warning.year, 2026);
  assert.equal(warning.month, 6);
  assert.ok(warning.action && warning.action.length > 0);
});

test("a window whose every month fails stays an error instead of an empty success", async () => {
  const { service } = serviceWith(
    pagesUpstream({
      "2026-05": { status: 503 },
      "2026-06": { status: 403 },
      "2026-07": { status: 503 },
    }),
  );

  await assert.rejects(
    () => service.listEvents({ from: "2026-06-10", to: "2026-06-12" }),
    (error) => error instanceof UpstreamUnavailableError && error.code === "upstream-unavailable",
  );
});

test("a month that stops at the page limit is partial and names the page-limit next step", async () => {
  const { service } = serviceWith(
    pagesUpstream({
      "2026-06": {
        // No `total`: each page keeps answering with fresh entries.
        respond: (query) => {
          const start = Number(query.start ?? 0);
          return jsonResponse({
            data: [entry(start + 1, 10, "2026-06-10T08:00:00"), entry(start + 2, 10, "2026-06-11T08:00:00")],
          });
        },
      },
    }),
    { maxPagesPerMonth: 2, pageLimit: 2 },
  );

  const result = await service.listEvents({ from: "2026-06-10", to: "2026-06-12" });
  assert.equal(result.coverage.status, "partial");
  const june = result.coverage.months.find((month) => month.month === 6);
  assert.equal(june.status, "partial");
  assert.equal(june.reason, "page-limit");
  assert.equal(june.pages, 2);
  assert.equal(result.items.length, 4);
  const warning = result.warnings.find((entry2) => entry2.code === "month-page-limit");
  assert.ok(warning);
  assert.ok(warning.action && warning.action.length > 0);
});

test("a later page failure retains confirmed entries and counts the successful page", async () => {
  const { service } = serviceWith(pagesUpstream({
    "2026-06": {
      respond: ({ start }) => start === "0"
        ? jsonResponse({ data: [entry(1, 10, "2026-06-11")], total: 2 })
        : jsonResponse({}, 503),
    },
  }), { pageLimit: 1 });
  const result = await service.listEvents({ from: "2026-06-10", to: "2026-06-12" });
  assert.deepEqual(result.items.map((item) => item.entryId), [1]);
  const june = result.coverage.months.find((month) => month.month === 6);
  assert.deepEqual([june.status, june.reason, june.pages], ["partial", "fetch-failed:upstream-unavailable", 1]);
});

test("an empty page before the announced total leaves coverage partial", async () => {
  const { service } = serviceWith(pagesUpstream({
    "2026-06": {
      respond: ({ start }) => jsonResponse({
        data: start === "0" ? [entry(1, 10, "2026-06-11")] : [],
        total: 2,
      }),
    },
  }), { pageLimit: 1 });
  const result = await service.listEvents({ from: "2026-06-10", to: "2026-06-12" });
  assert.equal(result.items.length, 1);
  assert.equal(result.coverage.status, "partial");
  assert.equal(result.coverage.months.find((month) => month.month === 6).reason, "inconsistent-total");
});

test("a repeated page ends an unproven month without claiming full coverage", async () => {
  const { service } = serviceWith(
    pagesUpstream({
      "2026-06": {
        // Ignores `start`: counting repeated rows would appear to reach the given total.
        respond: () =>
          jsonResponse({
            data: [entry(1, 10, "2026-06-10T08:00:00"), entry(2, 10, "2026-06-11T08:00:00")],
            total: 4,
          }),
      },
    }),
  );

  const result = await service.listEvents({ from: "2026-06-10", to: "2026-06-12" });
  assert.equal(result.coverage.status, "partial");
  const june = result.coverage.months.find((month) => month.month === 6);
  assert.equal(june.status, "partial");
  assert.equal(june.reason, "repeated-page");
  assert.deepEqual(result.items.map((item) => item.entryId), [1, 2]);
  const warning = result.warnings.find((entry2) => entry2.code === "month-repeated-page");
  assert.ok(warning);
  assert.ok(warning.action && warning.action.length > 0);
});

// ---------------------------------------------------------------------------
// Real client against the local fake upstream over HTTP
// ---------------------------------------------------------------------------

test("the real client fetches documented queries from a local upstream and maps the result", async () => {
  const server = await startServer((record, response) => {
    if (record.path !== "/termin/getTermine") {
      return sendJson(response, { success: false, message: `unexpected path ${record.path}` }, 404);
    }
    const month = Number(record.query.month);
    const year = Number(record.query.year);
    if (year === 2026 && month === 6) {
      return sendJson(response, {
        data: [
          {
            id: 42,
            einrichtungId: 7,
            name: "Elternabend",
            startdatum: "2026-06-11T18:30:00",
            enddatum: "2026-06-11T20:00:00",
            istSchliesstag: null,
            istFeiertag: null,
            beschreibung: "Synthetischer Elternabend.",
          },
        ],
        total: 1,
      });
    }
    return sendJson(response, { data: [], total: 0 });
  });

  try {
    const client = new KitaPlusClient({
      baseUrl: server.baseUrl,
      sessionStore: new MemorySessionStore(makeSession()),
      now: () => NOW,
    });
    const service = new CalendarService(client, { now: () => NOW });
    const result = await service.listEvents({ from: "2026-06-10", to: "2026-06-12" });

    const calendarRequests = server.requests.filter((record) => record.path === "/termin/getTermine");
    assert.ok(calendarRequests.length >= 1);
    const juneRequest = calendarRequests.find((record) => record.query.year === "2026" && record.query.month === "6");
    assert.ok(juneRequest);
    assert.equal(juneRequest.method, "GET");
    assert.equal(juneRequest.query.openEnd, "1");
    assert.equal(juneRequest.query.start, "0");
    assert.equal(juneRequest.query.limit, "100");
    assert.equal(juneRequest.query.page, "1");
    assert.ok(juneRequest.headers.authorization?.startsWith("Bearer "), "request carries the session token");

    assert.equal(result.items.length, 1);
    assert.deepEqual(result.items[0], {
      reference: "calendar:7:42",
      facilityId: 7,
      entryId: 42,
      title: "Elternabend",
      category: "event",
      isClosureDay: null,
      isHoliday: null,
      allDay: false,
      startDate: "2026-06-11",
      endDate: "2026-06-11",
      start: "2026-06-11T18:30:00+02:00",
      end: "2026-06-11T20:00:00+02:00",
      sourceStart: "2026-06-11T18:30:00",
      sourceEnd: "2026-06-11T20:00:00",
      source: { endpoint: "/termin/getTermine", year: 2026, month: 6 },
      assumptions: [],
    });
    assert.equal(result.coverage.status, "complete");
  } finally {
    await server.close();
  }
});
