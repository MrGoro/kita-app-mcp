// F4 meal-booking-service unit tests: input validation, the prepare
// classifications (already booked, child and variant choice, offer and
// absence blocks), the one-shot submit with its readback confirmation, the
// PIN handoff, uncertain blocking outcomes and the account/ownership gates.
// The shared F3 ledger child key and the cross-operation blocking are
// exercised with a real ApprovalLedger shared by both services. Most data is
// synthetic and a structural fake client stands in for the reviewed
// kitaplus-client calls; the reproduced price-change race and the changed-
// order refusal additionally run the real kitaplus-client over the fake wire
// transport. No MCP tool is registered and no account is contacted.

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  MealBookingService,
  MealBookingServiceError,
  MEAL_BOOKING_OPERATION,
} from "../dist/meal-booking-service.js";
import { AbsenceService } from "../dist/absence-service.js";
import { childLedgerReference, deriveChildReferenceKey } from "../dist/absence-service.js";
import { openApprovalLedger } from "../dist/approvals.js";
import {
  KitaPlusClient,
  MealOrderPreview,
  MemorySessionStore,
  ReauthRequiredError,
  TransportTimeoutError,
  UnexpectedResponseError,
} from "kitaplus-client";
import {
  FakeTransport,
  NOW,
  jsonResponse,
  makeSession,
  routes,
} from "../../client/test-support/upstream.mjs";

const KEY = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0";
// The three id namespaces stay strictly apart in every test.
const ACCOUNT = 73_451; // authenticated /benutzer/get_own id
const CHILD_ID = 91_001; // KitaPlus child id
const EXTERNAL_ID = CHILD_ID + 4_000; // idExtern
const PARENT_ID = 100; // facility elternkonto id
const FACILITY_ID = 10;
// 2026-12-01 11:00 in Europe/Berlin; the workflow is date-only.
const NOW_MS = Date.UTC(2026, 11, 1, 10, 0, 0);
const DATE = "2026-12-02";
const SRC = { endpoint: "/synthetic", method: "GET", query: {} };

function childSummary(id = CHILD_ID, vorname = "Mila", overrides = {}) {
  return {
    id,
    facilityId: overrides.facilityId ?? FACILITY_ID,
    parentAccountId: PARENT_ID,
    firstName: vorname,
    vppActive: overrides.vppActive ?? true,
    groupNames: [],
    projectGroupNames: [],
    facility: null,
    raw: { id, idExtern: overrides.externalId ?? id + 4_000, ...(overrides.raw ?? {}) },
  };
}

function profileOf(children) {
  return {
    children,
    facilities: [
      { id: FACILITY_ID, externalId: 55, name: "Kita Nord", postInboxActive: null, calendarActive: null, vppActive: null, raw: {} },
    ],
    parentAccounts: [{ id: PARENT_ID, facilityId: FACILITY_ID, raw: {} }],
    groups: [],
    projectGroups: [],
    source: SRC,
  };
}

function variantSpec(overrides = {}) {
  return {
    id: 2,
    name: "Nudeln",
    price: "3.85",
    isOrderable: true,
    isCancellable: true,
    bookingState: "none",
    booking: null,
    raw: {},
    ...overrides,
  };
}

function mealDay(date, variants = [variantSpec()], mealTypeOverrides = {}) {
  return {
    date,
    mealTypes: [
      {
        id: 1,
        name: "Mittagessen",
        isOrderable: true,
        isCancellable: true,
        variants,
        raw: {},
        ...mealTypeOverrides,
      },
    ],
    raw: {},
  };
}

function freeDay(date) {
  return mealDay(date);
}

function bookedDay(date, variantId = 2, overrides = {}) {
  return mealDay(
    date,
    [
      variantSpec({
        id: variantId,
        bookingState: "booked",
        booking: { isCancelled: false, raw: { id: 900 } },
        ...overrides,
      }),
    ],
  );
}

function absenceReport(overrides = {}) {
  return {
    id: 55,
    reason: 1,
    startDate: DATE,
    endDate: DATE,
    status: 3,
    childId: CHILD_ID,
    facilityId: FACILITY_ID,
    raw: {},
    ...overrides,
  };
}

