import { Router } from "express";
import { z } from "zod";
import mongoose from "mongoose";
import { authenticate, authorize } from "../middleware/auth.js";
import { requireAdmin, requireCaptain, requireRestaurantOutlet } from "../middleware/principal.js";
import { asyncHandler, ok, routeParam } from "../lib/http.js";
import { HttpError } from "../lib/errors.js";
import {
  Captain,
  IncentiveAdjustment,
  IncentiveCaptainCap,
  IncentiveDispute,
  IncentiveFinancialLedger,
  IncentiveOffer,
  IncentiveOfferVersion,
  IncentiveProgress,
  IncentivePayout,
  IncentiveReward,
  RangeUnlockEarning,
  IncentiveSettlementAllocation,
  DeliveryJob,
  Restaurant,
  RestaurantOutlet,
  RestaurantSettlement,
  WeeklyPayoutPayment,
} from "../models/index.js";
import { audit } from "../services/audit.service.js";
import { hasRestaurantWideAccess } from "../lib/restaurantAccessPolicy.js";
import { reconcileIncentiveFinancials } from "../services/incentiveReconciliation.service.js";
import { buildIncentiveAllocationScopeMatch, buildIncentiveLedgerScopeMatch } from "../lib/incentiveLedgerPolicy.js";
import { inTransaction } from "../lib/transaction.js";
import { calculateIncentiveAward, deriveRewardStatusAfterDispute } from "../lib/incentivePolicy.js";
import {
  buildAdminRestaurantIdMatch,
  buildIncentiveRewardSummaryPipeline,
  formatIncentiveRewardSummary,
  paginateInput,
  selectLatestDisputesByReward,
} from "../lib/incentiveSummary.js";

const money = z.number().int().positive().max(1_000_000_000);
const frequency = z.enum(["DAILY", "WEEKLY", "MONTHLY", "ONE_TIME"]);
const statusFilter = z.enum(["ACTIVE", "PAUSED", "EXPIRED", "EXHAUSTED"]);

function offerSnapshot(value: any) {
  return {
    restaurantId: String(value.restaurantId), outletId: value.outletId ? String(value.outletId) : null,
    scope: value.scope, title: value.title, description: value.description, frequency: value.frequency,
    rewardPaise: value.rewardPaise, deliveryTarget: value.deliveryTarget,
    totalBudgetPaise: value.totalBudgetPaise, maxRewardPerCaptainPaise: value.maxRewardPerCaptainPaise,
    startsAt: value.startsAt, endsAt: value.endsAt, timeZone: value.timeZone, status: value.status,
  };
}

async function hasRestaurantWideScope(staff: any) {
  return hasRestaurantWideAccess(staff);
}

async function assertRestaurantWideScope(staff: any) {
  if (!await hasRestaurantWideScope(staff)) {
    throw new HttpError(403, "Restaurant-wide incentive management requires explicit access to every active outlet", "INCENTIVE_SCOPE_FORBIDDEN");
  }
}

async function restoreRewardAfterDisputeIfClear(rewardId: any, session: mongoose.ClientSession) {
  const reward = await IncentiveReward.findById(rewardId).session(session);
  if (!reward || reward.status === "PAID" || reward.status === "REVERSED") return null;
  const activeDispute = await IncentiveDispute.exists({ rewardId: reward._id, activeKey: reward._id }).session(session);
  if (activeDispute) return null;
  if (!["UNDER_REVIEW", "RESTAURANT_SETTLEMENT_COMPLETED"].includes(reward.status)) return null;
  const nextStatus = deriveRewardStatusAfterDispute({
    amountPaise: reward.amountPaise,
    allocatedPaise: reward.allocatedPaise,
    fundedPaise: reward.fundedPaise,
  });
  await IncentiveReward.updateOne(
    { _id: reward._id, status: reward.status },
    { $set: { status: nextStatus }, $unset: { statusBeforeDispute: 1 } },
    { session },
  );
  return nextStatus;
}

async function findRestaurantOffer(offerId: string, staff: any, outlet: any, requireManagement = false) {
  const offer = await IncentiveOffer.findOne({ _id: offerId, restaurantId: staff.restaurantId, $or: [{ outletId: null }, { outletId: outlet._id }] });
  if (!offer) throw new HttpError(404, "Incentive offer not found for this restaurant/outlet", "INCENTIVE_NOT_FOUND");
  // All incentive rewards are liabilities of the consolidated Restaurant
  // settlement. Editing even a historical outlet-scoped offer therefore
  // requires restaurant-wide authority, not just access to its source outlet.
  if (offer.scope === "RESTAURANT" || requireManagement) await assertRestaurantWideScope(staff);
  return offer;
}

export const restaurantIncentiveRoutes = Router();
restaurantIncentiveRoutes.use(authenticate, authorize("RESTAURANT_OWNER"));

restaurantIncentiveRoutes.get("/restaurant/incentives", asyncHandler(async (req, res) => {
  const { staff, outlet } = await requireRestaurantOutlet(req);
  const restaurantWide = await hasRestaurantWideScope(staff);
  const now = new Date();
  const visibleOfferFilter = { restaurantId: staff.restaurantId, $or: [{ outletId: null }, { outletId: outlet._id }] };
  await IncentiveOffer.updateMany({ ...visibleOfferFilter, status: { $in: ["ACTIVE", "PAUSED"] }, endsAt: { $lt: now } }, { $set: { status: "EXPIRED" } });
  await IncentiveOffer.updateMany({
    ...visibleOfferFilter,
    status: "ACTIVE",
    $expr: { $gte: ["$budgetAllocatedPaise", "$totalBudgetPaise"] },
  }, { $set: { status: "EXHAUSTED" } });
  const offers = await IncentiveOffer.find(visibleOfferFilter).sort({ createdAt: -1, _id: -1 }).limit(200).lean();
  const allOfferIds = offers.map((offer: any) => offer._id);
  // An outlet-only principal may see the existence and terms of a restaurant-wide
  // offer, but not cross-outlet progress, reward totals or Captain activity.
  const metricOfferIds = restaurantWide
    ? allOfferIds
    : offers.filter((offer: any) => offer.scope !== "RESTAURANT" && String(offer.outletId) === String(outlet._id)).map((offer: any) => offer._id);
  const [progress, rewards, allocations] = await Promise.all([
    metricOfferIds.length ? IncentiveProgress.aggregate([{ $match: { offerId: { $in: metricOfferIds } } }, { $group: { _id: "$offerId", captainCount: { $addToSet: "$captainId" }, completedProgressCount: { $sum: 1 }, qualifiedCount: { $sum: { $cond: [{ $in: ["$status", ["QUALIFIED", "REWARDED"]] }, 1, 0] } } } }]) : [],
    metricOfferIds.length ? IncentiveReward.aggregate([{ $match: { offerId: { $in: metricOfferIds } } }, { $group: { _id: "$offerId", rewardCount: { $sum: 1 }, rewardPaise: { $sum: "$amountPaise" }, readyPaise: { $sum: { $cond: [{ $in: ["$status", ["READY_FOR_CAPTAIN_PAYOUT", "PAID"]] }, "$amountPaise", 0] } } } }]) : [],
    metricOfferIds.length ? IncentiveSettlementAllocation.aggregate([{ $match: { offerId: { $in: metricOfferIds } } }, { $group: { _id: "$offerId", allocatedPaise: { $sum: "$amountPaise" }, settledPaise: { $sum: { $cond: [{ $eq: ["$status", "SETTLED"] }, "$amountPaise", 0] } } } }]) : [],
  ]);
  const byId = (rows: any[]) => new Map(rows.map((row: any) => [String(row._id), row]));
  const p = byId(progress); const r = byId(rewards); const a = byId(allocations);
  ok(res, offers.map((offer: any) => {
    const canManage = restaurantWide;
    const canViewProgress = offer.scope !== "RESTAURANT" || restaurantWide;
    const metricsAllowed = metricOfferIds.some((id: any) => String(id) === String(offer._id));
    const offerDetails = metricsAllowed ? offer : {
      _id: offer._id, restaurantId: offer.restaurantId, outletId: offer.outletId, scope: offer.scope,
      title: offer.title, description: offer.description, frequency: offer.frequency, rewardPaise: offer.rewardPaise,
      deliveryTarget: offer.deliveryTarget, startsAt: offer.startsAt, endsAt: offer.endsAt, timeZone: offer.timeZone,
      status: offer.status, version: offer.version, createdAt: offer.createdAt, updatedAt: offer.updatedAt,
    };
    return {
      ...offerDetails,
      canManage,
      canViewProgress,
      metricsRestricted: !metricsAllowed,
      metrics: metricsAllowed ? {
        captainCount: p.get(String(offer._id))?.captainCount?.length ?? 0,
        progressRecords: p.get(String(offer._id))?.completedProgressCount ?? 0,
        qualifiedCaptains: p.get(String(offer._id))?.qualifiedCount ?? 0,
        rewardCount: r.get(String(offer._id))?.rewardCount ?? 0,
        rewardPaise: r.get(String(offer._id))?.rewardPaise ?? 0,
        payoutReadyOrPaidPaise: r.get(String(offer._id))?.readyPaise ?? 0,
        settlementAllocatedPaise: a.get(String(offer._id))?.allocatedPaise ?? 0,
        settlementFundedPaise: a.get(String(offer._id))?.settledPaise ?? 0,
        budgetAvailablePaise: Math.max(0, offer.totalBudgetPaise - offer.budgetAllocatedPaise),
      } : null,
    };
  }));
}));

