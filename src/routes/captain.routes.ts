import { Router } from "express";
import { z } from "zod";
import { authenticate, authorize } from "../middleware/auth.js";
import { requireCaptain } from "../middleware/principal.js";
import { asyncHandler, ok, routeParam } from "../lib/http.js";
import { HttpError } from "../lib/errors.js";
import { Captain, DeliveryJob, RideBooking, CaptainCollection, CaptainRideEarning, CaptainRideEarningAdjustment, RidePayment } from "../models/index.js";
import { updateCaptainAvailability, updateCaptainLocation, recordRideGpsSample, transitionRide, completeRide, confirmRidePayment, startRideWithPickupCode } from "../services/ride.service.js";
import { acceptCaptainJob, listNearbyCaptainJobs, submitCaptainCollection, markDeliveryPickedUp, completeFoodDelivery } from "../services/delivery.service.js";
import { declineCaptainJob } from "../services/dispatch.service.js";
import { isValidCaptainUpiId } from "../lib/ridePolicy.js";

const router = Router();
router.use(authenticate, authorize("CAPTAIN"));

router.get("/captain/me", asyncHandler(async (req, res) => ok(res, await requireCaptain(req))));
router.patch("/captain/location", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  const body = z.object({ latitude: z.number(), longitude: z.number() }).parse(req.body);
  ok(res, await updateCaptainLocation(String(captain._id), body.latitude, body.longitude));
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
  const [rides, deliveries] = await Promise.all([
    RideBooking.find({ captainId: captain._id, status: "RIDE_COMPLETED", paymentStatus: "PAID" }).select("-pickupCodeHash -pickupCodeAttempts -activeCustomerKey -gpsDistanceMeters -gpsSampleCount -gpsLastSampleAt -gpsLastServerReceivedAt -gpsLastLatitude -gpsLastLongitude -gpsLastAccuracyM -gpsHasGap -fareSnapshot").populate("customerId", "name").sort({ completedAt: -1 }).limit(100).lean(),
    DeliveryJob.find({ captainId: captain._id, status: "DELIVERED" }).populate("customerId", "name").populate("restaurantId", "name").populate("outletId", "name").sort({ deliveredAt: -1 }).limit(100).lean(),
  ]);
  const collectionRows = await CaptainCollection.find({ captainId: captain._id, deliveryJobId: { $in: deliveries.map((x: any) => x._id) } }).lean();
  const collectionByJob = new Map(collectionRows.map((row: any) => [String(row.deliveryJobId), row]));
  ok(res, [
    ...rides.map((ride: any) => ({ ...ride, jobType: "BIKE_RIDE", earnedPaise: Number(ride.finalFarePaise ?? ride.estimatedFarePaise), completedOn: ride.completedAt })),
    ...deliveries.map((delivery: any) => ({ ...delivery, jobType: "FOOD_DELIVERY", earnedPaise: Number(delivery.totalCollectionPaise), completedOn: delivery.deliveredAt, collection: collectionByJob.get(String(delivery._id)) ?? null })),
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
  const [rides, collections, adjustments] = await Promise.all([
    CaptainRideEarning.find({ captainId: captain._id, paymentConfirmedAt: { $gte: from, $lte: now } }).lean(),
    CaptainCollection.find({ captainId: captain._id, status: "SETTLED", settledAt: { $gte: from, $lte: now } }).lean(),
    CaptainRideEarningAdjustment.find({ captainId: captain._id, createdAt: { $gte: from, $lte: now } }).lean(),
  ]);
  const rideTotalPaise = rides.reduce((sum: number, ride: any) => sum + Number(ride.amountPaise), 0);
  const deliveryTotalPaise = collections.reduce((sum: number, row: any) => sum + Number(row.totalDuePaise), 0);
  const adjustmentTotalPaise = adjustments.reduce((sum: number, item: any) => sum + Number(item.amountPaise), 0);
  const daily = new Map<string, { day: string; amountPaise: number; jobs: number }>();
  for (const item of [...rides.map((x: any) => ({ at: x.paymentConfirmedAt, amount: Number(x.amountPaise) })), ...collections.map((x: any) => ({ at: x.settledAt, amount: Number(x.totalDuePaise) })), ...adjustments.map((x: any) => ({ at: x.createdAt, amount: Number(x.amountPaise) }))]) {
    const day = new Date(item.at).toISOString().slice(0, 10); const row = daily.get(day) ?? { day, amountPaise: 0, jobs: 0 }; row.amountPaise += item.amount; row.jobs += 1; daily.set(day, row);
  }
  ok(res, { period, from, to: now, rideCount: rides.length, deliveryCount: collections.length, adjustmentCount: adjustments.length, rideTotalPaise, deliveryTotalPaise, adjustmentTotalPaise, totalPaise: rideTotalPaise + deliveryTotalPaise + adjustmentTotalPaise, daily: [...daily.values()].sort((a,b)=>a.day.localeCompare(b.day)) });
}));

