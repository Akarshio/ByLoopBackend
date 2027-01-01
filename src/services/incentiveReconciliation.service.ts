import mongoose from "mongoose";
import { collectMismatchedCursorPage, makeFinancialReconciliationCheck, reconcileRewardEarnedLedger, reconcileSettlementStatus } from "../lib/incentiveReconciliationPolicy.js";
import {
  IncentiveAdjustment,
  IncentiveFinancialLedger,
  IncentiveOffer,
  IncentivePayout,
  IncentivePayoutReversal,
  IncentiveReward,
  IncentiveSettlementAllocation,
  RestaurantSettlement,
  SettlementPayment,
} from "../models/index.js";

type ReconciliationInput = {
  restaurantId?: mongoose.Types.ObjectId;
  page?: number;
  limit?: number;
};

type CheckGroup = {
  checkType: string;
  status: "RECONCILED" | "MISMATCH";
  mismatchCount: number;
  page: number;
  limit: number;
  hasMore: boolean;
  items: any[];
};

function restaurantMatch(restaurantId?: mongoose.Types.ObjectId) {
  return restaurantId ? { restaurantId } : {};
}

function rewardAuditBase(match: Record<string, unknown>) {
  return [
    { $match: match },
    {
      $lookup: {
        from: IncentiveSettlementAllocation.collection.name,
        let: { rewardId: "$_id" },
        pipeline: [
          { $match: { $expr: { $eq: ["$rewardId", "$$rewardId"] } } },
          { $group: {
            _id: null,
            totalPaise: { $sum: "$amountPaise" },
            settledPaise: { $sum: { $cond: [{ $eq: ["$status", "SETTLED"] }, "$amountPaise", 0] } },
            count: { $sum: 1 },
            allocationIds: { $addToSet: "$_id" },
            settlementIds: { $addToSet: "$settlementId" },
            outletIds: { $addToSet: "$outletId" },
          } },
        ],
        as: "allocationTotals",
      },
    },
    {
      $lookup: {
        from: IncentiveFinancialLedger.collection.name,
        let: { rewardId: "$_id" },
        pipeline: [
          { $match: { $expr: { $eq: ["$rewardId", "$$rewardId"] } } },
          { $group: {
            _id: null,
            earnedPaise: { $sum: { $cond: [{ $eq: ["$entryType", "REWARD_EARNED"] }, "$amountPaise", 0] } },
            allocatedPaise: { $sum: { $cond: [{ $eq: ["$entryType", "RESTAURANT_SETTLEMENT_ALLOCATED"] }, "$amountPaise", 0] } },
            releasedPaise: { $sum: { $cond: [{ $eq: ["$entryType", "RESTAURANT_SETTLEMENT_RELEASED"] }, "$settlementFundingPaise", 0] } },
            payoutPaise: { $sum: { $cond: [{ $eq: ["$entryType", "CAPTAIN_PAYOUT_CONFIRMED"] }, "$captainPayoutPaise", { $cond: [{ $eq: ["$entryType", "CAPTAIN_PAYOUT_REVERSED"] }, { $multiply: [{ $ifNull: ["$captainPayoutPaise", 0] }, -1] }, 0] }] } },
            adjustmentPaise: { $sum: { $cond: [
              { $eq: ["$entryType", "MANUAL_ADJUSTMENT"] },
              { $cond: [{ $eq: ["$adjustmentSign", "CREDIT"] }, "$amountPaise", { $multiply: ["$amountPaise", -1] }] },
              0,
            ] } },
            earnedCount: { $sum: { $cond: [{ $eq: ["$entryType", "REWARD_EARNED"] }, 1, 0] } },
            earnedRestaurantDebitPaise: { $sum: { $cond: [{ $eq: ["$entryType", "REWARD_EARNED"] }, { $ifNull: ["$restaurantDebitPaise", 0] }, 0] } },
            earnedCaptainCreditPaise: { $sum: { $cond: [{ $eq: ["$entryType", "REWARD_EARNED"] }, { $ifNull: ["$captainCreditPaise", 0] }, 0] } },
            earnedLedgerIds: { $addToSet: { $cond: [{ $eq: ["$entryType", "REWARD_EARNED"] }, "$_id", null] } },
            earnedLedgerEntries: { $push: { $cond: [
              { $eq: ["$entryType", "REWARD_EARNED"] },
              { restaurantDebitPaise: { $ifNull: ["$restaurantDebitPaise", 0] }, captainCreditPaise: { $ifNull: ["$captainCreditPaise", 0] } },
              null,
            ] } },
            ledgerIds: { $addToSet: "$_id" },
          } },
        ],
        as: "ledgerTotals",
      },
    },
    {
      $lookup: {
        from: IncentivePayout.collection.name,
        let: { rewardId: "$_id" },
        pipeline: [
          { $match: { $expr: { $eq: ["$rewardId", "$$rewardId"] } } },
          { $group: { _id: null, totalPaise: { $sum: "$amountPaise" }, count: { $sum: 1 }, payoutIds: { $addToSet: "$_id" } } },
        ],
        as: "payoutTotals",
      },
    },
    {
      $lookup: {
        from: IncentivePayoutReversal.collection.name,
        let: { rewardId: "$_id" },
        pipeline: [
          { $match: { $expr: { $eq: ["$rewardId", "$$rewardId"] } } },
          { $group: { _id: null, reversalPaise: { $sum: { $cond: [{ $eq: ["$operationType", "REVERSAL"] }, "$amountPaise", 0] } }, reinstatementPaise: { $sum: { $cond: [{ $eq: ["$operationType", "REINSTATEMENT"] }, "$amountPaise", 0] } } } },
        ],
        as: "payoutReversalTotals",
      },
    },
    {
      $lookup: {
        from: IncentiveAdjustment.collection.name,
        let: { rewardId: "$_id" },
        pipeline: [
          { $match: { $expr: { $eq: ["$rewardId", "$$rewardId"] } } },
          { $group: { _id: null, totalPaise: { $sum: "$amountPaise" }, count: { $sum: 1 }, adjustmentIds: { $addToSet: "$_id" } } },
        ],
        as: "adjustmentTotals",
      },
    },
    {
      $set: {
        allocationTotalPaise: { $ifNull: [{ $arrayElemAt: ["$allocationTotals.totalPaise", 0] }, 0] },
        settledAllocationPaise: { $ifNull: [{ $arrayElemAt: ["$allocationTotals.settledPaise", 0] }, 0] },
        allocationCount: { $ifNull: [{ $arrayElemAt: ["$allocationTotals.count", 0] }, 0] },
        allocationIds: { $ifNull: [{ $arrayElemAt: ["$allocationTotals.allocationIds", 0] }, []] },
        allocationSettlementIds: { $ifNull: [{ $arrayElemAt: ["$allocationTotals.settlementIds", 0] }, []] },
        allocationOutletIds: { $ifNull: [{ $arrayElemAt: ["$allocationTotals.outletIds", 0] }, []] },
        ledgerIds: { $ifNull: [{ $arrayElemAt: ["$ledgerTotals.ledgerIds", 0] }, []] },
        earnedLedgerPaise: { $ifNull: [{ $arrayElemAt: ["$ledgerTotals.earnedPaise", 0] }, 0] },
        allocationLedgerPaise: { $ifNull: [{ $arrayElemAt: ["$ledgerTotals.allocatedPaise", 0] }, 0] },
        releaseLedgerPaise: { $ifNull: [{ $arrayElemAt: ["$ledgerTotals.releasedPaise", 0] }, 0] },
        payoutLedgerPaise: { $ifNull: [{ $arrayElemAt: ["$ledgerTotals.payoutPaise", 0] }, 0] },
        adjustmentLedgerPaise: { $ifNull: [{ $arrayElemAt: ["$ledgerTotals.adjustmentPaise", 0] }, 0] },
        earnedLedgerCount: { $ifNull: [{ $arrayElemAt: ["$ledgerTotals.earnedCount", 0] }, 0] },
        earnedRestaurantDebitPaise: { $ifNull: [{ $arrayElemAt: ["$ledgerTotals.earnedRestaurantDebitPaise", 0] }, 0] },
        earnedCaptainCreditPaise: { $ifNull: [{ $arrayElemAt: ["$ledgerTotals.earnedCaptainCreditPaise", 0] }, 0] },
        earnedLedgerIds: { $filter: { input: { $ifNull: [{ $arrayElemAt: ["$ledgerTotals.earnedLedgerIds", 0] }, []] }, as: "id", cond: { $ne: ["$$id", null] } } },
        earnedLedgerEntries: { $filter: { input: { $ifNull: [{ $arrayElemAt: ["$ledgerTotals.earnedLedgerEntries", 0] }, []] }, as: "entry", cond: { $ne: ["$$entry", null] } } },
        payoutRecordPaise: { $add: [{ $subtract: [{ $ifNull: [{ $arrayElemAt: ["$payoutTotals.totalPaise", 0] }, 0] }, { $ifNull: [{ $arrayElemAt: ["$payoutReversalTotals.reversalPaise", 0] }, 0] }] }, { $ifNull: [{ $arrayElemAt: ["$payoutReversalTotals.reinstatementPaise", 0] }, 0] }] },
        payoutRecordCount: { $ifNull: [{ $arrayElemAt: ["$payoutTotals.count", 0] }, 0] },
        payoutRecordIds: { $ifNull: [{ $arrayElemAt: ["$payoutTotals.payoutIds", 0] }, []] },
        adjustmentIds: { $ifNull: [{ $arrayElemAt: ["$adjustmentTotals.adjustmentIds", 0] }, []] },
        adjustmentPaise: { $ifNull: [{ $arrayElemAt: ["$adjustmentTotals.totalPaise", 0] }, 0] },
      },
    },
    {
      $set: {
        earnedPlusAdjustmentsPaise: { $add: ["$earnedLedgerPaise", "$adjustmentPaise"] },
        allocatedFieldMismatch: { $ne: [{ $ifNull: ["$allocatedPaise", 0] }, "$allocationTotalPaise"] },
        allocationExceedsReward: { $gt: ["$allocationTotalPaise", "$amountPaise"] },
        allocationLedgerMismatch: { $ne: ["$allocationTotalPaise", "$allocationLedgerPaise"] },
        rewardAmountLedgerMismatch: { $ne: ["$amountPaise", { $add: ["$earnedLedgerPaise", "$adjustmentPaise"] }] },
        adjustmentLedgerMismatch: { $ne: ["$adjustmentPaise", "$adjustmentLedgerPaise"] },
        fundingBalanceMismatch: { $ne: [{ $ifNull: ["$fundedPaise", 0] }, "$settledAllocationPaise"] },
        releaseLedgerMismatch: { $ne: ["$settledAllocationPaise", "$releaseLedgerPaise"] },
        payoutLedgerMismatch: { $ne: ["$payoutRecordPaise", "$payoutLedgerPaise"] },
        payoutStateMismatch: {
          $or: [
            { $and: [{ $eq: ["$status", "PAID"] }, { $ne: ["$payoutRecordPaise", "$amountPaise"] }] },
            { $and: [{ $ne: ["$status", "PAID"] }, { $gt: ["$payoutRecordPaise", 0] }] },
          ],
        },
        earnedLedgerCountMismatch: { $ne: ["$earnedLedgerCount", 1] },
        earnedRestaurantDebitMismatch: { $or: [{ $ne: ["$earnedLedgerCount", 1] }, { $ne: ["$earnedRestaurantDebitPaise", "$amountPaise"] }] },
        earnedCaptainCreditMismatch: { $or: [{ $ne: ["$earnedLedgerCount", 1] }, { $ne: ["$earnedCaptainCreditPaise", "$amountPaise"] }] },
      },
    },
  ];
}

