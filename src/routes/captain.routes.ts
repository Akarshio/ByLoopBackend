import { Router } from "express";
import { z } from "zod";
import { authenticate, authorize } from "../middleware/auth.js";
import { requireCaptain } from "../middleware/principal.js";
import { asyncHandler, ok, routeParam } from "../lib/http.js";
import { HttpError } from "../lib/errors.js";
import { Captain, DeliveryJob, RideBooking, CaptainCollection, CaptainRideEarning, CaptainRideEarningAdjustment, RidePayment, RangeUnlockEarning, IncentivePayout, CaptainFoodDeliveryEarning } from "../models/index.js";
import { updateCaptainAvailability, updateCaptainLocation, recordRideGpsSample, transitionRide, completeRide, confirmRidePayment, startRideWithPickupCode, verifyRidePickupArrivalPin, getRidePickupWaitingSnapshot } from "../services/ride.service.js";
import { acceptCaptainJob, listNearbyCaptainJobs, submitCaptainCollection, markDeliveryPickedUp, completeFoodDelivery, verifyRestaurantArrivalPin, verifyCustomerArrivalPin, getDeliveryWaitingSnapshot } from "../services/delivery.service.js";
import { cancelFoodDeliveryAfterDeparture } from "../services/rangeUnlock.service.js";
import { declineCaptainJob } from "../services/dispatch.service.js";
import { isValidCaptainUpiId } from "../lib/ridePolicy.js";
import { IncentiveDispute, IncentiveReward } from "../models/index.js";
import { buildIncentiveRewardSummaryPipeline, formatIncentiveRewardSummary } from "../lib/incentiveSummary.js";
import { deriveRangeUnlockPayoutState } from "../lib/rangeUnlockPayoutPolicy.js";
import { updateCaptainVehicleType } from "../services/captain-vehicle.service.js";
import { getCaptainDispatchOffer, reconcileCaptainDispatchOffer, declineCaptainDispatchOffer, registerCaptainDispatchDevice, unregisterCaptainDispatchDevice } from "../services/captain-dispatch-v2.service.js";
import { recordCaptainLocationAuthSnapshotRead } from "../services/captain-location-checkpoint-policy.js";

const router = Router();
router.use(authenticate, authorize("CAPTAIN"));

router.get("/captain/me", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  const reservation = (captain as any).dispatchReservation;
  const reservationActive = Boolean(reservation?.offerId && reservation?.expiresAt && new Date(reservation.expiresAt).getTime() > Date.now());
  const value = typeof (captain as any).toObject === "function" ? (captain as any).toObject() : captain;
  ok(res, { ...value, vehicleProfileEditable: !captain.isAvailable && !captain.activeJobId && !reservationActive });
}));
router.patch("/captain/location", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  recordCaptainLocationAuthSnapshotRead();
  const body = z.object({ latitude: z.number(), longitude: z.number(), headingDegrees: z.unknown().optional(), speedMps: z.unknown().optional(), accuracyM: z.unknown().optional(), fixTimestampMs: z.number().int().positive().optional(), dispatchEligibilityVersion: z.number().int().nonnegative().optional() }).parse(req.body);
  ok(res, await updateCaptainLocation(
    String(captain._id), body.latitude, body.longitude,
    { headingDegrees: body.headingDegrees, speedMps: body.speedMps, accuracyM: body.accuracyM },
    captain,
    body.fixTimestampMs,
    body.dispatchEligibilityVersion,
  ));
}));
router.patch("/captain/vehicle", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  const body = z.object({ vehicleType: z.enum(["BIKE", "SCOOTY"]) }).strict().parse(req.body);
  ok(res, await updateCaptainVehicleType(String(captain._id), body.vehicleType));
}));
router.patch("/captain/availability", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  const body = z.object({ available: z.boolean() }).parse(req.body);
  ok(res, await updateCaptainAvailability(String(captain._id), body.available));
}));
router.patch("/captain/upi", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  const body = z.object({ upiId: z.string().trim().min(3).max(100), upiQrUrl: z.string().url().optional() }).strict().parse(req.body);
  const upiId = body.upiId.trim();
  // Accept normal UPI handles without binding to a single bank/provider suffix.
  if (!isValidCaptainUpiId(upiId)) {
    throw new HttpError(400, "Enter a valid UPI ID, for example name@bank", "INVALID_UPI_ID");
  }
  const upiChanged = String(captain.upiId ?? "") !== upiId;
  captain.upiId = upiId;
  // A QR image for the previous VPA must never be shown beside a new VPA.
  captain.upiQrUrl = body.upiQrUrl ?? (upiChanged ? null : captain.upiQrUrl);
  await captain.save();
  ok(res, { upiId: captain.upiId, upiQrUrl: captain.upiQrUrl, updatedAt: captain.updatedAt });
}));
router.post("/captain/rides/:rideId/route-samples", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  const body = z.object({
    clientSampleId: z.string().min(8).max(128),
    clientTimestamp: z.string().datetime(),
    latitude: z.number(), longitude: z.number(), accuracyM: z.number().min(0).max(1000), isFinalSample: z.boolean().optional(),
  }).strict().parse(req.body);
  ok(res, await recordRideGpsSample({ rideId: routeParam(req, "rideId"), captainId: String(captain._id), ...body }));
}));

