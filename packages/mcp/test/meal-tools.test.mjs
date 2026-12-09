import assert from "node:assert/strict";
import { test } from "node:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createProductionServer } from "../dist/production-server.js";
import { MealService } from "../dist/meal-service.js";
import { KitaPlusClient, MemorySessionStore } from "kitaplus-client";
import { FakeTransport, makeSession, jsonResponse, NOW } from "../../client/test-support/upstream.mjs";

// Synthetic meal upstream over the six-tool production catalog. The profiles,
// booking days and accounts are constructed here; no real account is used.

const KEY = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0";
const ACCOUNT = 73_451;
const OTHER_REF = "0".repeat(64); // well-formed hex, but never issued

function child(id, vorname, idExtern, extra = {}) {
  return {
    id,
    vorname,
    idExtern,
    istVppAktiv: true,
    einrichtungId: 10,
    elternkonto: {
      id: 100,
      verpflegungskontoId: 9087,
      einrichtung: { id: 10, currentStammdaten: { name: "Kita Nord" } },
    },
    ...extra,
  };
}

function profile(...kinder) {
  return { kinder };
}

const ANNA = child(5001, "Anna", 6001);
const BEN = child(5002, "Ben", 6002, {
  elternkonto: {
    id: 200,
    verpflegungskontoId: 9088,
    einrichtung: { id: 10, currentStammdaten: { name: "Kita Nord" } },
  },
});

function bookingRow(childId, externalId, days, extra = {}) {
  return { kindId: childId, kindKitaPlusId: externalId, tage: days, ...extra };
}

function mealHarness(spec = {}) {
  const state = {
    accountId: spec.accountId ?? ACCOUNT,
    kinder: spec.kinder ?? profile(ANNA, BEN),
    mealData: spec.mealData ?? [],
    mealAccounts: spec.mealAccounts ?? [],
  };
  const transport = new FakeTransport((request) => {
    const url = new URL(request.url);
    if (url.pathname === "/benutzer/get_own") {
      return jsonResponse({ success: true, data: { id: state.accountId, vorname: "Synthetic" } });
    }
    if (url.pathname === "/benutzer/get_einrichtungen_kinder") {
      // Lets a test change the profile or the account identity between the
      // identity reads and the final check.
      spec.onProfileRead?.(state);
      return jsonResponse(state.kinder);
    }
    if (url.pathname === "/vpp/bestelldaten") {
      // Lets a test change the profile between the first proof and the final check.
      spec.onMealRead?.(state);
      return jsonResponse({ success: true, data: state.mealData });
    }
    if (url.pathname === "/vpp/verpflegungskonten") {
      return jsonResponse({ success: true, data: state.mealAccounts });
    }
    return jsonResponse({ success: false, message: `unexpected path ${url.pathname}` }, 404);
  });
  const client = new KitaPlusClient({
    sessionStore: new MemorySessionStore(makeSession()),
    transport,
    now: () => NOW,
    retries: { maxRetries: 0 },
  });
  const services = {
    calendar: null,
    messages: null,
    meals: new MealService(client, { now: () => spec.nowMs ?? NOW, installationKey: KEY }),
  };
  return { state, transport, services };
}

/** The meal tools only; the other services stay unused in this file. */
function mealServer(services) {
  return createProductionServer("0.1.0-meal-test", {
    calendar: services.calendar,
    messages: services.messages,
    meals: services.meals,
  });
}

