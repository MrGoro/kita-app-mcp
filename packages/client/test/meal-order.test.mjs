import assert from "node:assert/strict";
import { test } from "node:test";
import {
  InvalidInputError,
  KitaPlusClient,
  KitaPlusConfigError,
  MealOrderChangedError,
  MealOrderPreview,
  MemorySessionStore,
  UnexpectedResponseError,
} from "kitaplus-client";
import {
  FakeTransport,
  NOW,
  jsonResponse,
  makeSession,
  routes,
} from "../test-support/upstream.mjs";

// Synthetic meal-order wire fixtures over loopback only. The authenticated
// Benutzer id (73451) is deliberately distinct from the linked elternkonto id (100).
const AUTH_ID = 73_451;
const CHILD_ID = 5001;
const EXTERNAL_ID = 6001;
const ELTERNKONTO_ID = 100;
const MEAL_ACCOUNT_ID = 9087;
const ROW_KIND_ID = 5100;
const VPP_BENUTZER_ID = 4321;
const MEAL_TYPE_ID = 9094;
const VARIANT_ID = 9093;
const DATE = "2026-06-11";
const PRICE = "3.85";
const TECH = "vpp-tech-info-synthetic";
const SIGN = "vpp-tech-sign-synthetic";

const APPROVED = {
  childId: CHILD_ID,
  childExternalId: EXTERNAL_ID,
  parentAccountId: ELTERNKONTO_ID,
  date: DATE,
  variantId: VARIANT_ID,
};

function orderDataState(overrides = {}) {
  return {
    own: {
      id: AUTH_ID,
      benutzerToElternkonto: [
        {
          id: 555,
          vppBenutzerId: VPP_BENUTZER_ID,
          elternkonto: { id: ELTERNKONTO_ID, verpflegungskontoId: MEAL_ACCOUNT_ID },
        },
        {
          id: 556,
          vppBenutzerId: 4322,
          elternkonto: { id: 200, verpflegungskontoId: 9088 },
        },
      ],
    },
    kinder: {
      kinder: [
        {
          id: CHILD_ID,
          vorname: "Anna",
          idExtern: EXTERNAL_ID,
          istVppAktiv: true,
          einrichtungId: 10,
          elternkonto: {
            id: ELTERNKONTO_ID,
            verpflegungskontoId: MEAL_ACCOUNT_ID,
            einrichtung: { id: 10, currentStammdaten: { name: "Kita Nord" } },
          },
        },
      ],
      gruppen: [],
      projektgruppen: [],
    },
    row: {
      kindId: ROW_KIND_ID,
      kindKitaPlusId: EXTERNAL_ID,
      verpflegungskonto: {
        id: MEAL_ACCOUNT_ID,
        istAktiv: true,
        kontostand: "25.00",
        vppTechInfos: TECH,
        vppTechInfosSign: SIGN,
      },
      tage: [
        {
          datum: `${DATE}T00:00:00`,
          mahlzeitArten: [
            {
              id: MEAL_TYPE_ID,
              name: "Mittagessen",
              istBestellbar: true,
              istAbbestellbar: true,
              varianten: [
                {
                  id: VARIANT_ID,
                  name: "Nudeln",
                  preis: PRICE,
                  istBestellbar: true,
                  istAbbestellbar: true,
                  bestellung: null,
                },
                { id: 9095, name: "Brot", preis: "2.50", istBestellbar: true, bestellung: null },
              ],
            },
          ],
        },
      ],
    },
    save: () => jsonResponse({ success: true }),
    ...overrides,
  };
}

function harness(overrides = {}) {
  const state = orderDataState(overrides);
  const transport = new FakeTransport(
    routes({
      "/benutzer/get_own": () => jsonResponse({ success: true, data: state.own }),
      "/benutzer/get_einrichtungen_kinder": () => jsonResponse(state.kinder),
      "/vpp/bestelldaten": () => jsonResponse({ success: true, data: [state.row] }),
      "/vpp/bestellungen": (request) => state.save(request),
    }),
  );
  const client = new KitaPlusClient({
    sessionStore: new MemorySessionStore(makeSession()),
    transport,
    now: () => NOW,
    retries: { maxRetries: 0 },
  });
  return { client, transport, state };
}

function variantOf(state) {
  return state.row.tage[0].mahlzeitArten[0].varianten[0];
}

function formOf(request) {
  return Object.fromEntries(new URLSearchParams(request.body));
}

// ---------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------

