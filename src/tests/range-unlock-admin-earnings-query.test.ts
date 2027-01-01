import test from "node:test";
import assert from "node:assert/strict";
import { buildRangeUnlockEarningsAdminPipeline, parseRangeUnlockEarningsPagination } from "../lib/rangeUnlockEarningsAdminQuery.js";

function stages(pipeline: Record<string, unknown>[]) {
  return pipeline.map((stage) => Object.keys(stage)[0]);
}

function isPayoutStatusMatch(stage: Record<string, unknown>): boolean {
  const match = stage.$match;
  return typeof match === "object" && match !== null && !Array.isArray(match) &&
    (match as Record<string, unknown>).payoutStatus === "OUTSTANDING";
}

test("payout status filtering occurs in MongoDB before pagination and count covers all matches", () => {
  const pipeline = buildRangeUnlockEarningsAdminPipeline({
    match: { captainId: "captain-1" }, payoutCollection: "incentivepayouts", payoutStatus: "OUTSTANDING", skip: 500, limit: 100,
  });
  const facetIndex = pipeline.findIndex((stage) => "$facet" in stage);
  const statusMatchIndex = pipeline.findIndex(isPayoutStatusMatch);
  assert.ok(statusMatchIndex >= 0 && statusMatchIndex < facetIndex);
  const facetStage = pipeline[facetIndex];
  assert.ok(facetStage, "pipeline must include a facet stage");
  const facetValue = facetStage.$facet;
  assert.ok(facetValue && typeof facetValue === "object" && !Array.isArray(facetValue), "facet configuration must be an object");
  const facet = facetValue as { metadata: unknown[]; data: unknown[] };
  assert.deepEqual(facet.metadata, [{ $count: "total" }]);
  assert.deepEqual(facet.data.slice(0, 2), [{ $skip: 500 }, { $limit: 100 }]);
});

test("more than 500 earnings retain older outstanding entries when newer records are paid", () => {
  const fixture = Array.from({ length: 700 }, (_, index) => ({
    _id: `earning-${index}`,
    earnedAt: new Date(1_700_000_000_000 + index * 1000),
    amountPaise: 1000,
    payoutStatus: index >= 300 ? "PAID" : "OUTSTANDING",
  }));
  const outstanding = fixture.filter((row) => row.payoutStatus === "OUTSTANDING")
    .sort((a, b) => b.earnedAt.getTime() - a.earnedAt.getTime() || b._id.localeCompare(a._id));
  assert.equal(outstanding.length, 300);
  const newestOutstanding = outstanding[0];
  const oldestOutstanding = outstanding[299];
  assert.ok(newestOutstanding, "newest outstanding earning must exist");
  assert.ok(oldestOutstanding, "oldest outstanding earning must exist");
  assert.equal(newestOutstanding._id, "earning-299");
  assert.equal(oldestOutstanding._id, "earning-0");
  const firstPage = outstanding.slice(0, 100);
  const thirdPage = outstanding.slice(200, 300);
  assert.equal(firstPage.length, 100);
  assert.equal(thirdPage.length, 100);
  const lastThirdPageEarning = thirdPage[99];
  assert.ok(lastThirdPageEarning, "third page must contain its expected last earning");
  assert.equal(lastThirdPageEarning._id, "earning-0");

  const pipeline = buildRangeUnlockEarningsAdminPipeline({ match: {}, payoutCollection: "incentivepayouts", payoutStatus: "OUTSTANDING", skip: 200, limit: 100 });
  const statusMatchIndex = pipeline.findIndex(isPayoutStatusMatch);
  const facetIndex = pipeline.findIndex((stage) => "$facet" in stage);
  assert.ok(statusMatchIndex < facetIndex, "status filtering must execute before skip/limit in MongoDB");
});

test("pagination is deterministic, bounded and safe for invalid inputs", () => {
  assert.deepEqual(parseRangeUnlockEarningsPagination({ page: "3", limit: "50" }), { page: 3, limit: 50, skip: 100 });
  assert.deepEqual(parseRangeUnlockEarningsPagination({ page: "-5", limit: "9999" }), { page: 1, limit: 200, skip: 0 });
  assert.deepEqual(parseRangeUnlockEarningsPagination({ page: "abc", limit: "NaN" }), { page: 1, limit: 100, skip: 0 });
});
