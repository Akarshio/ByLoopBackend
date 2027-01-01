import test from "node:test";
import assert from "node:assert/strict";
import { calculateRestaurantWaitingCharge, getRestaurantWaitingChargeState, buildRestaurantWaitingStopPatch, buildRestaurantWaitingCancelPatch, restaurantWaitingChargeOperationKeys } from "../lib/restaurantWaitingChargePolicy.js";

const START = new Date("2026-12-29T10:00:00.000Z");
const cases: Array<[string, number, number, number]> = [
  ["under grace", 120, 0, 0], ["exact grace", 180, 0, 0],
  ["first started minute", 181, 1, 150], ["exact four minutes", 240, 1, 150],
  ["next started minute", 241, 2, 300], ["exact five minutes", 300, 2, 300],
  ["exact ten minutes", 600, 7, 1050], ["long wait", 4500, 72, 10800],
];
for (const [label, seconds, minutes, paise] of cases) {
  test(`waiting charge: ${label}`, () => {
    const result = calculateRestaurantWaitingCharge(START, new Date(START.getTime() + seconds * 1000));
    assert.equal(result.elapsedSeconds, seconds); assert.equal(result.chargeableMinutes, minutes); assert.equal(result.waitingChargePaise, paise);
  });
}
test("a fractional second beyond grace starts the first chargeable minute", () => {
  const result = calculateRestaurantWaitingCharge(START, new Date(START.getTime() + 180_001));
  assert.equal(result.elapsedSeconds, 180);
  assert.equal(result.chargeableMinutes, 1);
  assert.equal(result.waitingChargePaise, 150);
});

test("a fractional second beyond a chargeable-minute boundary starts the next minute", () => {
  const result = calculateRestaurantWaitingCharge(START, new Date(START.getTime() + 240_001));
  assert.equal(result.elapsedSeconds, 240);
  assert.equal(result.chargeableMinutes, 2);
  assert.equal(result.waitingChargePaise, 300);
});

test("active waiting snapshot preserves grace countdown and accrued server charge", () => {
  const active = getRestaurantWaitingChargeState(START, null, new Date(START.getTime() + 181_000));
  assert.equal(active.status, "ACTIVE"); assert.equal(active.freeSecondsRemaining, 0); assert.equal(active.waitingChargePaise, 150);
});
test("invalid or reversed timestamps are rejected", () => {
  assert.throws(() => calculateRestaurantWaitingCharge("bad-date", START));
  assert.throws(() => calculateRestaurantWaitingCharge(START, new Date(START.getTime() - 1)));
});


test("pickup stop patch persists the server final amount exactly", () => {
  const stoppedAt = new Date(START.getTime() + 600_000);
  const patch = buildRestaurantWaitingStopPatch(START, stoppedAt);
  assert.equal(patch.waitingStatus, "STOPPED");
  assert.equal(patch.waitingStoppedAt.getTime(), stoppedAt.getTime());
  assert.equal(patch.waitingElapsedSeconds, 600);
  assert.equal(patch.waitingChargeableMinutes, 7);
  assert.equal(patch.waitingChargePaise, 1050);
  assert.equal(patch.waitingChargePostedAt?.getTime(), stoppedAt.getTime());
});

test("pickup inside the free period finalizes with no posted charge", () => {
  const stoppedAt = new Date(START.getTime() + 180_000);
  const patch = buildRestaurantWaitingStopPatch(START, stoppedAt);
  assert.equal(patch.waitingStatus, "STOPPED");
  assert.equal(patch.waitingChargePaise, 0);
  assert.equal(patch.waitingChargePostedAt, null);
});

test("cancelled pre-pickup session preserves duration but never posts a charge", () => {
  const cancelledAt = new Date(START.getTime() + 600_000);
  const patch = buildRestaurantWaitingCancelPatch(START, cancelledAt);
  assert.equal(patch.waitingStatus, "CANCELLED");
  assert.equal(patch.waitingStoppedAt?.getTime(), cancelledAt.getTime());
  assert.equal(patch.waitingElapsedSeconds, 600);
  assert.equal(patch.waitingChargeableMinutes, 0);
  assert.equal(patch.waitingChargePaise, 0);
  assert.equal(patch.waitingChargePostedAt, null);
});

test("cancellation before verified arrival stores no fake waiting timestamps", () => {
  const patch = buildRestaurantWaitingCancelPatch(null, new Date(START.getTime() + 60_000));
  assert.equal(patch.waitingStatus, "CANCELLED");
  assert.equal(patch.waitingStoppedAt, null);
  assert.equal(patch.waitingElapsedSeconds, 0);
  assert.equal(patch.waitingChargePaise, 0);
});

test("restaurant debit and Captain credit use deterministic distinct idempotency keys", () => {
  const keys = restaurantWaitingChargeOperationKeys("delivery-123");
  assert.equal(keys.restaurantDebit, "restaurant-waiting-charge:delivery-123:debit");
  assert.equal(keys.captainCredit, "captain-waiting-charge:delivery-123:credit");
  assert.notEqual(keys.restaurantDebit, keys.captainCredit);
  assert.throws(() => restaurantWaitingChargeOperationKeys("  "));
});