function projectRewardCheck(expectedField: string, actualField: string, detailField?: string, forceMismatchField?: string, includeLedgerCount = false, includeEarnedLedgerEntries = false) {
  return {
    $project: {
      _id: 0,
      checkType: { $literal: detailField ?? "" },
      expectedAmountPaise: `$${expectedField}`,
      actualAmountPaise: `$${actualField}`,
      differencePaise: { $subtract: [`$${actualField}`, `$${expectedField}`] },
      ...(forceMismatchField ? { forceMismatch: `$${forceMismatchField}` } : {}),
      ...(includeLedgerCount ? { expectedCount: { $literal: 1 }, actualCount: "$earnedLedgerCount" } : {}),
      ...(includeEarnedLedgerEntries ? { rewardAmountPaise: "$amountPaise", earnedLedgerEntries: "$earnedLedgerEntries" } : {}),
      references: {
        restaurantId: "$restaurantId",
        outletId: "$outletId",
        offerId: "$offerId",
        rewardId: "$_id",
        settlementId: { $cond: [{ $eq: [{ $size: "$allocationSettlementIds" }, 1] }, { $arrayElemAt: ["$allocationSettlementIds", 0] }, null] },
        captainId: "$captainId",
      },
      details: {
        rewardStatus: "$status",
        rewardAmountPaise: "$amountPaise",
        rewardAllocatedPaise: "$allocatedPaise",
        rewardFundedPaise: "$fundedPaise",
        allocationRecordCount: "$allocationCount",
        allocationIds: { $map: { input: "$allocationIds", as: "id", in: { $toString: "$$id" } } },
        settlementIds: { $map: { input: "$allocationSettlementIds", as: "id", in: { $toString: "$$id" } } },
        outletIds: { $map: { input: "$allocationOutletIds", as: "id", in: { $toString: "$$id" } } },
        ledgerEntryIds: { $map: { input: "$ledgerIds", as: "id", in: { $toString: "$$id" } } },
        earnedLedgerEntryIds: { $map: { input: "$earnedLedgerIds", as: "id", in: { $toString: "$$id" } } },
        earnedLedgerCount: "$earnedLedgerCount",
        restaurantDebitPaise: "$earnedRestaurantDebitPaise",
        captainCreditPaise: "$earnedCaptainCreditPaise",
        payoutRecordIds: { $map: { input: "$payoutRecordIds", as: "id", in: { $toString: "$$id" } } },
        adjustmentIds: { $map: { input: "$adjustmentIds", as: "id", in: { $toString: "$$id" } } },
      },
    },
  };
}

