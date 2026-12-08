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
    assert.equal(ledger.list().length, 1);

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
    assert.equal(ledger.list().length, 0);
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
    const decided = JSON.parse(result.stdout.slice(result.stdout.indexOf('{\n  "ref"')));
    assert.equal(decided.status, "approved");
    assert.ok(typeof decided.decidedAt === "number");

    // The stable summary shows the actual child, dates, cost and side effects.
    // The control characters in the supplied name were stripped at prepare
    // time, so the display carries the sanitized name and no escape sequence.
    // Readline's own cursor codes may follow; they come from the trusted
    // prompter, never from stored proposal content.
    const escIndex = result.stdout.indexOf("\u001b");
    const summarySection = escIndex === -1 ? result.stdout : result.stdout.slice(0, escIndex);
    assert.doesNotMatch(summarySection, /\u001b/);
    assert.match(summarySection, /Kind: Mi\[31mla \(child-mila\)/);
    assert.match(summarySection, /Zeitraum: 2026-12-10 bis 2026-12-10 \(inklusive\)/);
    assert.match(summarySection, /Kosten: 3,50 €/);
    assert.match(summarySection, /Essensbestellung am 10\.12\. wird storniert/);
    // No untrusted control character reaches the terminal echo or stderr.
    assert.doesNotMatch(result.terminal + result.stderr, /Mi\[31m|\\u001b/);

    // The decision is final: a second run reports the persisted status without
    // prompting and without deciding again.
    const again = await runProcess(process.execPath, [CLI, "approve", "--ref", prepared.ref, "--state-dir", dir]);
    assert.equal(again.code, 0, again.stderr);
    const reported = JSON.parse(again.stdout);
    assert.equal(reported.status, "approved");
    assert.equal(reported.decidedAt, decided.decidedAt);
  });
});

test("the real CLI records a human denial through a terminal", { timeout: 30_000 }, async (t) => {
  await withLedger(t, async ({ dir, ledger }) => {
    const prepared = ledger.prepare(proposalInput());
    const probe = await runProcess("python3", [PROBE, process.execPath, CLI, dir, prepared.ref, "Nein\n"]);
    assert.equal(probe.code, 0, probe.stderr);
    const result = JSON.parse(probe.stdout);
    assert.equal(result.code, 0, result.stderr);
    const decided = JSON.parse(result.stdout.slice(result.stdout.indexOf('{\n  "ref"')));
    assert.equal(decided.status, "denied");
    assert.ok(typeof decided.decidedAt === "number");
  });
});

test("approve without a terminal fails closed and leaves the proposal undecided", async (t) => {
  await withLedger(t, async ({ dir, ledger }) => {
    const prepared = ledger.prepare(proposalInput());
    const child = spawn(process.execPath, [CLI, "approve", "--ref", prepared.ref, "--state-dir", dir]);
    child.stdin.end();
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const code = await new Promise((resolve) => child.on("close", resolve));
    assert.equal(code, 1);
    assert.match(stderr, /interaktives Terminal/);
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
    // A claimed row answers every repeat conservatively as in-progress, also
    // from a wrong account: no second claim and no decision is ever issued.
    const foreignRepeat = ledger.claim(proposal.ref, { accountId: "1", effectBasisHash: BASIS });
    assert.equal(foreignRepeat.outcome, "in-progress");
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
    expectRejection(
      () => restarted.claim(proposal.ref, { accountId: ACCOUNT, effectBasisHash: BASIS }),
      "already-finalized",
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
    // can only be clarified with evidence, never blindly retried.
    ledger.finalize(absence.ref, "uncertain");
    expectRejection(() => claim(ledger, meal.ref), "overlapping");
    expectRejection(() => ledger.finalize(absence.ref, "uncertain"), "already-finalized");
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