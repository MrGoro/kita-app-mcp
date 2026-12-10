// Meal-booking-tool integration tests: the independent opt-in registration of
// kita_prepare_meal_booking and kita_submit_meal_booking through the shared
// production factory, the unchanged default catalog, the shared single ledger
// when both write flags are enabled, the approval gate through the same
// private state directory and the one-shot submit with its proving readback.
// All data is synthetic over a real KitaPlusClient with a FakeTransport; no
// real account is contacted.

import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createProductionServer } from "../dist/production-server.js";
import {
  absenceToolsEnabled,
  createProductionServices,
  mealBookingToolsEnabled,
} from "../dist/production-runtime.js";
import { AbsenceService } from "../dist/absence-service.js";
import { MealBookingService } from "../dist/meal-booking-service.js";
import { openApprovalLedger } from "../dist/approvals.js";
import { MealService } from "../dist/meal-service.js";
import { KitaPlusClient, MemorySessionStore } from "kitaplus-client";
import { FakeTransport, makeSession, jsonResponse, NOW } from "../../client/test-support/upstream.mjs";
import { nativeConfirmationFixture } from "../test-support/native-confirmation.mjs";

// NOW is 2027-01-15T09:00 in Europe/Berlin, so the synthetic order day below
// is strictly later than the local today the workflow binds to.

const KEY = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0";
const ACCOUNT = 73_451;
// The child's linked elternkonto id and its meal account, both deliberately
// different from the authenticated get_own account id.
const PARENT_LINK = 300;
const MEAL_ACCOUNT = 900;
const VPP_USER = 777;
const DAY = "2027-01-20";
const DAY2 = "2027-01-21";
const VARIANT_ID = 21;
const VARIANT_ID2 = 22;
const PRICE = "3.85";
const SEND_PATH = "/vpp/bestellungen";
const NATIVE_BOOK = "kita_book_meal";
const DEFAULT_TOOLS = [
  "kita_find_messages",
  "kita_get_attachment",
  "kita_get_meal_balance",
  "kita_get_message",
  "kita_list_events",
  "kita_list_meal_bookings",
];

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
      verpflegungskontoId: MEAL_ACCOUNT,
      einrichtung: { id: 10, currentStammdaten: { name: "Kita Nord" } },
    },
    ...extra,
  };
}

const MILA = child(5001, "Mila", 6001);
const LEO = child(5002, "Leo", 6002);

/** One variant of one meal type; the mode shapes the booking state. */
function variant(id, name, mode) {
  return {
    id,
    name,
    // `unknown` drops the exact price, so an omitted `bestellung` stays unclear
    // coverage. `omitted` keeps the proven-complete shape without `bestellung`.
    ...(mode === "unknown" ? {} : { preis: PRICE }),
    istBestellbar: true,
    // `booked` proves an active order, `free` an explicit null; `unknown` and
    // `omitted` leave the field absent.
    ...(mode === "booked"
      ? { bestellung: { istAbbestellt: false } }
      : mode === "free"
        ? { bestellung: null }
        : {}),
  };
}

/** One order-data row per profile child; the mode shapes every order day. */
function mealRows(kinder, mode) {
  return kinder.kinder.map((entry) => ({
    kindId: entry.id,
    kindKitaPlusId: entry.idExtern,
    verpflegungskonto: {
      id: MEAL_ACCOUNT,
      vppTechInfos: { synthetic: true },
      vppTechInfosSign: "synthetic-sign",
    },
    tage: [DAY, DAY2].map((date) => ({
      datum: date,
      mahlzeitArten:
        mode === "no-offer"
          ? []
          : [
              {
                id: 1,
                name: "Mittagessen",
                istBestellbar: true,
                varianten:
                  mode === "two-variants"
                    ? [variant(VARIANT_ID, "Nudeln", "free"), variant(VARIANT_ID2, "Fisch", "free")]
                    : [variant(VARIANT_ID, "Nudeln", mode)],
              },
            ],
    })),
  }));
}

