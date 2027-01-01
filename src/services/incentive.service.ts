import mongoose from "mongoose";
import { buildSettlementReleasedLedgerEntry } from "../lib/incentiveLedgerPolicy.js";
import {
  Captain,
  FoodOrder,
  IncentiveCaptainCap,
  IncentiveDeliveryCredit,
  IncentiveDispute,
  IncentiveFinancialLedger,
  IncentiveOffer,
  IncentiveProgress,
  IncentiveReward,
  IncentiveSettlementAllocation,
  Refund,
  DeliveryJob,
} from "../models/index.js";
import { calculateIncentiveAward, deriveRewardStatusAfterDispute, getIncentivePeriod, shouldTrackIncentiveDelivery } from "../lib/incentivePolicy.js";

const ACTIVE_REFUND_STATES = ["REQUESTED", "UNDER_REVIEW", "APPROVED", "REFUND_PROCESSING"];

type CompletedDeliveryJob = {
  _id: mongoose.Types.ObjectId;
  foodOrderId: mongoose.Types.ObjectId;
  restaurantId: mongoose.Types.ObjectId;
  outletId: mongoose.Types.ObjectId;
  captainId: mongoose.Types.ObjectId | null;
  status: string;
  deliveredAt?: Date | null;
};
type CompletedFoodOrder = {
  _id: mongoose.Types.ObjectId;
  orderStatus: string;
  paymentStatus: string;
  pickupCodeVerifiedAt?: Date | null;
};

async function createOrReopenRefundDispute(
  reward: any,
  refundId: mongoose.Types.ObjectId,
  session: mongoose.ClientSession,
) {
  let dispute = await IncentiveDispute.findOne({ rewardId: reward._id, activeKey: reward._id }).session(session);
  if (dispute) {
    await IncentiveDispute.updateOne(
      { _id: dispute._id, activeKey: reward._id },
      { $addToSet: { refundHoldIds: refundId } },
      { session },
    );
    dispute = await IncentiveDispute.findById(dispute._id).session(session);
  } else {
    const [created] = await IncentiveDispute.create([{
      activeKey: reward._id,
      rewardId: reward._id,
      offerId: reward.offerId,
      restaurantId: reward.restaurantId,
      outletId: reward.outletId,
      captainId: reward.captainId,
      openedById: null,
      openedByRole: "SYSTEM",
      refundHoldIds: [refundId],
      reason: `A source food order linked to this reward has a refund request (${String(refundId)}).`,
      status: "OPEN",
    }], { session });
    if (!created) throw new Error("Incentive refund dispute could not be created");
    dispute = await IncentiveDispute.findById(created._id).session(session);
    if (!dispute) throw new Error("Created incentive refund dispute could not be reloaded");
  }
  if (dispute) {
    const ledgerKey = `incentive:refund-dispute:${String(refundId)}:${String(reward._id)}`;
    const alreadyLogged = await IncentiveFinancialLedger.exists({ operationKey: ledgerKey }).session(session);
    if (!alreadyLogged) {
      await IncentiveFinancialLedger.create([{
        operationKey: ledgerKey,
        entryType: "DISPUTE_OPENED",
        restaurantId: reward.restaurantId,
        outletId: reward.outletId,
        offerId: reward.offerId,
        rewardId: reward._id,
        captainId: reward.captainId,
        actorRole: "SYSTEM",
        note: `Refund request ${String(refundId)} placed the incentive reward on review hold.`,
      }], { session });
    }
  }
  if (!["PAID", "REVERSED", "UNDER_REVIEW"].includes(reward.status)) {
    await IncentiveReward.updateOne(
      { _id: reward._id, status: reward.status },
      { $set: { status: "UNDER_REVIEW", statusBeforeDispute: reward.status } },
      { session },
    );
  }
  return dispute;
}