async function harness(t, spec = {}) {
  const dir = await mkdtemp(join(tmpdir(), "kitaplus-meal-booking-"));
  // An incrementing ledger clock keeps created/finalized ordering strict.
  let ledgerMs = NOW_MS;
  const ledger = await openApprovalLedger(dir, { now: () => (ledgerMs += 1_000) });
  t.after(async () => {
    ledger.close();
    await rm(dir, { recursive: true, force: true });
  });
  const calls = { account: 0, profile: 0, reports: 0, meals: 0, prepare: 0, send: 0 };
  const state = { reports: spec.reports ?? [], profile: spec.profile };
  let lastVariantId = null;
  // The accepted write becomes visible only after the send itself, never
  // during the prepare-time or dispatch-time preview reads.
  let sent = false;
  const mealDays = (request) => {
    if (spec.daysFor) return spec.daysFor(request, calls.meals);
    const booked = spec.bookedAfterSend === true && (sent || spec.forceBooked === true);
    return [booked ? bookedDay(request.from, lastVariantId, spec.bookedVariant) : freeDay(request.from)];
  };
  const client = {
    async getAccountId() {
      calls.account += 1;
      return { id: spec.accountId ?? ACCOUNT, raw: {}, source: SRC };
    },
    async getFacilitiesAndChildren() {
      calls.profile += 1;
      const profile = typeof state.profile === "function" ? state.profile(calls.profile) : state.profile;
      return profile ?? profileOf([childSummary()]);
    },
    async listAbsenceReports() {
      calls.reports += 1;
      const reports = typeof spec.reportsAt === "function" ? spec.reportsAt(calls.reports) : state.reports;
      return { reports, source: SRC };
    },
    async getMealOrderData(request) {
      calls.meals += 1;
      return { days: mealDays(request), row: null, source: SRC };
    },
    async prepareMealOrder(request) {
      calls.prepare += 1;
      // `prepareErrorFrom` limits the failure to the Nth and later preview
      // calls, so a dispatch-time failure can be told from a prepare-time one.
      if (spec.prepareError && (spec.prepareErrorFrom === undefined || calls.prepare >= spec.prepareErrorFrom)) {
        throw spec.prepareError;
      }
      lastVariantId = request.variantId;
      // The default preview facts mirror the same day fixture the order-data
      // read serves, so a chosen variant carries its own labels and price and
      // a cancelled prior booking carries its id.
      const day = mealDays({ from: request.date, to: request.date }).find((entry) => entry.date === request.date);
      const mealType = day?.mealTypes?.[0];
      const variant = mealType?.variants?.find((entry) => entry.id === request.variantId);
      // `previewFacts` overrides single preview facts (an object, or one
      // computed per call) so a test can change the fresh preview after the
      // proposal was prepared.
      const facts = typeof spec.previewFacts === "function" ? spec.previewFacts(calls.prepare) : spec.previewFacts;
      return new MealOrderPreview({
        childId: request.childId,
        childExternalId: request.childExternalId,
        parentAccountId: request.parentAccountId,
        mealAccountId: 300,
        date: request.date,
        mealTypeId: mealType?.id ?? 1,
        mealTypeName: mealType?.name ?? "Mittagessen",
        variantId: request.variantId,
        variantName: variant?.name ?? "Nudeln",
        price: variant?.price ?? "3.85",
        priorBookingId:
          variant?.bookingState === "booked" && variant?.booking?.isCancelled === true
            ? (variant.booking?.raw?.id ?? 900)
            : null,
        authenticatedAccountId: ACCOUNT,
        vppBenutzerId: 555,
        orderKindId: 777,
        ...(facts ?? {}),
      });
    },
    async sendMealOrder(preview) {
      calls.send += 1;
      if (spec.sendError) throw spec.sendError;
      if (spec.beforeSend) spec.beforeSend();
      sent = true;
      return {
        outcome: spec.sendOutcome ?? "accepted",
        source: { endpoint: "/vpp/bestellungen", method: "POST", query: {} },
        readback: {
          childId: preview.childId,
          childExternalId: preview.childExternalId,
          parentAccountId: preview.parentAccountId,
          from: preview.date,
          to: preview.date,
        },
      };
    },
  };
  const service = new MealBookingService(client, ledger, { installationKey: KEY, now: () => NOW_MS });
  return { ledger, service, client, calls, state, spec, setLastVariantId: (id) => (lastVariantId = id) };
}

async function absenceHarness(t, ledger) {
  const client = {
    async getAccountId() {
      return { id: ACCOUNT, raw: {}, source: SRC };
    },
    async getFacilitiesAndChildren() {
      return profileOf([childSummary()]);
    },
    async listAbsenceReports() {
      return { reports: [], source: SRC };
    },
    async getMealOrderData(request) {
      const days = [];
      for (let ms = Date.parse(`${request.from}T00:00:00Z`); ms <= Date.parse(`${request.to}T00:00:00Z`); ms += 86_400_000) {
        days.push(freeDay(new Date(ms).toISOString().slice(0, 10)));
      }
      return { days, row: null, source: SRC };
    },
  };
  return new AbsenceService(client, ledger, { installationKey: KEY, now: () => NOW_MS });
}

async function preparedMeal(h, request = {}) {
  const result = await h.service.prepareMealBooking({ date: DATE, ...request });
  assert.equal(result.kind, "prepared");
  return result;
}

test("prepare stores one proposal with the exact price and the shared ledger child key", async (t) => {
  const h = await harness(t);
  const result = await preparedMeal(h);
  assert.deepEqual(result.preview, {
    childLabel: "Mila",
    facilityName: "Kita Nord",
    date: DATE,
    mealTypeName: "Mittagessen",
    variantName: "Nudeln",
    price: "3.85",
    reordersCancelledPrior: false,
  });
  assert.ok(result.expiresAt > NOW_MS);
  const proposal = h.ledger.get(result.actionRef);
  assert.ok(proposal);
  assert.equal(proposal.operation, MEAL_BOOKING_OPERATION);
  assert.equal(proposal.accountId, String(ACCOUNT));
  assert.equal(proposal.fromDay, DATE);
  assert.equal(proposal.toDay, DATE);
  // The exact decimal string as KitaPlus sent it; no currency is invented.
  assert.equal(proposal.cost, "3.85");
  const expectedKey = childLedgerReference(deriveChildReferenceKey(KEY), {
    accountId: ACCOUNT,
    childId: CHILD_ID,
    externalId: EXTERNAL_ID,
    parentAccountId: PARENT_ID,
    facilityId: FACILITY_ID,
  });
  assert.equal(proposal.childRef, expectedKey);
  assert.equal(proposal.effect.variantId, 2);
  assert.equal(proposal.effect.price, "3.85");
  assert.equal(h.calls.send, 0);
});

test("F3 and the meal booking use the exact same internal ledger child key", async (t) => {
  const h = await harness(t);
  const absence = await absenceHarness(t, h.ledger);
  const absenceResult = await absence.prepareAbsence({ from: DATE, to: DATE, reason: "illness" });
  assert.equal(absenceResult.kind, "prepared");
  const absenceProposal = h.ledger.get(absenceResult.actionRef);
  assert.ok(absenceProposal);
  const mealResult = await preparedMeal(h);
  const mealProposal = h.ledger.get(mealResult.actionRef);
  assert.ok(mealProposal);
  // Same verified parent/child/facility tuple, same installation key: the
  // internal overlap identity must be identical across the operations.
  assert.equal(mealProposal.childRef, absenceProposal.childRef);
});