router.get("/captain/jobs/available", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  if (!captain.isAvailable || captain.activeJobId) throw new HttpError(409, "Go online and finish your active job before requesting new work", "CAPTAIN_UNAVAILABLE");
  ok(res, await listNearbyCaptainJobs(String(captain._id)));
}));
router.post("/captain/jobs/:jobId/accept", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  ok(res, await acceptCaptainJob(String(captain._id), routeParam(req, "jobId")));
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
      .select("-pickupCodeHash -pickupCodeAttempts -activeCustomerKey -gpsDistanceMeters -gpsSampleCount -gpsLastSampleAt -gpsLastServerReceivedAt -gpsLastLatitude -gpsLastLongitude -gpsLastAccuracyM -gpsHasGap -fareSnapshot")
      .lean(),
    RidePayment.findOne({ rideId: routeParam(req, "rideId"), captainId: captain._id }).lean(),
  ]);
  if (!ride) throw new HttpError(404, "Ride not found for this Captain", "RIDE_NOT_FOUND");
  ok(res, { ride, payment });
}));
router.get("/captain/active-job", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  if (!captain.activeJobId) return ok(res, null);
  const [delivery, ride] = await Promise.all([DeliveryJob.findById(captain.activeJobId).lean(), RideBooking.findOne({ _id: captain.activeJobId, captainId: captain._id }).select("-pickupCodeHash -pickupCodeAttempts -activeCustomerKey -gpsDistanceMeters -gpsSampleCount -gpsLastSampleAt -gpsLastServerReceivedAt -gpsLastLatitude -gpsLastLongitude -gpsLastAccuracyM -gpsHasGap -fareSnapshot").lean()]);
  ok(res, delivery ? { jobType: "FOOD_DELIVERY", job: delivery } : ride ? { jobType: "BIKE_RIDE", job: ride } : null);
}));

router.post("/captain/delivery-jobs/:jobId/arriving", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  const job = await DeliveryJob.findOneAndUpdate({ _id: routeParam(req, "jobId"), captainId: captain._id, status: "CAPTAIN_ASSIGNED" }, { $set: { status: "CAPTAIN_ARRIVING" } }, { new: true });
  if (!job) throw new HttpError(409, "Delivery job cannot enter arriving state", "INVALID_DELIVERY_TRANSITION");
  ok(res, job);
}));
router.post("/captain/delivery-jobs/:jobId/arrived", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  const job = await DeliveryJob.findOneAndUpdate({ _id: routeParam(req, "jobId"), captainId: captain._id, status: "CAPTAIN_ARRIVING" }, { $set: { status: "ARRIVED_AT_RESTAURANT", arrivedAt: new Date() } }, { new: true });
  if (!job) throw new HttpError(409, "Delivery job cannot be marked arrived", "INVALID_DELIVERY_TRANSITION");
  ok(res, job);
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

router.post("/captain/rides/:rideId/arriving", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  ok(res, await transitionRide(routeParam(req, "rideId"), ["CAPTAIN_ACCEPTED"], "CAPTAIN_ARRIVING", { captainId: captain._id }));
}));
router.post("/captain/rides/:rideId/arrived", asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  const ride = await RideBooking.findOne({ _id: routeParam(req, "rideId"), captainId: captain._id });
  if (!ride) throw new HttpError(404, "Ride not found", "RIDE_NOT_FOUND");
  ok(res, await transitionRide(String(ride._id), ["CAPTAIN_ARRIVING"], "CAPTAIN_ARRIVED"));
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
  for (const key of ["pickupCodeHash", "pickupCodeAttempts", "activeCustomerKey", "gpsDistanceMeters", "gpsSampleCount", "gpsLastSampleAt", "gpsLastServerReceivedAt", "gpsLastLatitude", "gpsLastLongitude", "gpsLastAccuracyM", "gpsHasGap", "completionGpsFinalSampleId", "fareSnapshot", "offeredCaptainIds", "declinedCaptainIds"]) delete (safeRide as any)[key];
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