router.get("/captain/history", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  const [rides, qualifyingCancelledJobIds, deliveredJobs] = await Promise.all([
    RideBooking.find({ captainId: captain._id, status: "RIDE_COMPLETED", paymentStatus: "PAID" }).select("-pickupCodeHash -pickupCodeEncrypted -pickupCodeAttempts -pickupArrivalPinHash -pickupArrivalPinEncrypted -pickupArrivalPinAttempts -activeCustomerKey -gpsDistanceMeters -gpsSampleCount -gpsLastSampleAt -gpsLastServerReceivedAt -gpsLastLatitude -gpsLastLongitude -gpsLastAccuracyM -gpsHasGap -fareSnapshot").populate("customerId", "name").sort({ completedAt: -1 }).limit(100).lean(),
    RangeUnlockEarning.find({ captainId: captain._id, eventType: "PREPAID_CANCELLED_AFTER_DEPARTURE" }).select("deliveryJobId").sort({ earnedAt: -1 }).limit(100).lean(),
    DeliveryJob.find({ captainId: captain._id, status: "DELIVERED" }).populate("customerId", "name").populate("restaurantId", "name").populate("outletId", "name").sort({ deliveredAt: -1 }).limit(100).lean(),
  ]);
  const cancelledJobIds = qualifyingCancelledJobIds.map((row: any) => row.deliveryJobId);
  const cancelledJobs = cancelledJobIds.length ? await DeliveryJob.find({ _id: { $in: cancelledJobIds }, captainId: captain._id, status: "CANCELLED" }).populate("customerId", "name").populate("restaurantId", "name").populate("outletId", "name").sort({ cancelledAt: -1 }).limit(100).lean() : [];
  const deliveries = [...deliveredJobs, ...cancelledJobs];
  const [collectionRows, unlockRows, waitingRows] = await Promise.all([
    CaptainCollection.find({ captainId: captain._id, deliveryJobId: { $in: deliveries.map((x: any) => x._id) } }).lean(),
    RangeUnlockEarning.find({ captainId: captain._id, deliveryJobId: { $in: deliveries.map((x: any) => x._id) } }).lean(),
    CaptainFoodDeliveryEarning.find({ captainId: captain._id, deliveryJobId: { $in: deliveries.map((x: any) => x._id) } }).lean(),
  ]);
  const payoutRows = unlockRows.length ? await IncentivePayout.find({ sourceType: "RANGE_UNLOCK_EARNING", rangeUnlockEarningId: { $in: unlockRows.map((row: any) => row._id) } }).sort({ paidAt: -1 }).lean() : [];
  const payoutByEarning = new Map(payoutRows.map((row: any) => [String(row.rangeUnlockEarningId), row]));
  const collectionByJob = new Map(collectionRows.map((row: any) => [String(row.deliveryJobId), row]));
  const unlockByJob = new Map(unlockRows.map((row: any) => [String(row.deliveryJobId), row]));
  const waitingByJob = new Map(waitingRows.map((row: any) => [String(row.deliveryJobId), row]));
  ok(res, [
    ...rides.map((ride: any) => ({ ...ride, jobType: "BIKE_RIDE", earnedPaise: Number(ride.finalFarePaise ?? ride.estimatedFarePaise), completedOn: ride.completedAt })),
    ...deliveries.map((delivery: any) => { const unlock = unlockByJob.get(String(delivery._id)); const waiting: any = waitingByJob.get(String(delivery._id)); const payout: any = unlock ? payoutByEarning.get(String(unlock._id)) : null; const unlockPaise = Number(unlock?.amountPaise ?? 0); const waitingChargePaise = Number(waiting?.amountPaise ?? delivery.waitingChargePaise ?? 0); const earnedPaise = Number(delivery.totalCollectionPaise ?? delivery.baseCaptainEarningPaise ?? 0) + unlockPaise + waitingChargePaise; const payoutState = unlock ? deriveRangeUnlockPayoutState(unlockPaise, payout ? [payout] : []) : null; return { ...delivery, jobType: "FOOD_DELIVERY", waitingChargePaise, waitingCharge: waiting ? { amountPaise: waitingChargePaise, waitingStartedAt: waiting.waitingStartedAt, waitingStoppedAt: waiting.waitingStoppedAt, elapsedSeconds: waiting.elapsedSeconds, chargeableMinutes: waiting.chargeableMinutes } : null, rangeUnlockEarningPaise: unlockPaise, totalCaptainEarningPaise: earnedPaise, earnedPaise, completedOn: delivery.deliveredAt ?? delivery.cancelledAt, rangeUnlockEarningStatus: payoutState?.status ?? null, rangeUnlockPayout: payout ? { amountPaise: Number(payout.amountPaise), method: payout.method, reference: payout.reference, paidAt: payout.paidAt } : null, collection: collectionByJob.get(String(delivery._id)) ?? null }; }),
  ].sort((a: any, b: any) => new Date(b.completedOn ?? 0).getTime() - new Date(a.completedOn ?? 0).getTime()));
}));