async function allocateQualifiedProgress(
  offer: any,
  progress: any,
  job: any,
  order: any,
  session: mongoose.ClientSession,
) {
  if (!progress || progress.rewardId || progress.eligibleDeliveryCount < progress.deliveryTarget) return null;

  // A pending or completed refund for any delivery in this offer period pauses
  // qualification. The original delivery records remain available for audit.
  const contributingOrderIds = progress.foodOrderIds?.length ? progress.foodOrderIds : [order._id];
  const refundHold = await Refund.exists({ orderId: { $in: contributingOrderIds }, status: { $in: [...ACTIVE_REFUND_STATES, "REFUNDED"] } }).session(session);
  if (refundHold) {
    await IncentiveProgress.updateOne({ _id: progress._id, rewardId: null }, { $set: { status: "QUALIFIED" } }, { session });
    return null;
  }

  await IncentiveCaptainCap.findOneAndUpdate(
    { offerId: offer._id, captainId: progress.captainId },
    { $setOnInsert: { offerId: offer._id, captainId: progress.captainId, allocatedPaise: 0, paidPaise: 0 } },
    { upsert: true, new: true, session, setDefaultsOnInsert: true },
  );
  const cap = await IncentiveCaptainCap.findOne({ offerId: offer._id, captainId: progress.captainId }).session(session).lean();
  if (!cap) throw new Error("Captain incentive cap could not be loaded");
  const award = calculateIncentiveAward({
    configuredRewardPaise: progress.rewardPaise,
    maxRewardPerCaptainPaise: progress.maxRewardPerCaptainPaise,
    captainAllocatedPaise: cap.allocatedPaise,
    budgetAvailablePaise: Math.max(0, offer.totalBudgetPaise - offer.budgetAllocatedPaise),
  });
  if (!award.capSufficient) {
    await IncentiveProgress.updateOne({ _id: progress._id, rewardId: null }, { $set: { status: "CAP_REACHED" } }, { session });
    return null;
  }
  if (!award.budgetSufficient) {
    await IncentiveOffer.updateOne({
      _id: offer._id,
      version: offer.version,
      status: "ACTIVE",
      budgetAllocatedPaise: { $gt: offer.totalBudgetPaise - progress.rewardPaise },
    }, { $set: { status: "EXHAUSTED" } }, { session });
    await IncentiveProgress.updateOne({ _id: progress._id, rewardId: null }, { $set: { status: "BUDGET_EXHAUSTED" } }, { session });
    return null;
  }

  const allocatedOffer = await IncentiveOffer.findOneAndUpdate({
    _id: offer._id,
    status: { $in: ["ACTIVE", "EXPIRED"] },
    budgetAllocatedPaise: { $lte: offer.totalBudgetPaise - award.rewardPaise },
  }, { $inc: { budgetAllocatedPaise: award.rewardPaise, budgetReservedPaise: award.rewardPaise } }, { new: true, session });
  if (!allocatedOffer) {
    const freshOffer = await IncentiveOffer.findById(offer._id).session(session).lean();
    if (freshOffer && freshOffer.totalBudgetPaise - freshOffer.budgetAllocatedPaise < award.rewardPaise) {
      await IncentiveProgress.updateOne({ _id: progress._id, rewardId: null }, { $set: { status: "BUDGET_EXHAUSTED" } }, { session });
    }
    return null;
  }

  const updatedCap = await IncentiveCaptainCap.findOneAndUpdate({
    offerId: offer._id,
    captainId: progress.captainId,
    allocatedPaise: { $lte: progress.maxRewardPerCaptainPaise - award.rewardPaise },
  }, { $inc: { allocatedPaise: award.rewardPaise } }, { new: true, session });
  if (!updatedCap) throw new Error("Captain incentive cap changed during allocation; retry the delivery transaction");

  const [reward] = await IncentiveReward.create([{
    offerId: offer._id,
    offerVersion: progress.offerVersion,
    captainId: progress.captainId,
    restaurantId: job.restaurantId,
    outletId: job.outletId,
    deliveryJobId: job._id,
    foodOrderId: order._id,
    offerTitle: offer.title,
    frequency: offer.frequency,
    periodKey: progress.periodKey,
    periodStartsAt: progress.periodStartsAt,
    periodEndsAt: progress.periodEndsAt,
    deliveryTarget: progress.deliveryTarget,
    eligibleDeliveryCount: progress.eligibleDeliveryCount,
    amountPaise: award.rewardPaise,
    allocatedPaise: 0,
    fundedPaise: 0,
    status: "EARNED",
    earnedAt: job.deliveredAt,
  }], { session });
  if (!reward) throw new Error("Incentive reward could not be created");
  await IncentiveProgress.updateOne({ _id: progress._id, rewardId: null }, { $set: { rewardId: reward._id, status: "REWARDED" } }, { session });
  await IncentiveFinancialLedger.create([{
    operationKey: `incentive:earned:${String(offer._id)}:${String(progress.captainId)}:${progress.periodKey}`,
    entryType: "REWARD_EARNED",
    restaurantId: job.restaurantId,
    outletId: job.outletId,
    offerId: offer._id,
    rewardId: reward._id,
    captainId: progress.captainId,
    deliveryJobId: job._id,
    foodOrderId: order._id,
    amountPaise: award.rewardPaise,
    restaurantDebitPaise: award.rewardPaise,
    captainCreditPaise: award.rewardPaise,
    note: `Captain earned ${offer.frequency.toLowerCase()} incentive after ${progress.eligibleDeliveryCount} eligible deliveries.`,
  }], { session });
  return reward;
}


