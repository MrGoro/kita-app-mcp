// F3 absence-service unit tests: input validation, the prepare refusal and
// already-reported classifications, the one-shot submit with its readback
// confirmation, typed parent-app handoffs, uncertain blocking outcomes and
// the account gates. All data is synthetic; a structural fake client stands in
// for the reviewed kitaplus-client calls and a real ApprovalLedger binds the
// proposals. No MCP tool is registered and no account is contacted.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  AbsenceService,
  AbsenceServiceError,
  MAX_ABSENCE_WINDOW_DAYS,
} from "../dist/absence-service.js";
import { ApprovalError, openApprovalLedger } from "../dist/approvals.js";
import { TransportTimeoutError } from "kitaplus-client";

const KEY = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0";
const ACCOUNT = 73_451;
const CHILD_ID = 91_001;
const EXTERNAL_ID = CHILD_ID + 4_000;
const PARENT_ID = 100;
const FACILITY_ID = 10;
// 2026-12-01 11:00 in Europe/Berlin; the workflow is date-only.
const NOW_MS = Date.UTC(2026, 11, 1, 10, 0, 0);
const FROM = "2026-12-02";
const TO = "2026-12-03";
const SRC = { endpoint: "/synthetic", method: "GET", query: {} };

function childSummary(id = CHILD_ID, vorname = "Mila", overrides = {}) {
  return {
    id,
    facilityId: FACILITY_ID,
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

function absenceReport(overrides = {}) {
  return {
    id: 55,
    reason: 1,
    startDate: FROM,
    endDate: TO,
    status: 3,
    childId: CHILD_ID,
    facilityId: FACILITY_ID,
    raw: {},
    ...overrides,
  };
}

function mealDay(date, bookingState, isCancelled = null) {
  return {
    date,
    mealTypes: [
      {
        id: 1,
        name: "Mittagessen",
        isOrderable: true,
        isCancellable: true,
        variants: [
          {
            id: 2,
            name: "Nudeln",
            price: "3.85",
            isOrderable: true,
            isCancellable: true,
            booking: bookingState === "none" ? null : { isCancelled, raw: {} },
            bookingState,
            raw: {},
          },
        ],
        raw: {},
      },
    ],
    raw: {},
  };
}

function freeDays(from, to) {
  const days = [];
  for (let ms = Date.parse(`${from}T00:00:00Z`); ms <= Date.parse(`${to}T00:00:00Z`); ms += 86_400_000) {
    days.push(mealDay(new Date(ms).toISOString().slice(0, 10), "none"));
  }
  return days;
}

async function harness(t, spec = {}) {
  const dir = await mkdtemp(join(tmpdir(), "kitaplus-absence-"));
  const ledger = await openApprovalLedger(dir, spec.clock ? { now: spec.clock } : {});
  t.after(async () => {
    ledger.close();
    await rm(dir, { recursive: true, force: true });
  });
  const calls = { account: 0, profile: 0, reports: 0, meals: 0, send: 0, sends: [], mealRequests: [] };
  const state = { reports: spec.reports ?? [], profile: spec.profile };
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
      // A deterministic read hook lets a test flip the upstream picture at an
      // exact read number (for example a stale GET window).
      const reports = typeof spec.reportsAt === "function" ? spec.reportsAt(calls.reports) : state.reports;
      return { reports, source: SRC };
    },
    async getMealOrderData(request) {
      calls.meals += 1;
      calls.mealRequests.push(request);
      return { days: spec.days ? spec.days(request) : freeDays(request.from, request.to), row: null, source: SRC };
    },
    async sendAbsenceReport(request) {
      calls.send += 1;
      calls.sends.push(request);
      spec.onSend?.(request, state);
      if (spec.sendThrows) throw spec.sendThrows;
      return { outcome: spec.sendOutcome ?? "accepted", source: SRC };
    },
  };
  const service = new AbsenceService(client, ledger, { installationKey: KEY, now: () => NOW_MS });
  return { service, ledger, calls, state, client };
}

function reasonOf(error) {
  assert.ok(error instanceof AbsenceServiceError, `expected an AbsenceServiceError, got ${error}`);
  return error.reason;
}