test("a confirmed absence for the same child and day rejects the meal proposal at claim", async (t) => {
  const h = await harness(t);
  const absence = await absenceHarness(t, h.ledger);
  const mealResult = await preparedMeal(h);
  h.ledger.decide(mealResult.actionRef, "approve");
  // A confirmed absence whose read is still hidden by a stale picture: only
  // the shared ledger key can block this stale proposal.
  const absenceResult = await absence.prepareAbsence({ from: DATE, to: DATE, reason: "illness" });
  h.ledger.decide(absenceResult.actionRef, "approve");
  const absenceProposal = h.ledger.get(absenceResult.actionRef);
  h.ledger.claim(absenceResult.actionRef, { accountId: ACCOUNT, effectBasisHash: absenceProposal.effectBasisHash });
  h.ledger.finalize(absenceResult.actionRef, "confirmed");

  const result = await h.service.submitMealBooking({ actionRef: mealResult.actionRef, accountId: ACCOUNT });
  assert.equal(result.kind, "rejected");
  assert.match(result.summary, /neuerer bestätigter Auftrag/);
  assert.equal(h.calls.send, 0);
  assert.equal(h.ledger.get(mealResult.actionRef).status, "rejected");
});

test("an uncertain overlapping absence keeps the meal claim blocked", async (t) => {
  const h = await harness(t);
  const absence = await absenceHarness(t, h.ledger);
  const mealResult = await preparedMeal(h);
  h.ledger.decide(mealResult.actionRef, "approve");
  const absenceResult = await absence.prepareAbsence({ from: DATE, to: DATE, reason: "illness" });
  h.ledger.decide(absenceResult.actionRef, "approve");
  const absenceProposal = h.ledger.get(absenceResult.actionRef);
  h.ledger.claim(absenceResult.actionRef, { accountId: ACCOUNT, effectBasisHash: absenceProposal.effectBasisHash });
  h.ledger.finalize(absenceResult.actionRef, "uncertain");

  await assert.rejects(
    () => h.service.submitMealBooking({ actionRef: mealResult.actionRef, accountId: ACCOUNT }),
    (error) => {
      assert.ok(error instanceof MealBookingServiceError);
      assert.equal(error.reason, "blocked");
      assert.match(error.message, /überlappenden/);
      return true;
    },
  );
  assert.equal(h.calls.send, 0);
});

test("child choice: several bookable children are listed, an inactive one is not bookable", async (t) => {
  const h = await harness(t, { profile: profileOf([childSummary(), childSummary(CHILD_ID + 1, "Leo")]) });
  const result = await h.service.prepareMealBooking({ date: DATE });
  assert.equal(result.kind, "child-choice-required");
  assert.equal(result.children.length, 2);
  assert.deepEqual(result.children.map((entry) => entry.label), ["Mila", "Leo"]);

  const withRef = await h.service.prepareMealBooking({ date: DATE, childRef: result.children[1].child_ref });
  assert.equal(withRef.kind, "prepared");

  const withBoth = await harness(t, {
    profile: profileOf([childSummary(), childSummary(CHILD_ID + 1, "Leo", { vppActive: false })]),
  });
  const withBothChoice = await withBoth.service.prepareMealBooking({ date: DATE });
  assert.equal(withBothChoice.kind, "prepared"); // only one bookable child is selected directly
  const direct = await harness(t, { profile: profileOf([childSummary(CHILD_ID + 1, "Leo", { vppActive: false })]) });
  await assert.rejects(
    () => direct.service.prepareMealBooking({ date: DATE }),
    (error) => error instanceof MealBookingServiceError && error.reason === "not-visible",
  );
});

test("variant choice: several orderable variants are listed with their exact prices", async (t) => {
  const h = await harness(t, {
    daysFor: () => [
      mealDay(DATE, [
        variantSpec({ id: 2, name: "Nudeln", price: "3.85" }),
        variantSpec({ id: 3, name: "Fisch", price: "4.20" }),
      ]),
    ],
  });
  const result = await h.service.prepareMealBooking({ date: DATE });
  assert.equal(result.kind, "variant-choice-required");
  assert.deepEqual(
    result.variants.map((entry) => [entry.label, entry.price, entry.mealTypeName]),
    [
      ["Nudeln", "3.85", "Mittagessen"],
      ["Fisch", "4.20", "Mittagessen"],
    ],
  );
  const chosen = await h.service.prepareMealBooking({ date: DATE, variantRef: result.variants[1].variant_ref });
  assert.equal(chosen.kind, "prepared");
  assert.equal(chosen.preview.variantName, "Fisch");
  assert.equal(chosen.preview.price, "4.20");
  const proposal = h.ledger.get(chosen.actionRef);
  assert.equal(proposal.effect.variantId, 3);
  assert.equal(proposal.cost, "4.20");
});

test("an active meal booking for the day is reported directly, never overwritten", async (t) => {
  const h = await harness(t, { daysFor: () => [bookedDay(DATE)] });
  const result = await h.service.prepareMealBooking({ date: DATE });
  assert.equal(result.kind, "already-booked");
  assert.deepEqual(result.existing, { date: DATE, mealTypeName: "Mittagessen", variantName: "Nudeln", price: "3.85" });
  assert.equal(h.calls.send, 0);
});

test("submit rechecks freshly and reports a just-appeared active booking", async (t) => {
  // The day turns active between the prepare and the submit recheck.
  let active = false;
  const h = await harness(t, {
    daysFor: (request) => [active ? bookedDay(request.from) : freeDay(request.from)],
  });
  const prepared = await preparedMeal(h);
  h.ledger.decide(prepared.actionRef, "approve");
  active = true;
  const submit = await h.service.submitMealBooking({ actionRef: prepared.actionRef, accountId: ACCOUNT });
  assert.equal(submit.kind, "already-booked");
  assert.match(submit.summary, /Bereits gebucht\..*Es wurde nichts gesendet/);
  assert.equal(h.calls.send, 0);
});