test("prepare derives an immutable verified preview without signed fields", async () => {
  const { client, transport } = harness();
  const preview = await client.prepareMealOrder(APPROVED);

  assert.ok(preview instanceof MealOrderPreview);
  assert.equal(preview.childId, CHILD_ID);
  assert.equal(preview.childExternalId, EXTERNAL_ID);
  assert.equal(preview.parentAccountId, ELTERNKONTO_ID);
  assert.equal(preview.mealAccountId, MEAL_ACCOUNT_ID);
  assert.equal(preview.date, DATE);
  assert.equal(preview.mealTypeId, MEAL_TYPE_ID);
  assert.equal(preview.variantId, VARIANT_ID);
  assert.equal(preview.price, PRICE);
  assert.equal(preview.priorBookingId, null);
  assert.equal(preview.authenticatedAccountId, AUTH_ID, "the Benutzer id is not the elternkonto id");
  assert.equal(preview.vppBenutzerId, VPP_BENUTZER_ID);
  assert.equal(preview.orderKindId, ROW_KIND_ID, "the row kindId is its own id space");
  assert.ok(Object.isFrozen(preview));
  assert.throws(() => {
    preview.price = "0.01";
  }, TypeError);

  const serialized = JSON.stringify(preview);
  assert.ok(!serialized.includes(TECH), "the preview never stores vppTechInfos");
  assert.ok(!serialized.includes(SIGN), "the preview never stores vppTechInfosSign");
  assert.equal(transport.posts.length, 0, "preparation is read-only");
});

const prepareRejects = [
  [
    "a child without a verpflegungskontoId link",
    (state) => {
      delete state.kinder.kinder[0].elternkonto.verpflegungskontoId;
    },
  ],
  [
    "a row whose verpflegungskonto disagrees with the account link",
    (state) => {
      state.row.verpflegungskonto.id = 9999;
    },
  ],
  [
    "missing vppTechInfosSign on the linked account",
    (state) => {
      delete state.row.verpflegungskonto.vppTechInfosSign;
    },
  ],
  [
    "explicitly null vppTechInfos on the linked account",
    (state) => {
      state.row.verpflegungskonto.vppTechInfos = null;
    },
  ],
  [
    "a variant without an explicit orderable flag",
    (state) => {
      delete variantOf(state).istBestellbar;
    },
  ],
  [
    "a meal type that is not explicitly orderable",
    (state) => {
      state.row.tage[0].mahlzeitArten[0].istBestellbar = false;
    },
  ],
  [
    "an unknown booking state",
    (state) => {
      delete variantOf(state).bestellung;
    },
  ],
  [
    "an active booking, which is a cancellation case, not a new write",
    (state) => {
      variantOf(state).bestellung = { id: 9099, datum: DATE, istAbbestellt: false };
    },
  ],
  [
    "a booking whose cancellation flag is unknown",
    (state) => {
      variantOf(state).bestellung = { id: 9099, datum: DATE };
    },
  ],
  [
    "a date the order-data read does not cover",
    () => {},
    { ...APPROVED, date: "2026-06-12" },
  ],
  [
    "an account data without the benutzerToElternkonto list",
    (state) => {
      delete state.own.benutzerToElternkonto;
    },
  ],
  [
    "an ambiguous account entry linking the verified meal account",
    (state) => {
      state.own.benutzerToElternkonto.push({
        id: 557,
        vppBenutzerId: 4323,
        elternkonto: { id: ELTERNKONTO_ID, verpflegungskontoId: MEAL_ACCOUNT_ID },
      });
    },
  ],
  [
    "no account entry with a positive vppBenutzerId",
    (state) => {
      state.own.benutzerToElternkonto[0].vppBenutzerId = 0;
    },
  ],
];

for (const [label, mutate, request] of prepareRejects) {
  test(`prepare rejects ${label} before anything is sent`, async () => {
    const { client, transport, state } = harness();
    mutate(state);
    await assert.rejects(client.prepareMealOrder(request ?? APPROVED), UnexpectedResponseError);
    assert.equal(transport.posts.length, 0);
  });
}

test("a cancelled prior booking is the supported re-order path and carries its id", async () => {
  const { client } = harnessWithCancel();
  const preview = await client.prepareMealOrder(APPROVED);
  assert.equal(preview.priorBookingId, 9099);
});

function harnessWithCancel() {
  const state = orderDataState();
  variantOf(state).bestellung = { id: 9099, datum: "2026-06-05", istAbbestellt: true };
  const transport = new FakeTransport(
    routes({
      "/benutzer/get_own": () => jsonResponse({ success: true, data: state.own }),
      "/benutzer/get_einrichtungen_kinder": () => jsonResponse(state.kinder),
      "/vpp/bestelldaten": () => jsonResponse({ success: true, data: [state.row] }),
      "/vpp/bestellungen": (request) => state.save(request),
    }),
  );
  const client = new KitaPlusClient({
    sessionStore: new MemorySessionStore(makeSession()),
    transport,
    now: () => NOW,
    retries: { maxRetries: 0 },
  });
  return { client, state, transport };
}