async function prepareAndApprove(h, request = {}) {
  const prepared = await h.service.prepareAbsence({
    from: FROM,
    to: TO,
    reason: "illness",
    ...request,
  });
  assert.equal(prepared.kind, "prepared");
  h.ledger.decide(prepared.actionRef, "approve");
  return prepared;
}

// Replicates the canonical basis so the one-shot claim can be exercised
// directly; any drift fails the already-claimed test loudly.
function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (typeof value === "object" && value !== null) {
    const result = {};
    for (const key of Object.keys(value).sort()) result[key] = canonicalize(value[key]);
    return result;
  }
  return value;
}

function basisHash() {
  const basis = {
    account: ACCOUNT,
    child: { id: CHILD_ID, externalId: EXTERNAL_ID, parentAccountId: PARENT_ID, facilityId: FACILITY_ID },
    coverage: "none",
    meal: "clear",
    from: FROM,
    to: TO,
  };
  return createHash("sha256").update(JSON.stringify(canonicalize(basis)), "utf8").digest("hex");
}

// ---------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------

test("refuses windows before today, too long or malformed before any read", async (t) => {
  const h = await harness(t);
  const bad = [
    { from: "2026-11-30", to: "2026-12-01" }, // before the local today
    { from: FROM, to: "2027-01-01" }, // more than MAX_ABSENCE_WINDOW_DAYS days
    { from: "2026-2-30", to: TO }, // not a real calendar date
    { from: TO, to: FROM }, // start after end
  ];
  for (const window of bad) {
    await assert.rejects(
      h.service.prepareAbsence({ reason: "illness", ...window }),
      (error) => reasonOf(error) === "invalid-window",
    );
  }
  // The 28-day boundary itself is valid.
  const to28 = new Date(Date.parse(`${FROM}T00:00:00Z`) + (MAX_ABSENCE_WINDOW_DAYS - 1) * 86_400_000)
    .toISOString().slice(0, 10);
  const prepared = await h.service.prepareAbsence({ reason: "illness", from: FROM, to: to28 });
  assert.equal(prepared.kind, "prepared");
  assert.equal(h.calls.send, 0);
});

test("validates semantic reasons and bounded explicit optional texts", async (t) => {
  const h = await harness(t);
  const base = { from: FROM, to: TO };
  await assert.rejects(
    h.service.prepareAbsence({ ...base, reason: "other" }),
    (error) => reasonOf(error) === "invalid-reason",
  );
  await assert.rejects(
    h.service.prepareAbsence({ ...base, reason: "illness", reasonText: "Auto" }),
    (error) => reasonOf(error) === "invalid-reason",
  );
  await assert.rejects(
    h.service.prepareAbsence({ ...base, reason: "other", reasonText: "x".repeat(201) }),
    (error) => reasonOf(error) === "malformed",
  );
  await assert.rejects(
    h.service.prepareAbsence({ ...base, reason: "illness", comment: "   " }),
    (error) => reasonOf(error) === "malformed",
  );
  await assert.rejects(
    h.service.prepareAbsence({ ...base, reason: 1 }),
    (error) => reasonOf(error) === "invalid-reason",
  );
  assert.equal(h.calls.account, 0); // validation happens before any read
});

// ---------------------------------------------------------------------------
// Prepare classifications
// ---------------------------------------------------------------------------

test("prepares one child without a meal module and reads no meals", async (t) => {
  const h = await harness(t, { profile: profileOf([childSummary(91_001, "Mila", { vppActive: false })]) });
  const prepared = await h.service.prepareAbsence({ from: FROM, to: TO, reason: "vacation" });
  assert.equal(prepared.kind, "prepared");
  assert.equal(prepared.preview.mealImpact, "no_meal_module");
  assert.equal(prepared.preview.childLabel, "Mila");
  assert.equal(prepared.preview.facilityName, "Kita Nord");
  assert.equal(h.calls.meals, 0); // no implicit meal work without a meal module

  const proposal = h.ledger.get(prepared.actionRef);
  assert.equal(proposal?.operation, "absence");
  assert.equal(proposal?.effect.kind, "absence");
  assert.equal(proposal?.effect.startDate, FROM);
  assert.equal(proposal?.effect.endDate, TO);
  assert.equal(proposal?.status, "proposed");
});