router.get("/captain/earnings", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  const period = String(req.query.period ?? "WEEK").toUpperCase();
  const now = new Date(); const from = new Date(now);
  if (period === "TODAY") from.setHours(0, 0, 0, 0);
  else if (period === "WEEK") { from.setDate(from.getDate() - ((from.getDay() + 6) % 7)); from.setHours(0, 0, 0, 0); }
  else if (period === "MONTH") { from.setDate(1); from.setHours(0, 0, 0, 0); }
  else throw new HttpError(400, "Period must be TODAY, WEEK or MONTH", "INVALID_PERIOD");
  const [rides, collections, adjustments, incentiveRewards, incentiveSummaryRows, rangeUnlockEarnings, waitingChargeEarnings] = await Promise.all([
    CaptainRideEarning.find({ captainId: captain._id, paymentConfirmedAt: { $gte: from, $lte: now } }).lean(),
    CaptainCollection.find({ captainId: captain._id, status: "SETTLED", settledAt: { $gte: from, $lte: now } }).lean(),
    CaptainRideEarningAdjustment.find({ captainId: captain._id, createdAt: { $gte: from, $lte: now } }).lean(),
    IncentiveReward.find({ captainId: captain._id, earnedAt: { $gte: from, $lte: now } }).lean(),
    IncentiveReward.aggregate(buildIncentiveRewardSummaryPipeline(
      { captainId: captain._id, earnedAt: { $gte: from, $lte: now } },
      IncentiveDispute.collection.name,
    )),
    RangeUnlockEarning.find({ captainId: captain._id, earnedAt: { $gte: from, $lte: now } }).sort({ earnedAt: -1 }).lean(),
    CaptainFoodDeliveryEarning.find({ captainId: captain._id, earnedAt: { $gte: from, $lte: now } }).sort({ earnedAt: -1 }).lean(),
  ]);
  const rideTotalPaise = rides.reduce((sum: number, ride: any) => sum + Number(ride.amountPaise), 0);
  const deliveryTotalPaise = collections.reduce((sum: number, row: any) => sum + Number(row.totalDuePaise), 0);
  const adjustmentTotalPaise = adjustments.reduce((sum: number, item: any) => sum + Number(item.amountPaise), 0);
  const rangeUnlockEarningTotalPaise = rangeUnlockEarnings.reduce((sum: number, item: any) => sum + Number(item.amountPaise), 0);
  const waitingChargeTotalPaise = waitingChargeEarnings.reduce((sum: number, item: any) => sum + Number(item.amountPaise), 0);
  const [periodRangeUnlockPayouts, lifetimeSummaryRows, lifetimePayoutRows] = await Promise.all([
    rangeUnlockEarnings.length ? IncentivePayout.find({ sourceType: "RANGE_UNLOCK_EARNING", rangeUnlockEarningId: { $in: rangeUnlockEarnings.map((item: any) => item._id) } }).sort({ paidAt: -1 }).lean() : Promise.resolve([]),
    RangeUnlockEarning.aggregate([
      { $match: { captainId: captain._id } },
      { $lookup: { from: IncentivePayout.collection.name, let: { earningId: "$_id" }, pipeline: [
        { $match: { sourceType: "RANGE_UNLOCK_EARNING", $expr: { $eq: ["$rangeUnlockEarningId", "$$earningId"] } } },
        { $project: { amountPaise: 1, _id: 1 } },
      ], as: "payoutRows" } },
      { $addFields: { payout: { $arrayElemAt: ["$payoutRows", 0] } } },
      { $group: {
        _id: null, totalPaise: { $sum: "$amountPaise" },
        paidPaise: { $sum: { $cond: [{ $eq: ["$payout.amountPaise", "$amountPaise"] }, "$amountPaise", 0] } },
        outstandingPaise: { $sum: { $cond: [{ $eq: ["$payout.amountPaise", "$amountPaise"] }, 0, "$amountPaise"] } },
        payoutMismatchCount: { $sum: { $cond: [{ $and: [{ $ne: [{ $ifNull: ["$payout._id", null] }, null] }, { $ne: ["$payout.amountPaise", "$amountPaise"] }] }, 1, 0] } },
      } },
    ]),
    IncentivePayout.find({ sourceType: "RANGE_UNLOCK_EARNING", captainId: captain._id }).sort({ paidAt: -1, _id: -1 }).limit(100).lean(),
  ]);
  const payoutsByEarning = new Map<string, any[]>();
  for (const payout of periodRangeUnlockPayouts as any[]) { const key = String(payout.rangeUnlockEarningId); payoutsByEarning.set(key, [...(payoutsByEarning.get(key) ?? []), payout]); }
  const rangeUnlockStates = rangeUnlockEarnings.map((earning: any) => deriveRangeUnlockPayoutState(Number(earning.amountPaise), payoutsByEarning.get(String(earning._id)) ?? []));
  const rangeUnlockEarningPaidPaise = rangeUnlockStates.reduce((sum: number, state: any) => sum + state.paidPaise, 0);
  const rangeUnlockEarningOutstandingPaise = rangeUnlockStates.reduce((sum: number, state: any) => sum + state.outstandingPaise, 0);
  const lifetimeSummary = lifetimeSummaryRows[0] ?? { totalPaise: 0, paidPaise: 0, outstandingPaise: 0, payoutMismatchCount: 0 };
  const unlockPayoutHistory = (lifetimePayoutRows as any[]).map((item: any) => ({ id: String(item._id), rangeUnlockEarningId: String(item.rangeUnlockEarningId), amountPaise: Number(item.amountPaise), method: item.method, reference: item.reference, paidAt: item.paidAt }));
  const incentiveSummary = formatIncentiveRewardSummary(incentiveSummaryRows);
  const incentiveTotalPaise = incentiveSummary.totalPaise;
  const incentiveEarnedPaise = incentiveSummary.byStatus.EARNED.amountPaise;
  const incentivePendingSettlementPaise = incentiveSummary.byStatus.AWAITING_RESTAURANT_SETTLEMENT.amountPaise;
  const incentiveSettlementCompletedPaise = incentiveSummary.byStatus.RESTAURANT_SETTLEMENT_COMPLETED.amountPaise;
  const incentiveUnderReviewPaise = incentiveSummary.byStatus.UNDER_REVIEW.amountPaise;
  const incentiveReadyPaise = incentiveSummary.byStatus.READY_FOR_CAPTAIN_PAYOUT.amountPaise;
  const incentivePaidPaise = incentiveSummary.byStatus.PAID.amountPaise;
  const incentiveReversedPaise = incentiveSummary.byStatus.REVERSED.amountPaise;
  const daily = new Map<string, { day: string; amountPaise: number; jobs: number }>();
  for (const item of [...rides.map((x: any) => ({ at: x.paymentConfirmedAt, amount: Number(x.amountPaise) })), ...collections.map((x: any) => ({ at: x.settledAt, amount: Number(x.totalDuePaise) })), ...rangeUnlockEarnings.map((x: any) => ({ at: x.earnedAt, amount: Number(x.amountPaise) })), ...waitingChargeEarnings.map((x: any) => ({ at: x.earnedAt, amount: Number(x.amountPaise) })), ...adjustments.map((x: any) => ({ at: x.createdAt, amount: Number(x.amountPaise) })), ...incentiveRewards.map((x: any) => ({ at: x.earnedAt, amount: Number(x.amountPaise) }))]) {
    const day = new Date(item.at).toISOString().slice(0, 10); const row = daily.get(day) ?? { day, amountPaise: 0, jobs: 0 }; row.amountPaise += item.amount; row.jobs += 1; daily.set(day, row);
  }
  ok(res, {
    period, from, to: now,
    rideCount: rides.length, deliveryCount: collections.length, adjustmentCount: adjustments.length,
    incentiveRewardCount: incentiveRewards.length, rangeUnlockEarningCount: rangeUnlockEarnings.length,
    rideTotalPaise, deliveryTotalPaise, adjustmentTotalPaise, rangeUnlockEarningTotalPaise, waitingChargeTotalPaise, waitingChargeCount: waitingChargeEarnings.length, waitingChargeEarnings,
    rangeUnlockEarningOutstandingPaise, rangeUnlockEarningPaidPaise,
    rangeUnlockEarningLifetimeTotalPaise: Number(lifetimeSummary.totalPaise ?? 0),
    rangeUnlockEarningPayablePaise: Number(lifetimeSummary.outstandingPaise ?? 0),
    rangeUnlockEarningPaidLifetimePaise: Number(lifetimeSummary.paidPaise ?? 0),
    rangeUnlockPayoutMismatchCount: Number(lifetimeSummary.payoutMismatchCount ?? 0),
    rangeUnlockPayoutHistory: unlockPayoutHistory,
    incentiveTotalPaise, incentiveEarnedPaise, incentivePendingSettlementPaise, incentiveSettlementCompletedPaise,
    incentiveUnderReviewPaise, incentiveReadyPaise, incentivePaidPaise, incentiveReversedPaise,
    totalPaise: rideTotalPaise + deliveryTotalPaise + adjustmentTotalPaise + rangeUnlockEarningTotalPaise + waitingChargeTotalPaise + incentiveTotalPaise,
    daily: [...daily.values()].sort((a,b)=>a.day.localeCompare(b.day)),
  });
}));

