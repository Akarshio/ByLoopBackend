export type RankingMode = "PINNED" | "BOOSTED" | "AUTOMATIC" | "DEMOTED";
export type RankingMetric = { restaurantId: string; todayOrders: number; previousSevenDayAverage: number; ratingCount: number; averageRating: number | null; adjustedRating?: number };
export type RankingConfig = {
  orderWeight: number; ratingWeight: number; todayOrderWeight: number; previousSevenDayWeight: number;
  bayesianPriorWeight: number; fallbackRating: number; platformRatingStabilityCount: number;
};
export type RankingOverride = { mode: RankingMode; manualPriority: number; startsAt: Date | string; endsAt: Date | string; scopeKey?: string };

export const DEFAULT_RANKING_CONFIG: RankingConfig = Object.freeze({
  orderWeight: 0.6, ratingWeight: 0.4, todayOrderWeight: 0.6, previousSevenDayWeight: 0.4,
  bayesianPriorWeight: 20, fallbackRating: 4.2, platformRatingStabilityCount: 100,
});

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Number.isFinite(value) ? value : min));
}

export function isEligibleRankingOrder(order: any, restaurantId?: unknown, outletId?: unknown): boolean {
  if (!order || !["DELIVERED", "COMPLETED"].includes(String(order.orderStatus))) return false;
  if (order.paymentStatus !== "PAID" || order.isTestOrder === true || order.rankingExcludedAt != null) return false;
  if (order.completedAt == null || !Number.isFinite(new Date(order.completedAt).getTime())) return false;
  if (restaurantId != null && String(order.restaurantId) !== String(restaurantId)) return false;
  if (outletId != null && String(order.outletId) !== String(outletId)) return false;
  return true;
}

export function isEligibleVerifiedRestaurantReview(review: any, order: any): boolean {
  if (!review || review.moderationStatus !== "PUBLISHED" || !Number.isInteger(review.rating) || review.rating < 1 || review.rating > 5) return false;
  if (!isEligibleRankingOrder(order, review.restaurantId, review.outletId)) return false;
  return String(review.customerId) === String(order.customerId);
}

export function platformRatingPrior(input: { count: number; total: number; stabilityCount: number; fallbackRating: number }): number {
  if (input.count >= input.stabilityCount && input.count > 0) return clamp(input.total / input.count, 1, 5);
  return clamp(input.fallbackRating, 1, 5);
}

/** Mid-rank percentile: ties receive the same score, and a uniform population stays uniform. */
export function percentileScores(values: Array<{ id: string; value: number }>): Map<string, number> {
  const result = new Map<string, number>();
  if (!values.length) return result;
  if (values.length === 1) { result.set(values[0]!.id, 50); return result; }
  const sorted = [...values].sort((a, b) => a.value - b.value || a.id.localeCompare(b.id));
  let below = 0;
  for (let index = 0; index < sorted.length;) {
    let end = index + 1;
    while (end < sorted.length && sorted[end]!.value === sorted[index]!.value) end += 1;
    const tiedCount = end - index;
    const averageRank = below + (tiedCount - 1) / 2;
    const score = clamp((averageRank / (sorted.length - 1)) * 100, 0, 100);
    for (let cursor = index; cursor < end; cursor += 1) result.set(sorted[cursor]!.id, score);
    below += tiedCount;
    index = end;
  }
  return result;
}

export function calculateAdjustedRating(input: {
  ratingCount: number; averageRating: number | null; platformAverageRating: number; priorWeight: number; fallbackRating: number;
}): number {
  const count = Math.max(0, Math.trunc(input.ratingCount));
  const prior = clamp(input.platformAverageRating, 1, 5) || clamp(input.fallbackRating, 1, 5);
  // With no reviews, the Bayesian result is the prior C itself. The prior
  // helper supplies the configured fallback until the platform sample is stable.
  if (!count || input.averageRating == null || !Number.isFinite(input.averageRating)) return prior;
  const reviewAverage = clamp(input.averageRating, 1, 5);
  const weight = Math.max(0, input.priorWeight);
  if (count + weight <= 0) return reviewAverage;
  return clamp(((count * reviewAverage) + (weight * prior)) / (count + weight), 1, 5);
}