async function facetChecks(model: any, pipeline: any[], checkType: string, page: number, limit: number): Promise<CheckGroup> {
  const offset = (page - 1) * limit;
  const [result] = await model.aggregate([
    ...pipeline,
    { $facet: {
      items: [
        { $sort: { "references.restaurantId": 1, "references.offerId": 1, "references.rewardId": 1, "details.ledgerEntryId": 1, _id: 1 } },
        { $skip: offset },
        { $limit: limit },
      ],
      meta: [{ $count: "total" }],
    } },
  ]).allowDiskUse(true).exec();
  const items = (result?.items ?? []).map((item: any) => {
    let expectedAmountPaise = Number(item.expectedAmountPaise ?? 0);
    let actualAmountPaise = Number(item.actualAmountPaise ?? 0);
    let forceMismatch = item.forceMismatch === true;
    let expectedCount: number | undefined;
    let actualCount: number | undefined;
    if (Array.isArray(item.earnedLedgerEntries)) {
      const earned = reconcileRewardEarnedLedger(Number(item.rewardAmountPaise), item.earnedLedgerEntries);
      if (checkType === "REWARD_EARNED_LEDGER_CARDINALITY") {
        expectedAmountPaise = Number(item.rewardAmountPaise);
        actualAmountPaise = Number(item.rewardAmountPaise);
        expectedCount = earned.expectedLedgerCount;
        actualCount = earned.actualLedgerCount;
        forceMismatch = earned.ledgerCountMismatch;
      } else if (checkType === "REWARD_EARNED_RESTAURANT_DEBIT") {
        expectedAmountPaise = earned.expectedRestaurantDebitPaise;
        actualAmountPaise = earned.actualRestaurantDebitPaise;
        forceMismatch = earned.ledgerCountMismatch;
      } else if (checkType === "REWARD_EARNED_CAPTAIN_CREDIT") {
        expectedAmountPaise = earned.expectedCaptainCreditPaise;
        actualAmountPaise = earned.actualCaptainCreditPaise;
        forceMismatch = earned.ledgerCountMismatch;
      }
    }
    return makeFinancialReconciliationCheck({
      checkType,
      expectedAmountPaise,
      actualAmountPaise,
      references: Object.fromEntries(Object.entries(item.references ?? {}).map(([key, value]) => [key, value == null ? null : String(value)])),
      details: item.details ?? {},
      ...(forceMismatch ? { forceMismatch: true } : {}),
      ...(expectedCount !== undefined ? { expectedCount, actualCount } : {}),
    });
  });
  const mismatchCount = Number(result?.meta?.[0]?.total ?? 0);
  return {
    checkType,
    status: mismatchCount > 0 ? "MISMATCH" : "RECONCILED",
    mismatchCount,
    page,
    limit,
    hasMore: offset + items.length < mismatchCount,
    items,
  };
}

function rewardCheckPipeline(match: Record<string, unknown>, flag: string, expected: string, actual: string, checkType: string, forceMismatchField?: string, includeLedgerCount = false, includeEarnedLedgerEntries = false) {
  return [
    ...rewardAuditBase(match),
    { $match: { [flag]: true } },
    projectRewardCheck(expected, actual, checkType, forceMismatchField, includeLedgerCount, includeEarnedLedgerEntries),
  ];
}

