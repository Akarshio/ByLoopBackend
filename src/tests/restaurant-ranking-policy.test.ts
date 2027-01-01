import test from "node:test";
import assert from "node:assert/strict";
import {
  buildOrganicScores,
  calculateAdjustedRating,
  compareRestaurantRankings,
  getRankingDayWindow,
  isOverrideEffective,
  isEligibleRankingOrder,
  isEligibleVerifiedRestaurantReview,
  platformRatingPrior,
  percentileScores,
  validateRankingConfiguration,
  resolvePrecomputedRestaurantRanking,
} from "../lib/restaurantRankingPolicy.js";
import { compareOutletFulfilmentCandidates, groupOutletsByRestaurant, mapRequestedCartToOutlet, paginateRankedRestaurants, validateQuotedMenuSnapshot } from "../lib/restaurantOutletCartPolicy.js";

const config = {
  orderWeight: 0.6, ratingWeight: 0.4, todayOrderWeight: 0.6, previousSevenDayWeight: 0.4,
  bayesianPriorWeight: 20, fallbackRating: 4.2, platformRatingStabilityCount: 100,
};

test("ranking uses the configured 60/40 organic blend and 60/40 order subweights", () => {
  const scores = buildOrganicScores([
    { restaurantId: "a", todayOrders: 20, previousSevenDayAverage: 10, ratingCount: 0, averageRating: null },
    { restaurantId: "b", todayOrders: 10, previousSevenDayAverage: 20, ratingCount: 100, averageRating: 5 },
  ], config, 4.2);
  assert.equal(scores.length, 2);
  for (const row of scores) {
    assert.ok(row.organicScore >= 0 && row.organicScore <= 100);
    assert.equal(row.orderScore, row.todayOrderScore * 0.6 + row.previousSevenDayAverageScore * 0.4);
    assert.equal(row.organicScore, row.orderScore * 0.6 + row.ratingScore * 0.4);
  }
});

test("all identical order values receive equal percentile scores", () => {
  const values = percentileScores([{ id: "a", value: 7 }, { id: "b", value: 7 }, { id: "c", value: 7 }]);
  assert.equal(values.get("a"), values.get("b"));
  assert.equal(values.get("b"), values.get("c"));
});

test("Bayesian rating weights the combined review count rather than outlet averages", () => {
  const combined = calculateAdjustedRating({ ratingCount: 120, averageRating: (4.8 * 100 + 4.2 * 20) / 120, platformAverageRating: 4.1, priorWeight: 20, fallbackRating: 4.2 });
  const expected = (120 * ((4.8 * 100 + 4.2 * 20) / 120) + 20 * 4.1) / 140;
  assert.ok(Math.abs(combined - expected) < 1e-10);
});

test("new restaurants with no reviews use the platform prior or configured fallback without fabricating reviews", () => {
  assert.equal(calculateAdjustedRating({ ratingCount: 0, averageRating: null, platformAverageRating: 4.2, priorWeight: 20, fallbackRating: 4.2 }), 4.2);
  assert.equal(calculateAdjustedRating({ ratingCount: 0, averageRating: null, platformAverageRating: 4.55, priorWeight: 20, fallbackRating: 4.2 }), 4.55);
});

test("previous seven-day window contains seven complete local calendar days", () => {
  const now = new Date("2026-12-29T10:00:00.000Z");
  const window = getRankingDayWindow(now, "Asia/Kolkata");
  assert.equal(window.todayStart.toISOString(), "2026-12-28T18:30:00.000Z");
  assert.equal(window.tomorrowStart.toISOString(), "2026-12-29T18:30:00.000Z");
  assert.equal(window.previousSevenStart.toISOString(), "2026-12-21T18:30:00.000Z");
});

test("manual overrides expire at their actual end timestamp", () => {
  const override = { mode: "PINNED" as const, manualPriority: 5, startsAt: "2026-12-01T00:00:00Z", endsAt: "2026-12-10T00:00:00Z" };
  assert.equal(isOverrideEffective(override, new Date("2026-12-09T23:59:59Z")), true);
  assert.equal(isOverrideEffective(override, new Date("2026-12-10T00:00:00Z")), false);
});

