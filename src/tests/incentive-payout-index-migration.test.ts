import test from "node:test";
import assert from "node:assert/strict";
import { planIncentivePayoutIndexMigration } from "../lib/incentivePayoutIndexMigration.js";

const canonical = { name: "rewardId_1", key: { rewardId: 1 }, unique: true, partialFilterExpression: { rewardId: { $type: "objectId" } } };
const legacy = { name: "rewardId_1", key: { rewardId: 1 }, unique: true };

test("payout migration recognizes and preserves the canonical partial unique rewardId index", () => {
  assert.deepEqual(planIncentivePayoutIndexMigration([canonical]), { dropIndexNames: [] });
});

test("payout migration replaces only the exact legacy single-field unique rewardId index", () => {
  assert.deepEqual(planIncentivePayoutIndexMigration([{ name: "_id_", key: { _id: 1 }, unique: true }, legacy]), { dropIndexNames: ["rewardId_1"] });
});

test("payout migration rejects unsupported single-field rewardId indexes", () => {
  assert.throws(() => planIncentivePayoutIndexMigration([{ name: "custom_reward", key: { rewardId: 1 }, unique: true, sparse: true }]), /Unsupported IncentivePayout index/);
  assert.throws(() => planIncentivePayoutIndexMigration([{ name: "rewardId_desc", key: { rewardId: -1 }, unique: true }]), /Unsupported IncentivePayout index/);
});

test("payout migration rejects compound rewardId and captainId indexes", () => {
  assert.throws(() => planIncentivePayoutIndexMigration([{ name: "compound", key: { rewardId: 1, captainId: 1 }, unique: true }]), /Unsupported IncentivePayout index/);
});

test("payout migration rejects compound unique rewardId indexes with different sort order", () => {
  assert.throws(() => planIncentivePayoutIndexMigration([{ name: "compound_desc", key: { rewardId: -1, captainId: 1 }, unique: true }]), /Unsupported IncentivePayout index/);
});

test("payout migration is a no-op when no existing index contains rewardId", () => {
  assert.deepEqual(planIncentivePayoutIndexMigration([{ name: "_id_", key: { _id: 1 }, unique: true }, { name: "captainId_1", key: { captainId: 1 } }]), { dropIndexNames: [] });
});

test("a successful migration plan is safe to rerun against the canonical resulting index", () => {
  const firstPlan = planIncentivePayoutIndexMigration([legacy]);
  assert.deepEqual(firstPlan, { dropIndexNames: ["rewardId_1"] });
  assert.deepEqual(planIncentivePayoutIndexMigration([canonical]), { dropIndexNames: [] });
});

test("unknown compound index aborts the entire plan before any drop list is returned", () => {
  assert.throws(() => planIncentivePayoutIndexMigration([legacy, { name: "unknown_compound", key: { rewardId: 1, captainId: 1 }, unique: true }]), /refusing destructive migration/);
});