restaurantIncentiveRoutes.post("/restaurant/incentives", asyncHandler(async (req, res) => {
  const { staff, outlet } = await requireRestaurantOutlet(req);
  const body = z.object({
    scope: z.enum(["OUTLET", "RESTAURANT"]).default("RESTAURANT"),
    title: z.string().trim().min(2).max(120),
    description: z.string().trim().max(600).optional().default(""),
    frequency,
    rewardPaise: money,
    deliveryTarget: z.number().int().min(1).max(100000),
    totalBudgetPaise: money,
    maxRewardPerCaptainPaise: money,
    startsAt: z.string().datetime(),
    endsAt: z.string().datetime(),
  }).strict().parse(req.body);
  const startsAt = new Date(body.startsAt); const endsAt = new Date(body.endsAt);
  if (endsAt <= startsAt) throw new HttpError(400, "Offer end date must be after its start date", "INVALID_INCENTIVE_DATES");
  if (body.rewardPaise > body.totalBudgetPaise) throw new HttpError(422, "Offer reward cannot exceed its total budget", "INCENTIVE_REWARD_EXCEEDS_BUDGET");
  if (body.scope !== "RESTAURANT") throw new HttpError(422, "Captain incentives are restaurant-level offers shared across every outlet", "INCENTIVE_SCOPE_MUST_BE_RESTAURANT");
  await assertRestaurantWideScope(staff);
  const offer = await inTransaction(async session => {
    const [created] = await IncentiveOffer.create([{
      restaurantId: staff.restaurantId,
      outletId: null,
      scope: "RESTAURANT",
      title: body.title,
      description: body.description,
      frequency: body.frequency,
      rewardPaise: body.rewardPaise,
      deliveryTarget: body.deliveryTarget,
      totalBudgetPaise: body.totalBudgetPaise,
      maxRewardPerCaptainPaise: body.maxRewardPerCaptainPaise,
      startsAt, endsAt, timeZone: "Asia/Kolkata", status: "ACTIVE", version: 1, createdBy: staff._id,
    }], { session });
    if (!created) throw new HttpError(500, "Incentive offer could not be created", "INCENTIVE_CREATE_FAILED");
    await IncentiveOfferVersion.create([{
      offerId: created._id, version: 1, snapshot: offerSnapshot(created), changedBy: staff._id, effectiveAt: new Date(),
    }], { session });
    return created;
  });
  await audit(req, "RESTAURANT_INCENTIVE_CREATED", "IncentiveOffer", String(offer._id), { restaurantId: String(staff.restaurantId), outletId: offer.outletId ? String(offer.outletId) : null, frequency: offer.frequency, rewardPaise: offer.rewardPaise, totalBudgetPaise: offer.totalBudgetPaise });
  ok(res, offer, 201);
}));

restaurantIncentiveRoutes.patch("/restaurant/incentives/:offerId", asyncHandler(async (req, res) => {
  const { staff, outlet } = await requireRestaurantOutlet(req);
  const body = z.object({
    title: z.string().trim().min(2).max(120).optional(),
    description: z.string().trim().max(600).optional(),
    rewardPaise: money.optional(),
    deliveryTarget: z.number().int().min(1).max(100000).optional(),
    totalBudgetPaise: money.optional(),
    maxRewardPerCaptainPaise: money.optional(),
    startsAt: z.string().datetime().optional(),
    endsAt: z.string().datetime().optional(),
  }).strict().refine(value => Object.keys(value).length > 0, "At least one offer field is required").parse(req.body);
  const offer = await findRestaurantOffer(routeParam(req, "offerId"), staff, outlet, true);
  const updated = await inTransaction(async session => {
    const live = await IncentiveOffer.findOne({
      _id: offer._id, restaurantId: staff.restaurantId, version: offer.version,
      $or: [{ outletId: null }, { outletId: outlet._id }],
    }).session(session);
    if (!live) throw new HttpError(409, "Offer was changed by another request; reload it and retry", "INCENTIVE_VERSION_CONFLICT");
    if (["EXPIRED", "EXHAUSTED"].includes(live.status)) throw new HttpError(409, "Expired or exhausted offers cannot be edited; create a new offer", "INCENTIVE_NOT_EDITABLE");

    const nextBudget = body.totalBudgetPaise ?? live.totalBudgetPaise;
    const nextReward = body.rewardPaise ?? live.rewardPaise;
    const nextStartsAt = body.startsAt ? new Date(body.startsAt) : live.startsAt;
    const nextEndsAt = body.endsAt ? new Date(body.endsAt) : live.endsAt;
    if (nextBudget < live.budgetAllocatedPaise) throw new HttpError(422, "Total budget cannot be lower than already allocated rewards", "INCENTIVE_BUDGET_BELOW_COMMITTED");
    if (nextEndsAt <= nextStartsAt) throw new HttpError(400, "Offer end date must be after its start date", "INVALID_INCENTIVE_DATES");
    if (nextReward > nextBudget) throw new HttpError(422, "Offer reward cannot exceed its total budget", "INCENTIVE_REWARD_EXCEEDS_BUDGET");

    if (body.maxRewardPerCaptainPaise !== undefined) {
      const largestCaptainCommitment = await IncentiveCaptainCap.findOne({ offerId: live._id })
        .sort({ allocatedPaise: -1 }).select("allocatedPaise").session(session).lean();
      if (largestCaptainCommitment && body.maxRewardPerCaptainPaise < largestCaptainCommitment.allocatedPaise) {
        throw new HttpError(422, "Maximum per-Captain reward cannot be reduced below an amount already committed to a Captain", "INCENTIVE_CAP_BELOW_COMMITTED");
      }
    }

    const changed = await IncentiveOffer.findOneAndUpdate({
      _id: live._id, restaurantId: staff.restaurantId, version: live.version,
      budgetAllocatedPaise: { $lte: nextBudget },
    }, {
      $set: { ...body, ...(body.startsAt ? { startsAt: nextStartsAt } : {}), ...(body.endsAt ? { endsAt: nextEndsAt } : {}), updatedBy: staff._id },
      $inc: { version: 1 },
    }, { new: true, session, runValidators: true });
    if (!changed) throw new HttpError(409, "Offer budget or version changed concurrently; reload and retry", "INCENTIVE_VERSION_CONFLICT");
    await IncentiveOfferVersion.create([{
      offerId: changed._id, version: changed.version, snapshot: offerSnapshot(changed), changedBy: staff._id, effectiveAt: new Date(),
    }], { session });
    return changed;
  });
  await audit(req, "RESTAURANT_INCENTIVE_UPDATED", "IncentiveOffer", String(updated._id), { version: updated.version, changedFields: Object.keys(body), staffId: String(staff._id) });
  ok(res, updated);
}));

