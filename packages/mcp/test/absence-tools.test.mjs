// F3 absence-tool integration tests: the opt-in registration of
// kita_prepare_absence and kita_submit_absence through the shared production
// factory, the unchanged default catalog, the approval gate through the same
// private state directory and the one-shot submit with its proving readback.
// A proven missing meal module stays distinct from unclear upstream evidence.
// All data is synthetic over a FakeTransport; no real account is contacted.

import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createProductionServer } from "../dist/production-server.js";
import { absenceToolsEnabled, createProductionServices } from "../dist/production-runtime.js";
import { AbsenceService } from "../dist/absence-service.js";
import { openApprovalLedger } from "../dist/approvals.js";
import { MealService } from "../dist/meal-service.js";
import { KitaPlusClient, MemorySessionStore } from "kitaplus-client";
import { FakeTransport, makeSession, jsonResponse, NOW } from "../../client/test-support/upstream.mjs";
import { nativeConfirmationFixture } from "../test-support/native-confirmation.mjs";

// NOW is 2027-01-15T09:00 in Europe/Berlin, so the synthetic window below is
// strictly later than the local today the workflow binds to.

const KEY = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0";
const ACCOUNT = 73_451;
// The child's linked elternkonto id, deliberately different from the
// authenticated get_own account id.
const PARENT_LINK = 300;
const FROM = "2027-01-20";
const TO = "2027-01-21";
// A distinct, non-overlapping later window for the second proposal in the
// identity-namespace regression.
const TO2 = "2027-01-23";
const DEFAULT_TOOLS = [
  "kita_find_messages",
  "kita_get_attachment",
  "kita_get_meal_balance",
  "kita_get_message",
  "kita_list_events",
  "kita_list_meal_bookings",
];
const SAVE_PATH = "/abwesenheitsmeldung/saveAbwesenheit";

// The child's linked parent account (`elternkonto.id`) lives in a different
// identity namespace than the authenticated session account (the `/benutzer/
// get_own` `data.id`): the one-shot send proves the session account, while the
// linked id only associates the child, the facility and the order reads.
function child(id, vorname, idExtern, extra = {}) {
  return {
    id,
    vorname,
    idExtern,
    istVppAktiv: true,
    einrichtungId: 10,
    elternkonto: {
      id: PARENT_LINK,
      einrichtung: { id: 10, currentStammdaten: { name: "Kita Nord" } },
    },
    ...extra,
  };
}

const MILA = child(5001, "Mila", 6001);
const LEO = child(5002, "Leo", 6002);

/** One meal row per profile child; the mode shapes every window day. */
function mealRows(kinder, mode) {
  return kinder.kinder.map((entry) => ({
    kindId: entry.id,
    kindKitaPlusId: entry.idExtern,
    tage: windowDays().map((date) => ({
      datum: date,
      mahlzeitArten: [
        {
          id: 1,
          name: "Mittagessen",
          varianten: [
            mode === "unknown"
              ? { name: "Nudeln" } // absent booking field: unknown, never proof
              : mode === "booked"
                ? { name: "Nudeln", bestellung: { istAbbestellt: false } }
                : { name: "Nudeln", bestellung: null },
          ],
        },
      ],
    })),
  }));
}

function windowDays() {
  const days = [];
  // The base window plus the later window of the identity-namespace
  // regression: every synthetic day is shaped by the meal mode.
  for (let ms = Date.parse(`${FROM}T00:00:00Z`); ms <= Date.parse(`${TO2}T00:00:00Z`); ms += 86_400_000) {
    days.push(new Date(ms).toISOString().slice(0, 10));
  }
  return days;
}

/** `DD.MM.YYYY` (the sent form value) back to the strict wire date. */
function toIso(german) {
  const [day, month, year] = german.split(".");
  return `${year}-${month}-${day}`;
}