function offerAuditBase(match: Record<string, unknown>) {
  return [
    { $match: match },
    {
      $lookup: {
        from: IncentiveReward.collection.name,
        let: { offerId: "$_id" },
        pipeline: [
          { $match: { $expr: { $eq: ["$offerId", "$$offerId"] } } },
          { $group: { _id: null, amountPaise: { $sum: "$amountPaise" }, count: { $sum: 1 }, sampleRewardId: { $first: "$_id" }, outletIds: { $addToSet: "$outletId" } } },
        ],
        as: "rewardTotals",
      },
    },
    {
      $lookup: {
        from: IncentiveFinancialLedger.collection.name,
        let: { offerId: "$_id" },
        pipeline: [
          { $match: { $expr: { $eq: ["$offerId", "$$offerId"] }, entryType: "REWARD_EARNED" } },
          { $group: { _id: null, amountPaise: { $sum: "$amountPaise" }, count: { $sum: 1 }, sampleLedgerId: { $first: "$_id" } } },
        ],
        as: "earnedTotals",
      },
    },
    {
      $lookup: {
        from: IncentiveAdjustment.collection.name,
        let: { offerId: "$_id" },
        pipeline: [
          { $match: { $expr: { $eq: ["$offerId", "$$offerId"] } } },
          { $group: { _id: null, amountPaise: { $sum: "$amountPaise" }, count: { $sum: 1 }, sampleAdjustmentId: { $first: "$_id" } } },
        ],
        as: "adjustmentTotals",
      },
    },
    {
      $lookup: {
        from: IncentiveFinancialLedger.collection.name,
        let: { offerId: "$_id" },
        pipeline: [
          { $match: { $expr: { $eq: ["$offerId", "$$offerId"] }, entryType: "MANUAL_ADJUSTMENT" } },
          { $group: {
            _id: null,
            amountPaise: { $sum: { $cond: [{ $eq: ["$adjustmentSign", "CREDIT"] }, "$amountPaise", { $multiply: ["$amountPaise", -1] }] } },
            sampleLedgerId: { $first: "$_id" },
            count: { $sum: 1 },
          } },
        ],
        as: "adjustmentLedgerTotals",
      },
    },
    {
      $lookup: {
        from: IncentiveReward.collection.name,
        let: { offerId: "$_id" },
        pipeline: [
          { $match: { $expr: { $eq: ["$offerId", "$$offerId"] } } },
          { $lookup: { from: IncentivePayout.collection.name, localField: "_id", foreignField: "rewardId", as: "payouts" } },
          { $unwind: "$payouts" },
          { $group: { _id: null, amountPaise: { $sum: "$payouts.amountPaise" }, count: { $sum: 1 }, samplePayoutId: { $first: "$payouts._id" } } },
        ],
        as: "payoutTotals",
      },
    },
    {
      $set: {
        rewardAmountPaise: { $ifNull: [{ $arrayElemAt: ["$rewardTotals.amountPaise", 0] }, 0] },
        rewardCount: { $ifNull: [{ $arrayElemAt: ["$rewardTotals.count", 0] }, 0] },
        sampleRewardId: { $ifNull: [{ $arrayElemAt: ["$rewardTotals.sampleRewardId", 0] }, null] },
        outletIds: { $ifNull: [{ $arrayElemAt: ["$rewardTotals.outletIds", 0] }, []] },
        sampleEarnedLedgerId: { $ifNull: [{ $arrayElemAt: ["$earnedTotals.sampleLedgerId", 0] }, null] },
        sampleAdjustmentId: { $ifNull: [{ $arrayElemAt: ["$adjustmentTotals.sampleAdjustmentId", 0] }, null] },
        samplePayoutId: { $ifNull: [{ $arrayElemAt: ["$payoutTotals.samplePayoutId", 0] }, null] },
        earnedLedgerPaise: { $ifNull: [{ $arrayElemAt: ["$earnedTotals.amountPaise", 0] }, 0] },
        adjustmentPaise: { $ifNull: [{ $arrayElemAt: ["$adjustmentTotals.amountPaise", 0] }, 0] },
        adjustmentLedgerPaise: { $ifNull: [{ $arrayElemAt: ["$adjustmentLedgerTotals.amountPaise", 0] }, 0] },
        adjustmentLedgerSampleId: { $ifNull: [{ $arrayElemAt: ["$adjustmentLedgerTotals.sampleLedgerId", 0] }, null] },
        payoutPaise: { $ifNull: [{ $arrayElemAt: ["$payoutTotals.amountPaise", 0] }, 0] },
      },
    },
    {
      $set: {
        earnedPlusAdjustmentsPaise: { $add: ["$earnedLedgerPaise", "$adjustmentPaise"] },
        budgetAllocatedMismatch: { $ne: [{ $ifNull: ["$budgetAllocatedPaise", 0] }, { $add: ["$earnedLedgerPaise", "$adjustmentPaise"] }] },
        rewardTotalMismatch: { $ne: ["$rewardAmountPaise", { $add: ["$earnedLedgerPaise", "$adjustmentPaise"] }] },
        adjustmentLedgerMismatch: { $ne: ["$adjustmentPaise", "$adjustmentLedgerPaise"] },
        budgetPaidMismatch: { $ne: [{ $ifNull: ["$budgetPaidPaise", 0] }, "$payoutPaise"] },
        budgetReservedMismatch: { $ne: [{ $ifNull: ["$budgetReservedPaise", 0] }, { $subtract: ["$rewardAmountPaise", "$payoutPaise"] }] },
      },
    },
  ];
}