async function connectedClient(t, services) {
  const server = mealServer(services);
  const client = new Client({ name: "meal-tools-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

function assertFailure(result) {
  assert.equal(result.isError, true);
  const failure = JSON.parse(result.content[0].text);
  assert.deepEqual(Object.keys(failure).sort(), ["action", "code", "message"]);
  assert.ok(failure.message.length > 0);
  return failure;
}

/** Recursively collect all keys so raw upstream fields can be excluded. */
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

// ---------------------------------------------------------------------------
// kita_list_meal_bookings
// ---------------------------------------------------------------------------

test("kita_list_meal_bookings lists the choices for two children without raw ids", async (t) => {
  const { services, transport } = mealHarness();
  const client = await connectedClient(t, services);

  const result = await client.callTool({
    name: "kita_list_meal_bookings",
    arguments: { from: "2026-06-11", to: "2026-06-18" },
  });
  assert.equal(result.isError, undefined);
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  const { child, children, days, coverage, warnings } = result.structuredContent;

  assert.equal(child, null);
  assert.equal(days, null);
  assert.deepEqual(
    children.map((entry) => entry.label),
    ["Anna", "Ben"],
  );
  assert.equal(children[0].facilityName, "Kita Nord");
  for (const entry of children) {
    assert.match(entry.child_ref, /^[0-9a-f]{64}$/);
  }
  assert.notEqual(children[0].child_ref, children[1].child_ref, "references are per child");
  assert.deepEqual(coverage.daysRequested, 8);
  assert.deepEqual(coverage.daysReported, 0);
  assert.equal(coverage.status, "partial");
  assert.deepEqual(warnings.map((warning) => warning.code), ["child-selection-required"]);

  // No booking read happened before the selection, and no raw ids appear anywhere.
  assert.equal(
    transport.requests.some((request) => new URL(request.url).pathname === "/vpp/bestelldaten"),
    false,
  );
  const keys = collectKeys(result.structuredContent);
  for (const forbidden of ["raw", "idExtern", "elternkonto", "kindKitaPlusId", "childId", "accountId"]) {
    assert.ok(!keys.has(forbidden), `response must not expose "${forbidden}"`);
  }
});

test("kita_list_meal_bookings reports one honest status per window day", async (t) => {
  const days = [
    {
      datum: "2026-06-11T00:00:00",
      mahlzeitArten: [
        {
          id: 9094,
          name: "Mittagessen",
          varianten: [
            // The confirmed amount is the booking's own betrag, not the variant price.
            { id: 9093, name: "Nudeln", preis: "3.85", bestellung: { id: 9099, istAbbestellt: false, betrag: "2.40" } },
          ],
        },
      ],
    },
    {
      // Cancelled booking plus an explicitly unbooked variant.
      datum: "2026-06-12",
      mahlzeitArten: [
        {
          name: "Mittagessen",
          varianten: [
            { name: "Nudeln", bestellung: { istAbbestellt: true } },
            { name: "Brot", bestellung: null },
          ],
        },
      ],
    },
    {
      // Only explicit null bookings: a real no_booking day.
      datum: "2026-06-13",
      mahlzeitArten: [{ name: "Mittagessen", varianten: [{ name: "Suppe", bestellung: null }] }],
    },
    {
      // Explicit empty offer list: no offers for the day.
      datum: "2026-06-14",
      mahlzeitArten: [],
    },
    // 2026-06-15 is missing entirely: never read as no_booking.
    {
      // Absent offer field: unknown coverage.
      datum: "2026-06-16",
    },
    {
      // Mixed evidence: a visible active booking survives, the day stays incomplete.
      datum: "2026-06-17",
      mahlzeitArten: [
        {
          name: "Mittagessen",
          varianten: [
            // A booking without betrag carries no amount, never the variant price.
            { name: "Nudeln", preis: "3.85", bestellung: { istAbbestellt: false } },
            { name: "Kuchen" },
          ],
        },
      ],
    },
    {
      // Duplicate date with two variants that are both explicitly unbooked:
      // no negative status may be asserted.
      datum: "2026-06-18",
      mahlzeitArten: [{ name: "Mittagessen", varianten: [{ name: "Nudeln", bestellung: null }] }],
    },
    {
      // Duplicate date with only canceled entries: still never "cancelled".
      datum: "2026-06-19",
      mahlzeitArten: [{ name: "Mittagessen", varianten: [{ name: "Nudeln", bestellung: { istAbbestellt: true } }] }],
    },
  ];
  // 06-17, 06-18 and 06-19 are each reported twice; 06-15 and 06-20 are missing.
  const repeated = [days[5], days[6], days[7]];
  const { services } = mealHarness({
    kinder: profile(ANNA),
    mealData: [bookingRow(5001, 6001, [...days, ...repeated])],
  });
  const client = await connectedClient(t, services);

  const result = await client.callTool({
    name: "kita_list_meal_bookings",
    arguments: { from: "2026-06-11", to: "2026-06-20" },
  });
  assert.equal(result.isError, undefined);
  const { child, days: reports, coverage, warnings } = result.structuredContent;

  assert.deepEqual(child, { label: "Anna", facilityName: "Kita Nord" });
  // Exactly one report per window day, dates sorted and unique.
  assert.deepEqual(
    reports.map((day) => day.date),
    [
      "2026-06-11", "2026-06-12", "2026-06-13", "2026-06-14", "2026-06-15",
      "2026-06-16", "2026-06-17", "2026-06-18", "2026-06-19", "2026-06-20",
    ],
  );
  const byDate = Object.fromEntries(reports.map((day) => [day.date, day]));

  assert.deepEqual(byDate["2026-06-11"], {
    date: "2026-06-11",
    status: "active",
    bookings: [{ mealType: "Mittagessen", variant: "Nudeln", price: "2.40" }],
    incomplete: false,
  });
  assert.equal(byDate["2026-06-12"].status, "cancelled");
  assert.deepEqual(byDate["2026-06-12"].bookings, []);
  assert.equal(byDate["2026-06-12"].incomplete, false);
  assert.equal(byDate["2026-06-13"].status, "no_booking");
  assert.equal(byDate["2026-06-14"].status, "no_offer");
  assert.deepEqual(byDate["2026-06-15"], {
    date: "2026-06-15",
    status: "unverified",
    bookings: [],
    incomplete: true,
  });
  assert.equal(byDate["2026-06-16"].status, "unverified");
  assert.equal(byDate["2026-06-16"].incomplete, true);
  // The visible active booking survives the unknown sibling variant; the amount
  // stays null because the booking itself carries none.
  assert.equal(byDate["2026-06-17"].status, "active");
  assert.deepEqual(byDate["2026-06-17"].bookings, [
    { mealType: "Mittagessen", variant: "Nudeln", price: null },
  ]);
  assert.equal(byDate["2026-06-17"].incomplete, true);
  // Duplicated or canceled-only days keep positive evidence out but never
  // assert a negative status.
  assert.deepEqual(byDate["2026-06-18"], {
    date: "2026-06-18",
    status: "unverified",
    bookings: [],
    incomplete: true,
  });
  assert.deepEqual(byDate["2026-06-19"], {
    date: "2026-06-19",
    status: "unverified",
    bookings: [],
    incomplete: true,
  });
  assert.equal(byDate["2026-06-20"].status, "unverified");
  assert.equal(byDate["2026-06-20"].incomplete, true);

  assert.equal(coverage.daysRequested, 10);
  assert.equal(coverage.daysReported, 8);
  assert.equal(coverage.status, "partial");
  const codes = warnings.map((warning) => warning.code);
  assert.ok(codes.includes("missing-meal-days"));
  assert.ok(codes.includes("duplicate-meal-days"));
  assert.ok(codes.includes("unknown-meal-evidence"));
  // No booking evidence leaked as raw records.
  const leaked = [...collectKeys(reports)].filter((key) => ["raw", "bestellung", "id", "kindId"].includes(key));
  assert.deepEqual(leaked, []);
});

test("kita_list_meal_bookings reports complete coverage for a fully evidenced day", async (t) => {
  const { services } = mealHarness({
    kinder: profile(ANNA),
    mealData: [
      bookingRow(5001, 6001, [
        {
          datum: "2026-06-11",
          mahlzeitArten: [
            {
              name: "Mittagessen",
              varianten: [{ name: "Nudeln", preis: "3.85", bestellung: null }],
            },
          ],
        },
      ]),
    ],
  });
  const client = await connectedClient(t, services);

  const result = await client.callTool({
    name: "kita_list_meal_bookings",
    arguments: { from: "2026-06-11", to: "2026-06-11" },
  });
  assert.equal(result.isError, undefined);
  const { days, coverage, warnings } = result.structuredContent;
  assert.equal(days.length, 1);
  assert.equal(days[0].status, "no_booking");
  assert.equal(days[0].incomplete, false);
  assert.deepEqual(warnings, []);
  assert.equal(coverage.status, "complete");
  assert.equal(coverage.daysReported, 1);
});

test("kita_list_meal_bookings limits the window to 31 inclusive days", async (t) => {
  const { services } = mealHarness({ kinder: profile(ANNA) });
  const client = await connectedClient(t, services);

  const ok = await client.callTool({
    name: "kita_list_meal_bookings",
    arguments: { from: "2026-01-01", to: "2026-01-31" },
  });
  assert.equal(ok.isError, undefined);
  assert.equal(ok.structuredContent.coverage.daysRequested, 31);
  assert.equal(ok.structuredContent.days.length, 31);
  assert.ok(ok.structuredContent.days.every((day) => day.status === "unverified"));

  const tooLong = await client.callTool({
    name: "kita_list_meal_bookings",
    arguments: { from: "2026-01-01", to: "2026-02-01" },
  });
  assert.equal(assertFailure(tooLong).code, "invalid_input");

  const reversed = await client.callTool({
    name: "kita_list_meal_bookings",
    arguments: { from: "2026-06-18", to: "2026-06-11" },
  });
  assert.equal(assertFailure(reversed).code, "invalid_input");

  const impossible = await client.callTool({
    name: "kita_list_meal_bookings",
    arguments: { from: "2026-02-30", to: "2026-03-01" },
  });
  assert.equal(assertFailure(impossible).code, "invalid_input");

  // A very large rejected range fails on one subtraction, never on a full scan.
  const huge = await client.callTool({
    name: "kita_list_meal_bookings",
    arguments: { from: "0001-01-01", to: "9999-12-31" },
  });
  assert.equal(assertFailure(huge).code, "invalid_input");
});

// ---------------------------------------------------------------------------
// Compact summary overview
// ---------------------------------------------------------------------------

/** One synthetic day row with the given meal types, dated `datum`. */
function dayRow(datum, mahlzeitArten) {
  return { datum, ...(mahlzeitArten === undefined ? {} : { mahlzeitArten }) };
}

function openVariant(name, extra = {}) {
  return { name, bestellung: null, ...extra };
}

test("kita_list_meal_bookings adds an additive summary without changing the default detail response", async (t) => {
  // The messy coverage of the honest-status test, condensed: one active, one
  // cancelled, one unbooked, one no-offer, one missing, one unknown-coverage
  // and one duplicate day.
  const days = [
    dayRow("2026-06-11", [
      { name: "Mittagessen", varianten: [openVariant("Nudeln", { bestellung: { istAbbestellt: false } })] },
    ]),
    dayRow("2026-06-12", [
      { name: "Mittagessen", varianten: [openVariant("Nudeln", { bestellung: { istAbbestellt: true } })] },
    ]),
    dayRow("2026-06-13", [{ name: "Mittagessen", varianten: [openVariant("Suppe")] }]),
    dayRow("2026-06-14", []),
    dayRow("2026-06-16"),
    dayRow("2026-06-17", [{ name: "Mittagessen", varianten: [openVariant("Nudeln")] }]),
  ];
  const { services } = mealHarness({
    kinder: profile(ANNA),
    mealData: [bookingRow(5001, 6001, [...days, days[5]])],
  });
  const client = await connectedClient(t, services);

  const result = await client.callTool({
    name: "kita_list_meal_bookings",
    arguments: { from: "2026-06-11", to: "2026-06-17" },
  });
  assert.equal(result.isError, undefined);
  const { days: reports, summary, coverage } = result.structuredContent;

  // The default view is unchanged and additive: full per-day reports stay.
  assert.equal(reports.length, 7);
  assert.ok(summary, "the default response carries the summary too");
  assert.equal(summary.today, "2027-01-15");
  assert.deepEqual(summary.booked, { count: 1, dates: ["2026-06-11"] });
  assert.deepEqual(summary.cancelled, { count: 1, dates: ["2026-06-12"] });
  // No istBestellbar flag anywhere: bookability stays unproven and the day
  // never lands in an actionable bucket, nor in noOffer. The duplicated 06-17
  // is unverified, not open.
  assert.deepEqual(summary.openOrderable, { count: 0, dates: [] });
  assert.deepEqual(summary.openOther, { count: 1, dates: ["2026-06-13"] });
  assert.deepEqual(summary.noOffer, { count: 1, dates: ["2026-06-14"] });
  // The missing 06-15, the unknown-coverage 06-16 and the duplicated 06-17
  // stay unverified.
  assert.deepEqual(summary.unverified, { count: 3, dates: ["2026-06-15", "2026-06-16", "2026-06-17"] });
  // The unverified days are the incomplete days: a missing day and an
  // unknown-coverage day are both incomplete evidence.
  assert.deepEqual(summary.incomplete, { count: 3, dates: ["2026-06-15", "2026-06-16", "2026-06-17"] });
  // The status buckets partition the window exactly once per day.
  const statusDays = ["booked", "cancelled", "openOrderable", "openOther", "noOffer", "closed", "unverified"]
    .flatMap((key) => summary[key].dates);
  assert.equal(statusDays.length, coverage.daysRequested);
  assert.equal(new Set(statusDays).size, statusDays.length);
  // The summary names booking facts only, never a care or food need.
  assert.ok(summary.notes.some((note) => /care or food/.test(note)));
  // No raw upstream field enters the compact overview either.
  const keys = collectKeys(summary);
  for (const forbidden of ["raw", "bestellung", "istBestellbar", "id"]) {
    assert.ok(!keys.has(forbidden), `summary must not expose "${forbidden}"`);
  }
});

test("kita_list_meal_bookings view=summary returns only the compact overview", async (t) => {
  const { services } = mealHarness({
    kinder: profile(ANNA),
    mealData: [bookingRow(5001, 6001, [dayRow("2026-06-11", [{ name: "Mittagessen", varianten: [openVariant("Nudeln")] }])])],
  });
  const client = await connectedClient(t, services);

  const result = await client.callTool({
    name: "kita_list_meal_bookings",
    arguments: { from: "2026-06-11", to: "2026-06-12", view: "summary" },
  });
  assert.equal(result.isError, undefined);
  const { days, summary, coverage } = result.structuredContent;
  assert.equal(days, null, "the summary view carries no per-day reports");
  assert.deepEqual(summary.openOther, { count: 1, dates: ["2026-06-11"] });
  assert.deepEqual(summary.unverified, { count: 1, dates: ["2026-06-12"] });
  assert.deepEqual(coverage.requested, { from: "2026-06-11", to: "2026-06-12", maxDays: 31 });

  // The child-selection answer stays selection-only: no days, no summary.
  const { services: twoServices } = mealHarness();
  const twoClient = await connectedClient(t, twoServices);
  const choice = await twoClient.callTool({
    name: "kita_list_meal_bookings",
    arguments: { from: "2026-06-11", to: "2026-06-12", view: "summary" },
  });
  assert.equal(choice.isError, undefined);
  assert.equal(choice.structuredContent.days, null);
  assert.equal(choice.structuredContent.summary, null);

  // An unknown view is refused by the input schema, never silently defaulted.
  const badView = await client.callTool({
    name: "kita_list_meal_bookings",
    arguments: { from: "2026-06-11", to: "2026-06-12", view: "compact" },
  });
  assert.equal(badView.isError, true);
  assert.match(badView.content[0].text, /view/);
});

test("kita_list_meal_bookings separates proven bookability from unknown and not orderable", async (t) => {
  // Future days relative to the injected clock (2027-01-15), so the
  // past-day rule does not mask the flag combinations.
  const days = [
    // Meal type and variant both explicitly orderable and unbooked: the
    // actionable day — the same explicit criteria as the booking path.
    dayRow("2027-02-01", [
      { name: "Mittagessen", istBestellbar: true, varianten: [openVariant("Nudeln", { istBestellbar: true })] },
    ]),
    // The explicit variant flag beats the meal type: not bookable.
    dayRow("2027-02-02", [
      { name: "Mittagessen", istBestellbar: true, varianten: [openVariant("Nudeln", { istBestellbar: false })] },
    ]),
    // An orderable variant under an explicitly unorderable meal type proves
    // nothing at either level's agreement: not actionable.
    dayRow("2027-02-03", [
      { name: "Mittagessen", istBestellbar: false, varianten: [openVariant("Nudeln", { istBestellbar: true })] },
    ]),
    // Unknown variant flag with an orderable meal type is unknown, not proof.
    dayRow("2027-02-04", [
      { name: "Mittagessen", istBestellbar: true, varianten: [openVariant("Suppe")] },
    ]),
    // Booked wins over an orderable sibling: the day is booked, never open.
    dayRow("2027-02-05", [
      {
        name: "Mittagessen",
        istBestellbar: true,
        varianten: [
          openVariant("Nudeln", { bestellung: { istAbbestellt: false } }),
          openVariant("Brot", { istBestellbar: true }),
        ],
      },
    ]),
    // No offers at all stays its own bucket, not an unbooked one.
    dayRow("2027-02-06", []),
  ];
  const { services } = mealHarness({
    kinder: profile(ANNA),
    mealData: [bookingRow(5001, 6001, days)],
  });
  const client = await connectedClient(t, services);

  const result = await client.callTool({
    name: "kita_list_meal_bookings",
    arguments: { from: "2027-02-01", to: "2027-02-06", view: "summary" },
  });
  assert.equal(result.isError, undefined);
  const { summary } = result.structuredContent;
  // Only the day where both istBestellbar levels are explicitly true.
  assert.deepEqual(summary.openOrderable, { count: 1, dates: ["2027-02-01"] });
  // Variant false, variant true under a false parent and an unknown variant
  // flag all stay verified offers without proven bookability.
  assert.deepEqual(summary.openOther, { count: 3, dates: ["2027-02-02", "2027-02-03", "2027-02-04"] });
  assert.deepEqual(summary.booked, { count: 1, dates: ["2027-02-05"] });
  assert.deepEqual(summary.noOffer, { count: 1, dates: ["2027-02-06"] });
  assert.deepEqual(summary.incomplete, { count: 0, dates: [] });
  assert.ok(summary.notes.some((note) => /openOther/.test(note) && /KitaPlus app/.test(note)));
});

test("kita_list_meal_bookings honors the order closure reported by the parent app", async (t) => {
  const { services, transport } = mealHarness({
    kinder: profile(ANNA),
    mealData: [bookingRow(5001, 6001, [
      dayRow("2027-02-01", [
        { name: "Mittagessen", istBestellbar: true, varianten: [openVariant("Nudeln", { istBestellbar: true })] },
      ]),
      { datum: "2027-02-02", schliesstag: { name: "Weihnachtsferien" } },
    ])],
  });
  const client = await connectedClient(t, services);
  const result = await client.callTool({
    name: "kita_list_meal_bookings",
    arguments: { from: "2027-02-01", to: "2027-02-02" },
  });
  assert.equal(result.isError, undefined);
  const { days, summary, coverage } = result.structuredContent;
  assert.equal(coverage.status, "complete");
  assert.deepEqual(summary.openOrderable, { count: 1, dates: ["2027-02-01"] });
  assert.deepEqual(summary.closed, { count: 1, dates: ["2027-02-02"] });
  assert.deepEqual(days[1], {
    date: "2027-02-02", status: "closed", closureReason: "Weihnachtsferien", bookings: [], incomplete: false,
  });
  const request = transport.requests.find((item) => new URL(item.url).pathname === "/vpp/bestelldaten");
  assert.ok(request);
  assert.equal(new URL(request.url).searchParams.has("ignoriereSchliesstage"), false);
});

test("kita_list_meal_bookings never makes a past day actionable even with a stale orderable flag", async (t) => {
  // The whole window lies before the injected clock date (2027-01-15).
  const days = [
    dayRow("2026-06-10", [
      { name: "Mittagessen", istBestellbar: true, varianten: [openVariant("Nudeln", { istBestellbar: true })] },
    ]),
    // A cancelled past day stays its own bucket, never booked.
    dayRow("2026-06-11", [{ name: "Mittagessen", varianten: [openVariant("Nudeln", { bestellung: { istAbbestellt: true } })] }]),
  ];
  const { services } = mealHarness({
    kinder: profile(ANNA),
    mealData: [bookingRow(5001, 6001, days)],
  });
  const client = await connectedClient(t, services);

  const result = await client.callTool({
    name: "kita_list_meal_bookings",
    arguments: { from: "2026-06-10", to: "2026-06-12", view: "summary" },
  });
  assert.equal(result.isError, undefined);
  const { summary } = result.structuredContent;
  // The stale upstream flag never places the past day in openOrderable.
  assert.deepEqual(summary.openOrderable, { count: 0, dates: [] });
  assert.deepEqual(summary.openOther, { count: 1, dates: ["2026-06-10"] });
  // The cancelled bucket stays independent: a cancelled day is not booked.
  assert.deepEqual(summary.cancelled, { count: 1, dates: ["2026-06-11"] });
  assert.deepEqual(summary.booked, { count: 0, dates: [] });
  // A precise note names the demoted dates.
  assert.ok(
    summary.notes.some((note) => /2026-06-10/.test(note) && /past/.test(note) && /openOther/.test(note)),
    "the summary names the past orderable day precisely",
  );
});

test("kita_list_meal_bookings summary today follows the Berlin day across a midnight rollover", async (t) => {
  // 2027-01-15T23:30Z is already 2027-01-16T00:30 in Europe/Berlin while
  // UTC still reports the previous day.
  const days = [
    dayRow("2027-01-15", [
      { name: "Mittagessen", istBestellbar: true, varianten: [openVariant("Nudeln", { istBestellbar: true })] },
    ]),
    dayRow("2027-01-16", [
      { name: "Mittagessen", istBestellbar: true, varianten: [openVariant("Suppe", { istBestellbar: true })] },
    ]),
    dayRow("2027-01-17", [
      { name: "Mittagessen", istBestellbar: true, varianten: [openVariant("Brot", { istBestellbar: true })] },
    ]),
  ];
  const { services } = mealHarness({
    kinder: profile(ANNA),
    nowMs: Date.parse("2027-01-15T23:30:00Z"),
    mealData: [bookingRow(5001, 6001, days)],
  });
  const client = await connectedClient(t, services);

  const result = await client.callTool({
    name: "kita_list_meal_bookings",
    arguments: { from: "2027-01-15", to: "2027-01-17", view: "summary" },
  });
  assert.equal(result.isError, undefined);
  const { summary, as_of } = result.structuredContent;
  // The local Berlin day already rolled over although UTC has not.
  assert.equal(summary.today, "2027-01-16");
  assert.match(as_of, /^2027-01-15T23:30:00/);
  // The Berlin-yesterday 01-15 is past, even though its flags are orderable.
  assert.deepEqual(summary.openOther, { count: 1, dates: ["2027-01-15"] });
  assert.deepEqual(summary.openOrderable, { count: 2, dates: ["2027-01-16", "2027-01-17"] });
  assert.ok(summary.notes.some((note) => /2027-01-15/.test(note) && /past/.test(note)));
});

test("one call answers 'do I still need to book food until the given date?' for one child", async (t) => {
  // The natural-language case: a remaining range with booked, bookable-open,
  // not-bookable-open, no-offer, cancelled, missing and duplicated days.
  const days = [
    dayRow("2027-01-15", [
      { name: "Mittagessen", varianten: [openVariant("Nudeln", { bestellung: { istAbbestellt: false, betrag: "2.40" } })] },
    ]),
    dayRow("2027-01-16", [{ name: "Mittagessen", istBestellbar: true, varianten: [openVariant("Nudeln", { istBestellbar: true })] }]),
    dayRow("2027-01-17", [{ name: "Mittagessen", istBestellbar: true, varianten: [openVariant("Suppe", { istBestellbar: true })] }]),
    dayRow("2027-01-18", [{ name: "Mittagessen", istBestellbar: true, varianten: [openVariant("Nudeln", { istBestellbar: false })] }]),
    dayRow("2027-01-19", []),
    dayRow("2027-01-20", [{ name: "Mittagessen", varianten: [openVariant("Nudeln", { bestellung: { istAbbestellt: true } })] }]),
    // 2027-01-21 missing; 2027-01-22 duplicated; the range simply ends.
    dayRow("2027-01-22", [{ name: "Mittagessen", istBestellbar: true, varianten: [openVariant("Nudeln", { istBestellbar: true })] }]),
  ];
  const { services, transport } = mealHarness({
    kinder: profile(ANNA, BEN),
    mealData: [bookingRow(5001, 6001, [...days, days[6]])],
  });
  const client = await connectedClient(t, services);

  // First the one-child selection, exactly as a real conversation would.
  const choice = await client.callTool({
    name: "kita_list_meal_bookings",
    arguments: { from: "2027-01-15", to: "2027-01-24" },
  });
  const annaRef = choice.structuredContent.children.find((entry) => entry.label === "Anna").child_ref;

  // One single window call answers the question; no per-day orchestration.
  const result = await client.callTool({
    name: "kita_list_meal_bookings",
    arguments: { from: "2027-01-15", to: "2027-01-24", child_ref: annaRef, view: "summary" },
  });
  assert.equal(result.isError, undefined);
  const { days: reports, summary, coverage } = result.structuredContent;
  assert.equal(reports, null);
  assert.equal(
    transport.requests.filter((request) => new URL(request.url).pathname === "/vpp/bestelldaten").length,
    1,
    "the whole remaining range is fetched by one upstream call",
  );

  // Exactly the dates that need a booking action, proven orderable and unbooked.
  // The duplicated 01-22 is unverified evidence, never an actionable date.
  assert.deepEqual(summary.openOrderable, {
    count: 2,
    dates: ["2027-01-16", "2027-01-17"],
  });
  // Already booked, cancelled and verified without offer stay distinguishable.
  assert.deepEqual(summary.booked, { count: 1, dates: ["2027-01-15"] });
  assert.deepEqual(summary.cancelled, { count: 1, dates: ["2027-01-20"] });
  assert.deepEqual(summary.noOffer, { count: 1, dates: ["2027-01-19"] });
  assert.deepEqual(summary.openOther, { count: 1, dates: ["2027-01-18"] });
  // The missing (01-21, 01-23, 01-24) and duplicated (01-22) days demand
  // investigation, never "no action needed".
  assert.deepEqual(summary.unverified, { count: 4, dates: ["2027-01-21", "2027-01-22", "2027-01-23", "2027-01-24"] });
  assert.deepEqual(summary.incomplete, { count: 4, dates: ["2027-01-21", "2027-01-22", "2027-01-23", "2027-01-24"] });
  assert.equal(coverage.status, "partial");
  // One selected child only, and the care/food need stays with the parent.
  assert.deepEqual(result.structuredContent.child, { label: "Anna", facilityName: "Kita Nord" });
  assert.ok(summary.notes.some((note) => /care or food/.test(note)));
});

test("kita_list_meal_bookings keeps inclusive year, leap and month boundaries", async (t) => {
  const { services } = mealHarness({ kinder: profile(ANNA) });
  const client = await connectedClient(t, services);

  const earliest = await client.callTool({
    name: "kita_list_meal_bookings",
    arguments: { from: "0001-01-01", to: "0001-01-31" },
  });
  assert.equal(earliest.isError, undefined);
  assert.equal(earliest.structuredContent.days.length, 31);
  assert.equal(earliest.structuredContent.days[0].date, "0001-01-01");
  assert.equal(earliest.structuredContent.days.at(-1).date, "0001-01-31");

  const leap = await client.callTool({
    name: "kita_list_meal_bookings",
    arguments: { from: "2024-02-01", to: "2024-03-01" },
  });
  assert.equal(leap.isError, undefined);
  assert.equal(leap.structuredContent.days.length, 30, "leap February counts 29 days");
  assert.ok(leap.structuredContent.days.some((day) => day.date === "2024-02-29"));

  const latest = await client.callTool({
    name: "kita_list_meal_bookings",
    arguments: { from: "9999-12-02", to: "9999-12-31" },
  });
  assert.equal(latest.isError, undefined);
  assert.equal(latest.structuredContent.days.length, 30);
  assert.equal(latest.structuredContent.days.at(-1).date, "9999-12-31");
});

test("kita_list_meal_bookings excludes guests and inactive children, never guesses", async (t) => {
  const guest = child(5003, "Gast", 6003, { istGast: true });
  const inactive = child(5004, "Ohne VPP", 6004, { istVppAktiv: false });
  const { services } = mealHarness({ kinder: profile(ANNA, guest, inactive) });
  const client = await connectedClient(t, services);

  const result = await client.callTool({
    name: "kita_list_meal_bookings",
    arguments: { from: "2026-06-11", to: "2026-06-11" },
  });
  assert.equal(result.isError, undefined);
  assert.deepEqual(
    result.structuredContent.children.map((entry) => entry.label),
    ["Anna"],
  );

  // A profile without any eligible child fails closed, not with an empty success.
  const none = await connectedClient(t, mealHarness({ kinder: profile(guest, inactive) }).services);
  const failure = await none.callTool({
    name: "kita_list_meal_bookings",
    arguments: { from: "2026-06-11", to: "2026-06-11" },
  });
  assert.equal(assertFailure(failure).code, "module_unavailable");
});

test("kita_list_meal_bookings rejects stale or malformed child references safely", async (t) => {
  const { services, state } = mealHarness();
  const client = await connectedClient(t, services);

  const listed = await client.callTool({
    name: "kita_list_meal_bookings",
    arguments: { from: "2026-06-11", to: "2026-06-11" },
  });
  const annaRef = listed.structuredContent.children.find((entry) => entry.label === "Anna").child_ref;

  // The profile changes before the call: the old reference fails closed and
  // never silently selects the other child.
  state.kinder = profile(BEN);
  const stale = await client.callTool({
    name: "kita_list_meal_bookings",
    arguments: { from: "2026-06-11", to: "2026-06-11", child_ref: annaRef },
  });
  assert.equal(assertFailure(stale).code, "not_found");

  const unknown = await client.callTool({
    name: "kita_list_meal_bookings",
    arguments: { from: "2026-06-11", to: "2026-06-11", child_ref: OTHER_REF },
  });
  assert.equal(assertFailure(unknown).code, "not_found");

  const malformed = await client.callTool({
    name: "kita_list_meal_bookings",
    arguments: { from: "2026-06-11", to: "2026-06-11", child_ref: "anna" },
  });
  assert.equal(assertFailure(malformed).code, "invalid_input");
});

test("kita_list_meal_bookings rechecks the exact child tuple after the read", async (t) => {
  // The read itself succeeds, but the profile changes mid-call: the final
  // check re-applies the verified criteria, so a changed external id or an
  // explicit VPP deactivation fails closed instead of passing. The mutation
  // arms only after the reference was listed, so the first call stays clean.
  const readDay = () => [{ datum: "2026-06-11", mahlzeitArten: [] }];
  let armed = false;

  const changedExternal = mealHarness({
    kinder: profile(ANNA),
    mealData: [bookingRow(5001, 6001, readDay())],
    onMealRead: (state) => {
      if (armed) state.kinder = profile(child(5001, "Anna", 6999));
    },
  });
  const externalClient = await connectedClient(t, changedExternal.services);
  const listedExternal = await externalClient.callTool({
    name: "kita_list_meal_bookings",
    arguments: { from: "2026-06-11", to: "2026-06-11" },
  });
  assert.equal(listedExternal.isError, undefined);
  const externalRef = listedExternal.structuredContent.children[0].child_ref;
  armed = true;
  const externalStale = await externalClient.callTool({
    name: "kita_list_meal_bookings",
    arguments: { from: "2026-06-11", to: "2026-06-11", child_ref: externalRef },
  });
  assert.equal(assertFailure(externalStale).code, "not_found");

  armed = false;
  const deactivated = mealHarness({
    kinder: profile(ANNA),
    mealData: [bookingRow(5001, 6001, readDay())],
    onMealRead: (state) => {
      if (armed) state.kinder = profile(child(5001, "Anna", 6001, { istVppAktiv: false }));
    },
  });
  const deactivationClient = await connectedClient(t, deactivated.services);
  const listedDeactivated = await deactivationClient.callTool({
    name: "kita_list_meal_bookings",
    arguments: { from: "2026-06-11", to: "2026-06-11" },
  });
  const deactivationRef = listedDeactivated.structuredContent.children[0].child_ref;
  armed = true;
  const deactivatedFailure = await deactivationClient.callTool({
    name: "kita_list_meal_bookings",
    arguments: { from: "2026-06-11", to: "2026-06-11", child_ref: deactivationRef },
  });
  assert.equal(assertFailure(deactivatedFailure).code, "not_found");
});

test("kita_list_meal_bookings fails closed when the account identity changes inside the profile fetch", async (t) => {
  // The initial proof reads the account before and after the profile fetch, so
  // a session swapped inside getFacilitiesAndChildren fails closed instead of
  // mixing two identities into one answer.
  let flip = false;
  const swapped = mealHarness({
    kinder: profile(ANNA),
    onProfileRead: (state) => {
      if (flip) state.accountId = ACCOUNT + 1;
    },
  });
  const swappedClient = await connectedClient(t, swapped.services);
  flip = true;
  const initial = await swappedClient.callTool({
    name: "kita_list_meal_bookings",
    arguments: { from: "2026-06-11", to: "2026-06-11" },
  });
  const initialFailure = assertFailure(initial);
  assert.equal(initialFailure.code, "not_found");
  assert.match(initialFailure.message, /changed/i);

  // The final check compares the freshly read identity against the known
  // account id, read once after the profile: a swap inside the revalidation
  // profile fetch fails the same way, before the balance or choices are emitted.
  let profileReads = 0;
  const late = mealHarness({
    kinder: profile(ANNA),
    mealData: [bookingRow(5001, 6001, [{ datum: "2026-06-11", mahlzeitArten: [] }])],
    onProfileRead: (state) => {
      profileReads += 1;
      if (profileReads === 2) state.accountId = ACCOUNT + 1;
    },
  });
  const lateClient = await connectedClient(t, late.services);
  const finalCheck = await lateClient.callTool({
    name: "kita_list_meal_bookings",
    arguments: { from: "2026-06-11", to: "2026-06-11" },
  });
  const finalFailure = assertFailure(finalCheck);
  assert.equal(finalFailure.code, "not_found");
  assert.match(finalFailure.message, /changed/i);
});

test("kita_list_meal_bookings rejects an ambiguous duplicated child binding", async (t) => {
  // Two kinder entries with the identical tuple are ambiguous upstream data:
  // the call fails instead of guessing between the copies or silently
  // dropping the child and listing the others.
  const { services } = mealHarness({ kinder: profile(child(5001, "Anna", 6001), child(5001, "Anna", 6001), BEN) });
  const client = await connectedClient(t, services);

  const failure = assertFailure(
    await client.callTool({
      name: "kita_list_meal_bookings",
      arguments: { from: "2026-06-11", to: "2026-06-11" },
    }),
  );
  assert.equal(failure.code, "upstream_schema_changed");
});

// ---------------------------------------------------------------------------
// kita_get_meal_balance
// ---------------------------------------------------------------------------

const ACCOUNTS = [
  {
    id: 9087,
    istAktiv: true,
    kontostand: "0.00",
    bezeichnung: "Konto Nord",
    iban: "DE00000000000000000000",
    bankkontoStatus: 0,
    einrichtungId: 10,
  },
  { id: 9088, istAktiv: true, kontostand: "25.50", bezeichnung: "Konto Süd", einrichtungId: 10 },
  // Explicitly inactive and unlinked: both reasons keep it out.
  { id: 9089, istAktiv: false, kontostand: "5.00", einrichtungId: 10 },
  // Unlinked: never selected for this profile.
  { id: 9090, istAktiv: true, kontostand: "7.25", einrichtungId: 10 },
];

test("kita_get_meal_balance lists choices without balances, then resolves one account", async (t) => {
  // Two linked accounts, one linked account KitaPlus does not report, one
  // explicitly inactive and one unlinked account that must never appear.
  const missingLink = child(5005, "Nina", 6005, {
    elternkonto: {
      id: 300,
      verpflegungskontoId: 9091,
      einrichtung: { id: 10, currentStammdaten: { name: "Kita Nord" } },
    },
  });
  const { services, state } = mealHarness({
    kinder: profile(ANNA, BEN, missingLink),
    mealAccounts: ACCOUNTS,
  });
  const client = await connectedClient(t, services);

  const listed = await client.callTool({ name: "kita_get_meal_balance", arguments: {} });
  assert.equal(listed.isError, undefined);
  const { accounts: choices, warnings } = listed.structuredContent;

  // Several eligible accounts and no reference: labels and references only.
  assert.deepEqual(
    choices.map((account) => account.childNames),
    [["Anna"], ["Ben"]],
  );
  for (const choice of choices) {
    assert.match(choice.meal_account_ref, /^[0-9a-f]{64}$/);
    assert.equal(choice.balance, null, "no balance before the selection");
    assert.equal(choice.currency, null, "no evidenced currency stays null");
  }
  assert.equal(choices[0].name, "Konto Nord", "the name comes from the verified bezeichnung field");
  const codes = warnings.map((warning) => warning.code);
  assert.ok(codes.includes("account-selection-required"));
  assert.ok(codes.includes("meal-account-unavailable"), "the unreported linked account stays unknown");

  // Unlinked and explicitly inactive accounts never appear; bank fields stay out.
  assert.ok(!JSON.stringify(listed.structuredContent).includes("DE00"));
  const keys = collectKeys(listed.structuredContent);
  for (const forbidden of ["iban", "bankkontoStatus", "raw", "kontostand", "id", "einrichtungId"]) {
    assert.ok(!keys.has(forbidden), `response must not expose "${forbidden}"`);
  }

  // Requested selection: exactly that account, a zero balance is a success.
  const annaRef = choices.find((account) => account.childNames[0] === "Anna").meal_account_ref;
  const benRef = choices.find((account) => account.childNames[0] === "Ben").meal_account_ref;
  const selected = await client.callTool({
    name: "kita_get_meal_balance",
    arguments: { meal_account_ref: annaRef },
  });
  assert.equal(selected.isError, undefined);
  assert.deepEqual(selected.structuredContent.accounts, [
    {
      meal_account_ref: annaRef,
      name: "Konto Nord",
      balance: "0.00",
      currency: null,
      facilityName: "Kita Nord",
      childNames: ["Anna"],
    },
  ]);
  const selectedCodes = selected.structuredContent.warnings.map((warning) => warning.code);
  assert.ok(!selectedCodes.includes("account-selection-required"));
  assert.ok(selectedCodes.includes("meal-account-unavailable"));

  // Stale reference: Ben's parent link disappears before the call. Anna's
  // account stays visible, but the stale reference is never resolved to it.
  state.kinder = profile(ANNA, missingLink);
  const stale = await client.callTool({
    name: "kita_get_meal_balance",
    arguments: { meal_account_ref: benRef },
  });
  const staleFailure = assertFailure(stale);
  assert.equal(staleFailure.code, "not_found");
  assert.match(staleFailure.message, /stale/i);

  // Linked but explicitly inactive: the reference says the account is gone.
  state.kinder = profile(ANNA, BEN, missingLink);
  state.mealAccounts = ACCOUNTS.map((account) => (account.id === 9088 ? { ...account, istAktiv: false } : account));
  const inactive = await client.callTool({
    name: "kita_get_meal_balance",
    arguments: { meal_account_ref: benRef },
  });
  const inactiveFailure = assertFailure(inactive);
  assert.equal(inactiveFailure.code, "not_found");
  assert.match(inactiveFailure.message, /no longer active/);

  // Linked but missing from the listing: unknown, never read as inactive.
  state.mealAccounts = ACCOUNTS.filter((account) => account.id !== 9088);
  const missing = await client.callTool({
    name: "kita_get_meal_balance",
    arguments: { meal_account_ref: benRef },
  });
  const missingFailure = assertFailure(missing);
  assert.equal(missingFailure.code, "upstream_unavailable");
  assert.match(missingFailure.message, /unknown/);

  // Anna's own reference still resolves after all of that.
  const still = await client.callTool({
    name: "kita_get_meal_balance",
    arguments: { meal_account_ref: annaRef },
  });
  assert.equal(still.isError, undefined);
  assert.equal(still.structuredContent.accounts[0].balance, "0.00");
});

test("kita_get_meal_balance groups children that share one account", async (t) => {
  const sharedBen = child(5002, "Ben", 6002, {
    elternkonto: {
      id: 200,
      verpflegungskontoId: 9087, // same account as Anna's parent
      einrichtung: { id: 10, currentStammdaten: { name: "Kita Nord" } },
    },
  });
  const { services } = mealHarness({
    kinder: profile(ANNA, sharedBen),
    mealAccounts: [ACCOUNTS[0]],
  });
  const client = await connectedClient(t, services);

  const result = await client.callTool({ name: "kita_get_meal_balance", arguments: {} });
  assert.equal(result.isError, undefined);
  const { accounts } = result.structuredContent;
  assert.equal(accounts.length, 1);
  assert.deepEqual(accounts[0].childNames, ["Anna", "Ben"]);
  assert.equal(accounts[0].balance, "0.00");
});

test("kita_get_meal_balance resolves exactly the referenced account, never another", async (t) => {
  const { services, state } = mealHarness({ mealAccounts: ACCOUNTS });
  const client = await connectedClient(t, services);

  const listed = await client.callTool({ name: "kita_get_meal_balance", arguments: {} });
  const benRef = listed.structuredContent.accounts.find((account) => account.childNames[0] === "Ben").meal_account_ref;

  const selected = await client.callTool({
    name: "kita_get_meal_balance",
    arguments: { meal_account_ref: benRef },
  });
  assert.equal(selected.isError, undefined);
  assert.deepEqual(selected.structuredContent.accounts.map((account) => account.balance), ["25.50"]);

  // The link disappears before the call: the old reference fails closed and
  // never falls back to the other account. Anna's link stays, so the tool
  // still resolves a profile but the stale reference does not match.
  state.kinder = profile(ANNA);
  const stale = await client.callTool({
    name: "kita_get_meal_balance",
    arguments: { meal_account_ref: benRef },
  });
  assert.equal(assertFailure(stale).code, "not_found");

  const unknown = await client.callTool({
    name: "kita_get_meal_balance",
    arguments: { meal_account_ref: OTHER_REF },
  });
  assert.equal(assertFailure(unknown).code, "not_found");

  const malformed = await client.callTool({
    name: "kita_get_meal_balance",
    arguments: { meal_account_ref: "konto-9088" },
  });
  assert.equal(assertFailure(malformed).code, "invalid_input");
});

test("kita_get_meal_balance fails closed without linked or enabled accounts", async (t) => {
  // A profile whose parents carry no verpflegungskontoId link at all.
  const unlinked = child(5005, "Nina", 6005, {
    elternkonto: { id: 300, einrichtung: { id: 10, currentStammdaten: { name: "Kita Nord" } } },
  });
  const noLink = await connectedClient(
    t,
    mealHarness({ kinder: profile(unlinked), mealAccounts: ACCOUNTS }).services,
  );
  assert.equal(
    assertFailure(await noLink.callTool({ name: "kita_get_meal_balance", arguments: {} })).code,
    "module_unavailable",
  );

  // Linked, and every linked account is reported and explicitly inactive.
  const allInactive = await connectedClient(
    t,
    mealHarness({
      mealAccounts: [
        { id: 9087, istAktiv: false, kontostand: "0.00" },
        { id: 9088, istAktiv: false, kontostand: "25.50" },
      ],
    }).services,
  );
  assert.equal(
    assertFailure(await allInactive.callTool({ name: "kita_get_meal_balance", arguments: {} })).code,
    "module_unavailable",
  );
});

test("kita_get_meal_balance rejects a duplicated linked listing instead of auto-releasing the other account", async (t) => {
  // Two linked accounts, one reported twice with conflicting amounts and the
  // other once: the duplicated id makes the source ambiguous even though the
  // other account alone would look resolvable, so no balance is auto-released.
  const { services, state } = mealHarness({ mealAccounts: ACCOUNTS });
  const client = await connectedClient(t, services);
  const listed = await client.callTool({ name: "kita_get_meal_balance", arguments: {} });
  const annaRef = listed.structuredContent.accounts[0].meal_account_ref;

  state.mealAccounts = [
    { ...ACCOUNTS[0], kontostand: "10.00" },
    { ...ACCOUNTS[0], kontostand: "12.50" },
    ACCOUNTS[1],
  ];
  const ambiguous = assertFailure(await client.callTool({ name: "kita_get_meal_balance", arguments: {} }));
  assert.equal(ambiguous.code, "upstream_schema_changed");

  // An explicit reference cannot bypass the ambiguous listing either.
  const explicit = assertFailure(
    await client.callTool({ name: "kita_get_meal_balance", arguments: { meal_account_ref: annaRef } }),
  );
  assert.equal(explicit.code, "upstream_schema_changed");
});

test("kita_get_meal_balance does not auto-release the one reported account while another linked account is missing", async (t) => {
  // Two linked accounts but only one reported: the single choice stays a
  // choice, so its balance stays null until it is explicitly selected.
  const { services } = mealHarness({ mealAccounts: [ACCOUNTS[0]] });
  const client = await connectedClient(t, services);

  const result = await client.callTool({ name: "kita_get_meal_balance", arguments: {} });
  assert.equal(result.isError, undefined);
  const { accounts, warnings } = result.structuredContent;
  assert.equal(accounts.length, 1);
  assert.deepEqual(accounts[0].childNames, ["Anna"]);
  assert.equal(accounts[0].balance, null, "the balance stays hidden while a linked account is missing");
  const codes = warnings.map((warning) => warning.code);
  assert.ok(codes.includes("account-selection-required"));
  assert.ok(codes.includes("meal-account-unavailable"));

  // The explicit reference still resolves through the visibility check.
  const selected = await client.callTool({
    name: "kita_get_meal_balance",
    arguments: { meal_account_ref: accounts[0].meal_account_ref },
  });
  assert.equal(selected.isError, undefined);
  assert.equal(selected.structuredContent.accounts[0].balance, "0.00");
});

test("kita_get_meal_balance keeps an unreported account unknown, a removed link stale and a duplicated listing a schema issue", async (t) => {
  const { services, state } = mealHarness({ kinder: profile(ANNA), mealAccounts: ACCOUNTS });
  const client = await connectedClient(t, services);

  const listed = await client.callTool({ name: "kita_get_meal_balance", arguments: {} });
  const annaRef = listed.structuredContent.accounts[0].meal_account_ref;

  // The listing becomes temporarily empty: with one linked account the missing
  // row is unknown, never a claim that the module is unavailable.
  state.mealAccounts = [];
  const missing = assertFailure(await client.callTool({ name: "kita_get_meal_balance", arguments: {} }));
  assert.equal(missing.code, "upstream_unavailable");
  assert.match(missing.message, /unknown/i);

  // The supplied reference is still answered explicitly while the link exists:
  // the unknown classification runs before the generic empty-subject rejection.
  const missingRef = assertFailure(
    await client.callTool({ name: "kita_get_meal_balance", arguments: { meal_account_ref: annaRef } }),
  );
  assert.equal(missingRef.code, "upstream_unavailable");
  assert.match(missingRef.message, /unknown/i);

  // The last link is removed: the old reference is answered as stale, not as
  // an unavailable module.
  state.kinder = profile(
    child(5005, "Nina", 6005, {
      elternkonto: { id: 300, einrichtung: { id: 10, currentStammdaten: { name: "Kita Nord" } } },
    }),
  );
  const stale = assertFailure(
    await client.callTool({ name: "kita_get_meal_balance", arguments: { meal_account_ref: annaRef } }),
  );
  assert.equal(stale.code, "not_found");
  assert.match(stale.message, /stale/i);

  // Every returned linked row duplicated: the ambiguous listing is a schema
  // issue, not inactivity.
  state.kinder = profile(ANNA);
  state.mealAccounts = [ACCOUNTS[0], { ...ACCOUNTS[0] }];
  const ambiguous = assertFailure(await client.callTool({ name: "kita_get_meal_balance", arguments: {} }));
  assert.equal(ambiguous.code, "upstream_schema_changed");
});

test("meal tools reject unknown arguments without touching the upstream", async (t) => {
  const { services, transport } = mealHarness();
  const client = await connectedClient(t, services);

  const extra = await client.callTool({
    name: "kita_list_meal_bookings",
    arguments: { from: "2026-06-11", to: "2026-06-11", childId: 5001 },
  });
  assert.equal(extra.isError, true);

  const balance = await client.callTool({
    name: "kita_get_meal_balance",
    arguments: { accountId: 73451 },
  });
  assert.equal(balance.isError, true);

  assert.equal(transport.requests.length, 0, "strict inputs never reach the upstream");
});