test("an order closure prevents preparation and prevents dispatch of an older approved preview", async (t) => {
  let closed = false;
  const h = await harness(t, {
    daysFor: (request) => closed && request.respectClosures
      ? [{ ...freeDay(DATE), orderingClosure: { reason: "Weihnachtsferien" } }]
      : [freeDay(DATE)],
  });
  const prepared = await preparedMeal(h);
  h.ledger.decide(prepared.actionRef, "approve");
  closed = true;
  const isClosed = (error) => error instanceof MealBookingServiceError && error.reason === "closed";
  await assert.rejects(() => h.service.prepareMealBooking({ date: DATE }), isClosed);
  await assert.rejects(() => h.service.submitMealBooking({ actionRef: prepared.actionRef, accountId: ACCOUNT }), isClosed);
  assert.equal(h.calls.send, 0);
});

test("unverifiable days and bookings block the prepare", async (t) => {
  const unclearDays = [
    [], // the day row is missing
    [freeDay(DATE), freeDay(DATE)], // duplicated day
    [{ date: DATE, mealTypes: null, raw: {} }],
    [{ date: DATE, mealTypes: [], raw: {} }], // no-offer, handled separately
    [mealDay(DATE, [variantSpec()], { variants: null })],
    [{ date: null, mealTypes: [mealDay(DATE).mealTypes[0]], raw: {} }],
  ];
  for (const [index, days] of unclearDays.entries()) {
    const h = await harness(t, { daysFor: () => days });
    await assert.rejects(
      () => h.service.prepareMealBooking({ date: DATE }),
      (error) => {
        assert.ok(error instanceof MealBookingServiceError);
        const expected = days[0]?.mealTypes?.length === 0 ? "no-offer" : "offer-unclear";
        assert.equal(error.reason, expected, `case ${index}`);
        return true;
      },
    );
  }
  const unclearBookings = [
    variantSpec({ bookingState: "unknown", booking: undefined }),
    variantSpec({ bookingState: "booked", booking: null }),
    variantSpec({ bookingState: "booked", booking: { isCancelled: null, raw: {} } }),
  ];
  for (const variant of unclearBookings) {
    const h = await harness(t, { daysFor: () => [mealDay(DATE, [variant])] });
    await assert.rejects(
      () => h.service.prepareMealBooking({ date: DATE }),
      (error) => error instanceof MealBookingServiceError && error.reason === "offer-unclear",
    );
  }
});

test("eligibility: unknown, absent or unusable offers block instead of guessing", async (t) => {
  const cases = [
    // every variant explicitly not orderable: a proven no-offer
    [mealDay(DATE, [variantSpec({ isOrderable: false })]), "no-offer"],
    // orderability not stated: unclear eligibility, never permission
    [mealDay(DATE, [variantSpec({ isOrderable: null })]), "offer-unclear"],
    // orderable but no exact price: cannot be shown for approval
    [mealDay(DATE, [variantSpec({ price: null })]), "offer-unclear"],
    // orderable but no usable id: cannot be addressed
    [mealDay(DATE, [variantSpec({ id: null })]), "offer-unclear"],
    [mealDay(DATE, [variantSpec()], { isOrderable: null }), "offer-unclear"],
  ];
  for (const [day, expected] of cases) {
    const h = await harness(t, { daysFor: () => [day] });
    await assert.rejects(
      () => h.service.prepareMealBooking({ date: DATE }),
      (error) => error instanceof MealBookingServiceError && error.reason === expected,
    );
  }
});

test("an active or unverifiable overlapping absence blocks the prepare", async (t) => {
  for (const report of [
    absenceReport({ status: 3 }),
    absenceReport({ status: 4 }),
    absenceReport({ startDate: null }),
    absenceReport({ status: null }),
  ]) {
    const h = await harness(t, { reports: [report] });
    await assert.rejects(
      () => h.service.prepareMealBooking({ date: DATE }),
      (error) => {
        assert.ok(error instanceof MealBookingServiceError);
        const expected = report.startDate === null || report.status === null ? "absence-unclear" : "absence-blocked";
        assert.equal(error.reason, expected);
        return true;
      },
    );
  }
  const other = await harness(t, { reports: [absenceReport({ childId: CHILD_ID + 1 })] });
  assert.equal((await other.service.prepareMealBooking({ date: DATE })).kind, "prepared");
  const elsewhere = await harness(t, { reports: [absenceReport({ startDate: "2026-12-05", endDate: "2026-12-06" })] });
  assert.equal((await elsewhere.service.prepareMealBooking({ date: DATE })).kind, "prepared");
});

test("submit before the human decision is blocked and never sends", async (t) => {
  const h = await harness(t);
  const result = await preparedMeal(h);
  await assert.rejects(
    () => h.service.submitMealBooking({ actionRef: result.actionRef, accountId: ACCOUNT }),
    (error) => error instanceof MealBookingServiceError && error.reason === "blocked",
  );
  assert.equal(h.calls.send, 0);
  h.ledger.decide(result.actionRef, "deny");
  await assert.rejects(
    () => h.service.submitMealBooking({ actionRef: result.actionRef, accountId: ACCOUNT }),
    (error) => error instanceof MealBookingServiceError && error.reason === "blocked",
  );
  assert.equal(h.calls.send, 0);
});

test("an approved booking sends once and is confirmed by a matched readback", async (t) => {
  const h = await harness(t, { bookedAfterSend: true });
  const result = await preparedMeal(h);
  h.ledger.decide(result.actionRef, "approve");
  const submit = await h.service.submitMealBooking({ actionRef: result.actionRef, accountId: ACCOUNT });
  assert.equal(submit.kind, "submitted");
  assert.match(submit.summary, /Buchung bestätigt\./);
  assert.equal(h.calls.send, 1);
  assert.equal(h.ledger.get(result.actionRef).status, "confirmed");
});

test("a repeated submit of a confirmed booking delivers the stored state", async (t) => {
  const h = await harness(t, { bookedAfterSend: true });
  const result = await preparedMeal(h);
  h.ledger.decide(result.actionRef, "approve");
  await h.service.submitMealBooking({ actionRef: result.actionRef, accountId: ACCOUNT });
  const again = await h.service.submitMealBooking({ actionRef: result.actionRef, accountId: ACCOUNT });
  assert.equal(again.kind, "submitted");
  assert.match(again.summary, /bereits bestätigt\. Es wurde nichts erneut gesendet/);
  assert.equal(h.calls.send, 1);
});