test("ranking precedence is pinned, boosted, automatic, then demoted", () => {
  const make = (restaurantId: string, effectiveMode: any, organicScore = 100) => ({ restaurantId, effectiveMode, organicScore, adjustedRating: 4.2, previousSevenDayAverage: 1, manualPriority: 1 });
  const rows = [make("d", "DEMOTED"), make("a", "AUTOMATIC"), make("b", "BOOSTED"), make("c", "PINNED")].sort(compareRestaurantRankings);
  assert.deepEqual(rows.map((row) => row.restaurantId), ["c", "b", "a", "d"]);
});

test("ranking configuration rejects weights that do not total 1", () => {
  assert.ok(validateRankingConfiguration({ ...config, orderWeight: 0.5 }).some((error) => error.includes("total 1")));
  assert.deepEqual(validateRankingConfiguration(config), []);
});

test("cart mapping requires an exact unique item and selected option match", () => {
  const requested = [{ menuItemId: "source-1", quantity: 2, instructions: "less spicy", options: ["src-opt"] }];
  const sourceMenuItems = [{ _id: "source-1", name: "Paneer Wrap", options: [{ _id: "src-opt", name: "Extra Cheese", active: true }] }];
  const targetMenuItems = [{ _id: "target-1", name: " paneer wrap ", available: true, options: [{ _id: "target-opt", name: "extra cheese", active: true }] }];
  assert.deepEqual(mapRequestedCartToOutlet({ requestedItems: requested, sourceMenuItems, targetMenuItems }), [{ menuItemId: "target-1", quantity: 2, instructions: "less spicy", options: ["target-opt"] }]);
});

test("cart mapping rejects missing and ambiguous menu matches", () => {
  const requested = [{ menuItemId: "source-1", quantity: 1 }];
  const sourceMenuItems = [{ _id: "source-1", name: "Paneer Wrap", options: [] }];
  assert.equal(mapRequestedCartToOutlet({ requestedItems: requested, sourceMenuItems, targetMenuItems: [] }), null);
  assert.equal(mapRequestedCartToOutlet({ requestedItems: requested, sourceMenuItems, targetMenuItems: [{ _id: "a", name: "Paneer Wrap" }, { _id: "b", name: "paneer wrap" }] }), null);
});

test("cart mapping rejects an option not offered by the alternative outlet", () => {
  const requested = [{ menuItemId: "source-1", quantity: 1, options: ["src-opt"] }];
  const sourceMenuItems = [{ _id: "source-1", name: "Paneer Wrap", options: [{ _id: "src-opt", name: "Extra Cheese", active: true }] }];
  const targetMenuItems = [{ _id: "target-1", name: "Paneer Wrap", options: [{ _id: "target-opt", name: "Jalapeno", active: true }] }];
  assert.equal(mapRequestedCartToOutlet({ requestedItems: requested, sourceMenuItems, targetMenuItems }), null);
});


test("single eligible restaurant receives a neutral 50th-percentile order score", () => {
  const [row] = buildOrganicScores([{ restaurantId: "only", todayOrders: 12, previousSevenDayAverage: 4, ratingCount: 0, averageRating: null }], config, 4.2);
  assert.equal(row?.todayOrderScore, 50);
  assert.equal(row?.previousSevenDayAverageScore, 50);
});

test("restaurant grouping happens before pagination and produces one card for five outlets", () => {
  const grouped = groupOutletsByRestaurant([
    { restaurantId: "abc", outletId: "a" }, { restaurantId: "abc", outletId: "b" },
    { restaurantId: "abc", outletId: "c" }, { restaurantId: "abc", outletId: "d" },
    { restaurantId: "abc", outletId: "e" }, { restaurantId: "xyz", outletId: "x" },
  ]);
  assert.equal(grouped.get("abc")?.length, 5);
  const page = paginateRankedRestaurants({ rows: [...grouped.keys()], page: 1, limit: 1, compare: (a, b) => a.localeCompare(b) });
  assert.equal(page.total, 2);
  assert.deepEqual(page.data, ["abc"]);
});

test("restaurant-level pagination has deterministic ordering and complete totals", () => {
  const page = paginateRankedRestaurants({ rows: ["c", "a", "b"], page: 2, limit: 1, compare: (a, b) => a.localeCompare(b) });
  assert.equal(page.total, 3);
  assert.equal(page.totalPages, 3);
  assert.deepEqual(page.data, ["b"]);
});