export function buildOrganicScores(metrics: RankingMetric[], config: RankingConfig, platformAverageRating: number): Array<RankingMetric & {
  adjustedRating: number; todayOrderScore: number; previousSevenDayAverageScore: number; orderScore: number; ratingScore: number; organicScore: number;
}> {
  const todayPercentile = percentileScores(metrics.map((item) => ({ id: item.restaurantId, value: item.todayOrders })));
  const previousPercentile = percentileScores(metrics.map((item) => ({ id: item.restaurantId, value: item.previousSevenDayAverage })));
  const orderWeight = Math.max(0, config.orderWeight);
  const ratingWeight = Math.max(0, config.ratingWeight);
  const topTotal = orderWeight + ratingWeight || 1;
  const todayWeight = Math.max(0, config.todayOrderWeight);
  const previousWeight = Math.max(0, config.previousSevenDayWeight);
  const orderTotal = todayWeight + previousWeight || 1;
  return metrics.map((item) => {
    const adjustedRating = calculateAdjustedRating({ ratingCount: item.ratingCount, averageRating: item.averageRating, platformAverageRating, priorWeight: config.bayesianPriorWeight, fallbackRating: config.fallbackRating });
    const todayOrderScore = todayPercentile.get(item.restaurantId) ?? 50;
    const previousSevenDayAverageScore = previousPercentile.get(item.restaurantId) ?? 50;
    const orderScore = ((todayOrderScore * todayWeight) + (previousSevenDayAverageScore * previousWeight)) / orderTotal;
    const ratingScore = clamp(((adjustedRating - 1) / 4) * 100, 0, 100);
    const organicScore = clamp(((orderScore * orderWeight) + (ratingScore * ratingWeight)) / topTotal, 0, 100);
    return { ...item, adjustedRating, todayOrderScore, previousSevenDayAverageScore, orderScore, ratingScore, organicScore };
  });
}

export function isOverrideEffective(override: RankingOverride | null | undefined, now = new Date()): boolean {
  if (!override) return false;
  const startsAt = new Date(override.startsAt).getTime();
  const endsAt = new Date(override.endsAt).getTime();
  return Number.isFinite(startsAt) && Number.isFinite(endsAt) && startsAt <= now.getTime() && endsAt > now.getTime() && override.mode !== "AUTOMATIC";
}

export function compareRestaurantRankings(a: any, b: any): number {
  const precedence: Record<RankingMode, number> = { PINNED: 0, BOOSTED: 1, AUTOMATIC: 2, DEMOTED: 3 };
  const aMode: RankingMode = a.effectiveMode ?? "AUTOMATIC";
  const bMode: RankingMode = b.effectiveMode ?? "AUTOMATIC";
  const modeDifference = precedence[aMode] - precedence[bMode];
  if (modeDifference) return modeDifference;
  if (aMode === "PINNED" || aMode === "BOOSTED") {
    const priorityDifference = Number(b.manualPriority ?? 0) - Number(a.manualPriority ?? 0);
    if (priorityDifference) return priorityDifference;
  }
  const organicDifference = Number(b.organicScore ?? 0) - Number(a.organicScore ?? 0);
  if (Math.abs(organicDifference) > 1e-9) return organicDifference;
  const ratingDifference = Number(b.adjustedRating ?? 0) - Number(a.adjustedRating ?? 0);
  if (Math.abs(ratingDifference) > 1e-9) return ratingDifference;
  const orderDifference = Number(b.previousSevenDayAverage ?? 0) - Number(a.previousSevenDayAverage ?? 0);
  if (Math.abs(orderDifference) > 1e-9) return orderDifference;
  return String(a.restaurantId).localeCompare(String(b.restaurantId));
}

export function validateRankingConfiguration(input: RankingConfig): string[] {
  const errors: string[] = [];
  for (const [name, value] of Object.entries(input)) if (!Number.isFinite(value)) errors.push(`${name} must be finite`);
  if (Math.abs(input.orderWeight + input.ratingWeight - 1) > 1e-6) errors.push("orderWeight and ratingWeight must total 1");
  if (Math.abs(input.todayOrderWeight + input.previousSevenDayWeight - 1) > 1e-6) errors.push("todayOrderWeight and previousSevenDayWeight must total 1");
  if (input.bayesianPriorWeight < 0 || input.bayesianPriorWeight > 10000) errors.push("bayesianPriorWeight must be between 0 and 10000");
  if (input.fallbackRating < 1 || input.fallbackRating > 5) errors.push("fallbackRating must be between 1 and 5");
  if (!Number.isInteger(input.platformRatingStabilityCount) || input.platformRatingStabilityCount < 1 || input.platformRatingStabilityCount > 1000000) errors.push("platformRatingStabilityCount must be an integer between 1 and 1000000");
  return errors;
}