router.get("/captain/jobs/available", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  if (!captain.isAvailable || captain.activeJobId) throw new HttpError(409, "Go online and finish your active job before requesting new work", "CAPTAIN_UNAVAILABLE");
  ok(res, await listNearbyCaptainJobs(String(captain._id)));
}));
router.post("/captain/jobs/:jobId/accept", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  const body = z.object({ offerId: z.string().uuid().optional() }).strict().parse(req.body ?? {});
  ok(res, await acceptCaptainJob(String(captain._id), routeParam(req, "jobId"), body.offerId));
}));
router.post("/captain/device/register", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  const body = z.object({ token: z.string().min(20).max(4096), platform: z.enum(["android", "ios"]), appInstanceId: z.string().max(120).optional() }).strict().parse(req.body);
  ok(res, await registerCaptainDispatchDevice({ captainId: String(captain._id), token: body.token, platform: body.platform, appInstanceId: body.appInstanceId }), 201);
}));
router.post("/captain/device/unregister", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  const body = z.object({ token: z.string().min(20).max(4096) }).strict().parse(req.body);
  ok(res, await unregisterCaptainDispatchDevice(String(captain._id), body.token));
}));
router.get("/captain/offers/:offerId", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  ok(res, await getCaptainDispatchOffer(String(captain._id), routeParam(req, "offerId")));
}));
router.get("/captain/offers/:offerId/reconcile", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  ok(res, await reconcileCaptainDispatchOffer(String(captain._id), routeParam(req, "offerId")));
}));
router.post("/captain/offers/:offerId/decline", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  ok(res, await declineCaptainDispatchOffer(String(captain._id), routeParam(req, "offerId")));
}));
router.post("/captain/jobs/:jobId/decline", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  const body = z.object({ jobType: z.enum(["BIKE_RIDE", "FOOD_DELIVERY"]) }).parse(req.body);
  ok(res, await declineCaptainJob(String(captain._id), routeParam(req, "jobId"), body.jobType));
}));
router.get("/captain/rides/:rideId", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  const [ride, payment] = await Promise.all([
    RideBooking.findOne({ _id: routeParam(req, "rideId"), captainId: captain._id })
      .select("-pickupCodeHash -pickupCodeEncrypted -pickupCodeAttempts -pickupArrivalPinHash -pickupArrivalPinEncrypted -pickupArrivalPinAttempts -activeCustomerKey -gpsDistanceMeters -gpsSampleCount -gpsLastSampleAt -gpsLastServerReceivedAt -gpsLastLatitude -gpsLastLongitude -gpsLastAccuracyM -gpsHasGap -fareSnapshot")
      .lean(),
    RidePayment.findOne({ rideId: routeParam(req, "rideId"), captainId: captain._id }).lean(),
  ]);
  if (!ride) throw new HttpError(404, "Ride not found for this Captain", "RIDE_NOT_FOUND");
  ok(res, { ride, payment });
}));
router.get("/captain/active-job", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  if (!captain.activeJobId) return ok(res, null);
  const [delivery, ride] = await Promise.all([DeliveryJob.findById(captain.activeJobId).select("-restaurantArrivalPinHash -restaurantArrivalPinEncrypted -customerArrivalPinHash -customerArrivalPinEncrypted").lean(), RideBooking.findOne({ _id: captain.activeJobId, captainId: captain._id }).select("-pickupCodeHash -pickupCodeEncrypted -pickupCodeAttempts -pickupArrivalPinHash -pickupArrivalPinEncrypted -pickupArrivalPinAttempts -activeCustomerKey -gpsDistanceMeters -gpsSampleCount -gpsLastSampleAt -gpsLastServerReceivedAt -gpsLastLatitude -gpsLastLongitude -gpsLastAccuracyM -gpsHasGap -fareSnapshot").lean()]);
  ok(res, delivery ? { jobType: "FOOD_DELIVERY", job: delivery } : ride ? { jobType: "BIKE_RIDE", job: ride } : null);
}));