test("normal-range outlets are preferred over closer extended-range outlets", () => {
  const rows = [
    { outletId: "near-unlock", rangeStatus: "UNLOCK_REQUIRED", distanceKm: 2 },
    { outletId: "far-normal", rangeStatus: "SERVICEABLE", distanceKm: 6 },
  ].sort(compareOutletFulfilmentCandidates);
  assert.equal(rows[0]?.outletId, "far-normal");
});

test("eligible outlet candidates use distance then stable outlet ID as tie-breakers", () => {
  const rows = [
    { outletId: "b", rangeStatus: "SERVICEABLE", distanceKm: 3 },
    { outletId: "c", rangeStatus: "SERVICEABLE", distanceKm: 2 },
    { outletId: "a", rangeStatus: "SERVICEABLE", distanceKm: 2 },
  ].sort(compareOutletFulfilmentCandidates);
  assert.deepEqual(rows.map((row) => row.outletId), ["a", "c", "b"]);
});

const menuQuote = [{ menuItemId: "m1", name: "Paneer Wrap", quantity: 2, unitPricePaise: 15000, totalPricePaise: 30000, options: [{ menuOptionId: "o1", name: "Extra Cheese", pricePaise: 2000 }] }];
const liveMenu = [{ _id: "m1", restaurantId: "r1", outletId: "out1", name: "Paneer Wrap", pricePaise: 13000, available: true, options: [{ _id: "o1", name: "Extra Cheese", pricePaise: 2000, active: true }] }];

test("transaction menu snapshot accepts unchanged item, option, price and outlet attribution", () => {
  assert.deepEqual(validateQuotedMenuSnapshot({ quotedItems: menuQuote, currentMenuItems: liveMenu, outletId: "out1", restaurantId: "r1" }), { valid: true });
});

test("transaction menu snapshot rejects changed price, removed option, and wrong outlet", () => {
  const changedPrice = [{ ...liveMenu[0], pricePaise: 14000 }];
  const missingOption = [{ ...liveMenu[0], options: [] }];
  const wrongOutlet = [{ ...liveMenu[0], outletId: "out2" }];
  assert.equal(validateQuotedMenuSnapshot({ quotedItems: menuQuote, currentMenuItems: changedPrice, outletId: "out1", restaurantId: "r1" }).reason, "MENU_ITEM_PRICE_CHANGED");
  assert.equal(validateQuotedMenuSnapshot({ quotedItems: menuQuote, currentMenuItems: missingOption, outletId: "out1", restaurantId: "r1" }).reason, "MENU_OPTION_MISSING_OR_UNAVAILABLE");
  assert.equal(validateQuotedMenuSnapshot({ quotedItems: menuQuote, currentMenuItems: wrongOutlet, outletId: "out1", restaurantId: "r1" }).reason, "MENU_ITEM_ATTRIBUTION_CHANGED");
});


test("platform rating prior uses the fallback until the configured stability threshold", () => {
  assert.equal(platformRatingPrior({ count: 99, total: 500, stabilityCount: 100, fallbackRating: 4.2 }), 4.2);
  assert.equal(platformRatingPrior({ count: 100, total: 430, stabilityCount: 100, fallbackRating: 4.2 }), 4.3);
});

test("ranking order eligibility includes only paid, valid delivered orders", () => {
  const order = { orderStatus: "DELIVERED", paymentStatus: "PAID", isTestOrder: false, rankingExcludedAt: null, completedAt: new Date("2026-12-28T10:00:00Z"), restaurantId: "r1", outletId: "o1", customerId: "c1" };
  assert.equal(isEligibleRankingOrder(order, "r1", "o1"), true);
  assert.equal(isEligibleRankingOrder({ ...order, orderStatus: "OUT_FOR_DELIVERY" }, "r1", "o1"), false);
  assert.equal(isEligibleRankingOrder({ ...order, paymentStatus: "REFUNDED" }, "r1", "o1"), false);
  assert.equal(isEligibleRankingOrder({ ...order, isTestOrder: true }, "r1", "o1"), false);
  assert.equal(isEligibleRankingOrder({ ...order, rankingExcludedAt: new Date() }, "r1", "o1"), false);
  assert.equal(isEligibleRankingOrder(order, "other", "o1"), false);
  assert.equal(isEligibleRankingOrder({ ...order, completedAt: null }, "r1", "o1"), false);
  assert.equal(isEligibleRankingOrder({ ...order, completedAt: "invalid-date" }, "r1", "o1"), false);
});