async function allocateFromLatestEligibleDelivery(progress: any, session: mongoose.ClientSession) {
  const credit = await IncentiveDeliveryCredit.findOne({
    offerId: progress.offerId,
    captainId: progress.captainId,
    periodKey: progress.periodKey,
    status: "ELIGIBLE",
  }).sort({ deliveredAt: -1, _id: -1 }).session(session).lean();
  if (!credit) return null;
  const [offer, job, order] = await Promise.all([
    IncentiveOffer.findById(progress.offerId).session(session).lean(),
    DeliveryJob.findById(credit.deliveryJobId).session(session).lean(),
    FoodOrder.findById(credit.foodOrderId).session(session).lean(),
  ]);
  if (!offer || !job || !order || job.status !== "DELIVERED" || order.orderStatus !== "DELIVERED" || order.paymentStatus !== "PAID" || !order.pickupCodeVerifiedAt) return null;
  return allocateQualifiedProgress(offer, progress, job, order, session);
}

/**
 * Called inside the same MongoDB transaction that marks the DeliveryJob and
 * FoodOrder as delivered. The server-owned job assignment is the only captain
 * attribution source; no captain ID is accepted from the customer/client body.
 */
export async function creditDeliveredFoodOrderIncentives(
  job: CompletedDeliveryJob,
  order: CompletedFoodOrder,
  session: mongoose.ClientSession,
) {
  if (job.status !== "DELIVERED" || order.orderStatus !== "DELIVERED" || order.paymentStatus !== "PAID" || !order.pickupCodeVerifiedAt || !job.captainId || !job.deliveredAt) {
    return { credited: false, reason: "DELIVERY_NOT_ELIGIBLE" as const, rewardsCreated: 0 };
  }
  const captain = await Captain.findOne({ _id: job.captainId, status: "ACTIVE" }).session(session).select("_id").lean();
  if (!captain) return { credited: false, reason: "CAPTAIN_NOT_ACTIVE" as const, rewardsCreated: 0 };

  const offers = await IncentiveOffer.find({
    restaurantId: job.restaurantId,
    status: { $in: ["ACTIVE", "EXPIRED"] },
    startsAt: { $lte: job.deliveredAt },
    endsAt: { $gte: job.deliveredAt },
    $or: [{ outletId: null }, { outletId: job.outletId }],
  }).session(session).lean();

  let rewardsCreated = 0;
  for (const offer of offers) {
    const period = getIncentivePeriod(job.deliveredAt, offer.frequency, offer.timeZone || "Asia/Kolkata", offer.startsAt, offer.endsAt);
    // Once a Captain has earned this offer-period reward, later deliveries in
    // that period do not form part of the qualifying set. In particular, a
    // refund for a later, non-qualifying delivery must not put an already
    // earned reward on hold.
    const existingProgress = await IncentiveProgress.findOne({
      offerId: offer._id, captainId: job.captainId, periodKey: period.periodKey,
    }).session(session).lean();
    if (!shouldTrackIncentiveDelivery(existingProgress)) continue;
    const priorCredit = await IncentiveDeliveryCredit.findOne({ deliveryJobId: job._id, offerId: offer._id }).session(session).lean();
    if (priorCredit) continue;
    await IncentiveDeliveryCredit.create([{
      deliveryJobId: job._id,
      foodOrderId: order._id,
      offerId: offer._id,
      periodKey: period.periodKey,
      restaurantId: job.restaurantId,
      outletId: job.outletId,
      captainId: job.captainId,
      deliveredAt: job.deliveredAt,
      status: "ELIGIBLE",
    }], { session });

    const progress = await IncentiveProgress.findOneAndUpdate(
      { offerId: offer._id, captainId: job.captainId, periodKey: period.periodKey },
      { $setOnInsert: {
        offerId: offer._id,
        captainId: job.captainId,
        periodKey: period.periodKey,
        periodStartsAt: period.startsAt,
        periodEndsAt: period.endsAt,
        offerVersion: offer.version,
        deliveryTarget: offer.deliveryTarget,
        rewardPaise: offer.rewardPaise,
        maxRewardPerCaptainPaise: offer.maxRewardPerCaptainPaise,
        // $inc initializes the missing count to 1 and $addToSet initializes
        // the array; do not also set these paths in $setOnInsert.
        status: "TRACKING",
      }, $inc: { eligibleDeliveryCount: 1 }, $addToSet: { foodOrderIds: order._id }, $set: { lastDeliveryJobId: job._id } },
      { new: true, upsert: true, session, setDefaultsOnInsert: true },
    );
    if (!progress || progress.rewardId || ["BUDGET_EXHAUSTED", "CAP_REACHED"].includes(progress.status)) continue;
    if (progress.eligibleDeliveryCount < progress.deliveryTarget) continue;
    await IncentiveProgress.updateOne({ _id: progress._id, rewardId: null }, { $set: { status: "QUALIFIED" } }, { session });
    const reward = await allocateQualifiedProgress(offer, progress, job, order, session);
    if (reward) rewardsCreated += 1;
  }
  return { credited: true, reason: "DELIVERY_CREDITED" as const, rewardsCreated };
}