function offerCheckPipeline(match: Record<string, unknown>, flag: string, expected: string, actual: string, checkType: string) {
  return [
    ...offerAuditBase(match),
    { $match: { [flag]: true } },
    { $project: {
      _id: 0,
      expectedAmountPaise: `$${expected}`,
      actualAmountPaise: `$${actual}`,
      differencePaise: { $subtract: [`$${actual}`, `$${expected}`] },
      references: { restaurantId: "$restaurantId", outletId: null, offerId: "$_id", rewardId: null, settlementId: null },
      details: {
        offerTitle: "$title", budgetTotalPaise: "$totalBudgetPaise", rewardCount: "$rewardCount",
        rewardAmountPaise: "$rewardAmountPaise", budgetAllocatedPaise: "$budgetAllocatedPaise",
        budgetReservedPaise: "$budgetReservedPaise", budgetPaidPaise: "$budgetPaidPaise",
        earnedLedgerPaise: "$earnedLedgerPaise", adjustmentPaise: "$adjustmentPaise", adjustmentLedgerPaise: "$adjustmentLedgerPaise", payoutPaise: "$payoutPaise",
        adjustmentLedgerSampleId: { $cond: [{ $ne: ["$adjustmentLedgerSampleId", null] }, { $toString: "$adjustmentLedgerSampleId" }, null] },
        sampleRewardId: { $cond: [{ $ne: ["$sampleRewardId", null] }, { $toString: "$sampleRewardId" }, null] },
        outletIds: { $map: { input: "$outletIds", as: "id", in: { $toString: "$$id" } } },
        sampleEarnedLedgerEntryId: { $cond: [{ $ne: ["$sampleEarnedLedgerId", null] }, { $toString: "$sampleEarnedLedgerId" }, null] },
        sampleAdjustmentId: { $cond: [{ $ne: ["$sampleAdjustmentId", null] }, { $toString: "$sampleAdjustmentId" }, null] },
        samplePayoutRecordId: { $cond: [{ $ne: ["$samplePayoutId", null] }, { $toString: "$samplePayoutId" }, null] },
      },
    } },
  ];
}

function settlementAuditBase(match: Record<string, unknown>) {
  return [
    { $match: match },
    {
      $lookup: {
        from: IncentiveSettlementAllocation.collection.name,
        let: { settlementId: "$_id" },
        pipeline: [
          { $match: { $expr: { $eq: ["$settlementId", "$$settlementId"] } } },
          { $group: { _id: null, totalPaise: { $sum: "$amountPaise" }, count: { $sum: 1 }, sampleAllocationId: { $first: "$_id" }, sampleRewardId: { $first: "$rewardId" }, sampleOfferId: { $first: "$offerId" }, outletIds: { $addToSet: "$outletId" } } },
        ],
        as: "incentiveAllocations",
      },
    },
    {
      $lookup: {
        from: SettlementPayment.collection.name,
        let: { settlementId: "$_id" },
        pipeline: [
          { $match: { $expr: { $eq: ["$settlementId", "$$settlementId"] } } },
          { $group: { _id: null, totalPaise: { $sum: "$amountPaise" }, count: { $sum: 1 }, samplePaymentId: { $first: "$_id" } } },
        ],
        as: "paymentTotals",
      },
    },
    {
      $set: {
        incentiveAllocationPaise: { $ifNull: [{ $arrayElemAt: ["$incentiveAllocations.totalPaise", 0] }, 0] },
        incentiveAllocationCount: { $ifNull: [{ $arrayElemAt: ["$incentiveAllocations.count", 0] }, 0] },
        sampleAllocationId: { $ifNull: [{ $arrayElemAt: ["$incentiveAllocations.sampleAllocationId", 0] }, null] },
        sampleRewardId: { $ifNull: [{ $arrayElemAt: ["$incentiveAllocations.sampleRewardId", 0] }, null] },
        sampleOfferId: { $ifNull: [{ $arrayElemAt: ["$incentiveAllocations.sampleOfferId", 0] }, null] },
        outletIds: { $ifNull: [{ $arrayElemAt: ["$incentiveAllocations.outletIds", 0] }, []] },
        samplePaymentRecordId: { $ifNull: [{ $arrayElemAt: ["$paymentTotals.samplePaymentId", 0] }, null] },
        paymentRecordPaise: { $ifNull: [{ $arrayElemAt: ["$paymentTotals.totalPaise", 0] }, 0] },
      },
    },
    {
      $set: {
        incentiveDeductionPaise: {
          $sum: {
            $map: {
              input: {
                $filter: {
                  input: { $ifNull: ["$deductions", []] },
                  as: "deduction",
                  cond: { $regexMatch: { input: { $ifNull: ["$$deduction.reason", ""] }, regex: "^Captain incentive — " } },
                },
              },
              as: "deduction",
              in: { $ifNull: ["$$deduction.amountPaise", 0] },
            },
          },
        },
        incentiveDeductionMismatch: { $ne: ["$incentiveAllocationPaise", {
          $sum: {
            $map: {
              input: {
                $filter: {
                  input: { $ifNull: ["$deductions", []] },
                  as: "deduction",
                  cond: { $regexMatch: { input: { $ifNull: ["$$deduction.reason", ""] }, regex: "^Captain incentive — " } },
                },
              },
              as: "deduction",
              in: { $ifNull: ["$$deduction.amountPaise", 0] },
            },
          },
        }] },
        settlementPaymentMismatch: { $ne: [{ $ifNull: ["$paidAmountPaise", 0] }, "$paymentRecordPaise"] },
      },
    },
  ];
}

