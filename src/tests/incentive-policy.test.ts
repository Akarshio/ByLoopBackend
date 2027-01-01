import test from "node:test";
import assert from "node:assert/strict";
import {
  calculateIncentiveAward,
  deriveRewardStatusAfterDispute,
  getIncentivePeriod,
  planIncentiveSettlementAllocations,
  shouldTrackIncentiveDelivery,
} from "../lib/incentivePolicy.js";

test("daily incentive periods use Asia/Kolkata midnight boundaries", () => {
  const before = getIncentivePeriod(new Date("2026-12-27T18:29:59.999Z"), "DAILY");
  const after = getIncentivePeriod(new Date("2026-12-27T18:30:00.000Z"), "DAILY");
  assert.equal(before.periodKey, "D:2026-12-27");
  assert.equal(after.periodKey, "D:2026-12-28");
  assert.equal(after.startsAt.toISOString(), "2026-12-27T18:30:00.000Z");
  assert.equal(after.endsAt.toISOString(), "2026-12-28T18:30:00.000Z");
});

test("weekly incentive periods begin on Monday in the configured timezone", () => {
  const sunday = getIncentivePeriod(new Date("2026-12-27T12:00:00.000Z"), "WEEKLY");
  const monday = getIncentivePeriod(new Date("2026-12-28T00:00:00.000Z"), "WEEKLY");
  assert.equal(sunday.periodKey, "W:2026-12-21");
  assert.equal(monday.periodKey, "W:2026-12-28");
});

test("monthly incentive periods roll over at local month start", () => {
  const december = getIncentivePeriod(new Date("2026-12-31T18:29:59.999Z"), "MONTHLY");
  const january = getIncentivePeriod(new Date("2026-12-31T18:30:00.000Z"), "MONTHLY");
  assert.equal(december.periodKey, "M:2026-12");
  assert.equal(january.periodKey, "M:2027-01");
});

test("one-time incentive period key is stable for the whole offer", () => {
  const starts = new Date("2026-12-01T00:00:00.000Z");
  const ends = new Date("2027-01-01T00:00:00.000Z");
  const first = getIncentivePeriod(new Date("2026-12-02T00:00:00.000Z"), "ONE_TIME", "Asia/Kolkata", starts, ends);
  const second = getIncentivePeriod(new Date("2026-12-29T00:00:00.000Z"), "ONE_TIME", "Asia/Kolkata", starts, ends);
  assert.equal(first.periodKey, "ONE_TIME");
  assert.equal(second.periodKey, first.periodKey);
  assert.equal(first.startsAt.getTime(), starts.getTime());
});

test("award calculation never partially pays when cap or budget is insufficient", () => {
  const capped = calculateIncentiveAward({ configuredRewardPaise: 10_000, maxRewardPerCaptainPaise: 15_000, captainAllocatedPaise: 12_000, budgetAvailablePaise: 10_000 });
  assert.equal(capped.rewardPaise, 0);
  assert.equal(capped.capSufficient, false);
  const budgetShort = calculateIncentiveAward({ configuredRewardPaise: 10_000, maxRewardPerCaptainPaise: 50_000, captainAllocatedPaise: 0, budgetAvailablePaise: 9_999 });
  assert.equal(budgetShort.rewardPaise, 0);
  assert.equal(budgetShort.budgetSufficient, false);
  const capReached = calculateIncentiveAward({ configuredRewardPaise: 10_000, maxRewardPerCaptainPaise: 10_000, captainAllocatedPaise: 10_000, budgetAvailablePaise: 10_000 });
  assert.equal(capReached.rewardPaise, 0);
});

