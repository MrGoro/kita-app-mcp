// F2 approval-boundary tests: the local human approval ledger, the interactive
// CLI approval through a real PTY, cross-process claim atomicity, restart after
// claim and the negative cases that must never allow a second write. All data
// is synthetic and scoped to this repository; no account is contacted and the
// read-only services never open the approval storage.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ApprovalError,
  openApprovalLedger,
  renderApprovalSummary,
  renderOperationPreview,
} from "../dist/approvals.js";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const PROBE = fileURLToPath(new URL("../test-support/approve-probe.py", import.meta.url));
const WORKER = fileURLToPath(new URL("../test-support/claim-worker.mjs", import.meta.url));

const BASIS = "a".repeat(64);
const OTHER_BASIS = "b".repeat(64);
const ACCOUNT = "73451";

function proposalInput(overrides = {}) {
  return {
    accountId: ACCOUNT,
    childRef: "child-mila",
    childName: "Mila",
    operation: "absence",
    fromDay: "2026-12-10",
    toDay: "2026-12-10",
    effect: { kind: "absence", category: "krank" },
    effectBasisHash: BASIS,
    cost: null,
    sideEffects: [],
    ...overrides,
  };
}

async function withLedger(t, run, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), "kitaplus-approvals-"));
  const ledger = await openApprovalLedger(dir, options);
  t.after(async () => {
    ledger.close();
    await rm(dir, { recursive: true, force: true });
  });
  return run({ dir, ledger });
}

function reasonOf(error) {
  assert.ok(error instanceof ApprovalError, `expected an ApprovalError, got ${error}`);
  return error.reason;
}

function expectRejection(work, reason) {
  assert.throws(work, (error) => reasonOf(error) === reason, `expected reason "${reason}"`);
}

