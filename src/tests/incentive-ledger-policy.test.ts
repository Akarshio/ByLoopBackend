import test from "node:test";
import assert from "node:assert/strict";
import { buildIncentiveAllocationScopeMatch, buildIncentiveLedgerScopeMatch, buildSettlementReleasedLedgerEntry } from "../lib/incentiveLedgerPolicy.js";

test("settlement release ledger entry preserves the source outlet attribution", () => {
  const entry = buildSettlementReleasedLedgerEntry({
    _id: "allocation-1", restaurantId: "restaurant-1", outletId: "outlet-a", offerId: "offer-1",
    rewardId: "reward-1", captainId: "captain-1", settlementId: "settlement-1", amountPaise: 12345,
  });
  assert.equal(entry.outletId, "outlet-a");
  assert.equal(entry.entryType, "RESTAURANT_SETTLEMENT_RELEASED");
  assert.equal(entry.settlementFundingPaise, 12345);
});

test("outlet-only financial history cannot query another outlet's release event", () => {
  const outletA = buildIncentiveLedgerScopeMatch("restaurant-1", "outlet-a", false);
  const outletB = buildIncentiveLedgerScopeMatch("restaurant-1", "outlet-b", false);
  const event = { restaurantId: "restaurant-1", outletId: "outlet-a" };
  assert.equal(event.restaurantId === outletA.restaurantId && event.outletId === outletA.outletId, true);
  assert.equal(event.restaurantId === outletB.restaurantId && event.outletId === outletB.outletId, false);
});

test("restaurant-wide ledger history includes all outlets in one restaurant", () => {
  const match = buildIncentiveLedgerScopeMatch("restaurant-1", "outlet-a", true);
  assert.deepEqual(match, { restaurantId: "restaurant-1" });
});


test("outlet-only financial history can inspect its own allocations without seeing another outlet", () => {
  const outletA = buildIncentiveAllocationScopeMatch("restaurant-1", "outlet-a", false);
  const outletB = buildIncentiveAllocationScopeMatch("restaurant-1", "outlet-b", false);
  const allocation = { restaurantId: "restaurant-1", outletId: "outlet-a" };
  assert.deepEqual(outletA, { restaurantId: "restaurant-1", outletId: "outlet-a" });
  assert.equal(allocation.restaurantId === outletA.restaurantId && allocation.outletId === outletA.outletId, true);
  assert.equal(allocation.restaurantId === outletB.restaurantId && allocation.outletId === outletB.outletId, false);
});

test("restaurant-wide allocation history consolidates every outlet under one restaurant", () => {
  assert.deepEqual(buildIncentiveAllocationScopeMatch("restaurant-1", "outlet-a", true), { restaurantId: "restaurant-1" });
});
