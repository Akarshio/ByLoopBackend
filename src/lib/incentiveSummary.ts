export const INCENTIVE_REWARD_SUMMARY_STATUSES = [
  "EARNED",
  "AWAITING_RESTAURANT_SETTLEMENT",
  "RESTAURANT_SETTLEMENT_COMPLETED",
  "UNDER_REVIEW",
  "READY_FOR_CAPTAIN_PAYOUT",
  "PAID",
  "REVERSED",
] as const;

export type IncentiveRewardSummaryStatus = typeof INCENTIVE_REWARD_SUMMARY_STATUSES[number];

export type IncentiveRewardSummaryBucket = {
  count: number;
  amountPaise: number;
  allocatedPaise: number;
  fundedPaise: number;
};

export type IncentiveRewardSummary = {
  totalCount: number;
  totalPaise: number;
  byStatus: Record<IncentiveRewardSummaryStatus, IncentiveRewardSummaryBucket>;
};

export function getIncentiveRewardSummaryStatus(status: string, hasActiveDispute: boolean): IncentiveRewardSummaryStatus {
  if (status === "PAID") return "PAID";
  if (status === "REVERSED") return "REVERSED";
  if (status === "UNDER_REVIEW" || hasActiveDispute) return "UNDER_REVIEW";
  if (status === "EARNED") return "EARNED";
  if (status === "PENDING_RESTAURANT_SETTLEMENT") return "AWAITING_RESTAURANT_SETTLEMENT";
  if (status === "RESTAURANT_SETTLEMENT_COMPLETED") return "RESTAURANT_SETTLEMENT_COMPLETED";
  if (status === "READY_FOR_CAPTAIN_PAYOUT") return "READY_FOR_CAPTAIN_PAYOUT";
  return "EARNED";
}

export function emptyIncentiveRewardSummary(): IncentiveRewardSummary {
  const byStatus = Object.fromEntries(INCENTIVE_REWARD_SUMMARY_STATUSES.map(status => [status, {
    count: 0, amountPaise: 0, allocatedPaise: 0, fundedPaise: 0,
  }])) as Record<IncentiveRewardSummaryStatus, IncentiveRewardSummaryBucket>;
  return { totalCount: 0, totalPaise: 0, byStatus };
}

export function formatIncentiveRewardSummary(rows: Array<{
  _id: string;
  count: number;
  amountPaise: number;
  allocatedPaise?: number;
  fundedPaise?: number;
}>): IncentiveRewardSummary {
  const summary = emptyIncentiveRewardSummary();
  for (const row of rows) {
    if (!(INCENTIVE_REWARD_SUMMARY_STATUSES as readonly string[]).includes(row._id)) continue;
    const status = row._id as IncentiveRewardSummaryStatus;
    const bucket = summary.byStatus[status];
    const amountPaise = Number(row.amountPaise ?? 0);
    const count = Number(row.count ?? 0);
    const allocatedPaise = Number(row.allocatedPaise ?? 0);
    const fundedPaise = Number(row.fundedPaise ?? 0);
    if (![amountPaise, count, allocatedPaise, fundedPaise].every(Number.isSafeInteger)
      || amountPaise < 0 || count < 0 || allocatedPaise < 0 || fundedPaise < 0) {
      throw new Error("Invalid incentive reward summary aggregation");
    }
    bucket.count = count;
    bucket.amountPaise = amountPaise;
    bucket.allocatedPaise = allocatedPaise;
    bucket.fundedPaise = fundedPaise;
    summary.totalCount += count;
    summary.totalPaise += amountPaise;
  }
  if (!Number.isSafeInteger(summary.totalPaise)) throw new Error("Incentive reward summary exceeds safe integer range");
  return summary;
}

/**
 * Database-side status summary. This deliberately has no pagination stages:
 * summary totals always cover every matching reward, independently of history
 * page/limit filters. Active disputes take precedence over settlement status,
 * except an already-paid payout remains recorded as paid.
 */
export function buildIncentiveRewardSummaryPipeline(match: Record<string, unknown>, disputeCollection: string) {
  return [
    { $match: match },
    {
      $lookup: {
        from: disputeCollection,
        let: { rewardId: "$_id" },
        pipeline: [
          { $match: { $expr: { $and: [
            { $eq: ["$rewardId", "$$rewardId"] },
            { $eq: [{ $ifNull: ["$activeKey", null] }, "$$rewardId"] },
          ] } } },
          { $limit: 1 },
          { $project: { _id: 1 } },
        ],
        as: "activeDisputes",
      },
    },
    {
      $addFields: {
        summaryStatus: {
          $switch: {
            branches: [
              { case: { $eq: ["$status", "PAID"] }, then: "PAID" },
              { case: { $eq: ["$status", "REVERSED"] }, then: "REVERSED" },
              { case: { $or: [
                { $eq: ["$status", "UNDER_REVIEW"] },
                { $gt: [{ $size: "$activeDisputes" }, 0] },
              ] }, then: "UNDER_REVIEW" },
              { case: { $eq: ["$status", "EARNED"] }, then: "EARNED" },
              { case: { $eq: ["$status", "PENDING_RESTAURANT_SETTLEMENT"] }, then: "AWAITING_RESTAURANT_SETTLEMENT" },
              { case: { $eq: ["$status", "RESTAURANT_SETTLEMENT_COMPLETED"] }, then: "RESTAURANT_SETTLEMENT_COMPLETED" },
              { case: { $eq: ["$status", "READY_FOR_CAPTAIN_PAYOUT"] }, then: "READY_FOR_CAPTAIN_PAYOUT" },
            ],
            default: "EARNED",
          },
        },
      },
    },
    {
      $group: {
        _id: "$summaryStatus",
        count: { $sum: 1 },
        amountPaise: { $sum: "$amountPaise" },
        allocatedPaise: { $sum: "$allocatedPaise" },
        fundedPaise: { $sum: "$fundedPaise" },
      },
    },
  ];
}

export function paginateInput(pageValue: unknown, limitValue: unknown, defaultLimit = 50, maxLimit = 100) {
  const parse = (value: unknown, fallback: number) => {
    const numeric = typeof value === "string" && value.trim() ? Number(value) : fallback;
    return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : fallback;
  };
  const page = parse(pageValue, 1);
  const limit = Math.min(maxLimit, parse(limitValue, defaultLimit));
  return { page, limit, skip: (page - 1) * limit };
}

export function buildAdminRestaurantIdMatch(
  value: unknown,
  makeObjectId: (value: string) => unknown,
): Record<string, unknown> {
  if (value === undefined) return {};
  if (typeof value !== "string" || !/^[a-f\d]{24}$/i.test(value.trim())) {
    throw new Error("restaurantId must be a valid MongoDB ObjectId");
  }
  return { restaurantId: makeObjectId(value.trim()) };
}


export function selectLatestDisputesByReward<T extends { rewardId: unknown; _id: unknown; createdAt: Date | string | number }>(
  disputes: T[],
): Map<string, T> {
  const ordered = [...disputes].sort((left, right) => {
    const leftTime = new Date(left.createdAt).getTime();
    const rightTime = new Date(right.createdAt).getTime();
    if (rightTime !== leftTime) return rightTime - leftTime;
    return String(right._id).localeCompare(String(left._id));
  });
  const latest = new Map<string, T>();
  for (const dispute of ordered) {
    const key = String(dispute.rewardId);
    if (!latest.has(key)) latest.set(key, dispute);
  }
  return latest;
}