test("settlement funding allocations are FIFO and may be partial without overspending", () => {
  const plan = planIncentiveSettlementAllocations([
    { rewardId: "r1", offerId: "o1", remainingPaise: 5_000 },
    { rewardId: "r2", offerId: "o2", remainingPaise: 4_000 },
    { rewardId: "r3", offerId: "o3", remainingPaise: 7_000 },
  ], 7_000);
  assert.deepEqual(plan.allocations, [
    { rewardId: "r1", offerId: "o1", amountPaise: 5_000 },
    { rewardId: "r2", offerId: "o2", amountPaise: 2_000 },
  ]);
  assert.equal(plan.allocatedPaise, 7_000);
  assert.equal(plan.remainingCapacityPaise, 0);
});

test("policy rejects invalid money and capacity inputs", () => {
  assert.throws(() => calculateIncentiveAward({ configuredRewardPaise: -1, maxRewardPerCaptainPaise: 1, captainAllocatedPaise: 0, budgetAvailablePaise: 1 }));
  assert.throws(() => planIncentiveSettlementAllocations([], -1));
  assert.throws(() => getIncentivePeriod(new Date("invalid"), "DAILY"));
});


test("deliveries after a reward or terminal cap/budget state do not join the qualifying set", () => {
  assert.equal(shouldTrackIncentiveDelivery(null), true);
  assert.equal(shouldTrackIncentiveDelivery({ status: "TRACKING", rewardId: null }), true);
  assert.equal(shouldTrackIncentiveDelivery({ status: "REWARDED", rewardId: "reward-1" }), false);
  assert.equal(shouldTrackIncentiveDelivery({ status: "BUDGET_EXHAUSTED", rewardId: null }), false);
  assert.equal(shouldTrackIncentiveDelivery({ status: "CAP_REACHED", rewardId: null }), false);
});

test("full configured reward is all-or-nothing when Captain cap is insufficient", () => {
  const award = calculateIncentiveAward({
    configuredRewardPaise: 10_000,
    maxRewardPerCaptainPaise: 15_000,
    captainAllocatedPaise: 12_000,
    budgetAvailablePaise: 20_000,
  });
  assert.equal(award.rewardPaise, 0);
  assert.equal(award.eligible, false);
  assert.equal(award.capSufficient, false);
  assert.equal(award.budgetSufficient, true);
  assert.equal(award.reason, "CAP_REACHED");
});

test("full configured reward is all-or-nothing when restaurant budget is insufficient", () => {
  const award = calculateIncentiveAward({
    configuredRewardPaise: 10_000,
    maxRewardPerCaptainPaise: 50_000,
    captainAllocatedPaise: 0,
    budgetAvailablePaise: 9_999,
  });
  assert.equal(award.rewardPaise, 0);
  assert.equal(award.eligible, false);
  assert.equal(award.capSufficient, true);
  assert.equal(award.budgetSufficient, false);
  assert.equal(award.reason, "BUDGET_EXHAUSTED");
});

test("a full configured reward is available when both cap and budget cover it", () => {
  const award = calculateIncentiveAward({
    configuredRewardPaise: 10_000,
    maxRewardPerCaptainPaise: 20_000,
    captainAllocatedPaise: 5_000,
    budgetAvailablePaise: 10_000,
  });
  assert.equal(award.rewardPaise, 10_000);
  assert.equal(award.eligible, true);
  assert.equal(award.reason, null);
});

test("dispute closure restores only the status supported by funding counters", () => {
  assert.equal(deriveRewardStatusAfterDispute({ amountPaise: 10_000, allocatedPaise: 10_000, fundedPaise: 10_000 }), "READY_FOR_CAPTAIN_PAYOUT");
  assert.equal(deriveRewardStatusAfterDispute({ amountPaise: 10_000, allocatedPaise: 10_000, fundedPaise: 4_000 }), "PENDING_RESTAURANT_SETTLEMENT");
  assert.equal(deriveRewardStatusAfterDispute({ amountPaise: 10_000, allocatedPaise: 0, fundedPaise: 0 }), "EARNED");
  assert.throws(() => deriveRewardStatusAfterDispute({ amountPaise: 0, allocatedPaise: 0, fundedPaise: 0 }));
});

