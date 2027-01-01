import { inTransaction } from "../lib/transaction.js";
import { syncCaptainGeoMembership } from "./captain-geo-membership.service.js";
import { recordCaptainDispatchCancellation } from "./captain-dispatch-v2.service.js";
import { HttpError } from "../lib/errors.js";
import { RangeUnlockConfiguration, RangeUnlockEarning, RangeUnlockFeeCollection } from "../models/index.js";
import { isRangeUnlockEarningEligible } from "../lib/rangeUnlockPolicy.js";

export async function getEffectiveRangeUnlockConfiguration(now = new Date(), session?: any) {
  let query = RangeUnlockConfiguration.findOne({ active: true, effectiveFrom: { $lte: now }, $or: [{ effectiveTo: null }, { effectiveTo: { $gt: now } }] }).sort({ effectiveFrom: -1, version: -1 });
  if (session) query = query.session(session);
  const config = await query.lean();
  return config ?? { _id: null, version: 0, enabled: false, feePaise: 1000, extendedMaxRadiusKm: null, active: false };
}

export function sanitizeRangeUnlockConfig(config: any) {
  return { id: config?._id ? String(config._id) : null, version: Number(config?.version ?? 0), enabled: Boolean(config?.enabled), feePaise: Number(config?.feePaise ?? 1000), extendedMaxRadiusKm: config?.extendedMaxRadiusKm == null ? null : Number(config.extendedMaxRadiusKm) };
}

export async function recordRangeUnlockFeeCollection(order: any, payment: any, session: any) {
  const amountPaise = Number(order.rangeUnlockFeePaise ?? 0);
  if (amountPaise <= 0) return null;
  const existing = await RangeUnlockFeeCollection.findOne({ foodOrderId: order._id }).session(session);
  if (existing) {
    if (Number(existing.amountPaise) !== amountPaise || String(existing.restaurantId) !== String(order.restaurantId) || String(existing.outletId) !== String(order.outletId)) {
      throw new HttpError(409, "Range unlock fee collection conflicts with the immutable order snapshot", "RANGE_UNLOCK_COLLECTION_MISMATCH");
    }
    return existing;
  }
  const [created] = await RangeUnlockFeeCollection.create([{
    operationKey: `range-unlock-fee:${String(order._id)}`, foodOrderId: order._id, paymentId: payment?._id ?? null,
    customerId: order.customerId, restaurantId: order.restaurantId, outletId: order.outletId, amountPaise,
    configId: order.rangeUnlockConfigurationId ?? null, configVersion: Number(order.rangeUnlockConfigurationVersion ?? 0),
    collectionMethod: String(order.paymentMethod ?? "RAZORPAY"), capturedAt: payment?.capturedAt ?? new Date(),
  }], { session });
  return created;
}