test("verified review must belong to its paid delivered order and preserved outlet attribution", () => {
  const order = { orderStatus: "COMPLETED", paymentStatus: "PAID", isTestOrder: false, rankingExcludedAt: null, completedAt: new Date(), restaurantId: "r1", outletId: "o1", customerId: "c1" };
  const review = { moderationStatus: "PUBLISHED", rating: 5, restaurantId: "r1", outletId: "o1", customerId: "c1" };
  assert.equal(isEligibleVerifiedRestaurantReview(review, order), true);
  assert.equal(isEligibleVerifiedRestaurantReview({ ...review, customerId: "c2" }, order), false);
  assert.equal(isEligibleVerifiedRestaurantReview({ ...review, outletId: "o2" }, order), false);
  assert.equal(isEligibleVerifiedRestaurantReview({ ...review, moderationStatus: "HIDDEN" }, order), false);
  assert.equal(isEligibleVerifiedRestaurantReview({ ...review, rating: null }, order), false);
});

test("one and two genuine reviews are confidence-weighted instead of treated as full-confidence averages", () => {
  const oneFiveStar = calculateAdjustedRating({ ratingCount: 1, averageRating: 5, platformAverageRating: 4.2, priorWeight: 20, fallbackRating: 4.2 });
  const twoFiveStar = calculateAdjustedRating({ ratingCount: 2, averageRating: 5, platformAverageRating: 4.2, priorWeight: 20, fallbackRating: 4.2 });
  assert.ok(oneFiveStar > 4.2 && oneFiveStar < twoFiveStar);
  assert.ok(twoFiveStar < 5);
});

test("large multi-outlet review counts use the combined review count in the Bayesian prior", () => {
  const average = (4.8 * 400 + 4.1 * 150 + 3.9 * 50) / 600;
  const adjusted = calculateAdjustedRating({ ratingCount: 600, averageRating: average, platformAverageRating: 4.25, priorWeight: 20, fallbackRating: 4.2 });
  assert.ok(Math.abs(adjusted - ((600 * average + 20 * 4.25) / 620)) < 1e-10);
});

test("percentile normalization limits the effect of an extreme high-volume outlier", () => {
  const scores = percentileScores([{ id: "low", value: 1 }, { id: "mid1", value: 2 }, { id: "mid2", value: 3 }, { id: "outlier", value: 1000000 }]);
  const actual = [scores.get("low"), scores.get("mid1"), scores.get("mid2"), scores.get("outlier")];
  [0, 100 / 3, 200 / 3, 100].forEach((expected, index) => assert.ok(Math.abs(Number(actual[index]) - expected) < 1e-10));
});

test("manual priority is deterministic within PINNED and BOOSTED modes", () => {
  const make = (restaurantId: string, effectiveMode: any, manualPriority: number) => ({ restaurantId, effectiveMode, manualPriority, organicScore: 50, adjustedRating: 4.2, previousSevenDayAverage: 1 });
  const rows = [make("low", "PINNED", 1), make("high", "PINNED", 10), make("boost", "BOOSTED", 999)].sort(compareRestaurantRankings);
  assert.deepEqual(rows.map((row) => row.restaurantId), ["high", "low", "boost"]);
});

test("ranking window handles year and month boundaries in the business timezone", () => {
  const window = getRankingDayWindow(new Date("2026-01-01T04:00:00.000Z"), "Asia/Kolkata");
  assert.equal(window.todayStart.toISOString(), "2025-12-31T18:30:00.000Z");
  assert.equal(window.previousSevenStart.toISOString(), "2025-12-24T18:30:00.000Z");
  assert.equal(window.tomorrowStart.toISOString(), "2026-01-01T18:30:00.000Z");
});



const listingSnapshotState = {
  requestedGeneration: 12,
  completedGeneration: 12,
  completedAt: new Date("2026-12-29T12:00:00.000Z"),
  completedConfigurationVersion: 4,
};
const listingSnapshot = (restaurantId: string, organicScore: number) => ({
  restaurantId, active: true, configurationVersion: 4, validRatingCount: 22,
  todayCompletedOrderCount: 18, previousSevenDayAverageDailyOrders: 6.5,
  combinedAverageRating: 4.6, adjustedRating: 4.45,
  todayOrderScore: 90, previousSevenDayAverageScore: 70, orderScore: 82,
  ratingScore: 86.25, organicScore,
});