router.post("/captain/delivery-jobs/:jobId/arriving", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  const jobId = routeParam(req, "jobId");
  let job = await DeliveryJob.findOneAndUpdate({ _id: jobId, captainId: captain._id, status: "CAPTAIN_ASSIGNED" }, { $set: { status: "CAPTAIN_ARRIVING" } }, { new: true }).select("-restaurantArrivalPinHash -restaurantArrivalPinEncrypted");
  if (!job) job = await DeliveryJob.findOne({ _id: jobId, captainId: captain._id, status: "CAPTAIN_ARRIVING" }).select("-restaurantArrivalPinHash -restaurantArrivalPinEncrypted");
  if (!job) throw new HttpError(409, "Delivery job cannot enter arriving state", "INVALID_DELIVERY_TRANSITION");
  ok(res, job);
}));
router.post("/captain/delivery-jobs/:jobId/arrived", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  const body = z.object({ arrivalPin: z.string().regex(/^\d{4}$/) }).strict().parse(req.body);
  const job = await verifyRestaurantArrivalPin(routeParam(req, "jobId"), String(captain._id), body.arrivalPin);
  const safeJob: any = job.toObject ? job.toObject() : { ...job };
  delete safeJob.restaurantArrivalPinHash; delete safeJob.restaurantArrivalPinEncrypted;
  ok(res, safeJob);
}));
router.post("/captain/delivery-jobs/:jobId/customer-arrived", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  const body = z.object({ arrivalPin: z.string().regex(/^\d{4}$/) }).strict().parse(req.body);
  const job = await verifyCustomerArrivalPin(routeParam(req, "jobId"), String(captain._id), body.arrivalPin);
  const safeJob: any = job.toObject ? job.toObject() : { ...job };
  delete safeJob.customerArrivalPinHash; delete safeJob.customerArrivalPinEncrypted;
  ok(res, safeJob);
}));
router.get("/captain/delivery-jobs/:jobId/waiting", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  ok(res, await getDeliveryWaitingSnapshot(routeParam(req, "jobId"), String(captain._id)));
}));
router.post("/captain/delivery-jobs/:jobId/collection", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  const body = z.object({ method: z.enum(["CASH", "CAPTAIN_UPI"]), utr: z.string().max(80).optional() }).parse(req.body);
  ok(res, await submitCaptainCollection({ captainId: String(captain._id), deliveryJobId: routeParam(req, "jobId"), method: body.method, utr: body.utr }), 201);
}));
router.post("/captain/delivery-jobs/:jobId/pickup", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  ok(res, await markDeliveryPickedUp(routeParam(req, "jobId"), String(captain._id)));
}));
router.post("/captain/delivery-jobs/:jobId/delivered", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  const body = z.object({ pickupCode: z.string().regex(/^\d{4}$/) }).parse(req.body);
  ok(res, await completeFoodDelivery(routeParam(req, "jobId"), String(captain._id), body.pickupCode));
}));
router.post("/captain/delivery-jobs/:jobId/cancel-after-departure", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  const body = z.object({ reason: z.string().trim().min(2).max(300) }).strict().parse(req.body);
  const result = await cancelFoodDeliveryAfterDeparture({ deliveryJobId: routeParam(req, "jobId"), captainId: String(captain._id), reason: body.reason });
  ok(res, result);
}));