test("a PIN handoff ends definitely unwritten and blocks a second submit", async (t) => {
  const h = await harness(t, { sendOutcome: "pin-needed" });
  const result = await preparedMeal(h);
  h.ledger.decide(result.actionRef, "approve");
  const submit = await h.service.submitMealBooking({ actionRef: result.actionRef, accountId: ACCOUNT });
  assert.equal(submit.kind, "parent-app-required");
  assert.equal(submit.requirement, "pin");
  assert.match(submit.summary, /PIN in der KitaPlus-Eltern-App\. Es wurde nichts gesendet/);
  assert.equal(h.ledger.get(result.actionRef).status, "rejected");
  await assert.rejects(
    () => h.service.submitMealBooking({ actionRef: result.actionRef, accountId: ACCOUNT }),
    (error) => error instanceof MealBookingServiceError && error.reason === "blocked",
  );
  assert.equal(h.calls.send, 1);
});

test("a definite send rejection stays definite; the deadline surfaces here", async (t) => {
  const h = await harness(t, { sendOutcome: "rejected" });
  const result = await preparedMeal(h);
  h.ledger.decide(result.actionRef, "approve");
  const submit = await h.service.submitMealBooking({ actionRef: result.actionRef, accountId: ACCOUNT });
  assert.equal(submit.kind, "rejected");
  assert.match(submit.summary, /KitaPlus hat die Buchung abgelehnt/);
  assert.equal(h.ledger.get(result.actionRef).status, "rejected");
});

test("an unknown send outcome stays uncertain and blocking", async (t) => {
  const h = await harness(t, { sendError: new TransportTimeoutError("/vpp/bestellungen") });
  const result = await preparedMeal(h);
  h.ledger.decide(result.actionRef, "approve");
  const submit = await h.service.submitMealBooking({ actionRef: result.actionRef, accountId: ACCOUNT });
  assert.equal(submit.kind, "uncertain");
  assert.equal(h.ledger.get(result.actionRef).status, "uncertain");
  // The finalized uncertain row stays blocking for every later submit: the
  // ledger's own gate answers definitively and no second send is attempted.
  await assert.rejects(
    () => h.service.submitMealBooking({ actionRef: result.actionRef, accountId: ACCOUNT }),
    (error) => {
      assert.ok(error instanceof MealBookingServiceError);
      assert.equal(error.reason, "blocked");
      assert.match(error.message, /unklar/);
      return true;
    },
  );
  assert.equal(h.calls.send, 1);
});

test("an unproven readback keeps the outcome uncertain", async (t) => {
  // The send is accepted but the readback still shows a free day.
  const h = await harness(t, { bookedAfterSend: false });
  const result = await preparedMeal(h);
  h.ledger.decide(result.actionRef, "approve");
  const submit = await h.service.submitMealBooking({ actionRef: result.actionRef, accountId: ACCOUNT });
  assert.equal(submit.kind, "uncertain");
  assert.match(submit.summary, /Der Buchungsstatus ist noch unklar/);
  assert.equal(h.ledger.get(result.actionRef).status, "uncertain");
});

test("the identity proof before dispatch ends definitely unwritten", async (t) => {
  const h = await harness(t, { sendError: new ReauthRequiredError("access-denied") });
  const result = await preparedMeal(h);
  h.ledger.decide(result.actionRef, "approve");
  await assert.rejects(
    () => h.service.submitMealBooking({ actionRef: result.actionRef, accountId: ACCOUNT }),
    (error) => error instanceof MealBookingServiceError && error.reason === "identity-not-proven",
  );
  assert.equal(h.ledger.get(result.actionRef).status, "rejected");
});

test("a pre-send preparation failure is a definite refusal, not an uncertainty", async (t) => {
  // The prepare-time preflight is the first preview call; the failure lands
  // on the dispatch-time one.
  const h = await harness(t, {
    prepareError: new UnexpectedResponseError("/vpp/bestelldaten", 200, "changed"),
    prepareErrorFrom: 2,
  });
  const result = await preparedMeal(h);
  h.ledger.decide(result.actionRef, "approve");
  await assert.rejects(
    () => h.service.submitMealBooking({ actionRef: result.actionRef, accountId: ACCOUNT }),
    (error) => error instanceof UnexpectedResponseError,
  );
  assert.equal(h.calls.send, 0);
  assert.equal(h.ledger.get(result.actionRef).status, "rejected");
});

test("an upstream preflight failure during prepare stores no proposal and sends nothing", async (t) => {
  // The read-only verified preview runs before the proposal is stored: a
  // technical failure of that preflight must leave no row behind and never
  // approach the send.
  const h = await harness(t, { prepareError: new Error("upstream read failed") });
  const stored = [];
  const original = h.ledger.prepare.bind(h.ledger);
  h.ledger.prepare = (input) => {
    stored.push(input);
    return original(input);
  };
  await assert.rejects(
    () => h.service.prepareMealBooking({ date: DATE }),
    (error) => error.message === "upstream read failed",
  );
  assert.deepEqual(stored, [], "a failed preflight must not store a proposal");
  assert.equal(h.calls.prepare, 1, "prepare ran the client's prepareMealOrder preflight");
  assert.equal(h.calls.send, 0);
});

test("a changed label with identical ids after approval is refused with zero sends", async (t) => {
  const h = await harness(t);
  const result = await preparedMeal(h);
  h.ledger.decide(result.actionRef, "approve");
  // The fresh preview keeps every id and the price but carries a different
  // variant label; the dispatch comparison must refuse before any POST.
  h.spec.previewFacts = { variantName: "Spaghetti" };
  await assert.rejects(
    () => h.service.submitMealBooking({ actionRef: result.actionRef, accountId: ACCOUNT }),
    (error) => {
      assert.ok(error instanceof MealBookingServiceError);
      assert.equal(error.reason, "effect-changed");
      assert.match(error.message, /bereite (die Buchung|sie) neu vor/i);
      return true;
    },
  );
  assert.equal(h.calls.send, 0, "a changed label never reaches the wire");
  assert.equal(h.ledger.get(result.actionRef).status, "rejected");
});

