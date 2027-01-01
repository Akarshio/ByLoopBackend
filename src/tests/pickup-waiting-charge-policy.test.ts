import test from "node:test";
import assert from "node:assert/strict";
import { calculatePickupWaitingCharge, getPickupWaitingState, buildPickupWaitingCancelPatch, PICKUP_WAITING_FREE_GRACE_MS, PICKUP_WAITING_RATE_PAISE_PER_STARTED_MINUTE } from "../lib/pickupWaitingChargePolicy.js";

const START = new Date("2026-12-30T04:00:00.000Z");
const cases: Array<[string, number, number]> = [
  ["two minutes", 120_000, 0],
  ["exactly three minutes", 180_000, 0],
  ["three minutes and one second", 181_000, 150],
  ["exactly four minutes", 240_000, 150],
  ["four minutes and one second", 241_000, 300],
  ["exactly five minutes", 300_000, 300],
  ["ten minutes", 600_000, 1_050],
  ["one hour", 3_600_000, 8_550],
];
for (const [label, elapsedMs, expectedPaise] of cases) {
  test(`ride pickup waiting: ${label}`, () => {
    const result = calculatePickupWaitingCharge(START, new Date(START.getTime() + elapsedMs));
    assert.equal(result.waitingChargePaise, expectedPaise);
    assert.equal(result.chargeableMinutes, expectedPaise / PICKUP_WAITING_RATE_PAISE_PER_STARTED_MINUTE);
    assert.equal(result.elapsedMilliseconds, elapsedMs);
  });
}
test("fractional millisecond after grace starts the first chargeable minute", () => {
  const result = calculatePickupWaitingCharge(START, new Date(START.getTime() + PICKUP_WAITING_FREE_GRACE_MS + 1));
  assert.equal(result.chargeableMinutes, 1);
  assert.equal(result.waitingChargePaise, 150);
});
test("fractional millisecond after the next minute boundary starts another minute", () => {
  const result = calculatePickupWaitingCharge(START, new Date(START.getTime() + 240_001));
  assert.equal(result.chargeableMinutes, 2);
  assert.equal(result.waitingChargePaise, 300);
});
test("waiting snapshot exposes a server-calculated free countdown and charge", () => {
  const snapshot = getPickupWaitingState(START, null, new Date(START.getTime() + 181_000), "ACTIVE");
  assert.equal(snapshot.status, "ACTIVE");
  assert.equal(snapshot.freeMillisecondsRemaining, 0);
  assert.equal(snapshot.waitingChargePaise, 150);
});
test("cancellation stops the timer but never calculates or posts a charge", () => {
  const patch = buildPickupWaitingCancelPatch(START, new Date(START.getTime() + 600_000));
  assert.equal(patch.pickupWaitingStatus, "CANCELLED");
  assert.equal(patch.pickupWaitingElapsedSeconds, 600);
  assert.equal(patch.pickupWaitingChargeableMinutes, 0);
  assert.equal(patch.pickupWaitingChargePaise, 0);
  assert.equal(patch.pickupWaitingChargePostedAt, null);
});
test("cancellation before verified arrival does not invent a waiting session", () => {
  const patch = buildPickupWaitingCancelPatch(null, START);
  assert.equal(patch.pickupWaitingStatus, "CANCELLED");
  assert.equal(patch.pickupWaitingStartedAt, undefined);
  assert.equal(patch.pickupWaitingStoppedAt, null);
  assert.equal(patch.pickupWaitingChargePaise, 0);
});
test("invalid or reversed server timestamps are rejected", () => {
  assert.throws(() => calculatePickupWaitingCharge("not-a-date", START));
  assert.throws(() => calculatePickupWaitingCharge(START, new Date(START.getTime() - 1)));
});