router.post("/captain/rides/:rideId/arriving", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  ok(res, await transitionRide(routeParam(req, "rideId"), ["CAPTAIN_ACCEPTED"], "CAPTAIN_ARRIVING", { captainId: captain._id }));
}));
router.post("/captain/rides/:rideId/arrived", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  const body = z.object({ arrivalPin: z.string().regex(/^\d{4}$/) }).strict().parse(req.body);
  ok(res, await verifyRidePickupArrivalPin(routeParam(req, "rideId"), String(captain._id), body.arrivalPin));
}));
router.get("/captain/rides/:rideId/waiting", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  ok(res, await getRidePickupWaitingSnapshot(routeParam(req, "rideId"), String(captain._id)));
}));
router.post("/captain/rides/:rideId/start", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  const body = z.object({ pickupCode: z.string().regex(/^\d{4}$/) }).parse(req.body);
  ok(res, await startRideWithPickupCode(routeParam(req, "rideId"), String(captain._id), body.pickupCode));
}));
router.post("/captain/rides/:rideId/complete", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  const body = z.object({ allowGpsReview: z.boolean().optional() }).strict().parse(req.body ?? {});
  const ride = await completeRide(routeParam(req, "rideId"), String(captain._id), { allowGpsReview: body.allowGpsReview === true });
  const safeRide = ride.toObject();
  for (const key of ["pickupCodeHash", "pickupCodeEncrypted", "pickupCodeAttempts", "pickupArrivalPinHash", "pickupArrivalPinEncrypted", "pickupArrivalPinAttempts", "activeCustomerKey", "gpsDistanceMeters", "gpsSampleCount", "gpsLastSampleAt", "gpsLastServerReceivedAt", "gpsLastLatitude", "gpsLastLongitude", "gpsLastAccuracyM", "gpsHasGap", "completionGpsFinalSampleId", "fareSnapshot", "offeredCaptainIds", "declinedCaptainIds"]) delete (safeRide as any)[key];
  ok(res, { ride: safeRide, payment: await RidePayment.findOne({ rideId: ride._id }).lean(), settlement: "PAYMENT_PENDING", action: "confirm-direct-receipt" });
}));
router.post("/captain/rides/:rideId/confirm-payment", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  ok(res, await confirmRidePayment(routeParam(req, "rideId"), String(captain._id)));
}));
router.post("/captain/rides/:rideId/confirm-cash", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  const payment = await RidePayment.findOne({ rideId: routeParam(req, "rideId"), captainId: captain._id, method: "CASH" });
  if (!payment) throw new HttpError(404, "Cash ride payment not found", "RIDE_PAYMENT_NOT_FOUND");
  ok(res, await confirmRidePayment(routeParam(req, "rideId"), String(captain._id)));
}));

export default router;