function absenceHarness(spec = {}) {
  const kinder = spec.kinder ?? { kinder: [MILA] };
  const state = {
    accountId: spec.accountId ?? ACCOUNT,
    kinder,
    reports: spec.reports ?? [],
    mealData: spec.mealData ?? mealRows(kinder, spec.mealMode ?? "free"),
    saves: [],
  };
  const transport = new FakeTransport((request) => {
    const url = new URL(request.url);
    if (url.pathname === "/benutzer/get_own") {
      return jsonResponse({ success: true, data: { id: state.accountId, vorname: "Synthetic" } });
    }
    if (url.pathname === "/benutzer/get_einrichtungen_kinder") {
      return jsonResponse(state.kinder);
    }
    if (url.pathname === "/abwesenheitsmeldung/getAbwesenheitsmeldungen") {
      return jsonResponse({ data: state.reports });
    }
    if (url.pathname === "/vpp/bestelldaten") {
      const childId = Number(url.searchParams.get("kindId"));
      return jsonResponse({
        success: true,
        data: state.mealData.filter((row) => row.kindId === childId),
      });
    }
    if (url.pathname === SAVE_PATH) {
      const form = new URLSearchParams(request.body);
      state.saves.push(form.toString());
      state.reports.push({
        id: 77,
        grund: Number(form.get("grund")),
        startdatum: toIso(form.get("startDatum")),
        enddatum: toIso(form.get("endDatum")),
        status: 3,
        kind: Number(JSON.parse(form.get("kindId"))[0]),
        einrichtung: 10,
      });
      return jsonResponse({ success: true });
    }
    return jsonResponse({ success: false, message: `unexpected path ${url.pathname}` }, 404);
  });
  const client = new KitaPlusClient({
    sessionStore: new MemorySessionStore(makeSession()),
    transport,
    now: () => NOW,
    retries: { maxRetries: 0 },
  });
  return { state, transport, client };
}