function localDateParts(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date);
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return { year: get("year"), month: get("month"), day: get("day") };
}
function zonedMidnightUtc(parts: { year: number; month: number; day: number }, timeZone: string): Date {
  const desired = Date.UTC(parts.year, parts.month - 1, parts.day, 0, 0, 0, 0);
  let guess = desired;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const rendered = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(new Date(guess));
    const value = (type: string) => Number(rendered.find((part) => part.type === type)?.value);
    const renderedUtc = Date.UTC(value("year"), value("month") - 1, value("day"), value("hour"), value("minute"), value("second"));
    const correction = desired - renderedUtc;
    guess += correction;
    if (Math.abs(correction) < 1000) break;
  }
  return new Date(guess);
}
function addCalendarDays(parts: { year: number; month: number; day: number }, days: number) {
  const date = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days));
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}
export function getRankingDayWindow(now = new Date(), timeZone = "Asia/Kolkata") {
  const today = localDateParts(now, timeZone);
  const todayStart = zonedMidnightUtc(today, timeZone);
  const tomorrowStart = zonedMidnightUtc(addCalendarDays(today, 1), timeZone);
  const previousSevenStart = zonedMidnightUtc(addCalendarDays(today, -7), timeZone);
  return { previousSevenStart, todayStart, tomorrowStart };
}


export type RestaurantRankingRefreshFreshnessState = {
  requestedGeneration?: number;
  completedGeneration?: number;
  completedAt?: Date | string | null;
  completedConfigurationVersion?: number | null;
};

export type PrecomputedRestaurantRanking = {
  fresh: boolean;
  metric: RankingMetric;
  score: {
    adjustedRating: number;
    todayOrderScore: number;
    previousSevenDayAverageScore: number;
    orderScore: number;
    ratingScore: number;
    organicScore: number;
  };
};

/**
 * Resolve the already-normalized marketplace snapshot for a Customer listing.
 * This function deliberately never recalculates percentiles from the supplied
 * listing rows. Missing, stale, or mismatched snapshots receive one stable,
 * neutral score until a global rebuild completes.
 */
export function resolvePrecomputedRestaurantRanking(input: {
  snapshot: any | null | undefined;
  refreshState: RestaurantRankingRefreshFreshnessState | null | undefined;
  configurationVersion: number;
  fallbackRating: number;
  now?: Date;
  maxAgeMs?: number;
}): PrecomputedRestaurantRanking {
  const nowMs = (input.now ?? new Date()).getTime();
  const maxAgeMs = input.maxAgeMs ?? 10 * 60 * 1000;
  const completedAtMs = input.refreshState?.completedAt == null
    ? Number.NaN
    : new Date(input.refreshState.completedAt).getTime();
  const generationIsClean = Number(input.refreshState?.requestedGeneration ?? -1)
    === Number(input.refreshState?.completedGeneration ?? -2);
  const refreshIsFresh = generationIsClean
    && Number(input.refreshState?.completedConfigurationVersion ?? -1) === input.configurationVersion
    && Number.isFinite(completedAtMs)
    && completedAtMs <= nowMs
    && nowMs - completedAtMs <= maxAgeMs;
  const snapshot = input.snapshot;
  const scoreFields = ["todayOrderScore", "previousSevenDayAverageScore", "orderScore", "ratingScore", "organicScore"] as const;
  const validScores = Boolean(snapshot)
    && scoreFields.every((field) => snapshot[field] != null && Number.isFinite(Number(snapshot[field])) && Number(snapshot[field]) >= 0 && Number(snapshot[field]) <= 100)
    && Number.isFinite(Number(snapshot.adjustedRating))
    && Number(snapshot.adjustedRating) >= 1
    && Number(snapshot.adjustedRating) <= 5;
  const fresh = Boolean(snapshot?.active === true)
    && Number(snapshot?.configurationVersion) === input.configurationVersion
    && refreshIsFresh
    && validScores;

  if (fresh) {
    const ratingCount = Math.max(0, Number(snapshot.validRatingCount ?? 0));
    const averageRating = snapshot.combinedAverageRating == null ? null : Number(snapshot.combinedAverageRating);
    return {
      fresh: true,
      metric: {
        restaurantId: String(snapshot.restaurantId),
        todayOrders: Math.max(0, Number(snapshot.todayCompletedOrderCount ?? 0)),
        previousSevenDayAverage: Math.max(0, Number(snapshot.previousSevenDayAverageDailyOrders ?? 0)),
        ratingCount,
        averageRating: Number.isFinite(averageRating) ? averageRating : null,
      },
      score: {
        adjustedRating: Number(snapshot.adjustedRating),
        todayOrderScore: Number(snapshot.todayOrderScore),
        previousSevenDayAverageScore: Number(snapshot.previousSevenDayAverageScore),
        orderScore: Number(snapshot.orderScore),
        ratingScore: Number(snapshot.ratingScore),
        organicScore: Number(snapshot.organicScore),
      },
    };
  }

  return {
    fresh: false,
    metric: { restaurantId: String(snapshot?.restaurantId ?? ""), todayOrders: 0, previousSevenDayAverage: 0, ratingCount: 0, averageRating: null },
    score: {
      adjustedRating: clamp(input.fallbackRating, 1, 5),
      todayOrderScore: 50,
      previousSevenDayAverageScore: 50,
      orderScore: 50,
      ratingScore: 50,
      organicScore: 50,
    },
  };
}