async function transitionOfferStatus(offerId: string, staff: any, outlet: any, expectedStatus: "ACTIVE" | "PAUSED", nextStatus: "PAUSED" | "ACTIVE") {
  return inTransaction(async session => {
    const live = await IncentiveOffer.findOne({
      _id: offerId, restaurantId: staff.restaurantId,
      $or: [{ outletId: null }, { outletId: outlet._id }],
    }).session(session);
    if (!live || live.status !== expectedStatus) throw new HttpError(409, "Offer status changed; reload and retry", "INCENTIVE_INVALID_STATUS");
    if (nextStatus === "ACTIVE" && live.endsAt <= new Date()) throw new HttpError(409, "Offer has expired and cannot be resumed", "INCENTIVE_EXPIRED");
    if (nextStatus === "ACTIVE" && live.budgetAllocatedPaise >= live.totalBudgetPaise) throw new HttpError(409, "Offer budget is exhausted", "INCENTIVE_BUDGET_EXHAUSTED");
    const changed = await IncentiveOffer.findOneAndUpdate(
      { _id: live._id, restaurantId: staff.restaurantId, version: live.version, status: expectedStatus },
      { $set: { status: nextStatus, pausedAt: nextStatus === "PAUSED" ? new Date() : null, updatedBy: staff._id }, $inc: { version: 1 } },
      { new: true, session },
    );
    if (!changed) throw new HttpError(409, "Offer status changed; reload and retry", "INCENTIVE_VERSION_CONFLICT");
    await IncentiveOfferVersion.create([{
      offerId: changed._id, version: changed.version, snapshot: offerSnapshot(changed), changedBy: staff._id, effectiveAt: new Date(),
    }], { session });
    return changed;
  });
}

restaurantIncentiveRoutes.post("/restaurant/incentives/:offerId/pause", asyncHandler(async (req, res) => {
  const { staff, outlet } = await requireRestaurantOutlet(req);
  const offer = await findRestaurantOffer(routeParam(req, "offerId"), staff, outlet, true);
  if (offer.status !== "ACTIVE") throw new HttpError(409, "Only an active offer can be paused", "INCENTIVE_INVALID_STATUS");
  const changed = await transitionOfferStatus(String(offer._id), staff, outlet, "ACTIVE", "PAUSED");
  await audit(req, "RESTAURANT_INCENTIVE_PAUSED", "IncentiveOffer", String(changed._id), { staffId: String(staff._id), version: changed.version });
  ok(res, changed);
}));

restaurantIncentiveRoutes.post("/restaurant/incentives/:offerId/resume", asyncHandler(async (req, res) => {
  const { staff, outlet } = await requireRestaurantOutlet(req);
  const offer = await findRestaurantOffer(routeParam(req, "offerId"), staff, outlet, true);
  if (offer.status !== "PAUSED") throw new HttpError(409, "Only a paused offer can be resumed", "INCENTIVE_INVALID_STATUS");
  const changed = await transitionOfferStatus(String(offer._id), staff, outlet, "PAUSED", "ACTIVE");
  await audit(req, "RESTAURANT_INCENTIVE_RESUMED", "IncentiveOffer", String(changed._id), { staffId: String(staff._id), version: changed.version });
  ok(res, changed);
}));

restaurantIncentiveRoutes.get("/restaurant/incentives/:offerId/progress", asyncHandler(async (req, res) => {
  const { staff, outlet } = await requireRestaurantOutlet(req);
  const offer = await findRestaurantOffer(routeParam(req, "offerId"), staff, outlet);
  const [progress, rewards, activeCaptains] = await Promise.all([
    IncentiveProgress.find({ offerId: offer._id, periodEndsAt: { $gt: new Date() } }).populate("captainId", "name phone status").populate("rewardId").sort({ periodStartsAt: -1, updatedAt: -1 }).limit(1000).lean(),
    IncentiveReward.find({ offerId: offer._id }).populate("captainId", "name phone status").sort({ earnedAt: -1, _id: -1 }).limit(1000).lean(),
    (async () => {
      const deliveryFilter: any = { restaurantId: staff.restaurantId, status: "DELIVERED", captainId: { $ne: null }, deliveredAt: { $gte: offer.startsAt, $lte: offer.endsAt } };
      if (offer.outletId) deliveryFilter.outletId = offer.outletId;
      const captainIds = await DeliveryJob.distinct("captainId", deliveryFilter);
      return Captain.find({ _id: { $in: captainIds } }).select("name phone status").sort({ name: 1 }).limit(1000).lean();
    })(),
  ]);
  const capRows = activeCaptains.length
    ? await IncentiveCaptainCap.find({ offerId: offer._id, captainId: { $in: activeCaptains.map((captain: any) => captain._id) } }).lean()
    : [];
  const capByCaptain = new Map(capRows.map((cap: any) => [String(cap.captainId), cap]));
  const progressByCaptain = new Map(progress.map((item: any) => [String(item.captainId?._id ?? item.captainId), item]));
  const captains = activeCaptains.map((captain: any) => {
    const current: any = progressByCaptain.get(String(captain._id));
    const reward = current?.rewardId ?? null;
    const cap = capByCaptain.get(String(captain._id));
    const awardPreview = calculateIncentiveAward({
      configuredRewardPaise: offer.rewardPaise,
      maxRewardPerCaptainPaise: offer.maxRewardPerCaptainPaise,
      captainAllocatedPaise: Number(cap?.allocatedPaise ?? 0),
      budgetAvailablePaise: Math.max(0, offer.totalBudgetPaise - offer.budgetAllocatedPaise),
    });
    return {
      captain,
      progress: current ?? null,
      targetReached: Boolean(current && current.eligibleDeliveryCount >= current.deliveryTarget),
      eligible: Boolean(reward || (current && ["QUALIFIED", "REWARDED"].includes(current.status) && awardPreview.eligible)),
      reward,
      awardPreview: { amountPaise: awardPreview.rewardPaise, eligible: awardPreview.eligible, reason: awardPreview.reason },
    };
  });
  ok(res, { offer, captainCount: activeCaptains.length, progress, rewards, captains });
}));