function settlementCheckPipeline(match: Record<string, unknown>, flag: string, expected: string, actual: string, checkType: string) {
  return [
    ...settlementAuditBase(match),
    { $match: { [flag]: true } },
    { $project: {
      _id: 0,
      expectedAmountPaise: `$${expected}`,
      actualAmountPaise: { $ifNull: [`$${actual}`, 0] },
      differencePaise: { $subtract: [{ $ifNull: [`$${actual}`, 0] }, `$${expected}`] },
      references: { restaurantId: "$restaurantId", outletId: null, offerId: null, rewardId: null, settlementId: "$_id" },
      details: {
        settlementNumber: "$settlementNumber", settlementStatus: "$status", incentiveAllocationCount: "$incentiveAllocationCount",
        payablePaise: "$payablePaise", paidAmountPaise: "$paidAmountPaise",
        sampleAllocationId: { $cond: [{ $ne: ["$sampleAllocationId", null] }, { $toString: "$sampleAllocationId" }, null] },
        sampleRewardId: { $cond: [{ $ne: ["$sampleRewardId", null] }, { $toString: "$sampleRewardId" }, null] },
        sampleOfferId: { $cond: [{ $ne: ["$sampleOfferId", null] }, { $toString: "$sampleOfferId" }, null] },
        outletIds: { $map: { input: "$outletIds", as: "id", in: { $toString: "$$id" } } },
        samplePaymentRecordId: { $cond: [{ $ne: ["$samplePaymentRecordId", null] }, { $toString: "$samplePaymentRecordId" }, null] },
      },
    } },
  ];
}


function orphanRewardEarnedLedgerPipeline(match: Record<string, unknown>) {
  return [
    { $match: { ...match, entryType: "REWARD_EARNED" } },
    {
      $lookup: {
        from: IncentiveReward.collection.name,
        let: { rewardId: { $ifNull: ["$rewardId", null] } },
        pipeline: [
          { $match: { $expr: { $eq: ["$_id", "$$rewardId"] } } },
          { $project: { _id: 1, restaurantId: 1, captainId: 1, offerId: 1 } },
        ],
        as: "matchedReward",
      },
    },
    {
      $set: {
        mismatchReasons: {
          $concatArrays: [
            { $cond: [{ $eq: [{ $ifNull: ["$rewardId", null] }, null] }, ["MISSING_REWARD_ID"], []] },
            { $cond: [{ $and: [
              { $ne: [{ $ifNull: ["$rewardId", null] }, null] },
              { $eq: [{ $size: "$matchedReward" }, 0] },
            ] }, ["REWARD_NOT_FOUND"], []] },
            { $cond: [{ $and: [
              { $gt: [{ $size: "$matchedReward" }, 0] },
              { $ne: ["$restaurantId", { $arrayElemAt: ["$matchedReward.restaurantId", 0] }] },
            ] }, ["RESTAURANT_ID_MISMATCH"], []] },
            { $cond: [{ $and: [
              { $gt: [{ $size: "$matchedReward" }, 0] },
              { $ne: ["$captainId", { $arrayElemAt: ["$matchedReward.captainId", 0] }] },
            ] }, ["CAPTAIN_ID_MISMATCH"], []] },
            { $cond: [{ $and: [
              { $gt: [{ $size: "$matchedReward" }, 0] },
              { $ne: [
                { $ifNull: ["$offerId", null] },
                { $ifNull: [{ $arrayElemAt: ["$matchedReward.offerId", 0] }, null] },
              ] },
            ] }, ["OFFER_ID_MISMATCH"], []] },
          ],
        },
      },
    },
    { $match: { $expr: { $gt: [{ $size: "$mismatchReasons" }, 0] } } },
    { $sort: { restaurantId: 1, _id: 1 } },
    { $project: {
      _id: 0,
      checkType: { $literal: "ORPHAN_REWARD_EARNED_LEDGER" },
      expectedAmountPaise: { $literal: 0 },
      actualAmountPaise: { $ifNull: ["$amountPaise", 0] },
      forceMismatch: { $literal: true },
      references: {
        restaurantId: "$restaurantId",
        outletId: "$outletId",
        offerId: "$offerId",
        rewardId: "$rewardId",
        settlementId: "$settlementId",
        captainId: "$captainId",
      },
      details: {
        ledgerEntryId: { $toString: "$_id" },
        operationKey: "$operationKey",
        rewardId: { $cond: [{ $ne: ["$rewardId", null] }, { $toString: "$rewardId" }, null] },
        restaurantId: { $cond: [{ $ne: ["$restaurantId", null] }, { $toString: "$restaurantId" }, null] },
        outletId: { $cond: [{ $ne: ["$outletId", null] }, { $toString: "$outletId" }, null] },
        captainId: { $cond: [{ $ne: ["$captainId", null] }, { $toString: "$captainId" }, null] },
        offerId: { $cond: [{ $ne: ["$offerId", null] }, { $toString: "$offerId" }, null] },
        amountPaise: { $ifNull: ["$amountPaise", 0] },
        mismatchReasons: "$mismatchReasons",
        reason: { $reduce: {
          input: "$mismatchReasons",
          initialValue: "",
          in: { $concat: ["$$value", { $cond: [{ $eq: ["$$value", ""] }, "", ", "] }, "$$this"] },
        } },
      },
    } },
  ];
}

