import test from "node:test";
import assert from "node:assert/strict";
import {
  buildAdminRestaurantIdMatch,
  buildIncentiveRewardSummaryPipeline,
  emptyIncentiveRewardSummary,
  formatIncentiveRewardSummary,
  getIncentiveRewardSummaryStatus,
  paginateInput,
  selectLatestDisputesByReward,
} from "../lib/incentiveSummary.js";

test("Admin reconciliation casts a valid restaurant id and leaves an unfiltered query unfiltered", () => {
  const cast = (value: string) => ({ kind: "ObjectId", value });
  assert.deepEqual(buildAdminRestaurantIdMatch(undefined, cast), {});
  assert.deepEqual(buildAdminRestaurantIdMatch("64f000000000000000000001", cast), {
    restaurantId: { kind: "ObjectId", value: "64f000000000000000000001" },
  });
});

test("Admin reconciliation rejects invalid, blank and non-string restaurant identifiers", () => {
  const cast = (value: string) => ({ value });
  for (const value of ["", "  ", "not-an-object-id", "64f00000000000000000000", 12, null]) {
    assert.throws(() => buildAdminRestaurantIdMatch(value, cast), /valid MongoDB ObjectId/);
  }
});

test("pagination normalizes invalid values and enforces a maximum page size", () => {
  assert.deepEqual(paginateInput("2", "500", 50, 100), { page: 2, limit: 100, skip: 100 });
  assert.deepEqual(paginateInput("0", "-1", 50, 100), { page: 1, limit: 50, skip: 0 });
});

test("reward summary assigns each financial status to exactly one category", () => {
  assert.equal(getIncentiveRewardSummaryStatus("PAID", true), "PAID");
  assert.equal(getIncentiveRewardSummaryStatus("REVERSED", true), "REVERSED");
  assert.equal(getIncentiveRewardSummaryStatus("READY_FOR_CAPTAIN_PAYOUT", true), "UNDER_REVIEW");
  assert.equal(getIncentiveRewardSummaryStatus("RESTAURANT_SETTLEMENT_COMPLETED", false), "RESTAURANT_SETTLEMENT_COMPLETED");
  assert.equal(getIncentiveRewardSummaryStatus("PENDING_RESTAURANT_SETTLEMENT", false), "AWAITING_RESTAURANT_SETTLEMENT");
  const empty = emptyIncentiveRewardSummary();
  assert.equal(Object.values(empty.byStatus).length, 7);
});

test("backend summary aggregation is independent of paginated reward history", () => {
  const pipeline = buildIncentiveRewardSummaryPipeline({ restaurantId: "restaurant-object-id" }, "incentivedisputes");
  assert.deepEqual(pipeline[0], { $match: { restaurantId: "restaurant-object-id" } });
  assert.ok(pipeline.some(stage => "$lookup" in stage));
  assert.ok(pipeline.some(stage => "$group" in stage));
  assert.equal(pipeline.some(stage => "$skip" in stage || "$limit" in stage), false);
});

test("summary formatter retains totals from more than 500 records using integer paise", () => {
  const summary = formatIncentiveRewardSummary([
    { _id: "EARNED", count: 301, amountPaise: 3_010_000 },
    { _id: "AWAITING_RESTAURANT_SETTLEMENT", count: 202, amountPaise: 2_020_000 },
    { _id: "UNDER_REVIEW", count: 101, amountPaise: 1_010_000 },
  ]);
  assert.equal(summary.totalCount, 604);
  assert.equal(summary.totalPaise, 6_040_000);
  assert.equal(summary.byStatus.EARNED.count, 301);
  assert.equal(summary.byStatus.AWAITING_RESTAURANT_SETTLEMENT.count, 202);
  assert.equal(summary.byStatus.UNDER_REVIEW.count, 101);
  assert.equal(summary.byStatus.EARNED.allocatedPaise, 0);
  assert.equal(summary.byStatus.EARNED.fundedPaise, 0);
});

test("summary formatter rejects non-integer or unsafe paise totals", () => {
  assert.throws(() => formatIncentiveRewardSummary([
    { _id: "EARNED", count: 1, amountPaise: 100, allocatedPaise: 1.5 },
  ]), /Invalid incentive reward summary aggregation/);
  assert.throws(() => formatIncentiveRewardSummary([
    { _id: "EARNED", count: 1, amountPaise: 100, fundedPaise: Number.MAX_SAFE_INTEGER + 1 },
  ]), /Invalid incentive reward summary aggregation/);
});

test("latest dispute selection handles closed and reopened cases deterministically", () => {
  const entries = [
    { _id: "000000000000000000000001", rewardId: "reward-1", createdAt: "2026-12-01T00:00:00.000Z", status: "RESOLVED" },
    { _id: "000000000000000000000003", rewardId: "reward-1", createdAt: "2026-12-03T00:00:00.000Z", status: "OPEN" },
    { _id: "000000000000000000000002", rewardId: "reward-1", createdAt: "2026-12-02T00:00:00.000Z", status: "REJECTED" },
    { _id: "000000000000000000000005", rewardId: "reward-2", createdAt: "2026-12-03T00:00:00.000Z", status: "OPEN" },
    { _id: "000000000000000000000006", rewardId: "reward-2", createdAt: "2026-12-03T00:00:00.000Z", status: "UNDER_REVIEW" },
  ];
  const latest = selectLatestDisputesByReward(entries);
  assert.equal(latest.get("reward-1")?.status, "OPEN");
  assert.equal(latest.get("reward-2")?.status, "UNDER_REVIEW");
});