test("a changed prior cancelled booking id after approval is refused with zero sends", async (t) => {
  const cancelled = variantSpec({ bookingState: "booked", booking: { isCancelled: true, raw: { id: 900 } } });
  const h = await harness(t, {
    daysFor: () => [mealDay(DATE, [cancelled])],
    previewFacts: { priorBookingId: 900 },
  });
  const result = await preparedMeal(h);
  assert.equal(result.preview.reordersCancelledPrior, true);
  h.ledger.decide(result.actionRef, "approve");
  // The reorder now points at a different prior booking id; the stored effect
  // carries the verified id and the dispatch comparison must refuse.
  h.spec.previewFacts = { priorBookingId: 901 };
  await assert.rejects(
    () => h.service.submitMealBooking({ actionRef: result.actionRef, accountId: ACCOUNT }),
    (error) => error instanceof MealBookingServiceError && error.reason === "effect-changed",
  );
  assert.equal(h.calls.send, 0, "a changed prior booking id never reaches the wire");
  assert.equal(h.ledger.get(result.actionRef).status, "rejected");
});

test("a writable proposal without the verified preflight facts is refused", async (t) => {
  // A proposal stored by an older prepare lacks the bound prior booking id;
  // it is definitely unwritable and must never send.
  const h = await harness(t);
  const original = h.ledger.prepare.bind(h.ledger);
  h.ledger.prepare = (input) => {
    const { priorBookingId, ...legacy } = input.effect;
    return original({ ...input, effect: legacy });
  };
  const result = await preparedMeal(h);
  h.ledger.decide(result.actionRef, "approve");
  await assert.rejects(
    () => h.service.submitMealBooking({ actionRef: result.actionRef, accountId: ACCOUNT }),
    (error) => {
      assert.ok(error instanceof MealBookingServiceError);
      assert.equal(error.reason, "effect-changed");
      return true;
    },
  );
  assert.equal(h.calls.send, 0);
});

test("an already confirmed record without the new facts stays replayable", async (t) => {
  // The legacy row is finalized exactly the old way (claim + finalize);
  // a repeated submit must deliver the stored state read-only, never send.
  const h = await harness(t, { bookedAfterSend: true });
  const original = h.ledger.prepare.bind(h.ledger);
  h.ledger.prepare = (input) => {
    const { priorBookingId, ...legacy } = input.effect;
    return original({ ...input, effect: legacy });
  };
  const result = await preparedMeal(h);
  h.ledger.decide(result.actionRef, "approve");
  const proposal = h.ledger.get(result.actionRef);
  h.ledger.claim(proposal.ref, { accountId: ACCOUNT, effectBasisHash: proposal.effectBasisHash });
  h.ledger.finalize(proposal.ref, "confirmed");
  // The order is visible upstream even though this simulation never POSTed.
  h.spec.forceBooked = true;
  const replay = await h.service.submitMealBooking({ actionRef: result.actionRef, accountId: ACCOUNT });
  assert.equal(replay.kind, "submitted");
  assert.match(replay.summary, /bereits bestätigt\. Es wurde nichts erneut gesendet/);
  assert.equal(h.calls.send, 0);
});

test("a price or offer change since the proposal rejects the claim as stale", async (t) => {
  let price = "3.85";
  const h = await harness(t, {
    daysFor: () => [mealDay(DATE, [variantSpec({ price })])],
  });
  const result = await preparedMeal(h);
  price = "4.50";
  h.ledger.decide(result.actionRef, "approve");
  // The fresh recheck proves the changed price before the claim, so the
  // proposal is refused as stale without any send.
  await assert.rejects(
    () => h.service.submitMealBooking({ actionRef: result.actionRef, accountId: ACCOUNT }),
    (error) => {
      assert.ok(error instanceof MealBookingServiceError);
      assert.equal(error.reason, "effect-changed");
      assert.match(error.message, /Angebot hat sich geändert/);
      return true;
    },
  );
  assert.equal(h.calls.send, 0);

  // A removed variant is refused before the claim, still without a send.
  let removed = false;
  const h2 = await harness(t, {
    daysFor: () => [removed ? mealDay(DATE, []) : mealDay(DATE, [variantSpec()])],
  });
  const result2 = await preparedMeal(h2);
  removed = true;
  h2.ledger.decide(result2.actionRef, "approve");
  await assert.rejects(
    () => h2.service.submitMealBooking({ actionRef: result2.actionRef, accountId: ACCOUNT }),
    (error) => {
      assert.ok(error instanceof MealBookingServiceError);
      assert.match(error.message, /nicht mehr angeboten|kein Essen mehr angeboten/);
      return true;
    },
  );
  assert.equal(h2.calls.send, 0);
});

test("an absence appearing after the claim but before the send is a definite refusal", async (t) => {
  // Reads happen in prepare (1) and the pre-claim recheck (2); the confirmed
  // report only appears for the post-claim recheck (3), after the claim is held.
  const h = await harness(t, {
    reportsAt: (count) => (count >= 3 ? [absenceReport({ status: 3 })] : []),
  });
  const result = await preparedMeal(h);
  h.ledger.decide(result.actionRef, "approve");
  await assert.rejects(
    () => h.service.submitMealBooking({ actionRef: result.actionRef, accountId: ACCOUNT }),
    (error) => error instanceof MealBookingServiceError && error.reason === "absence-blocked",
  );
  assert.equal(h.calls.send, 0);
  // The proposal ends as a definite refusal, never as an uncertainty.
  assert.equal(h.ledger.get(result.actionRef).status, "rejected");
});