export async function creditRangeUnlockEarning(input: {
  order: any; job: any; session: any; outcome: "DELIVERED" | "CANCELLED";
  verifiedOutForDelivery: boolean; captainHadCustodyAtDeparture: boolean; earnedAt?: Date;
}) {
  const { order, job, session } = input;
  const amountPaise = Number(order.rangeUnlockFeePaise ?? job.rangeUnlockFeePaise ?? 0);
  if (!Number.isSafeInteger(amountPaise) || amountPaise < 0) throw new HttpError(409, "Invalid range unlock fee snapshot", "RANGE_UNLOCK_SNAPSHOT_INVALID");
  if (!amountPaise) return null;
  if (String(order.paymentMethod ?? "RAZORPAY") !== "RAZORPAY") throw new HttpError(409, "Food delivery Range Unlock earnings require the prepaid payment method", "RANGE_UNLOCK_PAYMENT_METHOD_INVALID");
  if (!isRangeUnlockEarningEligible({ outcome: input.outcome, verifiedOutForDelivery: input.verifiedOutForDelivery, captainHadCustodyAtDeparture: input.captainHadCustodyAtDeparture })) return null;
  if (order.paymentStatus !== "PAID") throw new HttpError(409, "Range unlock fee must be paid before an earning can be created", "RANGE_UNLOCK_FEE_NOT_PAID");
  const captainId = job.captainId;
  if (!captainId || !job._id || String(job.foodOrderId) !== String(order._id)) throw new HttpError(409, "The final delivery Captain could not be verified", "RANGE_UNLOCK_CAPTAIN_NOT_VERIFIED");
  const collection = await RangeUnlockFeeCollection.findOne({ foodOrderId: order._id }).session(session);
  if (!collection || Number(collection.amountPaise) !== amountPaise) throw new HttpError(409, "The captured unlock fee is missing or does not match the order snapshot", "RANGE_UNLOCK_COLLECTION_NOT_FOUND");
  const operationKey = `range-unlock-earning:${String(order._id)}`;
  const existing = await RangeUnlockEarning.findOne({ operationKey }).session(session);
  if (existing) {
    if (String(existing.captainId) !== String(captainId) || Number(existing.amountPaise) !== amountPaise) throw new HttpError(409, "An existing unlock earning is linked to a different Captain or amount", "RANGE_UNLOCK_EARNING_CONFLICT");
    return existing;
  }
  const eventType = input.outcome === "DELIVERED" ? "DELIVERED" : "PREPAID_CANCELLED_AFTER_DEPARTURE";
  const [earning] = await RangeUnlockEarning.create([{
    operationKey, foodOrderId: order._id, deliveryJobId: job._id, feeCollectionId: collection._id,
    restaurantId: order.restaurantId, outletId: order.outletId, captainId, amountPaise, paymentMethod: "RAZORPAY", eventType,
    earnedAt: input.earnedAt ?? new Date(),
  }], { session });
  if (!earning) throw new HttpError(500, "Range unlock earning could not be recorded", "RANGE_UNLOCK_EARNING_FAILED");
  job.rangeUnlockEarningPaise = amountPaise;
  job.totalCaptainEarningPaise = Number(job.baseCaptainEarningPaise ?? job.totalCollectionPaise ?? 0) + amountPaise + Number(job.waitingChargePaise ?? 0);
  await job.save({ session });
  return earning;
}

export async function cancelFoodDeliveryAfterDeparture(input: { deliveryJobId: string; captainId: string; reason: string }) {
  const result = await inTransaction(async (session) => {
    const job = await (await import("../models/index.js")).DeliveryJob.findOne({ _id: input.deliveryJobId, captainId: input.captainId, status: "OUT_FOR_DELIVERY" }).session(session);
    if (!job) throw new HttpError(409, "Only the assigned Captain can cancel a delivery after verified departure", "INVALID_DELIVERY_CANCELLATION");
    const order = await (await import("../models/index.js")).FoodOrder.findOne({ _id: job.foodOrderId, orderStatus: "OUT_FOR_DELIVERY" }).session(session);
    if (!order || !job.pickedUpAt || order.paymentStatus !== "PAID") throw new HttpError(409, "The order has no verified paid out-for-delivery state", "INVALID_DELIVERY_CANCELLATION");
    const cancelledAt = new Date();
    order.orderStatus = "CANCELLED";
    order.cancellation = { reason: input.reason, cancelledBy: job.captainId, cancelledAt, deliveryStageAtCancellation: "OUT_FOR_DELIVERY", captainHadCustody: true } as any;
    order.settlementResolutionStatus = "ON_HOLD";
    order.settlementResolutionNote = "Post-departure cancellation requires direct Restaurant-Customer resolution; no automatic refund was initiated.";
    job.status = "CANCELLED"; job.cancelledAt = cancelledAt; job.cancellationReason = input.reason;
    await order.save({ session }); await job.save({ session });
    const earning = await creditRangeUnlockEarning({ order, job, session, outcome: "CANCELLED", verifiedOutForDelivery: true, captainHadCustodyAtDeparture: true, earnedAt: cancelledAt });
    const { Captain } = await import("../models/index.js");
    await Captain.updateOne({ _id: input.captainId, activeJobId: job._id }, { $set: { activeJobId: null, isAvailable: true, lastIdleStartedAt: cancelledAt } }, { session });
    await recordCaptainDispatchCancellation({ jobId: String(job._id), jobType: "FOOD_DELIVERY", captainId: input.captainId, actor: "CAPTAIN", reasonCategory: "UNKNOWN" }, session);
    return { order, job, rangeUnlockEarning: earning, refund: null, manualRestaurantCustomerResolution: true };
  });
  await syncCaptainGeoMembership(input.captainId).catch(() => undefined);
  return result;
}