test("Customer category/search/serviceability filters reuse the same global snapshot score", () => {
  const now = new Date("2026-12-29T12:01:00.000Z");
  const a = listingSnapshot("restaurant-a", 97);
  const b = listingSnapshot("restaurant-b", 67);
  const c = listingSnapshot("restaurant-c", 37);
  const resolve = (snapshot: any) => resolvePrecomputedRestaurantRanking({
    snapshot, refreshState: listingSnapshotState, configurationVersion: 4, fallbackRating: 4.2, now,
  });

  const all = [a, b, c].map(resolve);
  const categoryFiltered = [b, c].map(resolve);
  const searchFiltered = [b].map(resolve);
  const serviceabilityFiltered = [c].map(resolve);
  assert.equal(all[1]!.score.organicScore, categoryFiltered[0]!.score.organicScore);
  assert.equal(all[1]!.score.organicScore, searchFiltered[0]!.score.organicScore);
  assert.equal(all[2]!.score.organicScore, serviceabilityFiltered[0]!.score.organicScore);
  assert.deepEqual(all.map((row) => row.score.organicScore), [97, 67, 37]);
});

test("removing a higher-ranked restaurant from the current result set never increases another snapshot score", () => {
  const now = new Date("2026-12-29T12:01:00.000Z");
  const snapshots = [listingSnapshot("a", 97), listingSnapshot("b", 67), listingSnapshot("c", 37)];
  const scoreFor = (id: string, currentResultIds: string[]) => {
    assert.ok(currentResultIds.includes(id));
    const snapshot = snapshots.find((row) => row.restaurantId === id)!;
    return resolvePrecomputedRestaurantRanking({ snapshot, refreshState: listingSnapshotState, configurationVersion: 4, fallbackRating: 4.2, now }).score.organicScore;
  };
  const before = scoreFor("b", ["a", "b", "c"]);
  const after = scoreFor("b", ["b", "c"]);
  assert.equal(before, 67);
  assert.equal(after, 67);
});

test("missing, stale, dirty, or old-configuration snapshots use a stable neutral fallback", () => {
  const now = new Date("2026-12-29T13:00:00.000Z");
  const snapshot = listingSnapshot("r1", 98);
  const resolve = (state: any, configurationVersion = 4) => resolvePrecomputedRestaurantRanking({
    snapshot, refreshState: state, configurationVersion, fallbackRating: 4.2, now,
  });
  const dirty = resolve({ ...listingSnapshotState, requestedGeneration: 13 });
  const stale = resolve({ ...listingSnapshotState, completedAt: new Date("2026-12-29T12:00:00.000Z") });
  const configChanged = resolve(listingSnapshotState, 5);
  const missing = resolvePrecomputedRestaurantRanking({ snapshot: null, refreshState: listingSnapshotState, configurationVersion: 4, fallbackRating: 4.2, now });
  const nullScore = resolvePrecomputedRestaurantRanking({ snapshot: { ...snapshot, organicScore: null }, refreshState: listingSnapshotState, configurationVersion: 4, fallbackRating: 4.2, now: new Date("2026-12-29T12:01:00.000Z") });
  for (const result of [dirty, stale, configChanged, missing, nullScore]) {
    assert.equal(result.fresh, false);
    assert.equal(result.score.organicScore, 50);
    assert.equal(result.score.adjustedRating, 4.2);
  }
});

test("fresh precomputed snapshot scores and manual overrides remain independent", () => {
  const resolved = resolvePrecomputedRestaurantRanking({
    snapshot: listingSnapshot("r1", 72), refreshState: listingSnapshotState,
    configurationVersion: 4, fallbackRating: 4.2, now: new Date("2026-12-29T12:01:00.000Z"),
  });
  const rows = [
    { restaurantId: "organic", effectiveMode: "AUTOMATIC", ...resolved.score, previousSevenDayAverage: 6 },
    { restaurantId: "pinned", effectiveMode: "PINNED", manualPriority: 100, ...resolved.score, previousSevenDayAverage: 0 },
  ].sort(compareRestaurantRankings);
  assert.equal(rows[0]!.restaurantId, "pinned");
  assert.equal(rows[0]!.organicScore, 72);
});
