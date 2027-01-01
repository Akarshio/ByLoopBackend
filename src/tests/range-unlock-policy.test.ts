import test from "node:test";
import assert from "node:assert/strict";
import { evaluateRangeUnlockEligibility, isRangeUnlockEarningEligible } from "../lib/rangeUnlockPolicy.js";
import { calculateEffectiveFoodDeliveryRadiusKm, createFoodDeliveryRangeQuoteKey, getFoodDeliveryRangeStatus } from "../lib/foodDeliveryRangePolicy.js";

const config = { enabled: true, feePaise: 1500, extendedMaxRadiusKm: 12 };

test("normal-range deliveries do not add an unlock fee", () => {
  assert.deepEqual(evaluateRangeUnlockEligibility({ distanceKm: 4, normalMaxRadiusKm: 7, config }), { withinNormalRange: true, eligibleForUnlock: false, blocked: false, feePaise: 0 });
});

test("extended-range delivery uses the configured fee in paise", () => {
  assert.deepEqual(evaluateRangeUnlockEligibility({ distanceKm: 9, normalMaxRadiusKm: 7, config }), { withinNormalRange: false, eligibleForUnlock: true, blocked: false, feePaise: 1500 });
});

test("distance beyond the configured extended range remains blocked", () => {
  assert.deepEqual(evaluateRangeUnlockEligibility({ distanceKm: 12.01, normalMaxRadiusKm: 7, config }), { withinNormalRange: false, eligibleForUnlock: false, blocked: true, feePaise: 0 });
});

test("disabled extended range remains blocked outside the normal radius", () => {
  assert.equal(evaluateRangeUnlockEligibility({ distanceKm: 9, normalMaxRadiusKm: 7, config: { ...config, enabled: false } }).blocked, true);
});

test("invalid outlet coordinates or radius fail closed", () => {
  assert.equal(evaluateRangeUnlockEligibility({ distanceKm: Number.NaN, normalMaxRadiusKm: 7, config }).blocked, true);
  assert.equal(evaluateRangeUnlockEligibility({ distanceKm: 9, normalMaxRadiusKm: 0, config }).blocked, true);
});

test("effective normal radius is the strictest environment, pricing and outlet limit", () => {
  assert.equal(calculateEffectiveFoodDeliveryRadiusKm({ environmentMaxRadiusKm: 7, pricingMaxRadiusKm: 5, outletMaxRadiusKm: 7 }), 5);
  assert.equal(calculateEffectiveFoodDeliveryRadiusKm({ environmentMaxRadiusKm: 6, pricingMaxRadiusKm: 7, outletMaxRadiusKm: 4 }), 4);
  assert.equal(calculateEffectiveFoodDeliveryRadiusKm({ environmentMaxRadiusKm: 4, pricingMaxRadiusKm: 7, outletMaxRadiusKm: 6 }), 4);
});

test("effective delivery radius rejects missing or invalid business limits", () => {
  assert.throws(() => calculateEffectiveFoodDeliveryRadiusKm({ environmentMaxRadiusKm: 7, pricingMaxRadiusKm: Number.NaN, outletMaxRadiusKm: 7 }));
  assert.throws(() => calculateEffectiveFoodDeliveryRadiusKm({ environmentMaxRadiusKm: 7, pricingMaxRadiusKm: 5, outletMaxRadiusKm: 0 }));
});

test("normal-radius boundary is inclusive and fee-free", () => {
  assert.equal(getFoodDeliveryRangeStatus({ distanceKm: 5, normalMaxRadiusKm: 5, extendedMaxRadiusKm: 10, unlockEnabled: true }), "SERVICEABLE");
  assert.equal(evaluateRangeUnlockEligibility({ distanceKm: 5, normalMaxRadiusKm: 5, config }).feePaise, 0);
});

test("just outside normal radius unlocks, but extended boundary is inclusive", () => {
  assert.equal(getFoodDeliveryRangeStatus({ distanceKm: 5.0001, normalMaxRadiusKm: 5, extendedMaxRadiusKm: 10, unlockEnabled: true }), "UNLOCK_REQUIRED");
  assert.equal(getFoodDeliveryRangeStatus({ distanceKm: 10, normalMaxRadiusKm: 5, extendedMaxRadiusKm: 10, unlockEnabled: true }), "UNLOCK_REQUIRED");
  assert.equal(getFoodDeliveryRangeStatus({ distanceKm: 10.0001, normalMaxRadiusKm: 5, extendedMaxRadiusKm: 10, unlockEnabled: true }), "OUT_OF_RANGE");
});