test("ownership gates: foreign accounts and foreign references get one identical refusal", async (t) => {
  const h = await harness(t);
  const result = await preparedMeal(h);
  // The authenticated account does not match the submitting account.
  await assert.rejects(
    () => h.service.submitMealBooking({ actionRef: result.actionRef, accountId: ACCOUNT + 1 }),
    (error) => error instanceof MealBookingServiceError && error.reason === "identity-not-proven",
  );
  // A reference of another operation and an unknown reference: one identical
  // refusal that reveals neither existence, state nor operation kind.
  const absence = await absenceHarness(t, h.ledger);
  const absenceResult = await absence.prepareAbsence({ from: DATE, to: DATE, reason: "illness" });
  let foreign;
  await h.service
    .submitMealBooking({ actionRef: absenceResult.actionRef, accountId: ACCOUNT })
    .then(
      () => assert.fail("expected a refusal"),
      (error) => {
        foreign = error;
      },
    );
  let unknown;
  await h.service
    .submitMealBooking({ actionRef: "f".repeat(64), accountId: ACCOUNT })
    .then(
      () => assert.fail("expected a refusal"),
      (error) => {
        unknown = error;
      },
    );
  assert.equal(foreign.message, unknown.message);
  assert.ok(foreign instanceof MealBookingServiceError);
  assert.equal(foreign.reason, "blocked");
  assert.equal(h.calls.send, 0);
});

test("an account other than the prepared one is refused by the ownership gate", async (t) => {
  // Two services over one real shared ledger, but different installations
  // derive different child keys, so the second service cannot even prepare a
  // matching proposal; the foreign-account gate answers before disclosure.
  const h = await harness(t);
  const result = await preparedMeal(h);
  const other = new MealBookingService(h.client, h.ledger, {
    installationKey: "1".repeat(64),
    now: () => NOW_MS,
  });
  await assert.rejects(
    () => other.submitMealBooking({ actionRef: result.actionRef, accountId: ACCOUNT }),
    (error) => {
      assert.ok(error instanceof MealBookingServiceError);
      assert.equal(error.reason, "blocked");
      return true;
    },
  );
  // The submitting account must match the authenticated account as well.
  const mismatched = await harness(t);
  const prepared2 = await preparedMeal(mismatched);
  await assert.rejects(
    () => mismatched.service.submitMealBooking({ actionRef: prepared2.actionRef, accountId: ACCOUNT + 1 }),
    (error) => error instanceof MealBookingServiceError && error.reason === "identity-not-proven",
  );
});

test("dates are strict local days, today or later", async (t) => {
  const h = await harness(t);
  for (const bad of ["2026-13-02", "02.12.2026", "2026-12-02x", ""]) {
    await assert.rejects(
      () => h.service.prepareMealBooking({ date: bad }),
      (error) => error instanceof MealBookingServiceError && error.reason === "malformed",
    );
  }
  await assert.rejects(
    () => h.service.prepareMealBooking({ date: "2026-11-30" }),
    (error) => error instanceof MealBookingServiceError && error.reason === "invalid-date",
  );
  const today = await h.service.prepareMealBooking({ date: "2026-12-01" });
  assert.equal(today.kind, "prepared");
});

test("malformed references are refused before any read of the offers", async (t) => {
  const h = await harness(t);
  await assert.rejects(
    () => h.service.prepareMealBooking({ date: DATE, childRef: "child-1" }),
    (error) => error instanceof MealBookingServiceError && error.reason === "malformed",
  );
  const result = await h.service.prepareMealBooking({ date: DATE });
  assert.equal(result.kind, "prepared");
});

// ---------------------------------------------------------------------------
// Real kitaplus-client over the fake wire transport: the reproduced
// price-change race and the changed-order refusal run against genuinely
// derived client previews. Loopback only; no account is contacted.
// ---------------------------------------------------------------------------

const MEAL_ACCOUNT_ID = 9087;
const ROW_KIND_ID = 777;
const VPP_BENUTZER_ID = 555;