test("requires an explicit child choice when several children are visible", async (t) => {
  const h = await harness(t, {
    profile: profileOf([childSummary(91_001, "Mila"), childSummary(91_002, "Ben", { externalId: 95_002 })]),
  });
  const choices = await h.service.prepareAbsence({ from: FROM, to: TO, reason: "illness" });
  assert.equal(choices.kind, "child-choice-required");
  assert.equal(choices.children.length, 2);

  const ref = choices.children[1].child_ref;
  const prepared = await h.service.prepareAbsence({ from: FROM, to: TO, reason: "illness", childRef: ref });
  assert.equal(prepared.kind, "prepared");

  await assert.rejects(
    h.service.prepareAbsence({ from: FROM, to: TO, reason: "illness", childRef: "0".repeat(64) }),
    (error) => reasonOf(error) === "not-visible",
  );
});

test("returns already-reported for exact existing coverage", async (t) => {
  const h = await harness(t, {
    reports: [absenceReport({ startDate: "2026-12-01", endDate: "2026-12-04", status: 4 })],
  });
  const result = await h.service.prepareAbsence({ from: FROM, to: TO, reason: "illness" });
  assert.equal(result.kind, "already-reported");
  assert.deepEqual(result.existing, { status: "seen", fromDay: "2026-12-01", toDay: "2026-12-04" });
  assert.equal(h.calls.send, 0);
});

test("refuses partial overlap and unclear existing coverage", async (t) => {
  const partial = await harness(t, { reports: [absenceReport({ startDate: "2026-11-28", endDate: FROM })] });
  await assert.rejects(
    partial.service.prepareAbsence({ from: FROM, to: TO, reason: "illness" }),
    (error) => reasonOf(error) === "overlap-parent-app",
  );

  const unclear = await harness(t, { reports: [absenceReport({ status: null })] });
  await assert.rejects(
    unclear.service.prepareAbsence({ from: FROM, to: TO, reason: "illness" }),
    (error) => reasonOf(error) === "coverage-unclear",
  );
});

test("refuses active meals that could need a cancellation and unknown meal impact", async (t) => {
  const active = await harness(t, {
    days: () => [mealDay(FROM, "booked", false), mealDay(TO, "none")],
  });
  await assert.rejects(
    active.service.prepareAbsence({ from: FROM, to: TO, reason: "illness" }),
    (error) => reasonOf(error) === "meal-cancellation-needed",
  );

  // A booked variant without a usable cancellation flag is unknown impact.
  const unknownFlag = await harness(t, { days: () => [mealDay(FROM, "booked", null), mealDay(TO, "none")] });
  await assert.rejects(
    unknownFlag.service.prepareAbsence({ from: FROM, to: TO, reason: "illness" }),
    (error) => reasonOf(error) === "meal-impact-unclear",
  );

  // A missing window day is never proof of no booking.
  const missingDay = await harness(t, { days: () => [mealDay(FROM, "none")] });
  await assert.rejects(
    missingDay.service.prepareAbsence({ from: FROM, to: TO, reason: "illness" }),
    (error) => reasonOf(error) === "meal-impact-unclear",
  );
});

test("prepares with proven free meal days and the exact meal read scope", async (t) => {
  const h = await harness(t);
  const prepared = await h.service.prepareAbsence({
    from: FROM,
    to: TO,
    reason: "other",
    reasonText: "Umzug",
    comment: "Bitte bestätigen.",
  });
  assert.equal(prepared.kind, "prepared");
  assert.equal(prepared.preview.mealImpact, "no_active_bookings");
  assert.deepEqual(h.calls.mealRequests, [
    { childId: CHILD_ID, childExternalId: EXTERNAL_ID, parentAccountId: PARENT_ID, from: FROM, to: TO },
  ]);
  const proposal = h.ledger.get(prepared.actionRef);
  assert.equal(proposal?.effect.reason, "other");
  assert.equal(proposal?.effect.reasonText, "Umzug");
  assert.equal(proposal?.effect.comment, "Bitte bestätigen.");
});

// ---------------------------------------------------------------------------
// Submit: one-shot send, readback confirmation, handoffs, uncertainty
// ---------------------------------------------------------------------------