restaurantIncentiveRoutes.get("/restaurant/incentives/financials", asyncHandler(async (req, res) => {
  const { staff, outlet } = await requireRestaurantOutlet(req);
  const restaurantWide = await hasRestaurantWideScope(staff);
  const { page, limit, skip } = paginateInput(req.query.page, req.query.limit, 50, 100);
  const rewardMatch: Record<string, unknown> = restaurantWide
    ? { restaurantId: staff.restaurantId }
    : { restaurantId: staff.restaurantId, outletId: outlet._id };
  const [rewards, rewardCount, summaryRows, ledger, disputes] = await Promise.all([
    IncentiveReward.find(rewardMatch).populate("captainId", "name phone").populate("offerId", "title frequency").populate("outletId", "name code")
      .sort({ earnedAt: -1, _id: -1 }).skip(skip).limit(limit).lean(),
    IncentiveReward.countDocuments(rewardMatch),
    IncentiveReward.aggregate(buildIncentiveRewardSummaryPipeline(rewardMatch, IncentiveDispute.collection.name)),
    IncentiveFinancialLedger.find(buildIncentiveLedgerScopeMatch(staff.restaurantId, outlet._id, restaurantWide)).sort({ createdAt: -1, _id: -1 }).limit(100).lean(),
    IncentiveDispute.find(rewardMatch).populate("rewardId", "amountPaise status")
      .populate("captainId", "name phone").sort({ createdAt: -1, _id: -1 }).limit(200).lean(),
  ]);
  const rewardIds = rewards.map((reward: any) => reward._id);
  const pageDisputes = rewardIds.length ? await IncentiveDispute.find({ rewardId: { $in: rewardIds } })
    .sort({ createdAt: -1, _id: -1 }).lean() : [];
  const latestDisputeByReward = selectLatestDisputesByReward(pageDisputes);
  const rewardHistory = rewards.map((reward: any) => {
    const dispute = latestDisputeByReward.get(String(reward._id)) ?? null;
    const isOnHold = !["PAID", "REVERSED"].includes(reward.status) && Boolean(dispute?.activeKey || reward.status === "UNDER_REVIEW");
    return { ...reward, displayStatus: isOnHold ? "UNDER_REVIEW" : reward.status, dispute };
  });

  // Settlement deductions belong to the consolidated Restaurant settlement.
  // They are returned only when the caller is authorized for every active outlet.
  const { page: allocationPage, limit: allocationLimit, skip: allocationSkip } = paginateInput(
    req.query.allocationPage, req.query.allocationLimit, 50, 100,
  );
  const allocationFilter = buildIncentiveAllocationScopeMatch(staff.restaurantId, outlet._id, restaurantWide);
  const allocationsQuery = IncentiveSettlementAllocation.find(allocationFilter)
    .populate("captainId", "name phone").populate("offerId", "title frequency").populate("outletId", "name code")
    .sort({ createdAt: -1, _id: -1 }).skip(allocationSkip).limit(allocationLimit);
  // Only a restaurant-wide principal can see the shared settlement identity and
  // consolidated payout figures. Outlet-only managers still see their own
  // allocation records (with raw settlement reference) and outlet-attributed ledger.
  if (restaurantWide) allocationsQuery.populate("settlementId", "settlementNumber fromDate toDate status payablePaise paidAmountPaise");
  const [allocations, allocationCount] = await Promise.all([
    allocationsQuery.lean(),
    IncentiveSettlementAllocation.countDocuments(allocationFilter),
  ]);
  const settlementDeductions = restaurantWide ? allocations.map((allocation: any) => ({
    reason: `Captain incentive — ${allocation.offerId?.title ?? "Offer"}`,
    amountPaise: allocation.amountPaise,
    settlementId: allocation.settlementId?._id,
    settlementNumber: allocation.settlementId?.settlementNumber,
    status: allocation.settlementId?.status ?? "UNKNOWN",
    captain: allocation.captainId,
    offer: allocation.offerId,
    outletId: allocation.outletId,
    allocationStatus: allocation.status,
  })) : [];
  ok(res, {
    accessScope: restaurantWide ? "RESTAURANT" : "OUTLET",
    settlementBreakdownRestricted: !restaurantWide,
    summary: formatIncentiveRewardSummary(summaryRows),
    rewards: rewardHistory,
    pagination: { page, limit, total: rewardCount, hasMore: skip + rewards.length < rewardCount },
    allocations,
    allocationPagination: { page: allocationPage, limit: allocationLimit, total: allocationCount, hasMore: allocationSkip + allocations.length < allocationCount },
    settlementDeductions,
    ledger,
    disputes,
  });
}));

restaurantIncentiveRoutes.post("/restaurant/incentives/rewards/:rewardId/disputes", asyncHandler(async (req, res) => {
  const { staff, outlet } = await requireRestaurantOutlet(req);
  const body = z.object({ reason: z.string().trim().min(3).max(1000) }).strict().parse(req.body);
  const reward = await IncentiveReward.findOne({ _id: routeParam(req, "rewardId"), restaurantId: staff.restaurantId, outletId: outlet._id });
  if (!reward) throw new HttpError(404, "Incentive reward not found", "INCENTIVE_REWARD_NOT_FOUND");
  const dispute = await inTransaction(async session => {
    if (await IncentiveDispute.exists({ rewardId: reward._id, activeKey: reward._id }).session(session)) throw new HttpError(409, "An open dispute already exists for this reward", "INCENTIVE_DISPUTE_EXISTS");
    const [created] = await IncentiveDispute.create([{
      rewardId: reward._id, activeKey: reward._id, offerId: reward.offerId, restaurantId: reward.restaurantId, outletId: reward.outletId, captainId: reward.captainId,
      openedById: staff._id, openedByRole: staff.role, reason: body.reason, status: "OPEN",
    }], { session });
    if (!created) throw new HttpError(500, "Incentive dispute could not be created", "INCENTIVE_DISPUTE_CREATE_FAILED");
    await IncentiveFinancialLedger.create([{
      operationKey: `incentive:manual-dispute-open:${String(created._id)}`, entryType: "DISPUTE_OPENED",
      restaurantId: reward.restaurantId, outletId: reward.outletId, offerId: reward.offerId, rewardId: reward._id,
      captainId: reward.captainId, actorId: staff._id, actorRole: staff.role, note: body.reason,
    }], { session });
    const liveReward = await IncentiveReward.findById(reward._id).session(session);
    if (liveReward && !["PAID", "REVERSED", "UNDER_REVIEW"].includes(liveReward.status)) {
      await IncentiveReward.updateOne({ _id: liveReward._id, status: liveReward.status }, {
        $set: { status: "UNDER_REVIEW", statusBeforeDispute: liveReward.status },
      }, { session });
    }
    return created;
  });
  await audit(req, "RESTAURANT_INCENTIVE_DISPUTE_OPENED", "IncentiveDispute", String(dispute._id), { rewardId: String(reward._id) });
  ok(res, dispute, 201);
}));

export const captainIncentiveRoutes = Router();
captainIncentiveRoutes.use(authenticate, authorize("CAPTAIN"));

