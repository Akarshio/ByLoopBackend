import test from "node:test";
import assert from "node:assert/strict";
import {
  collectMismatchedCursorPage,
  expectedOfferBudget,
  makeFinancialReconciliationCheck,
  reconcileRewardEarnedLedger,
  reconcileSettlementStatus,
  rewardEarnedLedgerMismatchReasons,
} from "../lib/incentiveReconciliationPolicy.js";

test("reconciliation reports RECONCILED when integer paise totals match", () => {
  const check = makeFinancialReconciliationCheck({
    checkType: "ALLOCATIONS", expectedAmountPaise: 12345, actualAmountPaise: 12345,
    references: { restaurantId: "r1", outletId: "o1", offerId: "of1", rewardId: "rw1", settlementId: "s1" },
  });
  assert.equal(check.status, "RECONCILED");
  assert.equal(check.differencePaise, 0);
});

test("reconciliation reports an explicit signed discrepancy in paise", () => {
  const check = makeFinancialReconciliationCheck({
    checkType: "SETTLEMENT_FUNDING", expectedAmountPaise: 10000, actualAmountPaise: 8500,
    references: { restaurantId: "r1", outletId: "o2", offerId: "of1", rewardId: "rw2", settlementId: "s2" },
  });
  assert.equal(check.status, "MISMATCH");
  assert.equal(check.differencePaise, -1500);
});

test("reconciliation rejects floating-point rupees/paise and unsafe sums", () => {
  assert.throws(() => makeFinancialReconciliationCheck({ checkType: "X", expectedAmountPaise: 1.5, actualAmountPaise: 2, references: {} }));
  assert.throws(() => makeFinancialReconciliationCheck({ checkType: "X", expectedAmountPaise: Number.MAX_SAFE_INTEGER, actualAmountPaise: -1, references: {} }));
});

test("offer budget expectation includes signed manual adjustments and payout records", () => {
  assert.deepEqual(expectedOfferBudget({ rewardEarnedLedgerPaise: 10000, signedAdjustmentPaise: -500, payoutRecordsPaise: 3500 }), {
    allocatedPaise: 9500,
    paidPaise: 3500,
  });
});


test("earned ledger reconciliation accepts matching 100 rupee restaurant debit and captain credit", () => {
  const result = reconcileRewardEarnedLedger(10_000, [{ restaurantDebitPaise: 10_000, captainCreditPaise: 10_000 }]);
  assert.equal(result.restaurantDebitMismatch, false);
  assert.equal(result.captainCreditMismatch, false);
  assert.equal(result.ledgerCountMismatch, false);
  assert.equal(result.actualRestaurantDebitPaise, 10_000);
  assert.equal(result.actualCaptainCreditPaise, 10_000);
});

test("earned ledger reconciliation detects 100 rupee debit versus 80 rupee credit", () => {
  const result = reconcileRewardEarnedLedger(10_000, [{ restaurantDebitPaise: 10_000, captainCreditPaise: 8_000 }]);
  assert.equal(result.restaurantDebitMismatch, false);
  assert.equal(result.captainCreditMismatch, true);
  assert.equal(result.actualCaptainCreditPaise, 8_000);
});

test("earned ledger reconciliation detects a missing Captain credit", () => {
  const result = reconcileRewardEarnedLedger(10_000, [{ restaurantDebitPaise: 10_000 }]);
  assert.equal(result.restaurantDebitMismatch, false);
  assert.equal(result.captainCreditMismatch, true);
  assert.equal(result.actualCaptainCreditPaise, 0);
});

test("earned ledger reconciliation detects duplicate entries even when their combined amounts equal the reward", () => {
  const result = reconcileRewardEarnedLedger(10_000, [
    { restaurantDebitPaise: 5_000, captainCreditPaise: 5_000 },
    { restaurantDebitPaise: 5_000, captainCreditPaise: 5_000 },
  ]);
  assert.equal(result.actualRestaurantDebitPaise, 10_000);
  assert.equal(result.actualCaptainCreditPaise, 10_000);
  assert.equal(result.ledgerCountMismatch, true);
  assert.equal(result.expectedLedgerCount, 1);
  assert.equal(result.actualLedgerCount, 2);
  assert.equal(result.restaurantDebitMismatch, true);
  assert.equal(result.captainCreditMismatch, true);
  const countCheck = makeFinancialReconciliationCheck({
    checkType: "REWARD_EARNED_LEDGER_CARDINALITY",
    expectedAmountPaise: 10_000,
    actualAmountPaise: 10_000,
    expectedCount: result.expectedLedgerCount,
    actualCount: result.actualLedgerCount,
    forceMismatch: result.ledgerCountMismatch,
    references: { rewardId: "rw-duplicate" },
  });
  assert.equal(countCheck.differencePaise, 0);
  assert.equal(countCheck.differenceCount, 1);
  assert.equal(countCheck.status, "MISMATCH");
});