test("submits exactly once and confirms sent from a proving readback", async (t) => {
  const h = await harness(t, {
    onSend: (_request, state) => {
      state.reports = [absenceReport()];
    },
  });
  const prepared = await prepareAndApprove(h);
  const result = await h.service.submitAbsence({ actionRef: prepared.actionRef, accountId: ACCOUNT });
  assert.equal(result.kind, "submitted");
  assert.equal(result.confirmation, "sent");
  assert.equal(h.calls.send, 1);
  // The send proves the authenticated get_own account, never the child's
  // linked elternkonto id (PARENT_ID).
  assert.deepEqual(h.calls.sends[0], {
    childId: CHILD_ID,
    expectedAccountId: ACCOUNT,
    reason: "illness",
    startDate: FROM,
    endDate: TO,
  });
  assert.equal(h.ledger.get(prepared.actionRef)?.status, "confirmed");
  // No raw ids or free texts leak into the summary.
  assert.ok(!result.summary.includes(String(CHILD_ID)));
  assert.ok(!result.summary.includes(String(EXTERNAL_ID)));
});

test("confirms only a seen state and treats an unproven readback as uncertain", async (t) => {
  const seen = await harness(t, {
    onSend: (_request, state) => {
      state.reports = [absenceReport({ status: 4 })];
    },
  });
  const approved = await prepareAndApprove(seen);
  const result = await seen.service.submitAbsence({ actionRef: approved.actionRef, accountId: ACCOUNT });
  assert.equal(result.kind, "submitted");
  assert.equal(result.confirmation, "seen");

  // Accepted but no proving report in the readback stays uncertain and blocking.
  const unproven = await harness(t);
  const approved2 = await prepareAndApprove(unproven);
  const uncertain = await unproven.service.submitAbsence({ actionRef: approved2.actionRef, accountId: ACCOUNT });
  assert.equal(uncertain.kind, "uncertain");
  assert.equal(unproven.ledger.get(approved2.actionRef)?.status, "uncertain");
  // The blocking row refuses any further attempt and sends nothing again.
  await assert.rejects(
    unproven.service.submitAbsence({ actionRef: approved2.actionRef, accountId: ACCOUNT }),
    (error) => {
      assert.ok(error instanceof AbsenceServiceError);
      assert.equal(error.reason, "blocked");
      return true;
    },
  );
  assert.equal(unproven.calls.send, 1);
});

test("treats duplicated readback rows and contradictory sent/seen states as uncertain", async (t) => {
  // Two identical sent rows in either order, and any mixed sent/seen pair,
  // never confirm: only exactly one exact proof may settle the outcome.
  const cases = [
    { name: "two sent rows", statuses: [3, 3] },
    { name: "two sent rows in reverse order", statuses: [3, 3] },
    { name: "two seen rows", statuses: [4, 4] },
    { name: "sent then seen", statuses: [3, 4] },
    { name: "seen then sent", statuses: [4, 3] },
  ];
  for (const { name, statuses } of cases) {
    const h = await harness(t, {
      onSend: (_request, state) => {
        state.reports = statuses.map((status) => absenceReport({ status }));
      },
    });
    const prepared = await prepareAndApprove(h);
    const result = await h.service.submitAbsence({ actionRef: prepared.actionRef, accountId: ACCOUNT });
    assert.equal(result.kind, "uncertain", name);
    // The single POST stands; the uncertain row blocks without a second send.
    assert.equal(h.calls.send, 1, name);
    assert.equal(h.ledger.get(prepared.actionRef)?.status, "uncertain", name);
  }
});

test("stays uncertain on a timeout after dispatch and never retries", async (t) => {
  const h = await harness(t, { sendThrows: new TransportTimeoutError() });
  const prepared = await prepareAndApprove(h);
  const result = await h.service.submitAbsence({ actionRef: prepared.actionRef, accountId: ACCOUNT });
  assert.equal(result.kind, "uncertain");
  assert.equal(h.calls.send, 1);
  assert.equal(h.ledger.get(prepared.actionRef)?.status, "uncertain");
});