captainIncentiveRoutes.get("/captain/incentives", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  const now = new Date();
  const offers = await IncentiveOffer.find({
    status: "ACTIVE", startsAt: { $lte: now }, endsAt: { $gte: now },
  }).populate("restaurantId", "name").sort({ endsAt: 1, _id: 1 }).limit(300).lean();
  const offerIds = offers.map((offer: any) => offer._id);
  const [progress, rewards, captainCaps] = await Promise.all([
    IncentiveProgress.find({ captainId: captain._id, offerId: { $in: offerIds } }).sort({ periodStartsAt: -1, _id: -1 }).lean(),
    IncentiveReward.find({ captainId: captain._id, offerId: { $in: offerIds } }).lean(),
    IncentiveCaptainCap.find({ captainId: captain._id, offerId: { $in: offerIds } }).lean(),
  ]);
  const progressByKey = new Map(progress.map((item: any) => [`${String(item.offerId)}:${item.periodKey}`, item]));
  const rewardByKey = new Map(rewards.map((item: any) => [`${String(item.offerId)}:${item.periodKey}`, item]));
  const capByOffer = new Map(captainCaps.map((item: any) => [String(item.offerId), item]));
  const progressByOffer = new Map<string, any>();
  for (const item of progress) {
    if (item.periodEndsAt > now && !progressByOffer.has(String(item.offerId))) progressByOffer.set(String(item.offerId), item);
  }
  ok(res, offers.map((offer: any) => {
    const currentProgress = progressByOffer.get(String(offer._id)) ?? null;
    const key = currentProgress ? `${String(offer._id)}:${currentProgress.periodKey}` : "";
    const cap = capByOffer.get(String(offer._id));
    const awardPreview = calculateIncentiveAward({
      configuredRewardPaise: offer.rewardPaise,
      maxRewardPerCaptainPaise: offer.maxRewardPerCaptainPaise,
      captainAllocatedPaise: Number(cap?.allocatedPaise ?? 0),
      budgetAvailablePaise: Math.max(0, offer.totalBudgetPaise - offer.budgetAllocatedPaise),
    });
    return {
      offer,
      restaurantName: offer.restaurantId && typeof offer.restaurantId === "object" ? (offer.restaurantId as any).name ?? null : null,
      progress: key ? progressByKey.get(key) ?? null : null,
      reward: key ? rewardByKey.get(key) ?? null : null,
      awardPreview: {
        configuredRewardPaise: awardPreview.configuredRewardPaise,
        amountPaise: awardPreview.rewardPaise,
        eligible: awardPreview.eligible,
        reason: awardPreview.reason,
        capRemainingPaise: awardPreview.captainRemainingPaise,
        budgetAvailablePaise: Math.max(0, offer.totalBudgetPaise - offer.budgetAllocatedPaise),
      },
    };
  }));
}));

captainIncentiveRoutes.get("/captain/incentives/rewards", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  const { page, limit, skip } = paginateInput(req.query.page, req.query.limit, 50, 100);
  const rewardMatch = { captainId: captain._id };
  const [rewards, total, summaryRows] = await Promise.all([
    IncentiveReward.find(rewardMatch).populate("offerId", "title frequency description").populate("restaurantId", "name")
      .sort({ earnedAt: -1, _id: -1 }).skip(skip).limit(limit).lean(),
    IncentiveReward.countDocuments(rewardMatch),
    IncentiveReward.aggregate(buildIncentiveRewardSummaryPipeline(rewardMatch, IncentiveDispute.collection.name)),
  ]);
  const rewardIds = rewards.map((reward: any) => reward._id);
  const disputes = rewardIds.length ? await IncentiveDispute.find({ rewardId: { $in: rewardIds } })
    .select("rewardId status reason resolutionNote activeKey createdAt reviewedAt")
    .sort({ createdAt: -1, _id: -1 }).lean() : [];
  const disputeByReward = selectLatestDisputesByReward(disputes);
  const history = rewards.map((reward: any) => {
    const dispute = disputeByReward.get(String(reward._id)) ?? null;
    const onHold = !["PAID", "REVERSED"].includes(reward.status) && Boolean(dispute?.activeKey || reward.status === "UNDER_REVIEW");
    return { ...reward, displayStatus: onHold ? "UNDER_REVIEW" : reward.status, dispute };
  });
  ok(res, {
    summary: formatIncentiveRewardSummary(summaryRows),
    rewards: history,
    pagination: { page, limit, total, hasMore: skip + rewards.length < total },
  });
}));

captainIncentiveRoutes.post("/captain/incentives/rewards/:rewardId/disputes", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  const body = z.object({ reason: z.string().trim().min(3).max(1000) }).strict().parse(req.body);
  const reward = await IncentiveReward.findOne({ _id: routeParam(req, "rewardId"), captainId: captain._id });
  if (!reward) throw new HttpError(404, "Incentive reward not found", "INCENTIVE_REWARD_NOT_FOUND");
  const dispute = await inTransaction(async session => {
    if (await IncentiveDispute.exists({ rewardId: reward._id, activeKey: reward._id }).session(session)) throw new HttpError(409, "An open dispute already exists for this reward", "INCENTIVE_DISPUTE_EXISTS");
    const [created] = await IncentiveDispute.create([{
      rewardId: reward._id, activeKey: reward._id, offerId: reward.offerId, restaurantId: reward.restaurantId, outletId: reward.outletId, captainId: reward.captainId,
      openedById: captain._id, openedByRole: "CAPTAIN", reason: body.reason, status: "OPEN",
    }], { session });
    if (!created) throw new HttpError(500, "Incentive dispute could not be created", "INCENTIVE_DISPUTE_CREATE_FAILED");
    await IncentiveFinancialLedger.create([{
      operationKey: `incentive:manual-dispute-open:${String(created._id)}`, entryType: "DISPUTE_OPENED",
      restaurantId: reward.restaurantId, outletId: reward.outletId, offerId: reward.offerId, rewardId: reward._id,
      captainId: captain._id, actorId: captain._id, actorRole: "CAPTAIN", note: body.reason,
    }], { session });
    const liveReward = await IncentiveReward.findById(reward._id).session(session);
    if (liveReward && !["PAID", "REVERSED", "UNDER_REVIEW"].includes(liveReward.status)) {
      await IncentiveReward.updateOne({ _id: liveReward._id, status: liveReward.status }, {
        $set: { status: "UNDER_REVIEW", statusBeforeDispute: liveReward.status },
      }, { session });
    }
    return created;
  });
  await audit(req, "CAPTAIN_INCENTIVE_DISPUTE_OPENED", "IncentiveDispute", String(dispute._id), { rewardId: String(reward._id) });
  ok(res, dispute, 201);
}));

export const adminIncentiveRoutes = Router();
adminIncentiveRoutes.use(authenticate, authorize("ADMIN"));

adminIncentiveRoutes.get("/admin/incentives/offers", asyncHandler(async (req, res) => {
  await requireAdmin(req);
  const filter: Record<string, unknown> = {};
  if (typeof req.query.restaurantId === "string") filter.restaurantId = req.query.restaurantId;
  if (typeof req.query.status === "string") filter.status = statusFilter.parse(req.query.status);
  if (typeof req.query.frequency === "string") filter.frequency = frequency.parse(req.query.frequency);
  const limit = Math.min(500, Math.max(1, Number(req.query.limit ?? 200) || 200));
  ok(res, await IncentiveOffer.find(filter).populate("restaurantId", "name").populate("outletId", "name code").sort({ createdAt: -1 }).limit(limit).lean());
}));

adminIncentiveRoutes.get("/admin/incentives/rewards", asyncHandler(async (req, res) => {
  await requireAdmin(req);
  const filter: Record<string, unknown> = {};
  for (const key of ["restaurantId", "captainId", "offerId", "status"] as const) if (typeof req.query[key] === "string") filter[key] = req.query[key];
  const limit = Math.min(1000, Math.max(1, Number(req.query.limit ?? 300) || 300));
  ok(res, await IncentiveReward.find(filter).populate("restaurantId", "name").populate("captainId", "name phone status").populate("offerId", "title frequency").sort({ earnedAt: -1 }).limit(limit).lean());
}));