test("earned ledger reconciliation evaluates multiple rewards independently for one restaurant", () => {
  const rewards = [
    reconcileRewardEarnedLedger(10_000, [{ restaurantDebitPaise: 10_000, captainCreditPaise: 10_000 }]),
    reconcileRewardEarnedLedger(25_000, [{ restaurantDebitPaise: 25_000, captainCreditPaise: 25_000 }]),
    reconcileRewardEarnedLedger(7_500, [{ restaurantDebitPaise: 7_500, captainCreditPaise: 6_500 }]),
  ];
  assert.deepEqual(rewards.map((reward) => [reward.restaurantDebitMismatch, reward.captainCreditMismatch]), [
    [false, false],
    [false, false],
    [false, true],
  ]);
});

test("settlement status reconciliation accepts each valid balance/status combination", () => {
  const cases = [
    { actualStatus: "PENDING_MANUAL_SETTLEMENT", paidAmountPaise: 0, payablePaise: 10_000 },
    { actualStatus: "PARTIALLY_PAID", paidAmountPaise: 4_000, payablePaise: 10_000 },
    { actualStatus: "PAID", paidAmountPaise: 10_000, payablePaise: 10_000 },
  ];
  for (const item of cases) {
    const result = reconcileSettlementStatus({ ...item, paymentRecordTotalPaise: item.paidAmountPaise });
    assert.equal(result.statusMismatch, false);
    assert.equal(result.expectedStatus, item.actualStatus);
    assert.equal(result.paymentRecordMismatch, false);
  }
});

test("settlement status mismatch is reported even when payment records equal paidAmountPaise", () => {
  const result = reconcileSettlementStatus({
    actualStatus: "PAID",
    paidAmountPaise: 4_000,
    payablePaise: 10_000,
    paymentRecordTotalPaise: 4_000,
  });
  assert.equal(result.expectedStatus, "PARTIALLY_PAID");
  assert.equal(result.statusMismatch, true);
  assert.equal(result.paymentRecordMismatch, false);
  const check = makeFinancialReconciliationCheck({
    checkType: "RESTAURANT_SETTLEMENT_STATUS_BALANCE",
    expectedAmountPaise: result.expectedPaymentRecordPaise,
    actualAmountPaise: result.actualPaymentRecordPaise,
    forceMismatch: result.statusMismatch,
    references: { settlementId: "s1", restaurantId: "r1" },
  });
  assert.equal(check.differencePaise, 0);
  assert.equal(check.status, "MISMATCH");
});

test("settlement status reconciliation detects partial, pending and paid status errors", () => {
  const invalidCases = [
    { actualStatus: "PAID", paidAmountPaise: 0, payablePaise: 10_000, expectedStatus: "PENDING_MANUAL_SETTLEMENT" },
    { actualStatus: "PENDING_MANUAL_SETTLEMENT", paidAmountPaise: 1, payablePaise: 10_000, expectedStatus: "PARTIALLY_PAID" },
    { actualStatus: "PARTIALLY_PAID", paidAmountPaise: 10_000, payablePaise: 10_000, expectedStatus: "PAID" },
    { actualStatus: "PAID", paidAmountPaise: 10_001, payablePaise: 10_000, expectedStatus: "INVALID_BALANCE" },
  ];
  for (const item of invalidCases) {
    const result = reconcileSettlementStatus({
      actualStatus: item.actualStatus,
      paidAmountPaise: item.paidAmountPaise,
      payablePaise: item.payablePaise,
      paymentRecordTotalPaise: item.paidAmountPaise,
    });
    assert.equal(result.expectedStatus, item.expectedStatus);
    assert.equal(result.statusMismatch, true);
  }
});

test("settlement reconciliation preserves integer paise difference for payment balance", () => {
  const result = reconcileSettlementStatus({
    actualStatus: "PARTIALLY_PAID",
    paidAmountPaise: 4_000,
    payablePaise: 10_000,
    paymentRecordTotalPaise: 3_500,
  });
  assert.equal(result.statusMismatch, false);
  assert.equal(result.paymentRecordMismatch, true);
  assert.equal(result.paymentRecordDifferencePaise, -500);
});


async function* makeSettlementCursor(count: number, restaurantId?: string) {
  for (let i = 0; i < count; i += 1) {
    const row = {
      _id: `settlement-${String(i).padStart(6, "0")}`,
      restaurantId: i % 2 === 0 ? "restaurant-a" : "restaurant-b",
      status: i % 3 === 0 ? "PAID" : "PENDING_MANUAL_SETTLEMENT",
      paidAmountPaise: i % 3 === 0 ? 500 : 0,
      payablePaise: 1_000,
    };
    if (!restaurantId || row.restaurantId === restaurantId) yield row;
  }
}

test("settlement reconciliation cursor keeps bounded page memory for large history and counts all mismatches", async () => {
  const cursor = makeSettlementCursor(25_000);
  const result = await collectMismatchedCursorPage(cursor, 4, 7, (row) => row.status === "PAID");
  assert.equal(result.mismatchCount, 8_334);
  assert.equal(result.items.length, 7);
  assert.deepEqual(result.items.map((row) => row._id), ["settlement-000063", "settlement-000066", "settlement-000069", "settlement-000072", "settlement-000075", "settlement-000078", "settlement-000081"]);
  assert.equal(result.hasMore, true);
});