test("hands off a PIN or meal-cancellation requirement without a second POST", async (t) => {
  for (const [outcome, requirement] of [
    ["pin-needed", "pin"],
    ["bestellung-cancellation-needed", "meal-cancellation"],
  ]) {
    const h = await harness(t, { sendOutcome: outcome });
    const prepared = await prepareAndApprove(h);
    const result = await h.service.submitAbsence({ actionRef: prepared.actionRef, accountId: ACCOUNT });
    assert.equal(result.kind, "parent-app-required");
    assert.equal(result.requirement, requirement);
    assert.equal(h.calls.send, 1); // a documented handoff is definitely unwritten
    assert.equal(h.ledger.get(prepared.actionRef)?.status, "rejected");
  }
});

test("reports an explicit rejection as terminal", async (t) => {
  const h = await harness(t, { sendOutcome: "rejected" });
  const prepared = await prepareAndApprove(h);
  const result = await h.service.submitAbsence({ actionRef: prepared.actionRef, accountId: ACCOUNT });
  assert.equal(result.kind, "rejected");
  assert.equal(h.ledger.get(prepared.actionRef)?.status, "rejected");
});

test("requires the same authenticated account and discloses nothing for a foreign one", async (t) => {
  const h = await harness(t);
  const prepared = await prepareAndApprove(h);

  // Authenticated account differs from the submitting account: nothing is sent.
  await assert.rejects(
    h.service.submitAbsence({ actionRef: prepared.actionRef, accountId: ACCOUNT + 1 }),
    (error) => reasonOf(error) === "identity-not-proven",
  );
  assert.equal(h.calls.send, 0);

  // A second service over the same ledger, authenticated as another account:
  // the proposal is foreign, and the answer reveals neither status nor effect.
  const foreignService = new AbsenceService(
    {
      async getAccountId() {
        return { id: ACCOUNT + 1, raw: {}, source: SRC };
      },
      async getFacilitiesAndChildren() {
        return profileOf([childSummary()]);
      },
      async listAbsenceReports() {
        return { reports: [], source: SRC };
      },
      async getMealOrderData(request) {
        return { days: freeDays(request.from, request.to), row: null, source: SRC };
      },
      async sendAbsenceReport() {
        throw new Error("a foreign account must never reach the sender");
      },
    },
    h.ledger,
    { installationKey: KEY, now: () => NOW_MS },
  );
  await assert.rejects(
    foreignService.submitAbsence({ actionRef: prepared.actionRef, accountId: ACCOUNT + 1 }),
    (error) => {
      assert.ok(error instanceof AbsenceServiceError);
      assert.equal(error.reason, "blocked");
      assert.ok(!error.message.includes(prepared.actionRef));
      assert.ok(!error.message.includes("approved"));
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// Ownership privacy, the post-claim race and stale overlapping proposals
// ---------------------------------------------------------------------------

async function refusalMessage(run) {
  try {
    await run();
  } catch (error) {
    assert.equal(reasonOf(error), "blocked");
    return error.message;
  }
  assert.fail("expected a blocked refusal");
}

test("unknown, foreign-operation and foreign-account refs share one refusal", async (t) => {
  const h = await harness(t);
  const prepared = await prepareAndApprove(h);

  // A row of another operation kind in the same ledger, same account.
  const mealRow = h.ledger.prepare({
    accountId: ACCOUNT,
    childRef: "a".repeat(64),
    childName: "Mila",
    operation: "meal-booking",
    fromDay: FROM,
    toDay: TO,
    effect: { kind: "meal-booking" },
    effectBasisHash: "b".repeat(64),
  });

  const unknownMessage = await refusalMessage(() =>
    h.service.submitAbsence({ actionRef: "f".repeat(64), accountId: ACCOUNT }),
  );
  const foreignOperationMessage = await refusalMessage(() =>
    h.service.submitAbsence({ actionRef: mealRow.ref, accountId: ACCOUNT }),
  );
  // A foreign authenticated account submits the owner's prepared row.
  const foreignService = new AbsenceService(
    {
      async getAccountId() {
        return { id: ACCOUNT + 1, raw: {}, source: SRC };
      },
    },
    h.ledger,
    { installationKey: KEY, now: () => NOW_MS },
  );
  const foreignAccountMessage = await refusalMessage(() =>
    foreignService.submitAbsence({ actionRef: prepared.actionRef, accountId: ACCOUNT + 1 }),
  );

  // One identical answer: no existence, state or operation distinction.
  assert.equal(foreignOperationMessage, unknownMessage);
  assert.equal(foreignAccountMessage, unknownMessage);
  assert.ok(!unknownMessage.includes(mealRow.ref));
  assert.ok(!unknownMessage.includes("meal"));
  // The readback confirms exactly the one stored row per ref, untouched.
  assert.equal(h.ledger.get(prepared.actionRef)?.status, "approved");
  assert.equal(h.ledger.get(mealRow.ref)?.status, "proposed");
  assert.equal(h.calls.send, 0);
});

test("a conflict that appears after the claim is a definite refusal with zero writes", async (t) => {
  // Reads: 1 prepare, 2 pre-claim recheck, 3 post-claim recheck. A partial
  // overlap appears exactly at the post-claim read: nothing may be written and
  // the refusal is definite, never uncertain.
  const partial = await harness(t, {
    reportsAt: (n) => (n <= 2 ? [] : [absenceReport({ startDate: "2026-12-01", endDate: FROM })]),
  });
  const prepared = await prepareAndApprove(partial);
  await assert.rejects(
    () => partial.service.submitAbsence({ actionRef: prepared.actionRef, accountId: ACCOUNT }),
    (error) => reasonOf(error) === "overlap-parent-app",
  );
  assert.equal(partial.calls.send, 0);
  assert.equal(partial.ledger.get(prepared.actionRef)?.status, "rejected");
  // The exact repeat stays stable: the persistent overlap still refuses at
  // the pre-claim recheck and nothing is ever sent.
  await assert.rejects(
    () => partial.service.submitAbsence({ actionRef: prepared.actionRef, accountId: ACCOUNT }),
    (error) => reasonOf(error) === "coverage-unclear",
  );
  assert.equal(partial.calls.send, 0);
  assert.equal(partial.ledger.get(prepared.actionRef)?.status, "rejected");

  // The same race with a full coverage: a definite already-reported answer.
  const covered = await harness(t, { reportsAt: (n) => (n <= 2 ? [] : [absenceReport()]) });
  const prepared2 = await prepareAndApprove(covered);
  const result = await covered.service.submitAbsence({ actionRef: prepared2.actionRef, accountId: ACCOUNT });
  assert.equal(result.kind, "already-reported");
  assert.equal(covered.calls.send, 0);
  assert.equal(covered.ledger.get(prepared2.actionRef)?.status, "rejected");
});

test("a stale overlapping proposal is refused once a newer overlap confirmed", async (t) => {
  // B is prepared while overlapping A, then A confirms; B claims afterwards
  // while a stale GET still hides the confirmed report. The ledger knows: the
  // newer confirmed overlap refuses B definitely, without a second POST.
  let clock = 1_000;
  const h = await harness(t, {
    clock: () => clock,
    // Read 5 is the readback that proves A; every other read stays stale empty.
    reportsAt: (n) => (n === 5 ? [absenceReport()] : []),
  });
  const a = await prepareAndApprove(h); // read 1
  const b = await prepareAndApprove(h); // read 2, overlapping, prepared before A confirms
  clock = 2_000;
  const submitted = await h.service.submitAbsence({ actionRef: a.actionRef, accountId: ACCOUNT });
  assert.equal(submitted.kind, "submitted"); // reads 3 (pre), 4 (post), 5 (readback)
  assert.equal(h.calls.send, 1);

  const stale = await h.service.submitAbsence({ actionRef: b.actionRef, accountId: ACCOUNT });
  assert.equal(stale.kind, "rejected");
  assert.equal(h.calls.send, 1); // no second POST for the stale proposal
  assert.equal(h.ledger.get(b.actionRef)?.status, "rejected");
  // The exact repeat stays stable: the resolved row refuses again, unchanged.
  await assert.rejects(
    () => h.service.submitAbsence({ actionRef: b.actionRef, accountId: ACCOUNT }),
    (error) => reasonOf(error) === "blocked",
  );
  assert.equal(h.calls.send, 1);

  // Older confirmed rows never block permanently: an earlier confirmation
  // lets a later proposal still send exactly once.
  let olderClock = 1_000;
  const older = await harness(t, {
    clock: () => olderClock,
    // Reads 4 and 8 are the two proving readbacks; all others stay empty.
    reportsAt: (n) => (n === 4 || n === 8 ? [absenceReport()] : []),
  });
  const first = await prepareAndApprove(older); // read 1
  olderClock = 2_000;
  const firstResult = await older.service.submitAbsence({ actionRef: first.actionRef, accountId: ACCOUNT });
  assert.equal(firstResult.kind, "submitted"); // reads 2, 3, 4
  olderClock = 3_000;
  const second = await prepareAndApprove(older); // read 5
  const secondResult = await older.service.submitAbsence({ actionRef: second.actionRef, accountId: ACCOUNT });
  assert.equal(secondResult.kind, "submitted"); // reads 6, 7, 8
  assert.equal(older.calls.send, 2);
  assert.equal(older.ledger.get(second.actionRef)?.status, "confirmed");
});

test("blocks unapproved, denied and already-claimed proposals without sending", async (t) => {
  const h = await harness(t);
  const prepared = await h.service.prepareAbsence({ from: FROM, to: TO, reason: "illness" });
  await assert.rejects(
    h.service.submitAbsence({ actionRef: prepared.actionRef, accountId: ACCOUNT }),
    (error) => reasonOf(error) === "blocked",
  );

  h.ledger.decide(prepared.actionRef, "deny");
  await assert.rejects(
    h.service.submitAbsence({ actionRef: prepared.actionRef, accountId: ACCOUNT }),
    (error) => reasonOf(error) === "blocked",
  );

  // A direct one-shot claim (as another process would hold) blocks the service.
  const claimed = await prepareAndApprove(h);
  const claim = h.ledger.claim(claimed.actionRef, { accountId: ACCOUNT, effectBasisHash: basisHash() });
  assert.equal(claim.outcome, "claimed");
  const result = await h.service.submitAbsence({ actionRef: claimed.actionRef, accountId: ACCOUNT });
  assert.equal(result.kind, "blocked");
  assert.equal(result.reason, "already-claimed");
  assert.equal(h.calls.send, 0);
});

test("rechecks the situation after approval and refuses to send a changed effect", async (t) => {
  // The effect already exists before the send: report it, send nothing. The
  // approved row stays but its basis is stale, so it can never be claimed.
  const covered = await harness(t);
  const prepared = await prepareAndApprove(covered);
  covered.state.reports = [absenceReport()];
  const result = await covered.service.submitAbsence({ actionRef: prepared.actionRef, accountId: ACCOUNT });
  assert.equal(result.kind, "already-reported");
  assert.equal(covered.calls.send, 0);
  assert.equal(covered.ledger.get(prepared.actionRef)?.status, "approved");

  // The child scope changed after the approval: refuse and leave the row
  // unclaimable through its stale basis.
  let hideChild = false;
  const changed = await harness(t, {
    profile: () => profileOf(hideChild ? [] : [childSummary()]),
  });
  const prepared2 = await prepareAndApprove(changed);
  hideChild = true;
  await assert.rejects(
    changed.service.submitAbsence({ actionRef: prepared2.actionRef, accountId: ACCOUNT }),
    (error) => reasonOf(error) === "profile-changed",
  );
  assert.equal(changed.calls.send, 0);
  assert.equal(changed.ledger.get(prepared2.actionRef)?.status, "approved");
});

test("the claim gate rejects a forged basis and keeps the proposal claimable", async (t) => {
  const h = await harness(t);
  const prepared = await prepareAndApprove(h);
  assert.throws(
    () => h.ledger.claim(prepared.actionRef, { accountId: ACCOUNT, effectBasisHash: "f".repeat(64) }),
    (error) => error instanceof ApprovalError && error.reason === "stale-effect",
  );
  // The row is untouched, so the service's own fresh basis still claims once.
  const result = await h.service.submitAbsence({ actionRef: prepared.actionRef, accountId: ACCOUNT });
  assert.equal(result.kind, "uncertain"); // accepted, but no proving readback
  assert.equal(h.calls.send, 1);
  assert.equal(h.ledger.get(prepared.actionRef)?.status, "uncertain");
});