adminIncentiveRoutes.get("/admin/incentives/ledger", asyncHandler(async (req, res) => {
  await requireAdmin(req);
  const filter: Record<string, unknown> = {};
  for (const key of ["restaurantId", "captainId", "offerId", "rewardId", "settlementId", "entryType"] as const) if (typeof req.query[key] === "string") filter[key] = req.query[key];
  const limit = Math.min(2000, Math.max(1, Number(req.query.limit ?? 500) || 500));
  ok(res, await IncentiveFinancialLedger.find(filter).sort({ createdAt: -1 }).limit(limit).lean());
}));

adminIncentiveRoutes.get("/admin/incentives/reconciliation", asyncHandler(async (req, res) => {
  await requireAdmin(req);
  let restaurantMatch: Record<string, unknown>;
  try {
    restaurantMatch = buildAdminRestaurantIdMatch(req.query.restaurantId, value => new mongoose.Types.ObjectId(value));
  } catch {
    throw new HttpError(400, "restaurantId must be a valid 24-character MongoDB ObjectId", "INVALID_RESTAURANT_ID");
  }
  const { page, limit, skip } = paginateInput(req.query.page, req.query.limit, 50, 100);
  const [reconciliation, byStatus, ledger, unmatchedAllocations, outstandingCount, byOutlet] = await Promise.all([
    reconcileIncentiveFinancials({ restaurantId: restaurantMatch.restaurantId as mongoose.Types.ObjectId | undefined, page, limit }),
    IncentiveReward.aggregate([{ $match: restaurantMatch }, { $group: { _id: "$status", rewardCount: { $sum: 1 }, rewardPaise: { $sum: "$amountPaise" }, allocatedPaise: { $sum: "$allocatedPaise" }, fundedPaise: { $sum: "$fundedPaise" } } }]),
    IncentiveFinancialLedger.aggregate([{ $match: restaurantMatch }, { $group: { _id: "$entryType", count: { $sum: 1 }, amountPaise: { $sum: "$amountPaise" }, restaurantDebitPaise: { $sum: "$restaurantDebitPaise" }, captainCreditPaise: { $sum: "$captainCreditPaise" }, settlementFundingPaise: { $sum: "$settlementFundingPaise" }, captainPayoutPaise: { $sum: "$captainPayoutPaise" } } }]),
    IncentiveSettlementAllocation.find({ ...restaurantMatch, status: "ALLOCATED" }).populate("settlementId", "status settlementNumber")
      .populate("rewardId", "status amountPaise fundedPaise").populate("outletId", "name code")
      .sort({ createdAt: 1, _id: 1 }).skip(skip).limit(limit).lean(),
    IncentiveSettlementAllocation.countDocuments({ ...restaurantMatch, status: "ALLOCATED" }),
    IncentiveReward.aggregate([
      { $match: restaurantMatch },
      { $group: { _id: "$outletId", rewardCount: { $sum: 1 }, rewardPaise: { $sum: "$amountPaise" }, allocatedPaise: { $sum: "$allocatedPaise" }, fundedPaise: { $sum: "$fundedPaise" } } },
      { $lookup: { from: RestaurantOutlet.collection.name, localField: "_id", foreignField: "_id", as: "outlet" } },
      { $unwind: { path: "$outlet", preserveNullAndEmptyArrays: true } },
      { $project: { outletId: "$_id", outletName: "$outlet.name", outletCode: "$outlet.code", rewardCount: 1, rewardPaise: 1, allocatedPaise: 1, fundedPaise: 1 } },
      { $sort: { outletName: 1, outletId: 1 } },
    ]),
  ]);
  const rewardGrandTotals = byStatus.reduce((acc: any, row: any) => ({
    rewardCount: acc.rewardCount + Number(row.rewardCount ?? 0),
    rewardPaise: acc.rewardPaise + Number(row.rewardPaise ?? 0),
    allocatedPaise: acc.allocatedPaise + Number(row.allocatedPaise ?? 0),
    fundedPaise: acc.fundedPaise + Number(row.fundedPaise ?? 0),
  }), { rewardCount: 0, rewardPaise: 0, allocatedPaise: 0, fundedPaise: 0 });
  ok(res, {
    scope: restaurantMatch.restaurantId ? "RESTAURANT" : "ALL_RESTAURANTS",
    restaurantId: restaurantMatch.restaurantId ?? null,
    reconciliation,
    rewardGrandTotals,
    byRewardStatus: byStatus,
    ledgerByEntryType: ledger,
    byOutlet,
    outstandingSettlementAllocations: unmatchedAllocations,
    outstandingSettlementAllocationPagination: { page, limit, total: outstandingCount, hasMore: skip + unmatchedAllocations.length < outstandingCount },
  });
}));

adminIncentiveRoutes.get("/admin/incentives/disputes", asyncHandler(async (req, res) => {
  await requireAdmin(req);
  const filter: Record<string, unknown> = {};
  if (typeof req.query.status === "string") filter.status = z.enum(["OPEN", "UNDER_REVIEW", "RESOLVED", "REJECTED"]).parse(req.query.status);
  if (typeof req.query.restaurantId === "string") filter.restaurantId = req.query.restaurantId;
  if (typeof req.query.captainId === "string") filter.captainId = req.query.captainId;
  const { page, limit, skip } = paginateInput(req.query.page, req.query.limit, 50, 100);
  const [items, total] = await Promise.all([
    IncentiveDispute.find(filter).populate("rewardId").populate("restaurantId", "name").populate("captainId", "name phone")
      .sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit).lean(),
    IncentiveDispute.countDocuments(filter),
  ]);
  ok(res, { items, pagination: { page, limit, total, hasMore: skip + items.length < total } });
}));

adminIncentiveRoutes.patch("/admin/incentives/disputes/:disputeId", asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req);
  const body = z.object({ status: z.enum(["UNDER_REVIEW", "RESOLVED", "REJECTED"]), resolutionNote: z.string().trim().min(3).max(1000) }).strict().parse(req.body);
  const result = await inTransaction(async session => {
    const update: any = {
      $set: { status: body.status, resolutionNote: body.resolutionNote, reviewedBy: admin._id, reviewedAt: new Date() },
    };
    const closesCase = body.status === "RESOLVED" || body.status === "REJECTED";
    if (closesCase) update.$unset = { activeKey: 1 };
    const dispute = await IncentiveDispute.findOneAndUpdate({ _id: routeParam(req, "disputeId"), status: { $in: ["OPEN", "UNDER_REVIEW"] }, activeKey: { $ne: null } }, update, { new: true, session });
    if (!dispute) throw new HttpError(404, "Open incentive dispute not found", "INCENTIVE_DISPUTE_NOT_FOUND");
    await IncentiveFinancialLedger.create([{
      operationKey: `incentive:dispute:${String(dispute._id)}:${body.status}:${new Date(dispute.reviewedAt ?? Date.now()).getTime()}`,
      entryType: closesCase ? "DISPUTE_RESOLVED" : "DISPUTE_REVIEW_STARTED", restaurantId: dispute.restaurantId, outletId: dispute.outletId, offerId: dispute.offerId,
      rewardId: dispute.rewardId, captainId: dispute.captainId, amountPaise: 0,
      actorId: admin._id, actorRole: "ADMIN", note: body.resolutionNote,
    }], { session });
    if (closesCase) await restoreRewardAfterDisputeIfClear(dispute.rewardId, session);
    return dispute;
  });
  await audit(req, "ADMIN_INCENTIVE_DISPUTE_RESOLVED", "IncentiveDispute", String(result._id), { status: body.status, resolutionNote: body.resolutionNote });
  ok(res, result);
}));