/** One state directory with the ledger the enabled server owns. */
async function harness(t, spec = {}) {
  const dir = await mkdtemp(join(tmpdir(), "kitaplus-absence-tools-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const ledger = await openApprovalLedger(dir, { now: () => NOW });
  t.after(() => ledger.close());
  const { state, transport, client } = absenceHarness(spec);
  const services = {
    calendar: null,
    messages: null,
    meals: new MealService(client, { now: () => NOW, installationKey: KEY }),
    absence: {
      service: new AbsenceService(client, ledger, { installationKey: KEY, now: () => NOW }),
      authenticatedAccountId: async () => (await client.getAccountId()).id,
    },
  };
  return { dir, state, transport, services, ledger };
}

async function connectedClient(t, services) {
  const server = createProductionServer("0.1.0-absence-test", services);
  const client = new Client({ name: "absence-tools-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

test("native absence confirmation shows the exact texts and cancel sends nothing", async (t) => {
  const h = await harness(t);
  const fixture = await nativeConfirmationFixture(t, h);
  const { client, prompts } = await fixture.connect({
    respond: () => {
      assert.equal(h.state.saves.length, 0);
      return prompts.length === 1 ? { action: "cancel" } : { action: "accept", content: { confirm: true } };
    },
  });
  const call = () => client.callTool({
    name: "kita_report_absence",
    arguments: { from: FROM, to: TO, reason: "other", reason_text: "Familientermin", comment: "Abholung privat" },
  });
  const cancelled = await call();
  assert.equal(cancelled.structuredContent?.status, "cancelled", JSON.stringify(cancelled));
  assert.equal(h.state.saves.length, 0);
  const result = await call();
  assert.equal(result.structuredContent.status, "submitted");
  assert.equal(result.structuredContent.confirmation, "sent");
  assert.equal(h.state.saves.length, 1);
  assert.equal(prompts.length, 2);
  for (const { message } of prompts) {
    assert.match(message, /Mila/);
    assert.match(message, /20\.01\. bis einschließlich 21\.01\.2027/);
    assert.match(message, /Sonstiges/);
    assert.match(message, /Familientermin/);
    assert.match(message, /Abholung privat/);
    assert.match(message, /keine aktiven Essensbuchungen/i);
  }
});

test("the absence card sends only the displayed report after a decision", async (t) => {
  const h = await harness(t);
  const fixture = await nativeConfirmationFixture(t, h, { enableCards: true });
  const { client } = await fixture.connect();
  const card = await client.callTool({ name: "kita_report_absence", arguments: {
    from: FROM, to: TO, reason: "other", reason_text: "Familientermin",
  } });
  assert.match(card._meta["kitaplus/action-card"].message, /Familientermin/);
  assert.equal(h.state.saves.length, 0);
  const answer = await client.callTool({ name: "kita_decide_action_card", arguments: {
    token: card._meta["kitaplus/action-card"].token, decision: "confirm",
  } });
  assert.equal(answer.structuredContent.status, "submitted");
  assert.match(answer.structuredContent.summary, /^Abwesenheit gemeldet\. .*Mila.*Sonstiges/);
  assert.equal(h.state.saves.length, 1);
});

function assertFailure(result) {
  assert.equal(result.isError, true);
  const failure = JSON.parse(result.content[0].text);
  assert.deepEqual(Object.keys(failure).sort(), ["action", "code", "message"]);
  assert.ok(failure.message.length > 0);
  assert.ok(failure.action === null || typeof failure.action === "string");
  return failure;
}

/** Recursively collect all object keys so raw upstream fields can be excluded. */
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

function assertNoLeakyFields(value) {
  const keys = collectKeys(value);
  for (const forbidden of [
    "raw", "accountId", "childId", "facilityId", "idExtern", "elternkonto", "kindId", "basis",
  ]) {
    assert.ok(!keys.has(forbidden), `response must not expose "${forbidden}"`);
  }
}

function assertTextMatchesStructured(result) {
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
}

// ---------------------------------------------------------------------------
// Opt-in registration and the unchanged default catalog
// ---------------------------------------------------------------------------

test("the opt-in flag parses strictly and the default services never open the ledger", async (t) => {
  assert.equal(absenceToolsEnabled({}), false);
  assert.equal(absenceToolsEnabled({ KITAPLUS_ABSENCE_TOOLS: "" }), false);
  assert.equal(absenceToolsEnabled({ KITAPLUS_ABSENCE_TOOLS: "1" }), true);
  assert.equal(absenceToolsEnabled({ KITAPLUS_ABSENCE_TOOLS: " true " }), true);
  assert.equal(absenceToolsEnabled({ KITAPLUS_ABSENCE_TOOLS: "ON" }), true);
  for (const value of ["yes", "0", "false", "2"]) {
    assert.throws(
      () => absenceToolsEnabled({ KITAPLUS_ABSENCE_TOOLS: value }),
      /KITAPLUS_ABSENCE_TOOLS/,
      `"${value}" must be refused instead of silently ignored`,
    );
  }

  const dir = await mkdtemp(join(tmpdir(), "kitaplus-absence-flag-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const readOnly = await createProductionServices({ stateDir: dir });
  assert.equal(readOnly.absence, undefined);
  assert.equal(readOnly.ledger, undefined);
  assert.equal(readOnly.authenticatedAccountId, undefined);
  assert.equal((await readdir(dir)).includes("approvals.sqlite"), false);

  const enabled = await createProductionServices({ stateDir: dir, absence: true });
  assert.ok(enabled.absence, "an explicitly enabled installation builds the absence service");
  assert.equal(typeof enabled.authenticatedAccountId, "function");
  enabled.ledger.close();
});

test("the default catalog stays exactly the six read tools", async (t) => {
  const { services } = await harness(t);
  // The same services without the absence entry keep the default catalog.
  const client = await connectedClient(t, {
    calendar: services.calendar,
    messages: services.messages,
    meals: services.meals,
  });
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), DEFAULT_TOOLS);
});

test("the enabled catalog adds exactly the two absence tools with write annotations", async (t) => {
  const { services } = await harness(t);
  const client = await connectedClient(t, services);
  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    [...DEFAULT_TOOLS, "kita_prepare_absence", "kita_submit_absence"],
  );
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  assert.deepEqual(byName.kita_prepare_absence.annotations, {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: true,
  });
  assert.deepEqual(byName.kita_submit_absence.annotations, {
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: true,
  });
  // Both descriptions point at the local approval path before any send.
  assert.match(byName.kita_prepare_absence.description, /kitaplus-mcp approve/);
  assert.match(byName.kita_submit_absence.description, /kitaplus-mcp approve/);
  assert.ok(byName.kita_prepare_absence.outputSchema);
  assert.ok(byName.kita_submit_absence.outputSchema);
});

// ---------------------------------------------------------------------------
// The full prepare / approve / submit / readback flow through the tools
// ---------------------------------------------------------------------------

test("prepare previews the proven effect and only the operator-approved proposal sends once", async (t) => {
  const { dir, state, transport, services } = await harness(t);
  const client = await connectedClient(t, services);

  const prepared = await client.callTool({
    name: "kita_prepare_absence",
    arguments: { from: FROM, to: TO, reason: "illness" },
  });
  assert.equal(prepared.isError, undefined);
  assertTextMatchesStructured(prepared);
  const preview = prepared.structuredContent;
  assert.equal(preview.status, "prepared");
  assert.match(preview.actionRef, /^[0-9a-f]{32}$/);
  assert.equal(typeof preview.expiresAt, "number");
  assert.deepEqual(preview.preview, {
    childLabel: "Mila",
    facilityName: "Kita Nord",
    fromDay: FROM,
    toDay: TO,
    reason: "illness",
    mealImpact: "no_active_bookings",
  });
  assertNoLeakyFields(prepared.structuredContent);

  // The unapproved proposal is blocked with an actionable next step and the
  // tool registration alone never wrote anything.
  const blocked = await client.callTool({
    name: "kita_submit_absence",
    arguments: { action_ref: preview.actionRef },
  });
  const failure = assertFailure(blocked);
  assert.equal(failure.code, "not_found");
  assert.match(failure.action, /kitaplus-mcp approve/);
  assert.equal(state.saves.length, 0);

  // The private operator approves through a separate ledger connection on the
  // same state directory, exactly like `kitaplus-mcp approve`.
  const operator = await openApprovalLedger(dir, { now: () => NOW });
  try {
    operator.decide(preview.actionRef, "approve");
  } finally {
    operator.close();
  }

  const submitted = await client.callTool({
    name: "kita_submit_absence",
    arguments: { action_ref: preview.actionRef },
  });
  assert.equal(submitted.isError, undefined);
  assertTextMatchesStructured(submitted);
  assert.equal(submitted.structuredContent.status, "submitted");
  assert.equal(submitted.structuredContent.confirmation, "sent");
  assert.match(submitted.structuredContent.summary, /Mila/);
  assertNoLeakyFields(submitted.structuredContent);

  // Exactly one send, proven by a readback that now carries the exact effect.
  assert.equal(
    transport.requests.filter((request) => new URL(request.url).pathname === SAVE_PATH).length,
    1,
  );
  assert.equal(state.reports.length, 1);
  assert.equal(state.reports[0].status, 3);

  // A replay of the resolved proposal reports the existing coverage and never
  // sends a second time.
  const replay = await client.callTool({
    name: "kita_submit_absence",
    arguments: { action_ref: preview.actionRef },
  });
  assert.equal(replay.isError, undefined);
  assert.equal(replay.structuredContent.status, "already-reported");
  assert.equal(state.saves.length, 1);
});

test("the send proves the authenticated session account while the child link stays separate", async (t) => {
  // The fixture child carries a linked elternkonto id (PARENT_LINK) that is
  // deliberately different from the authenticated get_own account (ACCOUNT):
  // one correct send must prove the session account and never the link id,
  // and a different authenticated bearer must never reach a POST.
  const { state, transport, services, ledger } = await harness(t);
  const client = await connectedClient(t, services);

  const prepared = await client.callTool({
    name: "kita_prepare_absence",
    arguments: { from: FROM, to: TO, reason: "illness" },
  });
  assert.equal(prepared.structuredContent.status, "prepared");
  ledger.decide(prepared.structuredContent.actionRef, "approve");

  const submitted = await client.callTool({
    name: "kita_submit_absence",
    arguments: { action_ref: prepared.structuredContent.actionRef },
  });
  assert.equal(submitted.structuredContent.status, "submitted");
  assert.equal(state.saves.length, 1);

  // The one-shot sender proved the authenticated session account with the
  // same bearer immediately before the single POST; the saved form still
  // carries exactly the one child.
  const paths = transport.requests.map((request) => new URL(request.url).pathname);
  const saveIndex = paths.indexOf(SAVE_PATH);
  assert.ok(saveIndex > 0);
  assert.equal(paths[saveIndex - 1], "/benutzer/get_own");
  const saved = new URLSearchParams(state.saves[0]);
  assert.deepEqual(JSON.parse(saved.get("kindId")), [5001]);
  assert.equal(saved.has("elternkonto"), false);

  // A different authenticated bearer submits the owner's next proposal in a
  // distinct, non-overlapping window: the identical blocked refusal answers
  // and this bearer sends nothing at all.
  const foreign = absenceHarness({ accountId: ACCOUNT + 1 });
  const foreignService = new AbsenceService(foreign.client, ledger, {
    installationKey: KEY,
    now: () => NOW,
  });
  const ownerNext = await services.absence.service.prepareAbsence({
    from: "2027-01-22",
    to: "2027-01-23",
    reason: "vacation",
  });
  assert.equal(ownerNext.kind, "prepared");
  ledger.decide(ownerNext.actionRef, "approve");
  await assert.rejects(
    () => foreignService.submitAbsence({ actionRef: ownerNext.actionRef, accountId: ACCOUNT + 1 }),
    (error) => error.name === "AbsenceServiceError" && error.reason === "blocked",
  );
  assert.equal(foreign.state.saves.length, 0);
  assert.equal(state.saves.length, 1);
});

test("an exactly covered window is reported as existing without a proposal", async (t) => {
  const { services, state } = await harness(t, {
    reports: [
      { id: 55, grund: 1, startdatum: FROM, enddatum: TO, status: 3, kind: 5001, einrichtung: 10 },
    ],
  });
  const client = await connectedClient(t, services);
  const result = await client.callTool({
    name: "kita_prepare_absence",
    arguments: { from: FROM, to: TO, reason: "illness" },
  });
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent, {
    status: "already-reported",
    children: [],
    existing: { status: "sent", fromDay: FROM, toDay: TO },
    actionRef: null,
    expiresAt: null,
    preview: null,
  });
  assert.equal(state.saves.length, 0);
});

// ---------------------------------------------------------------------------
// Missing provider module versus unclear upstream evidence
// ---------------------------------------------------------------------------

test("a proven missing meal module prepares while unclear or active evidence refuses", async (t) => {
  const noModule = await harness(t, { kinder: { kinder: [child(5001, "Mila", 6001, { istVppAktiv: false })] } });
  const client = await connectedClient(t, noModule.services);
  const prepared = await client.callTool({
    name: "kita_prepare_absence",
    arguments: { from: FROM, to: TO, reason: "illness" },
  });
  assert.equal(prepared.isError, undefined);
  assert.equal(prepared.structuredContent.preview.mealImpact, "no_meal_module");
  // The proven missing module needs no booking read at all.
  assert.equal(
    noModule.transport.requests.some((request) => new URL(request.url).pathname === "/vpp/bestelldaten"),
    false,
  );

  // An absent or unknown booking field is unclear evidence, never a cleared
  // window: preparation fails with an availability code and no proposal.
  const unclear = await harness(t, { mealMode: "unknown" });
  const unclearClient = await connectedClient(t, unclear.services);
  const unclearFailure = assertFailure(
    await unclearClient.callTool({
      name: "kita_prepare_absence",
      arguments: { from: FROM, to: TO, reason: "illness" },
    }),
  );
  assert.equal(unclearFailure.code, "upstream_unavailable");
  assert.match(unclearFailure.message, /Essensbuchungen/i);

  // An active booking is a proven business conflict the parent app must
  // resolve, never a missing module: it gets the business-conflict code.
  const booked = await harness(t, { mealMode: "booked" });
  const bookedClient = await connectedClient(t, booked.services);
  const bookedFailure = assertFailure(
    await bookedClient.callTool({
      name: "kita_prepare_absence",
      arguments: { from: FROM, to: TO, reason: "illness" },
    }),
  );
  assert.equal(bookedFailure.code, "business_conflict");
  assert.match(bookedFailure.action, /Eltern-App/);
});

// ---------------------------------------------------------------------------
// Shared child references and input validation
// ---------------------------------------------------------------------------

test("several children answer with the shared choice list and child_ref selects exactly one", async (t) => {
  const { services } = await harness(t, { kinder: { kinder: [MILA, LEO] } });
  const client = await connectedClient(t, services);

  const choice = await client.callTool({
    name: "kita_prepare_absence",
    arguments: { from: FROM, to: TO, reason: "vacation" },
  });
  assert.equal(choice.isError, undefined);
  assert.equal(choice.structuredContent.status, "child-choice-required");
  assert.deepEqual(
    choice.structuredContent.children.map((entry) => entry.label),
    ["Mila", "Leo"],
  );
  for (const entry of choice.structuredContent.children) {
    assert.match(entry.child_ref, /^[0-9a-f]{64}$/);
  }
  assertNoLeakyFields(choice.structuredContent);

  // The same opaque reference shape selects exactly one child.
  const prepared = await client.callTool({
    name: "kita_prepare_absence",
    arguments: {
      from: FROM,
      to: TO,
      reason: "vacation",
      child_ref: choice.structuredContent.children[1].child_ref,
    },
  });
  assert.equal(prepared.isError, undefined);
  assert.equal(prepared.structuredContent.status, "prepared");
  assert.equal(prepared.structuredContent.preview.childLabel, "Leo");

  // A well-formed but never issued reference is rejected, never resolved.
  const stale = await client.callTool({
    name: "kita_prepare_absence",
    arguments: { from: FROM, to: TO, reason: "vacation", child_ref: "0".repeat(64) },
  });
  assert.equal(assertFailure(stale).code, "not_found");

  // The free reason text is required for `other` and never inferred.
  const missingText = await client.callTool({
    name: "kita_prepare_absence",
    arguments: { from: FROM, to: TO, reason: "other", child_ref: choice.structuredContent.children[0].child_ref },
  });
  assert.equal(assertFailure(missingText).code, "invalid_input");
});

test("invalid windows and unknown action refs fail safely", async (t) => {
  const { services } = await harness(t);
  const client = await connectedClient(t, services);

  const invalid = await client.callTool({
    name: "kita_prepare_absence",
    arguments: { from: "2027-01-01", to: TO, reason: "illness" },
  });
  assert.equal(assertFailure(invalid).code, "invalid_input");

  const unknownRef = await client.callTool({
    name: "kita_submit_absence",
    arguments: { action_ref: "f".repeat(32) },
  });
  const failure = assertFailure(unknownRef);
  assert.equal(failure.code, "not_found");
  assert.match(failure.action, /kitaplus-mcp approve/);
});

test("a session for another account cannot submit a prepared proposal", async (t) => {
  // Two sessions share one ledger: the proposal belongs to the preparing
  // account, and the submitting path is re-proved against the same account.
  const dir = await mkdtemp(join(tmpdir(), "kitaplus-absence-foreign-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const ledger = await openApprovalLedger(dir, { now: () => NOW });
  t.after(() => ledger.close());

  const owner = absenceHarness();
  const foreign = absenceHarness({ accountId: ACCOUNT + 1 });
  const ownerService = new AbsenceService(owner.client, ledger, { installationKey: KEY, now: () => NOW });
  const foreignService = new AbsenceService(foreign.client, ledger, { installationKey: KEY, now: () => NOW });

  const prepared = await ownerService.prepareAbsence({ from: FROM, to: TO, reason: "illness" });
  assert.equal(prepared.kind, "prepared");
  ledger.decide(prepared.actionRef, "approve");

  const foreignAccountId = (await foreign.client.getAccountId()).id;
  await assert.rejects(
    () => foreignService.submitAbsence({ actionRef: prepared.actionRef, accountId: foreignAccountId }),
    (error) => error.name === "AbsenceServiceError" && error.reason === "blocked",
  );
  assert.equal(foreign.state.saves.length, 0);
  assert.equal(owner.state.saves.length, 0);
});

test("the submit tool never takes a caller-supplied account", async (t) => {
  const { services } = await harness(t);
  const client = await connectedClient(t, services);
  const result = await client.callTool({
    name: "kita_submit_absence",
    arguments: { action_ref: "f".repeat(32), accountId: ACCOUNT },
  });
  // The strict input schema rejects the unknown field before anything runs.
  assert.equal(result.isError, true);
});