function wireState() {
  return {
    own: {
      id: ACCOUNT,
      benutzerToElternkonto: [
        {
          id: 555,
          vppBenutzerId: VPP_BENUTZER_ID,
          elternkonto: { id: PARENT_ID, verpflegungskontoId: MEAL_ACCOUNT_ID },
        },
      ],
    },
    kinder: {
      kinder: [
        {
          id: CHILD_ID,
          vorname: "Mila",
          idExtern: EXTERNAL_ID,
          istVppAktiv: true,
          einrichtungId: FACILITY_ID,
          elternkonto: {
            id: PARENT_ID,
            verpflegungskontoId: MEAL_ACCOUNT_ID,
            einrichtung: { id: FACILITY_ID, currentStammdaten: { name: "Kita Nord" } },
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
        vppTechInfos: "vpp-tech-info-synthetic",
        vppTechInfosSign: "vpp-tech-sign-synthetic",
      },
      tage: [
        {
          datum: `${DATE}T00:00:00`,
          mahlzeitArten: [
            {
              id: 1,
              name: "Mittagessen",
              istBestellbar: true,
              istAbbestellbar: true,
              varianten: [
                {
                  id: 2,
                  name: "Nudeln",
                  preis: "3.85",
                  istBestellbar: true,
                  istAbbestellbar: true,
                  bestellung: null,
                },
              ],
            },
          ],
        },
      ],
    },
  };
}

function wireVariant(state) {
  return state.row.tage[0].mahlzeitArten[0].varianten[0];
}

/**
 * The real client with route hooks that see every request before it is
 * served: `own`, `meal` and `absence` receive their 1-based read count and
 * the mutable fixture state, so a test can flip a fact at an exact point of
 * the submit timeline.
 */
async function wireHarness(t, hooks = {}) {
  const dir = await mkdtemp(join(tmpdir(), "kitaplus-meal-wire-"));
  let ledgerMs = NOW_MS;
  const ledger = await openApprovalLedger(dir, { now: () => (ledgerMs += 1_000) });
  t.after(async () => {
    ledger.close();
    await rm(dir, { recursive: true, force: true });
  });
  const state = wireState();
  const seen = { own: 0, kinder: 0, meal: 0, absence: 0 };
  const transport = new FakeTransport(
    routes({
      "/benutzer/get_own": () => {
        seen.own += 1;
        hooks.own?.(seen.own, state);
        return jsonResponse({ success: true, data: state.own });
      },
      "/benutzer/get_einrichtungen_kinder": () => {
        seen.kinder += 1;
        hooks.kinder?.(seen.kinder, state);
        return jsonResponse(state.kinder);
      },
      "/vpp/bestelldaten": () => {
        seen.meal += 1;
        hooks.meal?.(seen.meal, state);
        return jsonResponse({ success: true, data: [state.row] });
      },
      "/abwesenheitsmeldung/getAbwesenheitsmeldungen": () => {
        seen.absence += 1;
        hooks.absence?.(seen.absence, state);
        return jsonResponse({ success: true, data: [] });
      },
      "/vpp/bestellungen": () => jsonResponse({ success: true }),
    }),
  );
  const client = new KitaPlusClient({
    sessionStore: new MemorySessionStore(makeSession()),
    transport,
    now: () => NOW,
    retries: { maxRetries: 0 },
  });
  const service = new MealBookingService(client, ledger, { installationKey: KEY, now: () => NOW_MS });
  return { ledger, service, transport, state, seen };
}

test("an approved price change after the claim is refused by the fresh preview comparison, with zero POSTs", async (t) => {
  // The post-claim absence projection already returned clear at the approved
  // price; the price flips on the profile read of the fresh preview (kinder
  // #4: two prepare reads plus the prepare-time preflight, then the
  // pre-claim recheck), so the client's fresh preview comes back at the new
  // 4.00 while the approved effect still carries the approved 3.85.
  const h = await wireHarness(t, {
    kinder: (count, state) => {
      if (count === 4) wireVariant(state).preis = "4.00";
    },
  });
  const prepared = await h.service.prepareMealBooking({ date: DATE });
  assert.equal(prepared.kind, "prepared");
  assert.equal(prepared.preview.price, "3.85");
  h.ledger.decide(prepared.actionRef, "approve");
  await assert.rejects(
    () => h.service.submitMealBooking({ actionRef: prepared.actionRef, accountId: ACCOUNT }),
    (error) => {
      assert.ok(error instanceof MealBookingServiceError);
      assert.equal(error.reason, "effect-changed");
      assert.match(error.message, /bereite (die Buchung|sie) neu vor/i);
      return true;
    },
  );
  assert.equal(h.transport.posts.length, 0, "the changed price never reached the wire");
  // A closed rejection: the proposal ends rejected, never uncertain.
  assert.equal(h.ledger.get(prepared.actionRef).status, "rejected");
});

test("the client's final changed-order refusal maps to effect-changed, not identity-not-proven", async (t) => {
  // The price flips after the fresh preview is built but before the send's
  // own fresh read (the fifth order-data read: two prepare reads, the
  // prepare-time preflight and the pre-claim recheck precede it): the client
  // rejects the changed order before dispatch and the answer must be prepare
  // again, never log in again.
  const h = await wireHarness(t, {
    meal: (count, state) => {
      if (count === 5) wireVariant(state).preis = "4.00";
    },
  });
  const prepared = await h.service.prepareMealBooking({ date: DATE });
  assert.equal(prepared.preview.price, "3.85");
  h.ledger.decide(prepared.actionRef, "approve");
  await assert.rejects(
    () => h.service.submitMealBooking({ actionRef: prepared.actionRef, accountId: ACCOUNT }),
    (error) => {
      assert.ok(error instanceof MealBookingServiceError);
      assert.notEqual(error.reason, "identity-not-proven");
      assert.equal(error.reason, "effect-changed");
      assert.match(error.message, /bereite (die Buchung|sie) neu vor/i);
      return true;
    },
  );
  assert.equal(h.transport.posts.length, 0, "the changed order was never dispatched");
  assert.equal(h.ledger.get(prepared.actionRef).status, "rejected");
});

test("a genuine identity failure during the sending-bearer proof stays identity-not-proven", async (t) => {
  // The seventh `/benutzer/get_own` read is the one-shot sender's identity
  // proof: prepare (2 gate reads plus the prepare-time preflight), the submit
  // gate (1), the fresh preview (1) and the send's derivation read (1) precede
  // it. A foreign account there is a real authentication failure and keeps its
  // own typed refusal.
  const h = await wireHarness(t, {
    own: (count, state) => {
      if (count === 7) state.own.id = ACCOUNT + 1;
    },
  });
  const prepared = await h.service.prepareMealBooking({ date: DATE });
  h.ledger.decide(prepared.actionRef, "approve");
  await assert.rejects(
    () => h.service.submitMealBooking({ actionRef: prepared.actionRef, accountId: ACCOUNT }),
    (error) => {
      assert.ok(error instanceof MealBookingServiceError);
      assert.equal(error.reason, "identity-not-proven");
      return true;
    },
  );
  assert.equal(h.transport.posts.length, 0, "an unproven bearer never dispatches");
  assert.equal(h.ledger.get(prepared.actionRef).status, "rejected");
});

test("a readback with a different price or variant never confirms the send", async (t) => {
  // The send is accepted, but the unique readback row must carry the exact
  // approved variant and price; any difference stays an uncertainty and is
  // never claimed as a success.
  for (const bookedVariant of [{ price: "4.00" }, { id: 99 }]) {
    const h = await harness(t, { bookedAfterSend: true, bookedVariant });
    const result = await preparedMeal(h);
    h.ledger.decide(result.actionRef, "approve");
    const submit = await h.service.submitMealBooking({ actionRef: result.actionRef, accountId: ACCOUNT });
    assert.equal(submit.kind, "uncertain", JSON.stringify(bookedVariant));
    assert.equal(h.ledger.get(result.actionRef).status, "uncertain");
    assert.equal(h.calls.send, 1, "no second attempt while the outcome is uncertain");
  }
});
