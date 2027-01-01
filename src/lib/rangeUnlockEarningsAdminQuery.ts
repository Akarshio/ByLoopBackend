export type RangeUnlockAdminPayoutStatus = "OUTSTANDING" | "PAID" | "MISMATCH";

/**
 * Build a MongoDB aggregation for the Admin Range Unlock earning queue.
 * Payout-state classification and filtering happen before $facet pagination,
 * so older outstanding records cannot be hidden by newer paid records.
 * The payout lookup is bounded to two rows (enough to detect duplicates) and
 * projects only confirmation fields needed by the current page.
 */
export function buildRangeUnlockEarningsAdminPipeline(input: {
  match: Record<string, unknown>;
  payoutCollection: string;
  payoutStatus?: RangeUnlockAdminPayoutStatus | null;
  skip: number;
  limit: number;
}) {
  const pipeline: Record<string, unknown>[] = [
    { $match: input.match },
    { $sort: { earnedAt: -1, _id: -1 } },
    {
      $lookup: {
        from: input.payoutCollection,
        let: { earningId: "$_id" },
        pipeline: [
          { $match: { $expr: { $and: [
            { $eq: ["$rangeUnlockEarningId", "$$earningId"] },
            { $eq: ["$sourceType", "RANGE_UNLOCK_EARNING"] },
          ] } } },
          { $sort: { paidAt: -1, _id: -1 } },
          { $limit: 2 },
          { $project: { amountPaise: 1, method: 1, reference: 1, confirmationEvidenceReference: 1, paidAt: 1, recordedBy: 1 } },
        ],
        as: "payoutRows",
      },
    },
    {
      $addFields: {
        payoutCount: { $size: "$payoutRows" },
        payoutAmountPaise: { $arrayElemAt: ["$payoutRows.amountPaise", 0] },
      },
    },
    {
      $addFields: {
        payoutStatus: {
          $switch: {
            branches: [
              { case: { $eq: ["$payoutCount", 0] }, then: "OUTSTANDING" },
              { case: { $and: [
                { $eq: ["$payoutCount", 1] },
                { $eq: ["$payoutAmountPaise", "$amountPaise"] },
              ] }, then: "PAID" },
            ],
            default: "MISMATCH",
          },
        },
      },
    },
  ];
  if (input.payoutStatus) pipeline.push({ $match: { payoutStatus: input.payoutStatus } });
  pipeline.push({
    $facet: {
      metadata: [{ $count: "total" }],
      data: [
        { $skip: input.skip },
        { $limit: input.limit },
        { $addFields: {
          payout: { $cond: [
            { $eq: ["$payoutCount", 1] },
            { $let: { vars: { row: { $arrayElemAt: ["$payoutRows", 0] } }, in: {
              id: { $toString: "$$row._id" }, amountPaise: "$$row.amountPaise", method: "$$row.method", reference: "$$row.reference",
              confirmationEvidenceReference: { $ifNull: ["$$row.confirmationEvidenceReference", null] }, paidAt: "$$row.paidAt", recordedBy: { $toString: "$$row.recordedBy" },
            } } },
            null,
          ] },
          payoutState: {
            status: "$payoutStatus",
            paidPaise: { $cond: [{ $eq: ["$payoutStatus", "PAID"] }, "$payoutAmountPaise", 0] },
            outstandingPaise: { $cond: [{ $eq: ["$payoutStatus", "OUTSTANDING"] }, "$amountPaise", 0] },
          },
        } },
        { $project: { payoutRows: 0, payoutCount: 0, payoutAmountPaise: 0 } },
      ],
    },
  });
  return pipeline;
}

export function parseRangeUnlockEarningsPagination(query: Record<string, unknown>) {
  const parsedPage = Number(query.page ?? 1);
  const parsedLimit = Number(query.limit ?? 100);
  const page = Number.isSafeInteger(parsedPage) ? Math.max(1, Math.min(1_000_000, parsedPage)) : 1;
  const limit = Number.isSafeInteger(parsedLimit) ? Math.max(1, Math.min(200, parsedLimit)) : 100;
  return { page, limit, skip: (page - 1) * limit };
}