/**
 * A newly requested refund pauses any reward whose qualifying delivery set
 * includes that order. It does not automatically reverse money or initiate a
 * gateway refund; it opens an audited review hold only.
 */
export async function holdIncentivesForRefund(
  orderId: mongoose.Types.ObjectId,
  refundId: mongoose.Types.ObjectId,
  session: mongoose.ClientSession,
) {
  const credits = await IncentiveDeliveryCredit.find({
    foodOrderId: orderId,
    status: { $in: ["ELIGIBLE", "REFUND_PENDING"] },
  }).session(session).lean();
  let heldRewards = 0;
  let changedDeliveries = 0;
  for (const credit of credits) {
    const changed = await IncentiveDeliveryCredit.updateOne(
      { _id: credit._id, status: { $in: ["ELIGIBLE", "REFUND_PENDING"] } },
      { $set: { status: "REFUND_PENDING", refundId }, $addToSet: { refundIds: refundId } },
      { session },
    );
    if (changed.modifiedCount !== 1) continue;
    changedDeliveries += 1;
    const progress = await IncentiveProgress.findOne({ offerId: credit.offerId, captainId: credit.captainId, periodKey: credit.periodKey }).session(session).lean();
    if (!progress?.rewardId) continue;
    const reward = await IncentiveReward.findById(progress.rewardId).session(session).lean();
    if (!reward) continue;
    await createOrReopenRefundDispute(reward, refundId, session);
    heldRewards += 1;
  }
  return { heldRewards, affectedDeliveries: changedDeliveries };
}

/**
 * Called after a refund is rejected/failed or independently verified as
 * processed. Failed/rejected refunds restore progress; completed refunds
 * permanently remove that delivery from progress and keep any earned reward
 * on an Admin review hold. Already-paid rewards are never silently clawed back.
 */