// ---------------------------------------------------------------------------
// Duplicate day rows and competing bookings on the target day
// ---------------------------------------------------------------------------

test("prepare rejects a duplicated target day row", async () => {
  const { client, transport, state } = harness();
  state.row.tage.push(JSON.parse(JSON.stringify(state.row.tage[0])));
  await assert.rejects(client.prepareMealOrder(APPROVED), UnexpectedResponseError);
  assert.equal(transport.posts.length, 0);
});

// The race regressions: the preview was approved while the day looked free, then a
// different variant on that day gained a booking the fresh send-time read must reject.
const competingDayRejects = [
  [
    "an active booking on another variant",
    (state) => {
      state.row.tage[0].mahlzeitArten[0].varianten[1].bestellung = {
        id: 9300,
        datum: DATE,
        istAbbestellt: false,
      };
    },
  ],
  [
    "an unverifiably cancelled booking on another variant",
    (state) => {
      state.row.tage[0].mahlzeitArten[0].varianten[1].bestellung = { id: 9301, datum: DATE };
    },
  ],
  [
    "an unknown booking state on another variant",
    (state) => {
      delete state.row.tage[0].mahlzeitArten[0].varianten[1].bestellung;
    },
  ],
];

for (const [label, mutate] of competingDayRejects) {
  test(`send rejects ${label} on the target day before dispatch`, async () => {
    const { client, transport, state } = harness();
    const preview = await client.prepareMealOrder(APPROVED);
    mutate(state);
    await assert.rejects(client.sendMealOrder(preview), UnexpectedResponseError);
    assert.equal(transport.posts.length, 0, "the raced day was never sent");
  });
}

test("a known-cancelled booking on another variant stays on the supported path", async () => {
  const state = orderDataState();
  state.row.tage[0].mahlzeitArten[0].varianten[1].bestellung = {
    id: 9302,
    datum: "2026-06-04",
    istAbbestellt: true,
  };
  const transport = new FakeTransport(
    routes({
      "/benutzer/get_own": () => jsonResponse({ success: true, data: state.own }),
      "/benutzer/get_einrichtungen_kinder": () => jsonResponse(state.kinder),
      "/vpp/bestelldaten": () => jsonResponse({ success: true, data: [state.row] }),
      "/vpp/bestellungen": (request) => state.save(request),
    }),
  );
  const client = new KitaPlusClient({
    sessionStore: new MemorySessionStore(makeSession()),
    transport,
    now: () => NOW,
    retries: { maxRetries: 0 },
  });
  const preview = await client.prepareMealOrder(APPROVED);
  assert.equal(preview.variantId, VARIANT_ID);
  assert.equal(transport.posts.length, 0, "preparation stays read-only");
});

// ---------------------------------------------------------------------------
// Send and readback
// ---------------------------------------------------------------------------

test("send posts the exact single-order form and the readback verifies the booking", async () => {
  const { client, transport, state } = harness();
  const preview = await client.prepareMealOrder(APPROVED);
  const result = await client.sendMealOrder(preview);

  assert.equal(result.outcome, "accepted");
  assert.equal(result.source.endpoint, "/vpp/bestellungen");
  assert.equal(result.source.method, "POST");
  assert.deepEqual(result.readback, {
    childId: CHILD_ID,
    childExternalId: EXTERNAL_ID,
    parentAccountId: ELTERNKONTO_ID,
    from: DATE,
    to: DATE,
  });

  assert.equal(transport.posts.length, 1, "exactly one dispatch");
  const post = transport.posts[0];
  assert.equal(new URL(post.url).pathname, "/vpp/bestellungen");
  const form = formOf(post);
  assert.equal(form.kindId, String(CHILD_ID));
  assert.equal(form.elternkontoId, String(ELTERNKONTO_ID), "the linked elternkonto, not the Benutzer id");
  assert.notEqual(form.elternkontoId, String(AUTH_ID));
  assert.equal(form.pin, "");
  assert.ok(!post.body.includes(String(EXTERNAL_ID)), "the external id is selection-only and never sent");
  assert.deepEqual(JSON.parse(form.bestellungen), [
    {
      id: null,
      datum: DATE,
      bezeichnung: "Nudeln",
      preis: PRICE,
      kindId: ROW_KIND_ID,
      varianteId: VARIANT_ID,
      istAbbestellt: false,
      istGast: false,
      kindVppId: null,
      abbestellerId: null,
      benutzerId: VPP_BENUTZER_ID,
      vppTechInfos: TECH,
      vppTechInfosSign: SIGN,
    },
  ]);

  // Readback: after acceptance the day reports the booking through the existing read.
  variantOf(state).bestellung = { id: 9200, datum: DATE, istAbbestellt: false, betrag: PRICE };
  const after = await client.getMealOrderData(result.readback);
  const booked = after.days[0].mealTypes[0].variants[0];
  assert.equal(booked.bookingState, "booked");
  assert.equal(booked.booking.isCancelled, false);
  assert.equal(booked.price, PRICE);
});