test("successful prepaid delivery earns the full configured unlock fee", () => {
  assert.equal(isRangeUnlockEarningEligible({ outcome: "DELIVERED", verifiedOutForDelivery: true, captainHadCustodyAtDeparture: true }), true);
});

test("prepaid cancellation before departure is not eligible", () => {
  assert.equal(isRangeUnlockEarningEligible({ outcome: "CANCELLED", verifiedOutForDelivery: false, captainHadCustodyAtDeparture: false }), false);
});

test("prepaid cancellation after verified departure and Captain custody qualifies", () => {
  assert.equal(isRangeUnlockEarningEligible({ outcome: "CANCELLED", verifiedOutForDelivery: true, captainHadCustodyAtDeparture: true }), true);
});

test("prepaid cancellation without both server-side departure and custody evidence is not eligible", () => {
  assert.equal(isRangeUnlockEarningEligible({ outcome: "CANCELLED", verifiedOutForDelivery: false, captainHadCustodyAtDeparture: true }), false);
  assert.equal(isRangeUnlockEarningEligible({ outcome: "CANCELLED", verifiedOutForDelivery: true, captainHadCustodyAtDeparture: false }), false);
});

test("successful delivery requires verified departure and custody evidence", () => {
  assert.equal(isRangeUnlockEarningEligible({ outcome: "DELIVERED", verifiedOutForDelivery: false, captainHadCustodyAtDeparture: true }), false);
  assert.equal(isRangeUnlockEarningEligible({ outcome: "DELIVERED", verifiedOutForDelivery: true, captainHadCustodyAtDeparture: false }), false);
});


test("mandatory 7 km environment, 7 km outlet and 5 km active pricing scenario unlocks at 6 km", () => {
  const radius = calculateEffectiveFoodDeliveryRadiusKm({ environmentMaxRadiusKm: 7, outletMaxRadiusKm: 7, pricingMaxRadiusKm: 5 });
  const decision = evaluateRangeUnlockEligibility({ distanceKm: 6, normalMaxRadiusKm: radius, config: { enabled: true, feePaise: 1500, extendedMaxRadiusKm: 10 } });
  assert.equal(radius, 5);
  assert.deepEqual(decision, { withinNormalRange: false, eligibleForUnlock: true, blocked: false, feePaise: 1500 });
  assert.equal(getFoodDeliveryRangeStatus({ distanceKm: 6, normalMaxRadiusKm: radius, extendedMaxRadiusKm: 10, unlockEnabled: true }), "UNLOCK_REQUIRED");
});

test("active ServiceabilitySettings is also included as an existing platform radius cap", () => {
  assert.equal(calculateEffectiveFoodDeliveryRadiusKm({ environmentMaxRadiusKm: 9, pricingMaxRadiusKm: 8, outletMaxRadiusKm: 7, serviceabilityMaxRadiusKm: 6 }), 6);
});

test("quote key changes when destination, outlet, pricing or serviceability configuration changes", () => {
  const base = { outletId: "outlet-a", outletUpdatedAt: "2026-12-29T00:00:00.000Z", outletLatitude: 22.3, outletLongitude: 73.2, outletMaxRadiusKm: 7, destinationLatitude: 22.31, destinationLongitude: 73.21, distanceKm: 1.52, normalMaxRadiusKm: 5, pricingVersion: 3, pricingFingerprint: JSON.stringify({ customerDeliveryChargePaise: 3000, parcelFarePaise: 2500 }), serviceabilityVersion: 2, rangeUnlockConfigurationId: "cfg-a", rangeUnlockConfigurationVersion: 4, unlockEnabled: true, feePaise: 1500, extendedMaxRadiusKm: 10, status: "UNLOCK_REQUIRED" };
  const key = createFoodDeliveryRangeQuoteKey(base);
  assert.equal(key, createFoodDeliveryRangeQuoteKey({ ...base }));
  assert.notEqual(key, createFoodDeliveryRangeQuoteKey({ ...base, destinationLatitude: 22.32 }));
  assert.notEqual(key, createFoodDeliveryRangeQuoteKey({ ...base, outletId: "outlet-b" }));
  assert.notEqual(key, createFoodDeliveryRangeQuoteKey({ ...base, pricingVersion: 4 }));
  assert.notEqual(key, createFoodDeliveryRangeQuoteKey({ ...base, pricingFingerprint: JSON.stringify({ customerDeliveryChargePaise: 3500, parcelFarePaise: 2500 }) }));
  assert.notEqual(key, createFoodDeliveryRangeQuoteKey({ ...base, serviceabilityVersion: 3 }));
  assert.notEqual(key, createFoodDeliveryRangeQuoteKey({ ...base, normalMaxRadiusKm: 6 }));
});
