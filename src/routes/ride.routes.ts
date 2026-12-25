import { Router } from "express";
import { z } from "zod";
import { authenticate, authorize } from "../middleware/auth.js";
import { requireCustomer } from "../middleware/principal.js";
import { asyncHandler, ok, routeParam } from "../lib/http.js";
import { HttpError } from "../lib/errors.js";
import { RideBooking, RidePayment, RidePaymentDispute, Captain } from "../models/index.js";
import { inTransaction } from "../lib/transaction.js";
import { createRide, createRideQuote, getActiveCustomerRide, transitionRide, rotateRidePickupCode, markRidePaymentByCustomer, createRidePaymentDispute, changeRidePaymentMethod, customerRidePayload } from "../services/ride.service.js";

const router = Router();
router.post("/rides/quote", authenticate, authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  const body = z.object({ pickup: z.object({ latitude: z.number(), longitude: z.number() }), destination: z.object({ latitude: z.number(), longitude: z.number() }) }).strict().parse(req.body);
  ok(res, await createRideQuote({ customerId: String(customer._id), ...body }), 201);
}));
router.post("/rides/customer", authenticate, authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  const body = z.object({
    quoteId: z.string().min(10).max(100),
    pickup: z.object({ address: z.string().min(3).max(300), latitude: z.number(), longitude: z.number() }),
    destination: z.object({ address: z.string().min(3).max(300), latitude: z.number(), longitude: z.number() }),
    paymentMethod: z.enum(["CASH", "DIRECT_UPI"]),
  }).strict().parse(req.body);
  const result = await createRide({ ...body, customerId: String(customer._id), idempotencyKey: String(req.header("Idempotency-Key") ?? "") });
  ok(res, result, result.reused ? 200 : 201);
}));
router.get("/rides/customer/active", authenticate, authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  ok(res, await getActiveCustomerRide(String(customer._id)));
}));
router.get("/rides/customer", authenticate, authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  ok(res, await RideBooking.find({ customerId: customer._id }).select("_id bookingNumber status pickup destination distanceKm estimatedFarePaise finalFarePaise paymentMethod paymentStatus fareStatus fareReviewReason actualDistanceKm distanceSource completionGpsStatus completionGpsCheckedAt completionGpsDestinationDistanceMeters createdAt completedAt").sort({ createdAt: -1 }).limit(100).lean());
}));
router.post("/rides/customer/:rideId/pickup-pin/rotate", authenticate, authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  ok(res, await rotateRidePickupCode(routeParam(req, "rideId"), String(customer._id)));
}));
router.get("/rides/customer/:rideId", authenticate, authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  const ride = await RideBooking.findOne({ _id: routeParam(req, "rideId"), customerId: customer._id }).select("_id bookingNumber customerId status pickup destination distanceKm estimatedFarePaise finalFarePaise paymentMethod paymentStatus paymentCollectionTiming fareStatus fareReviewReason actualDistanceKm distanceSource completionGpsStatus completionGpsCheckedAt completionGpsDestinationDistanceMeters pricingVersion assignedCaptainPaymentDestination captainId cancellation createdAt updatedAt assignedAt startedAt completedAt").populate("captainId", "name photoUrl rating phone").lean();
  if (!ride) throw new HttpError(404, "Ride not found", "RIDE_NOT_FOUND");
  ok(res, ride);
}));
router.post("/rides/customer/:rideId/cancel", authenticate, authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  const body = z.object({ reason: z.string().min(2).max(300) }).parse(req.body);
  const ride = await inTransaction(async (session) => {
    const current = await RideBooking.findOneAndUpdate(
      { _id: routeParam(req, "rideId"), customerId: customer._id, status: { $in: ["REQUESTED", "SEARCHING_CAPTAIN", "CAPTAIN_ACCEPTED", "CAPTAIN_ARRIVING", "CAPTAIN_ARRIVED"] } },
      { $set: { status: "CANCELLED", cancellation: { reason: body.reason, cancelledBy: customer._id, cancelledAt: new Date() }, offeredCaptainIds: [], offerExpiresAt: null }, $unset: { activeCustomerKey: "" } },
      { new: true, session },
    );
    if (!current) throw new HttpError(409, "Ride can no longer be cancelled", "RIDE_NOT_CANCELLABLE");
    if (current.captainId) {
      const released = await Captain.updateOne({ _id: current.captainId, activeJobId: current._id }, { $set: { activeJobId: null, isAvailable: true } }, { session });
      if (released.modifiedCount !== 1) throw new HttpError(409, "Captain assignment could not be released safely", "CAPTAIN_ASSIGNMENT_CONFLICT");
    }
    return current;
  });
  ok(res, customerRidePayload(ride));
}));
router.post("/rides/customer/:rideId/payment-method", authenticate, authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  const body = z.object({ method: z.enum(["CASH", "DIRECT_UPI"]) }).strict().parse(req.body);
  ok(res, await changeRidePaymentMethod(routeParam(req, "rideId"), String(customer._id), body.method));
}));
router.post("/rides/customer/:rideId/mark-paid", authenticate, authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  ok(res, await markRidePaymentByCustomer(routeParam(req, "rideId"), String(customer._id)));
}));
router.post("/rides/customer/:rideId/dispute-payment", authenticate, authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  const body = z.object({
    category: z.enum(["PAYMENT_NOT_RECEIVED", "AMOUNT_DISAGREEMENT", "WRONG_CONFIRMATION", "DUPLICATE_PAYMENT", "OTHER"]).optional(),
    description: z.string().trim().min(3).max(2000).optional(),
    note: z.string().trim().min(3).max(2000).optional(),
  }).refine((value) => Boolean(value.description ?? value.note), { message: "A payment issue description is required" }).parse(req.body);
  const result = await createRidePaymentDispute({
    rideId: routeParam(req, "rideId"), customerId: String(customer._id),
    category: body.category ?? "OTHER", description: body.description ?? body.note!,
  });
  ok(res, result, result.reused ? 200 : 201);
}));
router.get("/rides/customer/:rideId/payment-dispute", authenticate, authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  const dispute = await RidePaymentDispute.findOne({ rideId: routeParam(req, "rideId"), customerId: customer._id }).lean();
  ok(res, dispute);
}));
router.get("/rides/customer/:rideId/payment", authenticate, authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  const payment = await (await import("../models/index.js")).RidePayment.findOne({ rideId: routeParam(req, "rideId"), customerId: customer._id }).lean();
  if (!payment) throw new HttpError(404, "Ride payment not found", "RIDE_PAYMENT_NOT_FOUND");
  ok(res, payment);
}));

export default router;
