/**
 * The canonical derivation behind the public child references of the meal read
 * workflow (`kita_list_meal_bookings`). Exported so the sibling meal-booking
 * write workflow derives the exact same key and reference for the same
 * verified tuple: a child the read tool lists must open in the write tool.
 * This derivation must never drift from the read service, or listed references
 * would silently stop selecting their child.
 */

import { createHmac, hkdfSync } from "node:crypto";

const KEY_BYTES = 32;
const HKDF_SALT = "kitaplus-meal-service/v1";

/**
 * The key behind the canonical meal references, derived from the already
 * parsed installation master key.
 */
export function deriveMealReferenceKey(masterKey: Buffer): Buffer {
  return Buffer.from(hkdfSync("sha256", masterKey, HKDF_SALT, "meal-reference-binding", KEY_BYTES));
}

/**
 * The canonical public child reference for one verified tuple. The tuple
 * keeps the three id namespaces strictly apart: `accountId` is the
 * authenticated `/benutzer/get_own` account id, `parentAccountId` the
 * facility `elternkonto` id and `externalId` the KitaPlus external child id.
 */
export function mealReadChildReference(
  referenceKey: Buffer,
  scope: {
    accountId: number;
    childId: number;
    externalId: number;
    parentAccountId: number;
    facilityId: number | null;
  },
): string {
  return createHmac("sha256", referenceKey)
    .update(
      `meal-refs/v1|child|${scope.accountId}|${scope.childId}|${scope.externalId}|${scope.parentAccountId}|${scope.facilityId ?? "none"}`,
      "utf8",
    )
    .digest("hex");
}
