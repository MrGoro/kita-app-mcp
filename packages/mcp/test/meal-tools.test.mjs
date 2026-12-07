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
      return jsonResponse(state.kinder);
    }
    if (url.pathname === "/vpp/bestelldaten") {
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
    meals: new MealService(client, { now: () => NOW, installationKey: KEY }),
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
            { id: 9093, name: "Nudeln", preis: "3.85", bestellung: { id: 9099, istAbbestellt: false } },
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
            { name: "Nudeln", preis: "3.85", bestellung: { istAbbestellt: false } },
            { name: "Kuchen" },
          ],
        },
      ],
    },
  ];
  const { services } = mealHarness({
    kinder: profile(ANNA),
    mealData: [bookingRow(5001, 6001, [...days, ...days.slice(5, 6)])], // 06-17 reported twice
  });
  const client = await connectedClient(t, services);

  const result = await client.callTool({
    name: "kita_list_meal_bookings",
    arguments: { from: "2026-06-11", to: "2026-06-18" },
  });
  assert.equal(result.isError, undefined);
  const { child, days: reports, coverage, warnings } = result.structuredContent;

  assert.deepEqual(child, { label: "Anna", facilityName: "Kita Nord" });
  // Exactly one report per window day, dates sorted and unique.
  assert.deepEqual(
    reports.map((day) => day.date),
    ["2026-06-11", "2026-06-12", "2026-06-13", "2026-06-14", "2026-06-15", "2026-06-16", "2026-06-17", "2026-06-18"],
  );
  const byDate = Object.fromEntries(reports.map((day) => [day.date, day]));

  assert.deepEqual(byDate["2026-06-11"], {
    date: "2026-06-11",
    status: "active",
    bookings: [{ mealType: "Mittagessen", variant: "Nudeln", price: "3.85" }],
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
  // The visible active booking survives the unknown sibling variant.
  assert.equal(byDate["2026-06-17"].status, "active");
  assert.deepEqual(byDate["2026-06-17"].bookings, [
    { mealType: "Mittagessen", variant: "Nudeln", price: "3.85" },
  ]);
  assert.equal(byDate["2026-06-17"].incomplete, true);
  assert.equal(byDate["2026-06-18"].status, "unverified");
  assert.equal(byDate["2026-06-18"].incomplete, true);

  assert.equal(coverage.daysRequested, 8);
  assert.equal(coverage.daysReported, 6);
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

// ---------------------------------------------------------------------------
// kita_get_meal_balance
// ---------------------------------------------------------------------------

const ACCOUNTS = [
  {
    id: 9087,
    istAktiv: true,
    kontostand: "0.00",
    iban: "DE00000000000000000000",
    bankkontoStatus: 0,
    einrichtungId: 10,
  },
  { id: 9088, istAktiv: true, kontostand: "25.50", einrichtungId: 10 },
  // Explicitly inactive and unlinked: both reasons keep it out.
  { id: 9089, istAktiv: false, kontostand: "5.00", einrichtungId: 10 },
  // Unlinked: never selected for this profile.
  { id: 9090, istAktiv: true, kontostand: "7.25", einrichtungId: 10 },
];

test("kita_get_meal_balance keeps decimal balances and hides bank fields", async (t) => {
  const { services } = mealHarness({ mealAccounts: ACCOUNTS });
  const client = await connectedClient(t, services);

  const result = await client.callTool({ name: "kita_get_meal_balance", arguments: {} });
  assert.equal(result.isError, undefined);
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  const { accounts } = result.structuredContent;

  // Only the two accounts the parents actually link (via verpflegungskontoId).
  assert.deepEqual(
    accounts.map((account) => account.balance),
    ["0.00", "25.50"],
  );
  assert.equal(accounts[0].balance, "0.00", "a zero balance is a success");
  for (const account of accounts) {
    assert.match(account.meal_account_ref, /^[0-9a-f]{64}$/);
    assert.equal(account.name, null, "no evidenced name stays null");
    assert.equal(account.currency, null, "no evidenced currency stays null");
    assert.equal(account.facilityName, "Kita Nord");
  }
  assert.deepEqual(accounts[0].childNames, ["Anna"]);
  assert.deepEqual(accounts[1].childNames, ["Ben"]);
  assert.notEqual(accounts[0].meal_account_ref, accounts[1].meal_account_ref);

  const keys = collectKeys(result.structuredContent);
  for (const forbidden of ["iban", "bankkontoStatus", "raw", "kontostand", "id", "einrichtungId"]) {
    assert.ok(!keys.has(forbidden), `response must not expose "${forbidden}"`);
  }
  assert.ok(!JSON.stringify(result.structuredContent).includes("DE00"));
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

  // Linked, but every listed account is explicitly inactive.
  const allInactive = await connectedClient(
    t,
    mealHarness({
      mealAccounts: [{ id: 9087, istAktiv: false, kontostand: "0.00" }],
    }).services,
  );
  assert.equal(
    assertFailure(await allInactive.callTool({ name: "kita_get_meal_balance", arguments: {} })).code,
    "module_unavailable",
  );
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