// One claim attempt against the approval ledger, as a separate OS process.
// Used by the tests to prove cross-process claim atomicity. Prints exactly one
// JSON line: either {outcome, status} or {error: reason}.
import { openApprovalLedger } from "../dist/approvals.js";

const [stateDir, ref, accountId, effectBasisHash] = process.argv.slice(2);
const ledger = await openApprovalLedger(stateDir);
try {
  const result = ledger.claim(ref, { accountId, effectBasisHash });
  process.stdout.write(`${JSON.stringify({ outcome: result.outcome, status: result.proposal.status })}\n`);
} catch (error) {
  const reason = error && typeof error === "object" && "reason" in error ? error.reason : "unexpected";
  process.stdout.write(`${JSON.stringify({ error: reason })}\n`);
  process.exitCode = 1;
} finally {
  ledger.close();
}