adminIncentiveRoutes.post("/admin/incentives/rewards/:rewardId/adjustments", asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req);
  const body = z.object({ amountPaise: z.number().int().min(-1_000_000_000).max(1_000_000_000).refine(value => value !== 0), reason: z.string().trim().min(3).max(1000), idempotencyKey: z.string().trim().min(8).max(120) }).strict().parse(req.body);
  const result = await inTransaction(async session => {
    const prior = await IncentiveAdjustment.findOne({ idempotencyKey: body.idempotencyKey }).session(session);
    if (prior) {
      if (String(prior.rewardId) !== routeParam(req, "rewardId") || prior.amountPaise !== body.amountPaise || prior.reason !== body.reason) throw new HttpError(409, "Adjustment idempotency key is already used for a different adjustment", "INCENTIVE_ADJUSTMENT_IDEMPOTENCY_CONFLICT");
      return { adjustment: prior, reused: true };
    }
    const reward = await IncentiveReward.findById(routeParam(req, "rewardId")).session(session);
    if (!reward) throw new HttpError(404, "Incentive reward not found", "INCENTIVE_REWARD_NOT_FOUND");
    if (reward.status === "PAID" || reward.allocatedPaise > 0 || reward.fundedPaise > 0) throw new HttpError(409, "Only unallocated, unpaid rewards can be adjusted; use a dispute for already-settled rewards", "INCENTIVE_REWARD_LOCKED");
    const nextAmount = reward.amountPaise + body.amountPaise;
    if (nextAmount <= 0) throw new HttpError(422, "Adjusted reward must remain positive", "INVALID_INCENTIVE_ADJUSTMENT");
    const [offer, cap] = await Promise.all([
      IncentiveOffer.findById(reward.offerId).session(session),
      IncentiveCaptainCap.findOne({ offerId: reward.offerId, captainId: reward.captainId }).session(session),
    ]);
    if (!offer || !cap) throw new HttpError(409, "Incentive offer/cap record is missing", "INCENTIVE_LEDGER_INCONSISTENT");
    if (body.amountPaise > 0) {
      if (offer.budgetAllocatedPaise + body.amountPaise > offer.totalBudgetPaise || cap.allocatedPaise + body.amountPaise > offer.maxRewardPerCaptainPaise) throw new HttpError(422, "Adjustment would exceed the offer budget or Captain reward cap", "INCENTIVE_LIMIT_EXCEEDED");
      const offerChanged = await IncentiveOffer.updateOne({
        _id: offer._id,
        budgetAllocatedPaise: { $lte: offer.totalBudgetPaise - body.amountPaise },
      }, { $inc: { budgetAllocatedPaise: body.amountPaise, budgetReservedPaise: body.amountPaise } }, { session });
      const capChanged = await IncentiveCaptainCap.updateOne({
        _id: cap._id,
        allocatedPaise: { $lte: offer.maxRewardPerCaptainPaise - body.amountPaise },
      }, { $inc: { allocatedPaise: body.amountPaise } }, { session });
      if (offerChanged.modifiedCount !== 1 || capChanged.modifiedCount !== 1) throw new HttpError(409, "Offer budget or Captain cap changed concurrently", "INCENTIVE_LIMIT_CONFLICT");
    } else {
      const offerChanged = await IncentiveOffer.updateOne({ _id: offer._id, budgetReservedPaise: { $gte: -body.amountPaise }, budgetAllocatedPaise: { $gte: -body.amountPaise } }, { $inc: { budgetAllocatedPaise: body.amountPaise, budgetReservedPaise: body.amountPaise } }, { session });
      const capChanged = await IncentiveCaptainCap.updateOne({ _id: cap._id, allocatedPaise: { $gte: -body.amountPaise } }, { $inc: { allocatedPaise: body.amountPaise } }, { session });
      if (offerChanged.modifiedCount !== 1 || capChanged.modifiedCount !== 1) throw new HttpError(409, "Adjustment exceeds remaining allocated budget or Captain cap", "INCENTIVE_LIMIT_CONFLICT");
    }
    const rewardChanged = await IncentiveReward.updateOne({ _id: reward._id, amountPaise: reward.amountPaise }, { $inc: { amountPaise: body.amountPaise } }, { session });
    if (rewardChanged.modifiedCount !== 1) throw new HttpError(409, "Reward changed during adjustment", "INCENTIVE_ADJUSTMENT_CONFLICT");
    const [adjustment] = await IncentiveAdjustment.create([{
      rewardId: reward._id, offerId: reward.offerId, restaurantId: reward.restaurantId, captainId: reward.captainId,
      amountPaise: body.amountPaise, reason: body.reason, idempotencyKey: body.idempotencyKey, createdBy: admin._id,
    }], { session });
    await IncentiveFinancialLedger.create([{
      operationKey: `incentive:adjustment:${body.idempotencyKey}`,
      entryType: "MANUAL_ADJUSTMENT", restaurantId: reward.restaurantId, outletId: reward.outletId,
      offerId: reward.offerId, rewardId: reward._id, captainId: reward.captainId,
      amountPaise: Math.abs(body.amountPaise), adjustmentSign: body.amountPaise > 0 ? "CREDIT" : "DEBIT",
      actorId: admin._id, actorRole: "ADMIN", note: body.reason,
    }], { session });
    return { adjustment, reused: false };
  });
  if (!result.reused) await audit(req, "ADMIN_INCENTIVE_REWARD_ADJUSTED", "IncentiveReward", routeParam(req, "rewardId"), { amountPaise: body.amountPaise, reason: body.reason, idempotencyKey: body.idempotencyKey });
  ok(res, result, result.reused ? 200 : 201);
}));