function runProcess(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

// ---------------------------------------------------------------------------
// Prepare and safe reads
// ---------------------------------------------------------------------------

test("prepare binds account, child, operation, exact effect and expiry", async (t) => {
  await withLedger(t, async ({ dir, ledger }) => {
    const prepared = ledger.prepare(proposalInput({
      cost: "3,50 €",
      sideEffects: ["Essensbestellung am 10.12. wird storniert"],
    }));
    assert.equal(prepared.status, "proposed");
    assert.equal(prepared.accountId, ACCOUNT);
    assert.equal(prepared.operation, "absence");
    assert.equal(prepared.fromDay, "2026-12-10");
    assert.equal(prepared.toDay, "2026-12-10");
    assert.deepEqual(prepared.effect, { kind: "absence", category: "krank" });
    assert.equal(
      prepared.effectHash,
      createHash("sha256").update(JSON.stringify({ category: "krank", kind: "absence" }), "utf8").digest("hex"),
      "the effect hash covers the canonical effect contents",
    );
    assert.ok(prepared.expiresAt > prepared.createdAt);
    assert.equal(ledger.get(prepared.ref)?.status, "proposed");
    assert.equal(ledger.get("no-such-ref"), null);

    // The database stays private to the application user.
    const dirInfo = await stat(dir);
    assert.equal(dirInfo.mode & 0o077, 0);
    const dbInfo = await stat(join(dir, "approvals.sqlite"));
    assert.equal(dbInfo.mode & 0o077, 0);
  });
});

test("malformed proposals are rejected before anything is stored", async (t) => {
  await withLedger(t, async ({ ledger }) => {
    const bad = [
      proposalInput({ fromDay: "2026-13-10" }),
      proposalInput({ toDay: "2026-12-9" }),
      proposalInput({ fromDay: "2026-12-11", toDay: "2026-12-10" }),
      proposalInput({ effectBasisHash: "not-a-hash" }),
      proposalInput({ operation: "Absence!" }),
      proposalInput({ effect: null }),
      proposalInput({ accountId: " " }),
    ];
    for (const input of bad) {
      assert.throws(
        () => ledger.prepare(input),
        (error) => reasonOf(error) === "invalid",
        `expected an invalid rejection for ${JSON.stringify(input)}`,
      );
    }
    assert.equal(ledger.get("no-such-ref"), null);
  });
});

test("pure prepare calls coexist, including overlapping proposals", async (t) => {
  await withLedger(t, async ({ ledger }) => {
    const first = ledger.prepare(proposalInput({ operation: "absence" }));
    const second = ledger.prepare(proposalInput({ operation: "meal-booking", effect: { kind: "meal-booking" } }));
    assert.notEqual(first.ref, second.ref);
    assert.equal(ledger.get(first.ref)?.status, "proposed");
    assert.equal(ledger.get(second.ref)?.status, "proposed");
  });
});

// ---------------------------------------------------------------------------
// The interactive CLI approval through a real PTY
// ---------------------------------------------------------------------------

test("the real CLI approves one exact proposal through a terminal, once", { timeout: 30_000 }, async (t) => {
  await withLedger(t, async ({ dir, ledger }) => {
    const prepared = ledger.prepare(proposalInput({
      childName: "Mi\u001b[31mla",
      cost: "3,50 €",
      sideEffects: ["Essensbestellung am 10.12. wird storniert"],
    }));

    const probe = await runProcess("python3", [PROBE, process.execPath, CLI, dir, prepared.ref, "Ja\n"]);
    assert.equal(probe.code, 0, probe.stderr);
    const result = JSON.parse(probe.stdout);
    assert.equal(result.code, 0, result.stderr);
    assert.ok(result.sent, "the probe reached the Ja/Nein prompt");
    // stdout runs through the terminal, so line endings are CRLF there.
    const terminal = result.terminal.replace(/\r\n/g, "\n");
    const decided = JSON.parse(terminal.slice(terminal.indexOf('{\n  "ref"')));
    assert.deepEqual(
      Object.keys(decided).sort(),
      ["ref", "status"],
      "after a decision only the ref and the status are reported",
    );
    assert.equal(decided.status, "approved");

    // The stable summary shows the actual child, dates, cost and side effects.
    // The control characters in the supplied name were stripped at prepare
    // time, so the display carries the sanitized name and no escape sequence.
    // Readline's own cursor codes may follow; they come from the trusted
    // prompter, never from stored proposal content.
    const escIndex = terminal.indexOf("\u001b");
    const summarySection = escIndex === -1 ? terminal : terminal.slice(0, escIndex);
    assert.doesNotMatch(summarySection, /\u001b/);
    assert.match(summarySection, /Kind: Mi\[31mla \(child-mila\)/);
    assert.match(summarySection, /Zeitraum: 2026-12-10 bis 2026-12-10 \(inklusive\)/);
    assert.match(summarySection, /Kosten: 3,50 €/);
    assert.match(summarySection, /Essensbestellung am 10\.12\. wird storniert/);
    // The proposed effect stays displayed complete for the human decision.
    assert.match(summarySection, /"kind":"absence"/);
    // Raw ANSI or bidi controls never reach the display; the injected
    // sequence appears only as inert text, never as a control byte.
    assert.doesNotMatch(summarySection, /[\u0080-\u009F\u202A-\u202E]/);

    // The decision is final: a replay through a terminal reports ref and
    // status without prompting and without deciding again.
    const again = await runProcess("python3", [PROBE, process.execPath, CLI, dir, prepared.ref, "Nein\n"]);
    const replay = JSON.parse(again.stdout);
    assert.equal(replay.code, 0, replay.stderr);
    assert.ok(!replay.sent, "a decided proposal never prompts again");
    const replayTerm = replay.terminal.replace(/\r\n/g, "\n");
    const reported = JSON.parse(replayTerm.slice(replayTerm.indexOf('{\n  "ref"')));
    assert.deepEqual(reported, { ref: prepared.ref, status: "approved" });
    assert.equal(ledger.get(prepared.ref)?.status, "approved");
  });
});

test("the real CLI records a human denial through a terminal", { timeout: 30_000 }, async (t) => {
  await withLedger(t, async ({ dir, ledger }) => {
    const prepared = ledger.prepare(proposalInput());
    const probe = await runProcess("python3", [PROBE, process.execPath, CLI, dir, prepared.ref, "Nein\n"]);
    assert.equal(probe.code, 0, probe.stderr);
    const result = JSON.parse(probe.stdout);
    assert.equal(result.code, 0, result.stderr);
    const terminal = result.terminal.replace(/\r\n/g, "\n");
    const decided = JSON.parse(terminal.slice(terminal.indexOf('{\n  "ref"')));
    assert.deepEqual(decided, { ref: prepared.ref, status: "denied" });
    assert.equal(ledger.get(prepared.ref)?.status, "denied");
  });
});

test("only an explicit Ja or Nein decides; any other answer leaves the proposal pending", { timeout: 30_000 }, async (t) => {
  await withLedger(t, async ({ dir, ledger }) => {
    const prepared = ledger.prepare(proposalInput());
    const probe = await runProcess("python3", [PROBE, process.execPath, CLI, dir, prepared.ref, "Vielleicht\n"]);
    assert.equal(probe.code, 0, probe.stderr);
    const result = JSON.parse(probe.stdout);
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /Ja oder Nein/);
    // The candidate stays pending: no decision, no claim.
    assert.equal(ledger.get(prepared.ref)?.status, "proposed");
    assert.equal(ledger.get(prepared.ref)?.decidedAt, null);
    assert.equal(ledger.get(prepared.ref)?.claimedAt, null);
  });
});

test("approve without a terminal fails closed before the ledger is opened", async (t) => {
  await withLedger(t, async ({ dir, ledger }) => {
    const prepared = ledger.prepare(proposalInput());
    const child = spawn(process.execPath, [CLI, "approve", "--ref", prepared.ref, "--state-dir", dir]);
    child.stdin.end();
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const code = await new Promise((resolve) => child.on("close", resolve));
    assert.equal(code, 1);
    assert.match(stderr, /interaktives Terminal/);
    // The summary is never read from the ledger nor printed without a
    // visible terminal, and the proposal stays undecided.
    assert.equal(stdout, "");
    assert.equal(ledger.get(prepared.ref)?.status, "proposed");
    assert.equal(ledger.get(prepared.ref)?.decidedAt, null);
  });
});

// ---------------------------------------------------------------------------
// Claim rejections: no submit, no status change in any negative case
// ---------------------------------------------------------------------------

test("claim rejects unapproved, wrong-account, stale-effect and denied proposals", async (t) => {
  await withLedger(t, async ({ ledger }) => {
    // Unapproved.
    const proposed = ledger.prepare(proposalInput());
    expectRejection(() => claim(ledger, proposed.ref), "not-approved");
    assertUnclaimed(ledger, proposed.ref);

    // Wrong account.
    const approved = ledger.prepare(proposalInput());
    ledger.decide(approved.ref, "approve");
    expectRejection(() => claim(ledger, approved.ref, { accountId: "99999" }), "wrong-account");
    assertUnclaimed(ledger, approved.ref);

    // Stale effect basis.
    expectRejection(
      () => claim(ledger, approved.ref, { accountId: ACCOUNT, effectBasisHash: OTHER_BASIS }),
      "stale-effect",
    );
    assertUnclaimed(ledger, approved.ref);

    // Denied by a human.
    const denied = ledger.prepare(proposalInput());
    ledger.decide(denied.ref, "deny");
    expectRejection(() => claim(ledger, denied.ref), "denied");
    assertUnclaimed(ledger, denied.ref);

    // Unknown reference.
    expectRejection(() => claim(ledger, "00".repeat(16)), "not-found");
  });
});

test("an expired proposal cannot be approved or claimed", async (t) => {
  let clock = Date.parse("2026-12-08T09:00:00Z");
  await withLedger(t, async ({ ledger }) => {
    const proposal = ledger.prepare(proposalInput());
    clock += 60_001; // beyond the one-minute lifetime
    assert.throws(
      () => ledger.decide(proposal.ref, "approve"),
      (error) => reasonOf(error) === "expired",
    );
    assert.equal(ledger.get(proposal.ref)?.status, "proposed");
    const approved = ledger.prepare(proposalInput());
    ledger.decide(approved.ref, "approve");
    clock += 60_001;
    assert.throws(
      () => claim(ledger, approved.ref),
      (error) => reasonOf(error) === "expired",
    );
    assertUnclaimed(ledger, approved.ref);
  }, { now: () => clock, ttlMs: 60_000 });
});

test("a claimed proposal answers in-progress on repeats and cannot be finalized twice", async (t) => {
  await withLedger(t, async ({ ledger }) => {
    const proposal = ledger.prepare(proposalInput());
    ledger.decide(proposal.ref, "approve");
    const first = ledger.claim(proposal.ref, { accountId: ACCOUNT, effectBasisHash: BASIS });
    assert.equal(first.outcome, "claimed");
    const repeat = ledger.claim(proposal.ref, { accountId: ACCOUNT, effectBasisHash: BASIS });
    assert.equal(repeat.outcome, "in-progress", "a second claim never issues another claim");
    assert.equal(repeat.proposal.claimedAt, first.proposal.claimedAt);
    // Ownership is checked before any status handling: a foreign account
    // never learns the status or contents of a claimed row, even on a repeat.
    expectRejection(
      () => claim(ledger, proposal.ref, { accountId: "1" }),
      "wrong-account",
    );
    ledger.finalize(proposal.ref, "confirmed");
    expectRejection(() => ledger.finalize(proposal.ref, "rejected"), "already-finalized");
    assert.equal(ledger.get(proposal.ref)?.status, "confirmed");
  });
});

// ---------------------------------------------------------------------------
// Cross-process claim atomicity and restart after claim
// ---------------------------------------------------------------------------

test("concurrent claims from two processes yield exactly one claim", { timeout: 30_000 }, async (t) => {
  await withLedger(t, async ({ dir, ledger }) => {
    const proposal = ledger.prepare(proposalInput());
    ledger.decide(proposal.ref, "approve");
    const args = [WORKER, dir, proposal.ref, ACCOUNT, BASIS];
    const [first, second] = await Promise.all([runProcess(process.execPath, args), runProcess(process.execPath, args)]);
    const outcomes = [JSON.parse(first.stdout), JSON.parse(second.stdout)].map((value) => value.outcome ?? value.error);
    assert.deepEqual(outcomes.slice().sort(), ["claimed", "in-progress"]);
    const stored = ledger.get(proposal.ref);
    assert.equal(stored?.status, "submitting");
    assert.ok(typeof stored?.claimedAt === "number");
  });
});

test("a restart after a claim sees the claim and can never submit twice", { timeout: 30_000 }, async (t) => {
  await withLedger(t, async ({ dir, ledger }) => {
    const proposal = ledger.prepare(proposalInput());
    ledger.decide(proposal.ref, "approve");
    ledger.claim(proposal.ref, { accountId: ACCOUNT, effectBasisHash: BASIS });
    ledger.close();

    // A fresh process (new database connection) after the "crash": the claim
    // persisted, repeats answer in-progress and finalize still works.
    const restarted = await openApprovalLedger(dir);
    t.after(() => restarted.close());
    const repeat = restarted.claim(proposal.ref, { accountId: ACCOUNT, effectBasisHash: BASIS });
    assert.equal(repeat.outcome, "in-progress");
    restarted.finalize(proposal.ref, "uncertain");
    assert.equal(restarted.get(proposal.ref)?.status, "uncertain");
    // The crashed submission stays blocking: the row answers that its outcome
    // is unknown and can never be claimed or blindly re-finalized.
    expectRejection(
      () => restarted.claim(proposal.ref, { accountId: ACCOUNT, effectBasisHash: BASIS }),
      "uncertain",
    );
  });
});

// ---------------------------------------------------------------------------
// Overlap coordination per child and account
// ---------------------------------------------------------------------------

test("an absence and an overlapping meal booking for one child never both claim", async (t) => {
  await withLedger(t, async ({ ledger }) => {
    const absence = ledger.prepare(proposalInput({ operation: "absence", fromDay: "2026-12-10", toDay: "2026-12-11" }));
    const meal = ledger.prepare(proposalInput({
      operation: "meal-booking",
      fromDay: "2026-12-11",
      toDay: "2026-12-12",
      effect: { kind: "meal-booking" },
    }));
    ledger.decide(absence.ref, "approve");
    ledger.decide(meal.ref, "approve");
    ledger.claim(absence.ref, { accountId: ACCOUNT, effectBasisHash: BASIS });
    expectRejection(() => claim(ledger, meal.ref), "overlapping");
    assert.equal(ledger.get(meal.ref)?.status, "approved");
    assert.equal(ledger.get(meal.ref)?.claimedAt, null);

    // The uncertain first outcome keeps blocking the overlapping proposal and
    // can only be clarified with evidence, never blindly retried. The
    // unclarified row itself answers that its outcome is unknown and stays
    // blocking instead of reporting a concluded action.
    ledger.finalize(absence.ref, "uncertain");
    expectRejection(() => claim(ledger, meal.ref), "overlapping");
    expectRejection(() => claim(ledger, absence.ref), "uncertain");
    expectRejection(() => ledger.finalize(absence.ref, "uncertain"), "uncertain");
    // A clarified first outcome frees the overlap.
    ledger.finalize(absence.ref, "rejected");
    const freed = claim(ledger, meal.ref, { accountId: ACCOUNT });
    assert.equal(freed.outcome, "claimed");
    ledger.finalize(meal.ref, "confirmed");
    assert.equal(ledger.get(meal.ref)?.status, "confirmed");
  });
});

test("disjoint dated actions on one child proceed independently", async (t) => {
  await withLedger(t, async ({ ledger }) => {
    const first = ledger.prepare(proposalInput({ operation: "absence", fromDay: "2026-12-10", toDay: "2026-12-10" }));
    const second = ledger.prepare(proposalInput({
      operation: "meal-booking",
      fromDay: "2026-12-12",
      toDay: "2026-12-12",
      effect: { kind: "meal-booking" },
    }));
    ledger.decide(first.ref, "approve");
    ledger.decide(second.ref, "approve");
    ledger.claim(first.ref, { accountId: ACCOUNT, effectBasisHash: BASIS });
    const result = ledger.claim(second.ref, { accountId: ACCOUNT, effectBasisHash: BASIS });
    assert.equal(result.outcome, "claimed");
    ledger.finalize(first.ref, "confirmed");
    ledger.finalize(second.ref, "rejected");
    assert.equal(ledger.get(first.ref)?.status, "confirmed");
    assert.equal(ledger.get(second.ref)?.status, "rejected");
  });
});

test("the same child under a different account stays account-bound", async (t) => {
  await withLedger(t, async ({ ledger }) => {
    const first = ledger.prepare(proposalInput({ accountId: "111" }));
    const second = ledger.prepare(proposalInput({ accountId: "222" }));
    ledger.decide(first.ref, "approve");
    ledger.decide(second.ref, "approve");
    ledger.claim(first.ref, { accountId: "111", effectBasisHash: BASIS });
    const result = ledger.claim(second.ref, { accountId: "222", effectBasisHash: BASIS });
    assert.equal(result.outcome, "claimed", "another account's identical window is not an overlap");
    // A finalized proposal never leaves its account.
    ledger.finalize(second.ref, "confirmed");
    expectRejection(() => claim(ledger, second.ref, { accountId: "111" }), "wrong-account");
    const bound = ledger.prepare(proposalInput({ accountId: "333" }));
    ledger.decide(bound.ref, "approve");
    expectRejection(() => claim(ledger, bound.ref, { accountId: "111" }), "wrong-account");
    assertUnclaimed(ledger, bound.ref);
  });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function claim(ledger, ref, overrides = {}) {
  return ledger.claim(ref, { accountId: ACCOUNT, effectBasisHash: BASIS, ...overrides });
}

function assertUnclaimed(ledger, ref) {
  const proposal = ledger.get(ref);
  assert.ok(proposal);
  assert.notEqual(proposal.status, "submitting");
  assert.equal(proposal.claimedAt, null);
  assert.equal(proposal.finalizedAt, null);
}

test("renderApprovalSummary is deterministic and control-character free", async (t) => {
  await withLedger(t, async ({ ledger }) => {
    const proposal = ledger.prepare(proposalInput({
      childName: "Mila",
      cost: "3,50 €",
      sideEffects: ["Storno der Essensbestellung"],
    }));
    const summary = renderApprovalSummary(proposal);
    assert.equal(summary, renderApprovalSummary(ledger.get(proposal.ref) ?? proposal));
    assert.doesNotMatch(summary, /[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/);
  });
});

// ---------------------------------------------------------------------------
// The readable per-operation preview
// ---------------------------------------------------------------------------

test("the meal preview names child, meal type, variant, weekday date and price", async (t) => {
  await withLedger(t, async ({ ledger }) => {
    const prepared = ledger.prepare(proposalInput({
      operation: "meal-booking",
      childName: "Lea",
      fromDay: "2026-12-15",
      toDay: "2026-12-15",
      effect: {
        kind: "meal-booking",
        childId: 11,
        facilityId: 21,
        parentAccountId: 73451,
        date: "2026-12-15",
        mealTypeId: 3,
        mealTypeName: "Mittagessen",
        variantId: 9,
        variantName: "Vegetarisch",
        price: "3.85",
        bookingEvidence: "first",
        priorBookingId: null,
      },
      cost: "3.85",
    }));
    const stored = ledger.get(prepared.ref);
    assert.ok(stored);
    assert.equal(
      renderOperationPreview(stored),
      "Mittagessen · Vegetarisch für Lea am Dienstag, 15.12.2026 buchen. Preis laut KitaPlus: 3,85 €.",
    );
    assert.match(renderApprovalSummary(stored), /^Vorschau: Mittagessen · Vegetarisch für Lea/m);
  });
});

test("the meal preview adds the reorder indication for a cancelled prior booking", async (t) => {
  await withLedger(t, async ({ ledger }) => {
    const prepared = ledger.prepare(proposalInput({
      operation: "meal-booking",
      childName: "Lea",
      effect: {
        kind: "meal-booking",
        childId: 11,
        facilityId: 21,
        parentAccountId: 73451,
        date: "2026-12-15",
        mealTypeId: 3,
        mealTypeName: "Mittagessen",
        variantId: 9,
        variantName: "Vegetarisch",
        price: "3.85",
        bookingEvidence: "cancelled-prior",
        priorBookingId: 77,
      },
    }));
    const stored = ledger.get(prepared.ref);
    assert.equal(
      renderOperationPreview(stored),
      "Mittagessen · Vegetarisch für Lea am Dienstag, 15.12.2026 buchen. Preis laut KitaPlus: 3,85 €." +
        " Für diesen Tag wurde die frühere Bestellung bereits storniert.",
    );
  });
});

test("the absence preview names the range, reason, meal impact and exact texts", async (t) => {
  await withLedger(t, async ({ ledger }) => {
    const prepared = ledger.prepare(proposalInput({
      childName: "Lea",
      fromDay: "2026-12-15",
      toDay: "2026-12-17",
      effect: {
        kind: "absence",
        childId: 11,
        facilityId: 21,
        parentAccountId: 73451,
        reason: "illness",
        startDate: "2026-12-15",
        endDate: "2026-12-17",
        mealImpact: "no_active_bookings",
        comment: "Bitte bestätigen.",
      },
    }));
    const stored = ledger.get(prepared.ref);
    assert.equal(
      renderOperationPreview(stored),
      "Lea vom 15.12. bis einschließlich 17.12.2026 krankmelden." +
        " Für diese Tage sind keine aktiven Essensbuchungen vorhanden." +
        " Kommentar: „Bitte bestätigen.“.",
    );
  });
});

test("the absence preview renders a single day, the other reason and the reason text", async (t) => {
  await withLedger(t, async ({ ledger }) => {
    const prepared = ledger.prepare(proposalInput({
      childName: "Lea",
      effect: {
        kind: "absence",
        childId: 11,
        facilityId: null,
        parentAccountId: 73451,
        reason: "other",
        startDate: "2026-12-15",
        endDate: "2026-12-15",
        mealImpact: "no_meal_module",
        reasonText: "Umzug",
      },
    }));
    const stored = ledger.get(prepared.ref);
    assert.equal(
      renderOperationPreview(stored),
      "Lea am Dienstag, 15.12.2026 abmelden (Sonstiges)." +
        " Für diese Tage ist kein Essensmodul verfügbar." +
        " Zu meldender Text: „Umzug“.",
    );
  });
});

test("the absence preview writes a cross-year range with both years", async (t) => {
  await withLedger(t, async ({ ledger }) => {
    const prepared = ledger.prepare(proposalInput({
      fromDay: "2026-12-30",
      toDay: "2027-01-02",
      effect: {
        kind: "absence",
        childId: 11,
        facilityId: null,
        parentAccountId: 73451,
        reason: "vacation",
        startDate: "2026-12-30",
        endDate: "2027-01-02",
        mealImpact: "no_active_bookings",
      },
    }));
    const stored = ledger.get(prepared.ref);
    assert.equal(
      renderOperationPreview(stored),
      "Mila vom 30.12.2026 bis einschließlich 02.01.2027 abmelden (Urlaub)." +
        " Für diese Tage sind keine aktiven Essensbuchungen vorhanden.",
    );
  });
});

test("unknown, incomplete or invalid previews fall back to the exact effect", async (t) => {
  await withLedger(t, async ({ ledger }) => {
    // An unknown operation kind, an incomplete meal effect, an invalid date
    // and an unknown absence reason all answer null, so the summary keeps
    // the canonical effect-JSON fallback without a preview line.
    assert.equal(
      renderOperationPreview(ledger.prepare(proposalInput({ operation: "storno" }))),
      null,
    );
    assert.equal(
      renderOperationPreview(
        ledger.prepare(proposalInput({
          operation: "meal-booking",
          effect: { kind: "meal-booking", date: "2026-12-15", price: "3.85" },
        })),
      ),
      "Eine Essensbestellung für Mila am Dienstag, 15.12.2026 buchen. Preis laut KitaPlus: 3,85 €.",
    );
    assert.equal(
      renderOperationPreview(
        ledger.prepare(proposalInput({
          operation: "meal-booking",
          effect: {
            kind: "meal-booking",
            date: "2026-02-30",
            mealTypeName: "Mittagessen",
            variantName: "Suppe",
            price: "3.85",
          },
        })),
      ),
      null,
    );
    assert.equal(
      renderOperationPreview(
        ledger.prepare(proposalInput({ effect: { kind: "absence", reason: "unknown", startDate: "2026-12-15", endDate: "2026-12-15" } })),
      ),
      null,
    );
    // Keep the exact decimal value even if it has more than two fractional digits.
    assert.equal(
      renderOperationPreview(
        ledger.prepare(proposalInput({
          operation: "meal-booking",
          effect: {
            kind: "meal-booking",
            date: "2026-12-15",
            mealTypeName: "Mittagessen",
            variantName: "Suppe",
            price: "3.855",
          },
        })),
      ),
      "Mittagessen · Suppe für Mila am Dienstag, 15.12.2026 buchen. Preis laut KitaPlus: 3,855 €.",
    );
    // An unknown operation keeps the canonical fallback without a preview.
    const storno = ledger.get(ledger.prepare(proposalInput({ operation: "storno" })).ref);
    assert.ok(storno);
    assert.doesNotMatch(renderApprovalSummary(storno), /Vorschau:/);
  });
});

test("the preview escapes C1 and bidi controls in stored display strings", async (t) => {
  await withLedger(t, async ({ ledger }) => {
    const effect = JSON.parse(
      '{"kind":"meal-booking","date":"2026-12-15","mealTypeName":"Mittag\\u009bessen",' +
        '"variantName":"Sup\\u202eppe","price":"3.85"}',
    );
    const prepared = ledger.prepare(proposalInput({
      operation: "meal-booking",
      childName: "Mi\u202ela",
      effect,
    }));
    const stored = ledger.get(prepared.ref);
    const preview = renderOperationPreview(stored);
    assert.ok(preview);
    assert.doesNotMatch(preview.replaceAll("\n", ""), /[\p{Cc}\p{Cf}]/u);
    assert.match(preview, /Mittag\\u009bessen/);
    assert.match(preview, /Sup\\u202eppe/);
    assert.match(preview, /für Mi\\u202ela/);
  });
});

test("the summary escapes C1 and bidi controls in effect and display fields", async (t) => {
  await withLedger(t, async ({ ledger }) => {
    // C1 CSI (U+009B) and bidi override (U+202E) inside effect keys/values,
    // plus a bidi override inside the displayed child name.
    const effect = JSON.parse('{"kat\\u009b": "an\\u202ed"}');
    const prepared = ledger.prepare(proposalInput({ childName: "Mi\u202ela", effect }));
    const summary = renderApprovalSummary(ledger.get(prepared.ref) ?? prepared);
    // No raw C0/C1 control or Unicode format/bidi character reaches the
    // summary (the line-separator newlines aside); unsafe characters appear
    // as visible escapes instead.
    assert.doesNotMatch(summary.replaceAll("\n", ""), /[\p{Cc}\p{Cf}]/u);
    assert.match(summary, /"kat\\u009b"/);
    assert.match(summary, /"an\\u202ed"/);
    assert.match(summary, /Kind: Mi\\u202ela/);
    // Ordinary Unicode names and letters are not removed.
    assert.match(summary, /Gültig bis: /);
  });
});

test("a valid own __proto__ effect key persists unchanged", async (t) => {
  await withLedger(t, async ({ ledger }) => {
    const effect = JSON.parse('{"__proto__": {"x": 1}, "kind": "krank"}');
    const prepared = ledger.prepare(proposalInput({ effect }));
    const stored = ledger.get(prepared.ref);
    assert.ok(stored);
    // The persisted effect keeps every own key, so the stored effect is
    // exactly the approved effect and no prototype is re-parented.
    assert.deepEqual(Object.keys(stored.effect).sort(), ["__proto__", "kind"]);
    assert.equal(Object.prototype.hasOwnProperty.call(stored.effect, "__proto__"), true);
    assert.equal(Object.getPrototypeOf(stored.effect), Object.prototype);
    assert.deepEqual(stored.effect["__proto__"], { x: 1 });
    assert.equal(
      stored.effectHash,
      createHash("sha256")
        .update('{"__proto__":{"x":1},"kind":"krank"}', "utf8")
        .digest("hex"),
      "the effect hash covers the canonical effect including the own __proto__ key",
    );
    // The summary renders the key as inert text without raw controls.
    assert.match(renderApprovalSummary(stored), /"__proto__"/);
  });
});