function mealHarness(spec = {}) {
  const kinder = spec.kinder ?? { kinder: [MILA] };
  const state = {
    accountId: spec.accountId ?? ACCOUNT,
    kinder,
    reports: spec.reports ?? [],
    mealData: spec.mealData ?? mealRows(kinder, spec.mealMode ?? "free"),
    sends: [],
    sendResponse: spec.sendResponse ?? { success: true },
    credits: [],
  };
  const transport = new FakeTransport((request) => {
    const url = new URL(request.url);
    if (url.pathname === "/benutzer/get_own") {
      return jsonResponse({
        success: true,
        data: {
          id: state.accountId,
          vorname: "Synthetic",
          benutzerToElternkonto: [
            {
              vppBenutzerId: VPP_USER,
              istVppAktiv: true,
              elternkonto: { id: PARENT_LINK, verpflegungskontoId: MEAL_ACCOUNT, istVppAktiv: true },
            },
          ],
        },
      });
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
    if (url.pathname === "/vpp/buchungen") {
      assert.equal(url.searchParams.get("vppKontoId"), String(MEAL_ACCOUNT));
      return jsonResponse({ data: state.credits, total: state.credits.length });
    }
    if (url.pathname === SEND_PATH) {
      const form = new URLSearchParams(request.body);
      state.sends.push(form.toString());
      const [order] = JSON.parse(form.get("bestellungen"));
      const response = spec.sendResponses?.[state.sends.length - 1] ?? state.sendResponse;
      if (response.success !== true) return jsonResponse(response);
      // The accepted write is visible to the proving readback: the ordered
      // variant now carries the accepted booking or cancellation.
      if (order.istAbbestellt && spec.creditAmount) {
        state.credits.push({ id: 821, betrag: spec.creditAmount, bestellung: { id: order.id, istAbbestellt: true } });
      }
      state.mealData = state.mealData.map((row) => ({
        ...row,
        tage: row.tage.map((day) => day.datum.slice(0, 10) === order.datum ? ({
          ...day,
          mahlzeitArten: day.mahlzeitArten.map((meal) => ({
            ...meal,
            varianten: meal.varianten.map((entry) =>
              entry.id === order.varianteId ? {
                ...entry, bestellung: {
                  ...entry.bestellung, istAbbestellt: order.istAbbestellt,
                  ...(order.istAbbestellt && spec.wrongCancellationReadback ? { id: order.id + 1 } : {}),
                },
              } : entry,
            ),
          })),
        }) : day),
      }));
      return jsonResponse(response);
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
  const dir = await mkdtemp(join(tmpdir(), "kitaplus-meal-booking-tools-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const ledger = await openApprovalLedger(dir, { now: () => NOW });
  t.after(() => ledger.close());
  const { state, transport, client } = mealHarness(spec);
  const services = {
    calendar: null,
    messages: null,
    meals: new MealService(client, { now: () => NOW, installationKey: KEY }),
    mealBooking: {
      service: new MealBookingService(client, ledger, { installationKey: KEY, now: () => NOW }),
      authenticatedAccountId: async () => (await client.getAccountId()).id,
    },
  };
  if (spec.cancellation) services.mealCancellation = services.mealBooking;
  return { dir, state, transport, services, ledger };
}

async function connectedClient(t, services) {
  const server = createProductionServer("0.1.0-meal-booking-test", services);
  const client = new Client({ name: "meal-booking-tools-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

function cancellationRows() {
  const rows = mealRows({ kinder: [MILA] }, "booked");
  const meal = rows[0].tage[0].mahlzeitArten[0];
  meal.abrechnungsart = 0;
  meal.istAbbestellbar = true;
  Object.assign(meal.varianten[0], {
    istAbbestellbar: true,
    istBestellbar: false,
    bestellung: { id: 741, istAbbestellt: false, betrag: "3.50" },
  });
  return rows;
}

test("native cancellation names the original amount and confirms only the new linked credit", async (t) => {
  const h = await harness(t, { cancellation: true, mealData: cancellationRows(), creditAmount: "3.25" });
  const fixture = await nativeConfirmationFixture(t, h);
  const { client, prompts } = await fixture.connect({ respond: () => ({ action: "accept", content: { confirm: true } }) });
  const call = () => client.callTool({ name: "kita_cancel_meal", arguments: { date: DAY } });
  const result = await call();
  assert.equal(result.structuredContent?.status, "cancelled", JSON.stringify(result));
  assert.equal(result.structuredContent.credit, "3.25");
  assert.match(prompts[0].message, /Mila.*abbestellen/);
  assert.match(prompts[0].message, /Ursprünglich gebuchter Betrag 3,50 €/);
  const [form] = h.state.sends;
  const [item] = JSON.parse(new URLSearchParams(form).get("bestellungen"));
  assert.equal(item.id, 741);
  assert.equal(item.istAbbestellt, true);
  assert.equal(item.benutzerId, null);
  assert.equal(item.abbestellerId, VPP_USER);
  assert.equal(item.betrag, 3.85);
  assert.equal((await call()).structuredContent.status, "already-cancelled");
  assert.equal(h.state.sends.length, 1);
  assert.equal(prompts.length, 1);
});

test("local cancellation approval works and leaves unmatched credit unconfirmed", async (t) => {
  const h = await harness(t, { cancellation: true, mealData: cancellationRows() });
  const client = await connectedClient(t, h.services);
  const prepared = await client.callTool({ name: "kita_prepare_meal_cancellation", arguments: { date: DAY } });
  const { status, actionRef } = prepared.structuredContent;
  assert.equal(status, "prepared");
  const submit = () => client.callTool({ name: "kita_submit_meal_cancellation", arguments: { action_ref: actionRef } });
  assert.equal((await submit()).isError, true);
  assert.equal(h.state.sends.length, 0);
  h.ledger.decide(actionRef, "approve");
  const result = await submit();
  assert.equal(result.structuredContent.status, "cancelled");
  assert.equal(result.structuredContent.credit, null);
  assert.equal((await submit()).structuredContent.status, "cancelled");
  assert.equal(h.state.sends.length, 1);
});

test("a changed booking ID or a closed cancellation deadline cannot send a cancellation", async (t) => {
  for (const change of [(variant) => { variant.bestellung.id += 1; }, (variant) => { variant.istAbbestellbar = false; }]) {
    const h = await harness(t, { cancellation: true, mealData: cancellationRows() });
    const fixture = await nativeConfirmationFixture(t, h);
    const { client } = await fixture.connect({ respond: () => {
      change(h.state.mealData[0].tage[0].mahlzeitArten[0].varianten[0]);
      return { action: "accept", content: { confirm: true } };
    } });
    const result = await client.callTool({ name: "kita_cancel_meal", arguments: { date: DAY } });
    assert.equal(result.structuredContent?.status, "parent-app-required", JSON.stringify(result));
    assert.equal(h.state.sends.length, 0);
  }
});

test("a prepaid meal plan, a PIN handoff and a mismatched readback stay distinct", async (t) => {
  const packageRows = cancellationRows();
  packageRows[0].tage[0].mahlzeitArten[0].abrechnungsart = 1;
  const unsupported = await harness(t, { cancellation: true, mealData: packageRows });
  const direct = await connectedClient(t, unsupported.services);
  const preflight = await direct.callTool({ name: "kita_prepare_meal_cancellation", arguments: { date: DAY } });
  assert.equal(preflight.structuredContent.status, "parent-app-required");
  assert.equal(unsupported.state.sends.length, 0);

  for (const [spec, status] of [
    [{ sendResponse: { pinRequired: true } }, "parent-app-required"],
    [{ wrongCancellationReadback: true }, "uncertain"],
  ]) {
    const h = await harness(t, { ...spec, cancellation: true, mealData: cancellationRows() });
    const client = await connectedClient(t, h.services);
    const prepared = await client.callTool({ name: "kita_prepare_meal_cancellation", arguments: { date: DAY } });
    const ref = prepared.structuredContent.actionRef;
    h.ledger.decide(ref, "approve");
    const submit = () => client.callTool({ name: "kita_submit_meal_cancellation", arguments: { action_ref: ref } });
    const result = await submit();
    assert.equal(result.structuredContent.status, status);
    if (status === "parent-app-required") assert.equal(result.structuredContent.requirement, "pin");
    assert.equal((await submit()).isError, true);
    assert.equal(h.state.sends.length, 1);
  }
});

test("native meal confirmation presents the verified offer and asks again after a decline", async (t) => {
  const h = await harness(t);
  const fixture = await nativeConfirmationFixture(t, h);
  const { client, prompts } = await fixture.connect({
    respond: () => prompts.length === 1
      ? { action: "decline" }
      : { action: "accept", content: { confirm: true } },
  });
  const { client: direct } = await fixture.connect({ token: null });
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map(({ name }) => name).sort(), [NATIVE_BOOK, ...DEFAULT_TOOLS]);
  assert.ok(!(await direct.listTools()).tools.some(({ name }) => name === NATIVE_BOOK));

  const call = () => client.callTool({ name: NATIVE_BOOK, arguments: { date: DAY } });
  const declined = await call();
  assert.equal(declined.structuredContent?.status, "cancelled", JSON.stringify(declined));
  assert.equal(h.state.sends.length, 0);
  assert.equal((await call()).structuredContent.status, "submitted");
  assert.equal(h.state.sends.length, 1);
  assert.equal(prompts.length, 2);
  for (const prompt of prompts) {
    assert.match(prompt.message, /für Mila/);
    assert.match(prompt.message, /Nudeln/);
    assert.match(prompt.message, /20\.01\.2027/);
    assert.match(prompt.message, /3,85\s*€/);
    assert.deepEqual(prompt.requestedSchema.required, ["confirm"]);
    assert.equal(prompt.requestedSchema.properties.confirm.default, undefined);
  }
  assert.equal((await call()).structuredContent.status, "already-booked");
  assert.equal(prompts.length, 2);
});

test("the single-meal card shows a German result and keeps the pending state out of the chat", async (t) => {
  const h = await harness(t);
  const fixture = await nativeConfirmationFixture(t, h, { enableCards: true });
  const { client } = await fixture.connect();
  const { tools } = await client.listTools();
  const bookingTool = tools.find(({ name }) => name === NATIVE_BOOK);
  const uri = bookingTool._meta.ui.resourceUri;
  const [resource] = (await client.readResource({ uri })).contents;
  assert.equal(resource.mimeType, "text/html;profile=mcp-app");
  const script = /<script>([\s\S]+)<\/script>/.exec(resource.text)?.[1];
  assert.ok(script);

  const result = await client.callTool({ name: bookingTool.name, arguments: { date: DAY } });
  const { token, status } = result._meta["kitaplus/action-card"];
  assert.equal(status, "awaiting-confirmation");
  assert.match(result.content[0].text, /Freigabekarte/);
  assert.equal(result.structuredContent, undefined);
  assert.doesNotMatch(result.content[0].text, /awaiting-confirmation|Mila/);
  assert.equal(result.content[0].text.includes(token), false);
  assert.equal(h.state.sends.length, 0);
  const decision = "confirm";
  const outbound = [];
  const elements = new Map();
  const parent = { postMessage: (message) => outbound.push(JSON.parse(JSON.stringify(message))) };
  const button = {
    disabled: true,
    dataset: { decision },
    addEventListener(_type, listener) { this.click = listener; },
  };
  let receive;
  runInNewContext(script, {
    window: { parent, addEventListener: (_type, listener) => { receive = listener; } },
    document: {
      body: { offsetHeight: 160 },
      documentElement: { clientWidth: 350 },
      querySelectorAll: () => [button],
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, {});
        return elements.get(id);
      },
    },
    ResizeObserver: class { observe() {} },
    setTimeout: () => 1,
    clearTimeout: () => {},
  });
  const deliver = (data) => receive({ source: parent, data: { jsonrpc: "2.0", ...data } });
  assert.equal(outbound[0].method, "ui/initialize");
  deliver({ id: 1, result: {} });
  assert.equal(outbound[1].method, "ui/notifications/initialized");
  assert.equal(button.disabled, true);
  deliver({ method: "ui/notifications/tool-result", params: result });
  assert.match(elements.get("message").textContent, /Mila.*20\.01\.2027.*3,85 €/);
  assert.equal(button.disabled, false);
  button.click({ isTrusted: false });
  assert.equal(outbound.filter(({ method }) => method === "tools/call").length, 0);
  button.click({ isTrusted: true });
  button.click({ isTrusted: true });
  const [submission, duplicate] = outbound.filter(({ method }) => method === "tools/call");
  assert.equal(duplicate, undefined);
  assert.deepEqual(submission.params, { name: "kita_decide_action_card", arguments: { token, decision } });

  const settled = await client.callTool(submission.params);
  assert.equal(settled.structuredContent.status, "submitted");
  deliver({ id: submission.id, result: settled });
  assert.match(elements.get("status").textContent, /^Buchung bestätigt\. .*Mila.*20\.01\.2027.*3,85 €/);
  assert.equal(h.state.sends.length, 1);
});

test("the production card approves exactly the displayed days and rejects a repeat", async (t) => {
  const h = await harness(t);
  const fixture = await nativeConfirmationFixture(t, h, { enableCards: true });
  const { client } = await fixture.connect();
  const { client: otherHost } = await fixture.connect({ token: fixture.hostB });
  const prepare = () => client.callTool({ name: "kita_book_meals", arguments: { days: [{ date: DAY2 }, { date: DAY }] } });
  const decide = (client, card, decision) => client.callTool({
    name: "kita_decide_action_card",
    arguments: { token: card._meta["kitaplus/action-card"].token, decision },
  });
  const declined = await prepare();
  assert.equal((await decide(client, declined, "decline")).structuredContent.status, "decline");
  assert.equal(h.state.sends.length, 0);
  const card = await prepare();
  assert.match(card._meta["kitaplus/action-card"].message, /20\.01\.2027[\s\S]*21\.01\.2027[\s\S]*Gesamt: 7,70 €/);
  assert.equal((await decide(otherHost, card, "confirm")).isError, true);
  assert.equal(h.state.sends.length, 0);
  const results = await Promise.all([decide(client, card, "confirm"), decide(client, card, "confirm")]);
  const completed = results.find((item) => item.structuredContent.status === "completed");
  assert.deepEqual(completed?.structuredContent.days.map(({ date, status }) => [date, status]), [[DAY, "submitted"], [DAY2, "submitted"]]);
  assert.equal(completed.structuredContent.summary, "20.01.2027: Buchung bestätigt\n21.01.2027: Buchung bestätigt");
  assert.equal(results.filter((item) => item.structuredContent.status === "expired-or-replayed").length, 1);
  assert.equal(h.state.sends.length, 2);
});

test("a change to the second meal before the card decision prevents the entire week's dispatch", async (t) => {
  const h = await harness(t);
  const fixture = await nativeConfirmationFixture(t, h, { enableCards: true });
  const { client } = await fixture.connect();
  const card = await client.callTool({ name: "kita_book_meals", arguments: { days: [{ date: DAY }, { date: DAY2 }] } });
  h.state.mealData[0].tage[1].mahlzeitArten[0].varianten[0].preis = "4.00";
  const answer = await client.callTool({ name: "kita_decide_action_card", arguments: {
    token: card._meta["kitaplus/action-card"].token, decision: "confirm",
  } });
  assert.equal(answer.structuredContent.status, "blocked");
  assert.equal(h.state.sends.length, 0);
});

test("the card reports partial success and halts after a PIN requirement", async (t) => {
  const third = "2027-01-22";
  const mealData = mealRows({ kinder: [MILA] }, "free");
  mealData[0].tage.push({ ...structuredClone(mealData[0].tage[0]), datum: third });
  const h = await harness(t, { mealData, sendResponses: [{ success: true }, { pinRequired: true }] });
  const fixture = await nativeConfirmationFixture(t, h, { enableCards: true });
  const { client } = await fixture.connect();
  const card = await client.callTool({ name: "kita_book_meals", arguments: { days: [DAY, DAY2, third].map((date) => ({ date })) } });
  const answer = await client.callTool({ name: "kita_decide_action_card", arguments: {
    token: card._meta["kitaplus/action-card"].token, decision: "confirm",
  } });
  assert.equal(answer.structuredContent.status, "needs-review");
  assert.deepEqual(answer.structuredContent.days.map(({ status }) => status), ["submitted", "parent-app-required", "not-attempted"]);
  assert.equal(h.state.sends.length, 2);
});

test("the cancellation card shows the saved order and only sends on confirm", async (t) => {
  const h = await harness(t, { cancellation: true, mealData: cancellationRows() });
  const fixture = await nativeConfirmationFixture(t, h, { enableCards: true });
  const { client } = await fixture.connect();
  const card = await client.callTool({ name: "kita_cancel_meal", arguments: { date: DAY } });
  assert.match(card._meta["kitaplus/action-card"].message, /abbestellen/);
  assert.equal(h.state.sends.length, 0);
  const answer = await client.callTool({ name: "kita_decide_action_card", arguments: {
    token: card._meta["kitaplus/action-card"].token, decision: "confirm",
  } });
  assert.equal(answer.structuredContent.status, "cancelled");
  assert.match(answer.structuredContent.summary, /^Abbestellt\./);
  assert.equal(h.state.sends.length, 1);
});

test("native selection keeps the labels and references for multiple children", async (t) => {
  const h = await harness(t, { kinder: { kinder: [MILA, LEO] } });
  const fixture = await nativeConfirmationFixture(t, h);
  const { client, prompts } = await fixture.connect();
  const choice = await client.callTool({ name: NATIVE_BOOK, arguments: { date: DAY } });
  assert.equal(choice.structuredContent.status, "child-choice-required");
  assert.deepEqual(choice.structuredContent.children.map(({ label }) => label), ["Mila", "Leo"]);
  assert.ok(choice.structuredContent.children.every(({ child_ref }) => /^[0-9a-f]{64}$/.test(child_ref)));
  assert.equal(prompts.length, 0);
  assert.equal(h.state.sends.length, 0);
});

test("native continuation binds the host and arguments and concurrent replays send once", async (t) => {
  const h = await harness(t);
  const fixture = await nativeConfirmationFixture(t, h);
  const { client } = await fixture.connect({ autoFulfill: false });
  const args = { date: DAY };
  const pending = await client.callTool({ name: NATIVE_BOOK, arguments: args }, { allowInputRequired: true });
  assert.equal(pending.resultType, "input_required", JSON.stringify(pending));
  const { requestState } = pending;
  const wrongHost = await fixture.resume(NATIVE_BOOK, args, requestState, fixture.hostB);
  assert.equal(wrongHost.result?.isError, true);
  const changed = await fixture.resume(NATIVE_BOOK, { date: DAY2 }, requestState);
  assert.equal(changed.result?.isError, true);
  h.state.accountId += 1;
  const wrongAccount = await fixture.resume(NATIVE_BOOK, args, requestState);
  assert.equal(wrongAccount.result?.isError, true);
  h.state.accountId -= 1;
  const tampered = await fixture.resume(NATIVE_BOOK, args, `invalid.${requestState}`);
  assert.equal(tampered.error?.code, -32602);
  assert.equal(h.state.sends.length, 0);

  const calls = await Promise.all([
    fixture.resume(NATIVE_BOOK, args, requestState),
    fixture.resume(NATIVE_BOOK, args, requestState),
  ]);
  assert.equal(calls.filter(({ result }) => result?.structuredContent?.status === "submitted").length, 1);
  assert.equal(h.state.sends.length, 1);
});

test("a price change after the native prompt prevents any POST", async (t) => {
  const h = await harness(t);
  const fixture = await nativeConfirmationFixture(t, h);
  const { client } = await fixture.connect({ autoFulfill: false });
  const args = { date: DAY };
  const pending = await client.callTool({ name: NATIVE_BOOK, arguments: args }, { allowInputRequired: true });
  assert.equal(pending.resultType, "input_required");
  for (const row of h.state.mealData) {
    for (const day of row.tage) {
      for (const mealType of day.mahlzeitArten) {
        for (const variant of mealType.varianten) variant.preis = "4.00";
      }
    }
  }
  const attempted = await fixture.resume(NATIVE_BOOK, args, pending.requestState);
  assert.equal(attempted.result?.isError, true);
  assert.equal(h.state.sends.length, 0);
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

test("the meal opt-in flag parses strictly and the default services never open the ledger", async (t) => {
  assert.equal(mealBookingToolsEnabled({}), false);
  assert.equal(mealBookingToolsEnabled({ KITAPLUS_MEAL_BOOKING_TOOLS: "" }), false);
  assert.equal(mealBookingToolsEnabled({ KITAPLUS_MEAL_BOOKING_TOOLS: "1" }), true);
  assert.equal(mealBookingToolsEnabled({ KITAPLUS_MEAL_BOOKING_TOOLS: " true " }), true);
  assert.equal(mealBookingToolsEnabled({ KITAPLUS_MEAL_BOOKING_TOOLS: "ON" }), true);
  for (const value of ["yes", "0", "false", "2"]) {
    assert.throws(
      () => mealBookingToolsEnabled({ KITAPLUS_MEAL_BOOKING_TOOLS: value }),
      /KITAPLUS_MEAL_BOOKING_TOOLS/,
      `"${value}" must be refused instead of silently ignored`,
    );
  }
  // The two opt-ins are independent: neither flag affects the other.
  assert.equal(absenceToolsEnabled({ KITAPLUS_MEAL_BOOKING_TOOLS: "1" }), false);
  assert.equal(mealBookingToolsEnabled({ KITAPLUS_ABSENCE_TOOLS: "1" }), false);

  const dir = await mkdtemp(join(tmpdir(), "kitaplus-meal-flag-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const readOnly = await createProductionServices({ stateDir: dir });
  assert.equal(readOnly.mealBooking, undefined);
  assert.equal(readOnly.ledger, undefined);
  assert.equal(readOnly.authenticatedAccountId, undefined);
  assert.equal((await readdir(dir)).includes("approvals.sqlite"), false);

  const mealOnly = await createProductionServices({ stateDir: dir, mealBooking: true });
  assert.ok(mealOnly.mealBooking, "an explicitly enabled installation builds the meal-booking service");
  assert.equal(mealOnly.absence, undefined);
  assert.equal(typeof mealOnly.authenticatedAccountId, "function");
  mealOnly.ledger.close();

  // Both flags share the one ledger of the same state directory: exactly one
  // storage file and both services on one ledger instance.
  const both = await createProductionServices({ stateDir: dir, absence: true, mealBooking: true });
  assert.ok(both.absence && both.mealBooking && both.ledger);
  assert.equal(
    (await readdir(dir)).filter((name) => name === "approvals.sqlite").length,
    1,
    "both opt-ins share the single ledger file",
  );
  both.ledger.close();
});

test("the default catalog stays exactly the six read tools", async (t) => {
  const { services } = await harness(t);
  // The same services without the meal-booking entry keep the default catalog.
  const client = await connectedClient(t, {
    calendar: services.calendar,
    messages: services.messages,
    meals: services.meals,
  });
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), DEFAULT_TOOLS);
});

test("the enabled catalog adds exactly the two meal tools with write annotations", async (t) => {
  const { services } = await harness(t);
  const client = await connectedClient(t, services);
  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    [...DEFAULT_TOOLS, "kita_prepare_meal_booking", "kita_submit_meal_booking"],
  );
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  assert.deepEqual(byName.kita_prepare_meal_booking.annotations, {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: true,
  });
  assert.deepEqual(byName.kita_submit_meal_booking.annotations, {
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: true,
  });
  // Both descriptions point at the local approval path before any send.
  assert.match(byName.kita_prepare_meal_booking.description, /kitaplus-mcp approve/);
  assert.match(byName.kita_submit_meal_booking.description, /kitaplus-mcp approve/);
  assert.ok(byName.kita_prepare_meal_booking.outputSchema);
  assert.ok(byName.kita_submit_meal_booking.outputSchema);
});

test("the independent absence opt-in keeps its own two tools", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "kitaplus-absence-only-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const ledger = await openApprovalLedger(dir, { now: () => NOW });
  t.after(() => ledger.close());
  const { client } = mealHarness();
  // The same services with only the absence entry: no meal tools at all.
  const absenceOnly = {
    calendar: null,
    messages: null,
    meals: new MealService(client, { now: () => NOW, installationKey: KEY }),
    absence: {
      service: new AbsenceService(client, ledger, { installationKey: KEY, now: () => NOW }),
      authenticatedAccountId: async () => (await client.getAccountId()).id,
    },
  };
  const mcp = await connectedClient(t, absenceOnly);
  const { tools } = await mcp.listTools();
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    [...DEFAULT_TOOLS, "kita_prepare_absence", "kita_submit_absence"],
  );
});

// ---------------------------------------------------------------------------
// The full prepare / approve / submit / readback flow through the tools
// ---------------------------------------------------------------------------

test("prepare previews the proven effect and only the operator-approved proposal sends once", async (t) => {
  const { dir, state, transport, services } = await harness(t);
  const client = await connectedClient(t, services);

  const prepared = await client.callTool({
    name: "kita_prepare_meal_booking",
    arguments: { date: DAY },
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
    date: DAY,
    mealTypeName: "Mittagessen",
    variantName: "Nudeln",
    price: PRICE,
    reordersCancelledPrior: false,
  });
  assertNoLeakyFields(prepared.structuredContent);

  // The unapproved proposal is blocked with an actionable next step and the
  // tool registration alone never wrote anything.
  const blocked = await client.callTool({
    name: "kita_submit_meal_booking",
    arguments: { action_ref: preview.actionRef },
  });
  const failure = assertFailure(blocked);
  assert.equal(failure.code, "not_found");
  assert.match(failure.action, /kitaplus-mcp approve/);
  assert.equal(state.sends.length, 0);

  // The private operator approves through a separate ledger connection on the
  // same state directory, exactly like `kitaplus-mcp approve`.
  const operator = await openApprovalLedger(dir, { now: () => NOW });
  try {
    operator.decide(preview.actionRef, "approve");
  } finally {
    operator.close();
  }

  const submitted = await client.callTool({
    name: "kita_submit_meal_booking",
    arguments: { action_ref: preview.actionRef },
  });
  assert.equal(submitted.isError, undefined);
  assertTextMatchesStructured(submitted);
  assert.equal(submitted.structuredContent.status, "submitted");
  assert.equal(submitted.structuredContent.reason, null);
  assert.equal(submitted.structuredContent.requirement, null);
  assert.match(submitted.structuredContent.summary, /Mila/);
  assertNoLeakyFields(submitted.structuredContent);

  // Exactly one send, proven by a readback that now carries the exact effect.
  assert.equal(
    transport.requests.filter((request) => new URL(request.url).pathname === SEND_PATH).length,
    1,
  );
  assert.equal(state.sends.length, 1);
  const form = new URLSearchParams(state.sends[0]);
  assert.equal(form.get("kindId"), String(MILA.id));
  assert.equal(form.get("elternkontoId"), String(PARENT_LINK));
  assert.equal(JSON.parse(form.get("bestellungen"))[0].varianteId, VARIANT_ID);

  // A replay of the confirmed proposal reports the confirmed state and never
  // sends a second time.
  const replay = await client.callTool({
    name: "kita_submit_meal_booking",
    arguments: { action_ref: preview.actionRef },
  });
  assert.equal(replay.isError, undefined);
  assert.equal(replay.structuredContent.status, "submitted");
  assert.match(replay.structuredContent.summary, /bereits bestätigt/);
  assert.equal(state.sends.length, 1);
});

test("the send proves the authenticated session account and one POST carries the exact order", async (t) => {
  const { state, transport, services, ledger } = await harness(t);
  const client = await connectedClient(t, services);

  const prepared = await client.callTool({
    name: "kita_prepare_meal_booking",
    arguments: { date: DAY },
  });
  assert.equal(prepared.structuredContent.status, "prepared");
  ledger.decide(prepared.structuredContent.actionRef, "approve");

  const submitted = await client.callTool({
    name: "kita_submit_meal_booking",
    arguments: { action_ref: prepared.structuredContent.actionRef },
  });
  assert.equal(submitted.structuredContent.status, "submitted");
  assert.equal(state.sends.length, 1);

  // The one-shot sender proved the authenticated session account with the
  // same bearer immediately before the single POST.
  const paths = transport.requests.map((request) => new URL(request.url).pathname);
  const sendIndex = paths.indexOf(SEND_PATH);
  assert.ok(sendIndex > 0);
  assert.equal(paths[sendIndex - 1], "/benutzer/get_own");
});

test("several children answer with the choice list and child_ref selects exactly one", async (t) => {
  const { services } = await harness(t, { kinder: { kinder: [MILA, LEO] } });
  const client = await connectedClient(t, services);

  const choice = await client.callTool({
    name: "kita_prepare_meal_booking",
    arguments: { date: DAY },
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
    name: "kita_prepare_meal_booking",
    arguments: { date: DAY, child_ref: choice.structuredContent.children[1].child_ref },
  });
  assert.equal(prepared.isError, undefined);
  assert.equal(prepared.structuredContent.status, "prepared");
  assert.equal(prepared.structuredContent.preview.childLabel, "Leo");

  // A well-formed but never issued reference is rejected, never resolved.
  const stale = await client.callTool({
    name: "kita_prepare_meal_booking",
    arguments: { date: DAY, child_ref: "0".repeat(64) },
  });
  assert.equal(assertFailure(stale).code, "not_found");
});

test("several orderable variants answer with the choice list and variant_ref selects exactly one", async (t) => {
  const { services, state } = await harness(t, { mealMode: "two-variants" });
  const client = await connectedClient(t, services);

  const choice = await client.callTool({
    name: "kita_prepare_meal_booking",
    arguments: { date: DAY },
  });
  assert.equal(choice.isError, undefined);
  assert.equal(choice.structuredContent.status, "variant-choice-required");
  assert.equal(choice.structuredContent.date, DAY);
  assert.deepEqual(
    choice.structuredContent.variants.map((entry) => entry.label),
    ["Nudeln", "Fisch"],
  );
  for (const entry of choice.structuredContent.variants) {
    assert.match(entry.variant_ref, /^[0-9a-f]{64}$/);
    assert.equal(entry.mealTypeName, "Mittagessen");
    assert.equal(entry.price, PRICE);
  }
  assertNoLeakyFields(choice.structuredContent);

  // The chosen variant becomes the one approvable effect.
  const prepared = await client.callTool({
    name: "kita_prepare_meal_booking",
    arguments: { date: DAY, variant_ref: choice.structuredContent.variants[1].variant_ref },
  });
  assert.equal(prepared.isError, undefined);
  assert.equal(prepared.structuredContent.status, "prepared");
  assert.equal(prepared.structuredContent.preview.variantName, "Fisch");

  // A well-formed but never issued reference is refused, never resolved.
  const stale = await client.callTool({
    name: "kita_prepare_meal_booking",
    arguments: { date: DAY, variant_ref: "0".repeat(64) },
  });
  assert.equal(assertFailure(stale).code, "invalid_input");
  assert.equal(state.sends.length, 0);
});

// ---------------------------------------------------------------------------
// Definite refusals and handoffs
// ---------------------------------------------------------------------------

test("an existing active booking is reported directly without a proposal", async (t) => {
  const { services, state } = await harness(t, { mealMode: "booked" });
  const client = await connectedClient(t, services);
  const result = await client.callTool({
    name: "kita_prepare_meal_booking",
    arguments: { date: DAY },
  });
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent, {
    status: "already-booked",
    children: [],
    date: null,
    variants: [],
    existing: { date: DAY, mealTypeName: "Mittagessen", variantName: "Nudeln", price: PRICE },
    actionRef: null,
    expiresAt: null,
    preview: null,
  });
  assert.equal(state.sends.length, 0);
});

test("an overlapping absence, a day without offers and unclear states refuse safely", async (t) => {
  const blocked = await harness(t, {
    reports: [{ id: 55, grund: 1, startdatum: DAY, enddatum: DAY, status: 3, kind: 5001, einrichtung: 10 }],
  });
  const blockedClient = await connectedClient(t, blocked.services);
  const blockedFailure = assertFailure(
    await blockedClient.callTool({ name: "kita_prepare_meal_booking", arguments: { date: DAY } }),
  );
  assert.equal(blockedFailure.code, "business_conflict");
  assert.match(blockedFailure.action, /Eltern-App/);
  assert.equal(blocked.state.sends.length, 0);

  const noOffer = await harness(t, { mealMode: "no-offer" });
  const noOfferClient = await connectedClient(t, noOffer.services);
  const noOfferFailure = assertFailure(
    await noOfferClient.callTool({ name: "kita_prepare_meal_booking", arguments: { date: DAY } }),
  );
  assert.equal(noOfferFailure.code, "business_conflict");

  // A variant without the completeness proof (exact price) leaves an absent
  // booking field as unclear evidence, never proof of a free day: preparation
  // fails with an availability code and no proposal.
  const unclear = await harness(t, { mealMode: "unknown" });
  const unclearClient = await connectedClient(t, unclear.services);
  const unclearFailure = assertFailure(
    await unclearClient.callTool({ name: "kita_prepare_meal_booking", arguments: { date: DAY } }),
  );
  assert.equal(unclearFailure.code, "upstream_unavailable");
  assert.equal(unclear.state.sends.length, 0);
});

test("an omitted bestellung on a complete variant is unbooked and prepares cleanly", async (t) => {
  // The proven production shape omits `bestellung` on every unbooked day: on a
  // complete, orderable variant that absence reads as unbooked, so preparation
  // yields a proposal without ever dispatching — including the read-to-write
  // handoff the tools instruct: the canonical child_ref that
  // kita_list_meal_bookings lists must select exactly this child in
  // kita_prepare_meal_booking.
  const { services, state } = await harness(t, {
    mealMode: "omitted",
    kinder: { kinder: [MILA, LEO] },
  });
  const client = await connectedClient(t, services);

  const listed = await client.callTool({
    name: "kita_list_meal_bookings",
    arguments: { from: DAY, to: DAY },
  });
  assert.equal(listed.isError, undefined);
  assert.equal(listed.structuredContent.children[0].label, "Mila");
  const milaRef = listed.structuredContent.children[0].child_ref;
  assert.match(milaRef, /^[0-9a-f]{64}$/);

  const prepared = await client.callTool({
    name: "kita_prepare_meal_booking",
    arguments: { date: DAY, child_ref: milaRef },
  });
  assert.equal(prepared.isError, undefined);
  assert.equal(prepared.structuredContent.status, "prepared");
  assert.equal(prepared.structuredContent.preview.childLabel, "Mila");
  assert.equal(state.sends.length, 0, "preparation is side-effect free");
});

test("a required PIN ends as parent-app-required and never retries the send", async (t) => {
  const { services, state, ledger } = await harness(t, { sendResponse: { pinRequired: true } });
  const client = await connectedClient(t, services);

  const prepared = await client.callTool({
    name: "kita_prepare_meal_booking",
    arguments: { date: DAY },
  });
  ledger.decide(prepared.structuredContent.actionRef, "approve");

  const submitted = await client.callTool({
    name: "kita_submit_meal_booking",
    arguments: { action_ref: prepared.structuredContent.actionRef },
  });
  assert.equal(submitted.isError, undefined);
  assert.equal(submitted.structuredContent.status, "parent-app-required");
  assert.equal(submitted.structuredContent.requirement, "pin");
  assert.match(submitted.structuredContent.summary, /PIN/);
  // Exactly one POST went out and no second attempt followed.
  assert.equal(state.sends.length, 1);

  const again = await client.callTool({
    name: "kita_submit_meal_booking",
    arguments: { action_ref: prepared.structuredContent.actionRef },
  });
  assert.equal(assertFailure(again).code, "not_found");
  assert.equal(state.sends.length, 1);
});

test("an unrecognized send answer stays uncertain and blocking", async (t) => {
  const { services, state, ledger } = await harness(t, { sendResponse: { undocumented: true } });
  const client = await connectedClient(t, services);

  const prepared = await client.callTool({
    name: "kita_prepare_meal_booking",
    arguments: { date: DAY },
  });
  ledger.decide(prepared.structuredContent.actionRef, "approve");

  const submitted = await client.callTool({
    name: "kita_submit_meal_booking",
    arguments: { action_ref: prepared.structuredContent.actionRef },
  });
  assert.equal(submitted.isError, undefined);
  assert.equal(submitted.structuredContent.status, "uncertain");
  assert.equal(state.sends.length, 1);

  // The uncertain proposal stays blocking: no second send is ever possible.
  const again = await client.callTool({
    name: "kita_submit_meal_booking",
    arguments: { action_ref: prepared.structuredContent.actionRef },
  });
  assert.equal(assertFailure(again).code, "not_found");
  assert.equal(state.sends.length, 1);
});

// ---------------------------------------------------------------------------
// Input validation and the account gate
// ---------------------------------------------------------------------------

test("invalid dates and unknown action refs fail safely", async (t) => {
  const { services } = await harness(t);
  const client = await connectedClient(t, services);

  const past = await client.callTool({
    name: "kita_prepare_meal_booking",
    arguments: { date: "2027-01-01" },
  });
  assert.equal(assertFailure(past).code, "invalid_input");

  const malformed = await client.callTool({
    name: "kita_prepare_meal_booking",
    arguments: { date: "20.01.2027" },
  });
  assert.equal(malformed.isError, true);

  const unknownRef = await client.callTool({
    name: "kita_submit_meal_booking",
    arguments: { action_ref: "f".repeat(32) },
  });
  const failure = assertFailure(unknownRef);
  assert.equal(failure.code, "not_found");
  assert.match(failure.action, /kitaplus-mcp approve/);
});

test("the submit tool never takes a caller-supplied account", async (t) => {
  const { services } = await harness(t);
  const client = await connectedClient(t, services);
  const result = await client.callTool({
    name: "kita_submit_meal_booking",
    arguments: { action_ref: "f".repeat(32), accountId: ACCOUNT },
  });
  // The strict input schema rejects the unknown field before anything runs.
  assert.equal(result.isError, true);
});

test("a session for another account cannot submit a prepared proposal", async (t) => {
  // Two sessions share one ledger: the proposal belongs to the preparing
  // account, and the submitting path is re-proved against the same account.
  const dir = await mkdtemp(join(tmpdir(), "kitaplus-meal-foreign-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const ledger = await openApprovalLedger(dir, { now: () => NOW });
  t.after(() => ledger.close());

  const owner = mealHarness();
  const foreign = mealHarness({ accountId: ACCOUNT + 1 });
  const ownerService = new MealBookingService(owner.client, ledger, { installationKey: KEY, now: () => NOW });
  const foreignService = new MealBookingService(foreign.client, ledger, { installationKey: KEY, now: () => NOW });

  const prepared = await ownerService.prepareMealBooking({ date: DAY });
  assert.equal(prepared.kind, "prepared");
  ledger.decide(prepared.actionRef, "approve");

  const foreignAccountId = (await foreign.client.getAccountId()).id;
  await assert.rejects(
    () => foreignService.submitMealBooking({ actionRef: prepared.actionRef, accountId: foreignAccountId }),
    (error) => error.name === "MealBookingServiceError" && error.reason === "blocked",
  );
  assert.equal(foreign.state.sends.length, 0);
  assert.equal(owner.state.sends.length, 0);
});