test("settlement reconciliation cursor preserves deterministic pagination and reports the final page correctly", async () => {
  const result = await collectMismatchedCursorPage(makeSettlementCursor(10), 2, 2, (row) => row.status === "PAID");
  assert.equal(result.mismatchCount, 4);
  assert.deepEqual(result.items.map((row) => row._id), ["settlement-000006", "settlement-000009"]);
  assert.equal(result.hasMore, false);
});

test("settlement reconciliation cursor supports a restaurant-filtered scan", async () => {
  const result = await collectMismatchedCursorPage(makeSettlementCursor(100, "restaurant-a"), 1, 100, (row) => row.status === "PAID");
  assert.equal(result.mismatchCount, 17);
  assert.ok(result.items.every((row) => row.restaurantId === "restaurant-a"));
});

test("settlement reconciliation cursor supports an all-restaurants scan", async () => {
  const result = await collectMismatchedCursorPage(makeSettlementCursor(100), 1, 100, (row) => row.status === "PAID");
  assert.equal(result.mismatchCount, 34);
  assert.equal(new Set(result.items.map((row) => row.restaurantId)).size, 2);
});

test("reverse earned-ledger audit detects a missing rewardId", () => {
  assert.deepEqual(rewardEarnedLedgerMismatchReasons({ rewardId: null }, null), ["MISSING_REWARD_ID"]);
});

test("reverse earned-ledger audit detects a rewardId that does not exist", () => {
  assert.deepEqual(rewardEarnedLedgerMismatchReasons({ rewardId: "reward-missing" }, null), ["REWARD_NOT_FOUND"]);
});

test("reverse earned-ledger audit detects restaurant identity mismatch", () => {
  assert.deepEqual(rewardEarnedLedgerMismatchReasons(
    { rewardId: "reward-1", restaurantId: "restaurant-b", captainId: "captain-1", offerId: "offer-1" },
    { _id: "reward-1", restaurantId: "restaurant-a", captainId: "captain-1", offerId: "offer-1" },
  ), ["RESTAURANT_ID_MISMATCH"]);
});

test("reverse earned-ledger audit detects Captain identity mismatch", () => {
  assert.deepEqual(rewardEarnedLedgerMismatchReasons(
    { rewardId: "reward-1", restaurantId: "restaurant-a", captainId: "captain-2", offerId: "offer-1" },
    { _id: "reward-1", restaurantId: "restaurant-a", captainId: "captain-1", offerId: "offer-1" },
  ), ["CAPTAIN_ID_MISMATCH"]);
});

test("reverse earned-ledger audit detects offer identity mismatch", () => {
  assert.deepEqual(rewardEarnedLedgerMismatchReasons(
    { rewardId: "reward-1", restaurantId: "restaurant-a", captainId: "captain-1", offerId: "offer-2" },
    { _id: "reward-1", restaurantId: "restaurant-a", captainId: "captain-1", offerId: "offer-1" },
  ), ["OFFER_ID_MISMATCH"]);
});

test("reverse earned-ledger audit accepts a valid REWARD_EARNED reference", () => {
  assert.deepEqual(rewardEarnedLedgerMismatchReasons(
    { rewardId: "reward-1", restaurantId: "restaurant-a", captainId: "captain-1", offerId: "offer-1" },
    { _id: "reward-1", restaurantId: "restaurant-a", captainId: "captain-1", offerId: "offer-1" },
  ), []);
});

test("reverse earned-ledger audit detects every identity mismatch on the same ledger row", () => {
  assert.deepEqual(rewardEarnedLedgerMismatchReasons(
    { rewardId: "reward-1", restaurantId: "restaurant-b", captainId: "captain-2", offerId: "offer-2" },
    { _id: "reward-1", restaurantId: "restaurant-a", captainId: "captain-1", offerId: "offer-1" },
  ), ["RESTAURANT_ID_MISMATCH", "CAPTAIN_ID_MISMATCH", "OFFER_ID_MISMATCH"]);
});

test("reverse earned-ledger audit treats absent offer references as valid when neither side uses an offer", () => {
  assert.deepEqual(rewardEarnedLedgerMismatchReasons(
    { rewardId: "reward-1", restaurantId: "restaurant-a", captainId: "captain-1", offerId: null },
    { _id: "reward-1", restaurantId: "restaurant-a", captainId: "captain-1", offerId: null },
  ), []);
});

test("reverse earned-ledger audit flags an absent ledger offer when the reward has an offer", () => {
  assert.deepEqual(rewardEarnedLedgerMismatchReasons(
    { rewardId: "reward-1", restaurantId: "restaurant-a", captainId: "captain-1", offerId: null },
    { _id: "reward-1", restaurantId: "restaurant-a", captainId: "captain-1", offerId: "offer-1" },
  ), ["OFFER_ID_MISMATCH"]);
});