export async function resolveIncentivesForRefund(
  orderId: mongoose.Types.ObjectId,
  refundId: mongoose.Types.ObjectId,
  outcome: "REFUNDED" | "REJECTED_OR_FAILED",
  session: mongoose.ClientSession,
) {
  const credits = await IncentiveDeliveryCredit.find({ foodOrderId: orderId }).session(session).lean();
  let affectedDeliveries = 0;
  const otherPending = outcome === "REJECTED_OR_FAILED"
    ? await Refund.exists({ orderId, _id: { $ne: refundId }, status: { $in: ACTIVE_REFUND_STATES } }).session(session)
    : null;

  for (const credit of credits) {
    const progress = await IncentiveProgress.findOne({ offerId: credit.offerId, captainId: credit.captainId, periodKey: credit.periodKey }).session(session);
    if (!progress) continue;

    if (outcome === "REFUNDED") {
      if (credit.status !== "REFUNDED") {
        const changed = await IncentiveDeliveryCredit.updateOne(
          { _id: credit._id, status: { $ne: "REFUNDED" } },
          { $set: { status: "REFUNDED", refundId }, $unset: { refundIds: "" } },
          { session },
        );
        if (changed.modifiedCount === 1) {
          progress.eligibleDeliveryCount = Math.max(0, Number(progress.eligibleDeliveryCount || 0) - 1);
          progress.foodOrderIds = (progress.foodOrderIds ?? []).filter((id: any) => String(id) !== String(orderId));
          if (!progress.rewardId && progress.status === "QUALIFIED" && progress.eligibleDeliveryCount < progress.deliveryTarget) progress.status = "TRACKING";
          await progress.save({ session });
          affectedDeliveries += 1;
        }
      }
      // Keep the refund hold on any earned reward until an Admin investigation
      // explicitly closes it. A previously paid amount is never clawed back.
      if (progress.rewardId) {
        const reward = await IncentiveReward.findById(progress.rewardId).session(session).lean();
        if (reward) await createOrReopenRefundDispute(reward, refundId, session);
      }
      if (!progress.rewardId && progress.eligibleDeliveryCount >= progress.deliveryTarget) {
        await allocateFromLatestEligibleDelivery(progress, session);
      }
      continue;
    }

    // A failed/rejected refund removes only its own hold. Other outstanding
    // partial-refund requests keep the delivery and any earned reward on hold.
    await IncentiveDeliveryCredit.updateOne(
      { _id: credit._id, refundIds: refundId, status: "REFUND_PENDING" },
      { $pull: { refundIds: refundId } },
      { session },
    );
    const stillPending = Boolean(otherPending) || await Refund.exists({ orderId, status: { $in: ACTIVE_REFUND_STATES } }).session(session);
    if (credit.status === "REFUND_PENDING" && !stillPending) {
      const restored = await IncentiveDeliveryCredit.updateOne(
        { _id: credit._id, status: "REFUND_PENDING" },
        { $set: { status: "ELIGIBLE", refundId: null }, $unset: { refundIds: "" } },
        { session },
      );
      if (restored.modifiedCount === 1) affectedDeliveries += 1;
    }

    if (progress.rewardId) {
      const reward = await IncentiveReward.findById(progress.rewardId).session(session);
      const dispute = await IncentiveDispute.findOne({ rewardId: progress.rewardId, activeKey: progress.rewardId }).session(session);
      if (dispute) {
        await IncentiveDispute.updateOne(
          { _id: dispute._id, activeKey: progress.rewardId },
          { $pull: { refundHoldIds: refundId } },
          { session },
        );
        const refreshedDispute = await IncentiveDispute.findById(dispute._id).session(session);
        if (refreshedDispute?.openedByRole === "SYSTEM" && !(refreshedDispute.refundHoldIds ?? []).length) {
          await IncentiveDispute.updateOne(
            { _id: refreshedDispute._id, activeKey: progress.rewardId },
            { $set: { status: "REJECTED", resolutionNote: "All linked refund requests were rejected or failed; no refund adjustment was applied.", reviewedAt: new Date() }, $unset: { activeKey: 1 } },
            { session },
          );
          await IncentiveFinancialLedger.create([{
            operationKey: `incentive:refund-dispute-closed:${String(refundId)}:${String(progress.rewardId)}`,
            entryType: "DISPUTE_RESOLVED", restaurantId: reward?.restaurantId ?? credit.restaurantId,
            outletId: credit.outletId, offerId: credit.offerId, rewardId: progress.rewardId,
            captainId: credit.captainId, note: "All linked refund requests failed or were rejected; refund-only hold released.",
          }], { session });
        }
      }
      if (reward && reward.status !== "PAID" && reward.status !== "REVERSED") {
        const activeDispute = await IncentiveDispute.exists({ rewardId: reward._id, activeKey: reward._id }).session(session);
        if (!activeDispute && ["UNDER_REVIEW", "RESTAURANT_SETTLEMENT_COMPLETED"].includes(reward.status)) {
          const nextStatus = deriveRewardStatusAfterDispute({ amountPaise: reward.amountPaise, allocatedPaise: reward.allocatedPaise, fundedPaise: reward.fundedPaise });
          await IncentiveReward.updateOne({ _id: reward._id, status: reward.status }, { $set: { status: nextStatus }, $unset: { statusBeforeDispute: 1 } }, { session });
        }
      }
    } else if (progress.eligibleDeliveryCount >= progress.deliveryTarget && !stillPending) {
      await allocateFromLatestEligibleDelivery(progress, session);
    }
  }
  return { resolved: true, affectedDeliveries, waitingOnOtherRefund: Boolean(otherPending) };
}