async function settlementStatusCheckGroup(match: Record<string, unknown>, page: number, limit: number): Promise<CheckGroup> {
  // The sorted MongoDB cursor keeps only a bounded server batch in flight. We retain
  // at most one requested page in application memory while counting every mismatch.
  const cursor = RestaurantSettlement.find(match)
    .select({ _id: 1, restaurantId: 1, settlementNumber: 1, status: 1, payablePaise: 1, paidAmountPaise: 1 })
    .sort({ restaurantId: 1, _id: 1 })
    .lean()
    .cursor({ batchSize: 500 });

  let collected: { mismatchCount: number; items: any[]; hasMore: boolean };
  try {
    collected = await collectMismatchedCursorPage(cursor, page, limit, (row: any) => {
      const result = reconcileSettlementStatus({
        actualStatus: String(row.status ?? ""),
        paidAmountPaise: Number(row.paidAmountPaise ?? 0),
        payablePaise: Number(row.payablePaise ?? 0),
        // Payment records are not part of status derivation. Supplying the recorded
        // paid amount here isolates the exact shared deriveSettlementStatus rule.
        paymentRecordTotalPaise: Number(row.paidAmountPaise ?? 0),
      });
      return result.statusMismatch;
    });
  } finally {
    await cursor.close();
  }

  const pageSettlementIds = collected.items.map((row: any) => row._id);
  const paymentTotals = pageSettlementIds.length > 0
    ? await SettlementPayment.aggregate([
      { $match: { settlementId: { $in: pageSettlementIds } } },
      { $sort: { settlementId: 1, _id: 1 } },
      { $group: {
        _id: "$settlementId",
        totalPaise: { $sum: "$amountPaise" },
        paymentIds: { $push: "$_id" },
        count: { $sum: 1 },
      } },
    ]).exec()
    : [];
  const paymentTotalsBySettlement = new Map<string, any>(
    paymentTotals.map((item: any): [string, any] => [String(item._id), item]),
  );

  const items = collected.items.map((row: any) => {
    const paidAmountPaise = Number(row.paidAmountPaise ?? 0);
    const payablePaise = Number(row.payablePaise ?? 0);
    const paymentTotal = paymentTotalsBySettlement.get(String(row._id)) as any;
    const paymentRecordTotalPaise = Number(paymentTotal?.totalPaise ?? 0);
    const result = reconcileSettlementStatus({
      actualStatus: String(row.status ?? ""),
      paidAmountPaise,
      payablePaise,
      paymentRecordTotalPaise,
    });
    return makeFinancialReconciliationCheck({
      checkType: "RESTAURANT_SETTLEMENT_STATUS_BALANCE",
      // Preserve the independent payment-record comparison. A status-only mismatch
      // remains a mismatch even when payment records equal the stored paid amount.
      expectedAmountPaise: result.expectedPaymentRecordPaise,
      actualAmountPaise: result.actualPaymentRecordPaise,
      forceMismatch: result.statusMismatch,
      references: {
        restaurantId: String(row.restaurantId),
        outletId: null,
        offerId: null,
        rewardId: null,
        settlementId: String(row._id),
      },
      details: {
        settlementNumber: String(row.settlementNumber ?? ""),
        actualStatus: result.actualStatus,
        expectedStatus: result.expectedStatus,
        payablePaise,
        recordedPaidAmountPaise: paidAmountPaise,
        paymentRecordTotalPaise,
        paymentRecordDifferencePaise: result.paymentRecordDifferencePaise,
        paymentRecordCount: Number(paymentTotal?.count ?? 0),
        paymentRecordIds: (paymentTotal?.paymentIds ?? []).map((id: any) => String(id)),
        reason: "Stored settlement status does not match deriveSettlementStatus(paidAmountPaise, payablePaise).",
      },
    });
  });

  return {
    checkType: "RESTAURANT_SETTLEMENT_STATUS_BALANCE",
    status: collected.mismatchCount > 0 ? "MISMATCH" : "RECONCILED",
    mismatchCount: collected.mismatchCount,
    page,
    limit,
    hasMore: collected.hasMore,
    items,
  };
}

function allocationStatePipeline(match: Record<string, unknown>) {
  return [
    { $match: match },
    { $lookup: { from: RestaurantSettlement.collection.name, localField: "settlementId", foreignField: "_id", as: "settlement" } },
    { $unwind: { path: "$settlement", preserveNullAndEmptyArrays: true } },
    { $match: { $or: [
      { settlement: { $exists: false } },
      { $and: [{ status: "SETTLED" }, { "settlement.status": { $ne: "PAID" } }] },
      { $and: [{ status: "ALLOCATED" }, { "settlement.status": "PAID" }] },
    ] } },
    { $project: {
      _id: 0,
      expectedAmountPaise: "$amountPaise",
      actualAmountPaise: 0,
      differencePaise: { $subtract: [0, "$amountPaise"] },
      references: { restaurantId: "$restaurantId", outletId: "$outletId", offerId: "$offerId", rewardId: "$rewardId", settlementId: "$settlementId", captainId: "$captainId" },
      details: { allocationStatus: "$status", settlementNumber: "$settlement.settlementNumber", settlementStatus: "$settlement.status", reason: "Settlement status and incentive allocation status disagree." },
    } },
  ];
}

/**
 * Read-only financial reconciliation. Every comparison is performed in integer
 * paise in MongoDB; this service never mutates counters, ledger rows or payouts.
 */