adminIncentiveRoutes.post("/admin/incentives/rewards/:rewardId/payouts", asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req);
  const body = z.object({ method: z.enum(["BANK_TRANSFER", "UPI", "CASH"]), reference: z.string().trim().min(4).max(120), idempotencyKey: z.string().trim().min(8).max(120), paidAt: z.string().datetime(), note: z.string().max(500).optional() }).strict().parse(req.body);
  const normalizedReference = body.reference.replace(/\s+/g, "").toUpperCase();
  const paidAt = new Date(body.paidAt);
  if (paidAt.getTime() > Date.now() + 24 * 60 * 60_000) throw new HttpError(400, "Payout date cannot be in the future", "INVALID_PAYOUT_DATE");
  const result = await inTransaction(async session => {
    const prior = await IncentivePayout.findOne({ idempotencyKey: body.idempotencyKey }).session(session);
    if (prior) {
      if (String(prior.rewardId) !== routeParam(req, "rewardId") || prior.normalizedReference !== normalizedReference || prior.method !== body.method) throw new HttpError(409, "Payout idempotency key is already bound to another payout", "INCENTIVE_PAYOUT_IDEMPOTENCY_CONFLICT");
      return { payout: prior, reused: true };
    }
    const reward = await IncentiveReward.findOne({ _id: routeParam(req, "rewardId"), status: "READY_FOR_CAPTAIN_PAYOUT", weeklyPayoutId: null }).session(session);
    if (!reward) throw new HttpError(409, "Reward is not ready for Captain payout", "INCENTIVE_NOT_READY_FOR_PAYOUT");
    if (await IncentiveDispute.exists({ rewardId: reward._id, activeKey: reward._id }).session(session)) throw new HttpError(409, "Reward is on an active investigation hold", "INCENTIVE_REWARD_DISPUTED");
    if (await WeeklyPayoutPayment.exists({ normalizedUtr: normalizedReference }).session(session)) throw new HttpError(409, "This UTR has already been recorded in a weekly payout", "DUPLICATE_PAYOUT_UTR");
    const [payout] = await IncentivePayout.create([{
      sourceType: "INCENTIVE_REWARD", rewardId: reward._id, rangeUnlockEarningId: null, captainId: reward.captainId, restaurantId: reward.restaurantId,
      amountPaise: reward.amountPaise, method: body.method, reference: body.reference,
      normalizedReference, idempotencyKey: body.idempotencyKey, recordedBy: admin._id,
      paidAt, note: body.note ?? "",
    }], { session });
    const changed = await IncentiveReward.updateOne({ _id: reward._id, status: "READY_FOR_CAPTAIN_PAYOUT" }, { $set: { status: "PAID", paidAt, payoutReference: body.reference, paidByAdminId: admin._id } }, { session });
    if (changed.modifiedCount !== 1) throw new HttpError(409, "Reward payout status changed concurrently", "INCENTIVE_PAYOUT_CONFLICT");
    const offerChanged = await IncentiveOffer.updateOne(
      { _id: reward.offerId, budgetReservedPaise: { $gte: reward.amountPaise } },
      { $inc: { budgetReservedPaise: -reward.amountPaise, budgetPaidPaise: reward.amountPaise } }, { session },
    );
    const capChanged = await IncentiveCaptainCap.updateOne(
      { offerId: reward.offerId, captainId: reward.captainId, allocatedPaise: { $gte: reward.amountPaise } },
      { $inc: { paidPaise: reward.amountPaise } }, { session },
    );
    if (offerChanged.modifiedCount !== 1 || capChanged.modifiedCount !== 1) throw new HttpError(409, "Funding ledger is inconsistent; payout was not recorded", "INCENTIVE_PAYOUT_LEDGER_CONFLICT");
    await IncentiveFinancialLedger.create([{
      operationKey: `incentive:payout:${body.idempotencyKey}`, entryType: "CAPTAIN_PAYOUT_CONFIRMED",
      restaurantId: reward.restaurantId, outletId: reward.outletId, offerId: reward.offerId, rewardId: reward._id,
      captainId: reward.captainId, amountPaise: reward.amountPaise, captainPayoutPaise: reward.amountPaise,
      actorId: admin._id, actorRole: "ADMIN", reference: body.reference, note: body.note ?? "Manually confirmed external payout.",
    }], { session });
    return { payout, reused: false };
  });
  if (!result.reused) await audit(req, "ADMIN_INCENTIVE_PAYOUT_RECORDED", "IncentiveReward", routeParam(req, "rewardId"), { reference: body.reference, method: body.method });
  ok(res, result, result.reused ? 200 : 201);
}));

/**
 * Record an externally completed Captain payout for a Range Unlock earning.
 * This reuses the same immutable IncentivePayout ledger and unique reference
 * controls as restaurant-funded incentive payouts. The Admin must first verify
 * the transfer in the bank/UPI channel and submit its real UTR/receipt reference;
 * this endpoint never initiates a transfer or fabricates confirmation.
 */
adminIncentiveRoutes.post("/admin/range-unlock/earnings/:earningId/payouts", asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req);
  const body = z.object({ method: z.enum(["BANK_TRANSFER", "UPI", "CASH"]), reference: z.string().trim().min(8).max(120), confirmationEvidenceReference: z.string().trim().min(4).max(240), idempotencyKey: z.string().trim().min(8).max(120), paidAt: z.string().datetime(), note: z.string().max(500).optional() }).strict().parse(req.body);
  const normalizedReference = body.reference.replace(/\s+/g, "").toUpperCase();
  if (["PAID", "DONE", "SUCCESS", "CONFIRMED"].includes(normalizedReference)) throw new HttpError(400, "Provide the actual bank UTR, UPI transaction reference or cash receipt reference", "PAYOUT_EVIDENCE_REQUIRED");
  const paidAt = new Date(body.paidAt);
  if (paidAt.getTime() > Date.now() + 24 * 60 * 60_000) throw new HttpError(400, "Payout date cannot be in the future", "INVALID_PAYOUT_DATE");
  const earningId = routeParam(req, "earningId");
  const result = await inTransaction(async (session) => {
    const priorByKey = await IncentivePayout.findOne({ idempotencyKey: body.idempotencyKey }).session(session);
    if (priorByKey) {
      if (priorByKey.sourceType !== "RANGE_UNLOCK_EARNING" || String(priorByKey.rangeUnlockEarningId) !== earningId || priorByKey.normalizedReference !== normalizedReference || priorByKey.method !== body.method) {
        throw new HttpError(409, "Payout idempotency key is already bound to another earning or payment", "RANGE_UNLOCK_PAYOUT_IDEMPOTENCY_CONFLICT");
      }
      return { payout: priorByKey, reused: true };
    }
    const earning = await RangeUnlockEarning.findById(earningId).session(session);
    if (!earning) throw new HttpError(404, "Range Unlock earning not found", "RANGE_UNLOCK_EARNING_NOT_FOUND");
    const existing = await IncentivePayout.findOne({ rangeUnlockEarningId: earning._id }).session(session);
    if (existing) throw new HttpError(409, "This Range Unlock earning already has a confirmed payout", "RANGE_UNLOCK_ALREADY_PAID");
    if (!Number.isSafeInteger(Number(earning.amountPaise)) || Number(earning.amountPaise) <= 0) throw new HttpError(409, "Range Unlock earning amount is invalid", "RANGE_UNLOCK_EARNING_INVALID");
    const [payout] = await IncentivePayout.create([{
      sourceType: "RANGE_UNLOCK_EARNING", rewardId: null, rangeUnlockEarningId: earning._id,
      captainId: earning.captainId, restaurantId: earning.restaurantId, outletId: earning.outletId,
      amountPaise: Number(earning.amountPaise), method: body.method, reference: body.reference,
      normalizedReference, confirmationEvidenceReference: body.confirmationEvidenceReference, idempotencyKey: body.idempotencyKey, recordedBy: admin._id,
      paidAt, note: body.note ?? "Externally completed Captain payout, verified before recording.",
    }], { session });
    return { payout, reused: false };
  });
  if (!result.payout) throw new HttpError(409, "Recorded payout is no longer available", "RANGE_UNLOCK_PAYOUT_NOT_FOUND");
  if (!result.reused) await audit(req, "ADMIN_RANGE_UNLOCK_PAYOUT_RECORDED", "RangeUnlockEarning", earningId, { payoutId: String(result.payout._id), amountPaise: result.payout.amountPaise, reference: body.reference, confirmationEvidenceReference: body.confirmationEvidenceReference, method: body.method });
  ok(res, result, result.reused ? 200 : 201);
}));

adminIncentiveRoutes.get("/admin/incentives/offer-versions/:offerId", asyncHandler(async (req, res) => {
  await requireAdmin(req);
  const offerId = routeParam(req, "offerId");
  if (!await IncentiveOffer.exists({ _id: offerId })) throw new HttpError(404, "Incentive offer not found", "INCENTIVE_NOT_FOUND");
  ok(res, await IncentiveOfferVersion.find({ offerId }).sort({ version: 1 }).lean());
}));