test("a cancelled prior booking is re-ordered with the prior booking id", async () => {
  const { client, transport } = harnessWithCancel();
  const preview = await client.prepareMealOrder(APPROVED);
  const result = await client.sendMealOrder(preview);

  assert.equal(result.outcome, "accepted");
  const order = JSON.parse(formOf(transport.posts[0]).bestellungen)[0];
  assert.equal(order.id, 9099);
});

test("pinRequired, rejection and unknown outcomes stay distinct with exactly one dispatch", async () => {
  const pin = harness({ save: () => jsonResponse({ pinRequired: true }) });
  const pinResult = await pin.client.prepareMealOrder(APPROVED).then((preview) =>
    pin.client.sendMealOrder(preview),
  );
  assert.equal(pinResult.outcome, "pin-needed");
  assert.equal(pin.transport.posts.length, 1);

  const rejected = harness({ save: () => jsonResponse({ success: false, message: "no" }, 400) });
  const rejectResult = await rejected.client
    .prepareMealOrder(APPROVED)
    .then((preview) => rejected.client.sendMealOrder(preview));
  assert.equal(rejectResult.outcome, "rejected");
  assert.equal(rejected.transport.posts.length, 1);

  const unknown = harness({ save: () => jsonResponse({ success: true, note: "weird" }, 401) });
  await unknown.client
    .prepareMealOrder(APPROVED)
    .then((preview) => assert.rejects(unknown.client.sendMealOrder(preview), UnexpectedResponseError));
  assert.equal(unknown.transport.posts.length, 1, "an unknown outcome is never retried");
});

const sendRejections = [
  [
    "a changed price",
    (state) => {
      variantOf(state).preis = "3.90";
    },
    InvalidInputError,
  ],
  [
    "a changed eligibility",
    (state) => {
      variantOf(state).istBestellbar = false;
    },
    UnexpectedResponseError,
  ],
  [
    "a changed account link",
    (state) => {
      state.kinder.kinder[0].elternkonto.verpflegungskontoId = 9088;
    },
    UnexpectedResponseError,
  ],
  [
    "a changed authenticated account",
    (state) => {
      state.own.id = 999;
    },
    InvalidInputError,
  ],
  [
    "a changed vppBenutzerId",
    (state) => {
      state.own.benutzerToElternkonto[0].vppBenutzerId = 4999;
    },
    InvalidInputError,
  ],
  [
    "a variant that disappeared from the day",
    (state) => {
      state.row.tage[0].mahlzeitArten[0].varianten = [
        { id: 9095, name: "Brot", preis: "2.50", istBestellbar: true, bestellung: null },
      ];
    },
    UnexpectedResponseError,
  ],
];

for (const [label, mutate, errorClass] of sendRejections) {
  test(`send rejects ${label} before dispatch`, async () => {
    const { client, transport, state } = harness();
    const preview = await client.prepareMealOrder(APPROVED);
    mutate(state);
    await assert.rejects(client.sendMealOrder(preview), errorClass);
    assert.equal(transport.posts.length, 0, "nothing was dispatched");
  });
}

test("the changed-order refusal is the typed MealOrderChangedError, still an InvalidInputError", async () => {
  // Typed callers separate a changed input from a genuine identity failure
  // by class, never by message text; base-type callers keep working.
  const { client, transport, state } = harness();
  const preview = await client.prepareMealOrder(APPROVED);
  variantOf(state).preis = "3.90";
  await assert.rejects(client.sendMealOrder(preview), (error) => {
    assert.ok(error instanceof MealOrderChangedError);
    assert.ok(error instanceof InvalidInputError);
    assert.equal(error.code, "invalid-input");
    return true;
  });
  assert.equal(transport.posts.length, 0, "nothing was dispatched");
});

test("send requires the preview instance from prepareMealOrder", async () => {
  const { client, transport } = harness();
  await assert.rejects(client.sendMealOrder({ ...APPROVED }), KitaPlusConfigError);
  assert.equal(transport.posts.length, 0);
});

test("prepare validates its request shape", async () => {
  const { client } = harness();
  await assert.rejects(client.prepareMealOrder({ ...APPROVED, date: "2026-2-1" }), KitaPlusConfigError);
  await assert.rejects(client.prepareMealOrder({ ...APPROVED, variantId: 0 }), KitaPlusConfigError);
});