export async function reconcileIncentiveFinancials(input: ReconciliationInput = {}) {
  const page = Number.isSafeInteger(input.page) && Number(input.page) > 0 ? Number(input.page) : 1;
  const limit = Math.min(100, Math.max(1, Number.isSafeInteger(input.limit) && Number(input.limit) > 0 ? Number(input.limit) : 50));
  const restaurantFilter = restaurantMatch(input.restaurantId);
  const rewardMatch = restaurantFilter;
  const offerMatch = restaurantFilter;
  const settlementMatch = restaurantFilter;
  const allocationMatch = restaurantFilter;

  const groups = await Promise.all([
    facetChecks(IncentiveReward, rewardCheckPipeline(rewardMatch, "rewardAmountLedgerMismatch", "amountPaise", "earnedPlusAdjustmentsPaise", "REWARD_AMOUNT_LEDGER"), "REWARD_AMOUNT_LEDGER", page, limit),
    facetChecks(IncentiveReward, rewardCheckPipeline(rewardMatch, "earnedLedgerCountMismatch", "amountPaise", "amountPaise", "REWARD_EARNED_LEDGER_CARDINALITY", "earnedLedgerCountMismatch", true, true), "REWARD_EARNED_LEDGER_CARDINALITY", page, limit),
    facetChecks(IncentiveReward, rewardCheckPipeline(rewardMatch, "earnedRestaurantDebitMismatch", "amountPaise", "earnedRestaurantDebitPaise", "REWARD_EARNED_RESTAURANT_DEBIT", "earnedLedgerCountMismatch", false, true), "REWARD_EARNED_RESTAURANT_DEBIT", page, limit),
    facetChecks(IncentiveReward, rewardCheckPipeline(rewardMatch, "earnedCaptainCreditMismatch", "amountPaise", "earnedCaptainCreditPaise", "REWARD_EARNED_CAPTAIN_CREDIT", "earnedLedgerCountMismatch", false, true), "REWARD_EARNED_CAPTAIN_CREDIT", page, limit),
    facetChecks(IncentiveFinancialLedger, orphanRewardEarnedLedgerPipeline(restaurantFilter), "ORPHAN_REWARD_EARNED_LEDGER", page, limit),
    facetChecks(IncentiveReward, rewardCheckPipeline(rewardMatch, "adjustmentLedgerMismatch", "adjustmentPaise", "adjustmentLedgerPaise", "REWARD_ADJUSTMENT_LEDGER"), "REWARD_ADJUSTMENT_LEDGER", page, limit),
    facetChecks(IncentiveReward, rewardCheckPipeline(rewardMatch, "allocatedFieldMismatch", "allocatedPaise", "allocationTotalPaise", "REWARD_ALLOCATION_BALANCE"), "REWARD_ALLOCATION_BALANCE", page, limit),
    facetChecks(IncentiveReward, rewardCheckPipeline(rewardMatch, "allocationExceedsReward", "amountPaise", "allocationTotalPaise", "REWARD_ALLOCATION_EXCEEDS_REWARD"), "REWARD_ALLOCATION_EXCEEDS_REWARD", page, limit),
    facetChecks(IncentiveReward, rewardCheckPipeline(rewardMatch, "allocationLedgerMismatch", "allocationTotalPaise", "allocationLedgerPaise", "SETTLEMENT_ALLOCATION_LEDGER"), "SETTLEMENT_ALLOCATION_LEDGER", page, limit),
    facetChecks(IncentiveReward, rewardCheckPipeline(rewardMatch, "fundingBalanceMismatch", "fundedPaise", "settledAllocationPaise", "REWARD_FUNDING_BALANCE"), "REWARD_FUNDING_BALANCE", page, limit),
    facetChecks(IncentiveReward, rewardCheckPipeline(rewardMatch, "releaseLedgerMismatch", "settledAllocationPaise", "releaseLedgerPaise", "SETTLEMENT_RELEASE_LEDGER"), "SETTLEMENT_RELEASE_LEDGER", page, limit),
    facetChecks(IncentiveReward, rewardCheckPipeline(rewardMatch, "payoutLedgerMismatch", "payoutRecordPaise", "payoutLedgerPaise", "CAPTAIN_PAYOUT_LEDGER"), "CAPTAIN_PAYOUT_LEDGER", page, limit),
    facetChecks(IncentiveReward, rewardCheckPipeline(rewardMatch, "payoutStateMismatch", "amountPaise", "payoutRecordPaise", "PAID_REWARD_PAYOUT_STATE"), "PAID_REWARD_PAYOUT_STATE", page, limit),
    facetChecks(IncentiveOffer, offerCheckPipeline(offerMatch, "budgetAllocatedMismatch", "earnedPlusAdjustmentsPaise", "budgetAllocatedPaise", "OFFER_BUDGET_ALLOCATED"), "OFFER_BUDGET_ALLOCATED", page, limit),
    facetChecks(IncentiveOffer, offerCheckPipeline(offerMatch, "rewardTotalMismatch", "earnedPlusAdjustmentsPaise", "rewardAmountPaise", "OFFER_REWARD_TOTAL"), "OFFER_REWARD_TOTAL", page, limit),
    facetChecks(IncentiveOffer, offerCheckPipeline(offerMatch, "adjustmentLedgerMismatch", "adjustmentPaise", "adjustmentLedgerPaise", "OFFER_ADJUSTMENT_LEDGER"), "OFFER_ADJUSTMENT_LEDGER", page, limit),
    facetChecks(IncentiveOffer, offerCheckPipeline(offerMatch, "budgetReservedMismatch", "rewardAmountPaise", "budgetReservedPaise", "OFFER_BUDGET_RESERVED"), "OFFER_BUDGET_RESERVED", page, limit),
    facetChecks(IncentiveOffer, offerCheckPipeline(offerMatch, "budgetPaidMismatch", "payoutPaise", "budgetPaidPaise", "OFFER_BUDGET_PAID"), "OFFER_BUDGET_PAID", page, limit),
    facetChecks(RestaurantSettlement, settlementCheckPipeline(settlementMatch, "incentiveDeductionMismatch", "incentiveAllocationPaise", "incentiveDeductionPaise", "SETTLEMENT_INCENTIVE_DEDUCTION"), "SETTLEMENT_INCENTIVE_DEDUCTION", page, limit),
    facetChecks(RestaurantSettlement, settlementCheckPipeline(settlementMatch, "settlementPaymentMismatch", "paidAmountPaise", "paymentRecordPaise", "RESTAURANT_SETTLEMENT_PAYMENT_RECORDS"), "RESTAURANT_SETTLEMENT_PAYMENT_RECORDS", page, limit),
    settlementStatusCheckGroup(settlementMatch, page, limit),
    facetChecks(IncentiveSettlementAllocation, allocationStatePipeline(allocationMatch), "SETTLEMENT_ALLOCATION_STATE", page, limit),
  ]);

  const mismatchCount = groups.reduce((sum, group) => sum + group.mismatchCount, 0);
  return {
    status: mismatchCount > 0 ? "MISMATCH" as const : "RECONCILED" as const,
    mismatchCount,
    scope: input.restaurantId ? "RESTAURANT" as const : "ALL_RESTAURANTS" as const,
    restaurantId: input.restaurantId ? String(input.restaurantId) : null,
    currency: "INR",
    minorUnit: "PAISE",
    page,
    limit,
    groups,
    generatedAt: new Date().toISOString(),
    automaticRepairsApplied: false,
  };
}