/**
 * Moves budget allocations to funded Captain rewards only after the existing
 * restaurant settlement has reached PAID. A disputed reward remains funded
 * but does not become payout-ready until an Admin closes the dispute.
 */
export async function releaseIncentiveSettlementAllocations(settlementId: string, session: mongoose.ClientSession, settledAt = new Date()) {
  const allocations = await IncentiveSettlementAllocation.find({ settlementId, status: "ALLOCATED" }).session(session);
  let releasedPaise = 0;
  let rewardsMadeReady = 0;
  for (const allocation of allocations) {
    const claimed = await IncentiveSettlementAllocation.findOneAndUpdate(
      { _id: allocation._id, status: "ALLOCATED" },
      { $set: { status: "SETTLED", settledAt } },
      { new: true, session },
    );
    if (!claimed) continue;
    const reward = await IncentiveReward.findByIdAndUpdate(
      allocation.rewardId,
      { $inc: { fundedPaise: allocation.amountPaise }, $set: { restaurantSettlementCompletedAt: settledAt } },
      { new: true, session },
    );
    if (!reward) throw new Error(`Incentive reward ${String(allocation.rewardId)} is missing for a settlement allocation`);
    const fullyFunded = reward.fundedPaise >= reward.amountPaise;
    const activeDispute = await IncentiveDispute.exists({ rewardId: reward._id, activeKey: reward._id }).session(session);
    if (activeDispute) {
      // Settlement funding is recorded, but an active review/dispute hold must
      // remain the visible reward status until an authorized reviewer closes it.
      await IncentiveReward.updateOne({ _id: reward._id, status: { $ne: "PAID" } }, {
        $set: { status: "UNDER_REVIEW" },
      }, { session });
    } else if (fullyFunded) {
      await IncentiveReward.updateOne({ _id: reward._id }, { $set: { status: "READY_FOR_CAPTAIN_PAYOUT", readyAt: settledAt }, $unset: { statusBeforeDispute: 1 } }, { session });
      rewardsMadeReady += 1;
    } else {
      await IncentiveReward.updateOne({ _id: reward._id }, { $set: { status: "PENDING_RESTAURANT_SETTLEMENT" }, $unset: { statusBeforeDispute: 1 } }, { session });
    }
    await IncentiveFinancialLedger.create([buildSettlementReleasedLedgerEntry({
      _id: claimed._id,
      restaurantId: allocation.restaurantId,
      outletId: allocation.outletId,
      offerId: allocation.offerId,
      rewardId: allocation.rewardId,
      captainId: allocation.captainId,
      settlementId: allocation.settlementId,
      amountPaise: allocation.amountPaise,
    })], { session });
    releasedPaise += allocation.amountPaise;
  }
  return { releasedPaise, rewardsMadeReady };
}
