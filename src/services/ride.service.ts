import crypto from "node:crypto";
import mongoose from "mongoose";
import {
  Captain,
  CaptainSuspension,
  CaptainRideEarning,
  DurableJob,
  RideBooking,
  RideGpsSample,
  RidePayment,
  RidePaymentDispute,
  RideQuote,
} from "../models/index.js";
import { HttpError } from "../lib/errors.js";
import { validateCoordinate, haversineKm } from "../lib/distance.js";
import { inTransaction } from "../lib/transaction.js";
import { quoteRideFare } from "./pricing.service.js";
import { estimateRideRoute } from "./rideRouting.service.js";
import { hashOtp, safeEqualHex, secureCode, encryptSensitive, decryptSensitive } from "../lib/crypto.js";
import { buildPickupWaitingCancelPatch, calculatePickupWaitingCharge, getPickupWaitingState, PICKUP_WAITING_FREE_GRACE_MS, PICKUP_WAITING_RATE_PAISE_PER_STARTED_MINUTE } from "../lib/pickupWaitingChargePolicy.js";
import { getRidePinDisclosureStage } from "../lib/arrivalPinDisclosurePolicy.js";
import { env } from "../config/env.js";
import { signRideQuote, verifyRideQuote } from "../lib/rideQuoteSignature.js";
import { ACTIVE_RIDE_STATUSES, TERMINAL_RIDE_STATUSES } from "../lib/ridePolicy.js";
import { calculateValidatedGpsSegment } from "../lib/rideGps.js";
import { calculateRideSearchExpiryAt } from "../lib/rideExpiryPolicy.js";
import { assessFinalGpsSample, isSameGpsSamplePayload } from "../lib/rideCompletionPolicy.js";
import { syncCaptainGeoMembership, syncCaptainGeoMembershipFromLiveLocation } from "./captain-geo-membership.service.js";
import { decideCaptainLocationCheckpoint, recordCaptainLocationCheckpoint, recordCaptainLocationAuthSnapshotRead, recordCaptainLocationEligibleGeoUpsertAttempt, recordCaptainLocationRequestLatency, recordCaptainLocationUpdateReceived, recordCaptainLocationUpdateValidated } from "./captain-location-checkpoint-policy.js";
import { persistCaptainLocationCheckpoint } from "./captain-location-checkpoint-write.js";
import { releaseCaptainDispatchReservation, cancelCaptainDispatchOffersForJob } from "./captain-dispatch-v2.service.js";
import { sanitizeDispatchHeadingMetadata } from "./captain-vehicle-direction-policy.js";

const bookingNumber = () => `BR-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
const CUSTOMER_SAFE_RIDE_FIELDS = "_id bookingNumber status pickup destination distanceKm estimatedFarePaise finalFarePaise paymentMethod paymentStatus paymentCollectionTiming captainId assignedCaptainPaymentDestination fareStatus fareReviewReason actualDistanceKm distanceSource completionGpsStatus completionGpsCheckedAt completionGpsDestinationDistanceMeters completionGpsFinalSampleAcknowledged completionGpsReviewOverride pricingVersion cancellation createdAt updatedAt assignedAt startedAt completedAt pickupArrivalPinVerifiedAt pickupWaitingStartedAt pickupWaitingStoppedAt pickupWaitingElapsedSeconds pickupWaitingChargeableMinutes pickupWaitingChargePaise pickupWaitingStatus";
const CUSTOMER_SAFE_RIDE_KEYS = CUSTOMER_SAFE_RIDE_FIELDS.split(/\s+/);

export function customerRidePayload(ride: any) {
  if (!ride) return null;
  const source = typeof ride.toObject === "function" ? ride.toObject() : ride;
  const safe: Record<string, unknown> = {};
  for (const key of CUSTOMER_SAFE_RIDE_KEYS) if (source[key] !== undefined) safe[key] = source[key];
  // PINs are disclosed one stage at a time; no stale PIN survives a state change.
  const pinStage = getRidePinDisclosureStage({ status: String(source.status ?? ""), pickupArrivalPinVerifiedAt: source.pickupArrivalPinVerifiedAt, rideStartPinVerifiedAt: source.pickupCodeVerifiedAt });
  if (pinStage === "PICKUP_ARRIVAL" && source.pickupArrivalPinEncrypted) safe.pickupArrivalPin = decryptSensitive(source.pickupArrivalPinEncrypted);
  if (pinStage === "RIDE_START" && source.pickupCodeEncrypted) safe.rideStartPin = decryptSensitive(source.pickupCodeEncrypted);
  if (source.pickupWaitingStartedAt || source.pickupWaitingStatus) {
    safe.pickupWaiting = getPickupWaitingState(source.pickupWaitingStartedAt, source.pickupWaitingStoppedAt, new Date(), String(source.pickupWaitingStatus ?? "NOT_STARTED"));
    safe.pickupWaitingRatePaisePerStartedMinute = PICKUP_WAITING_RATE_PAISE_PER_STARTED_MINUTE;
    safe.pickupWaitingFreeGraceSeconds = PICKUP_WAITING_FREE_GRACE_MS / 1000;
  }
  return safe;
}

function captainRidePayload(ride: any) {
  if (!ride) return null;
  const source = typeof ride.toObject === "function" ? ride.toObject() : { ...ride };
  for (const key of ["pickupCodeHash", "pickupCodeEncrypted", "pickupCodeAttempts", "pickupArrivalPinHash", "pickupArrivalPinEncrypted", "pickupArrivalPinAttempts", "activeCustomerKey", "gpsDistanceMeters", "gpsSampleCount", "gpsLastSampleAt", "gpsLastServerReceivedAt", "gpsLastLatitude", "gpsLastLongitude", "gpsLastAccuracyM", "gpsHasGap", "fareSnapshot", "offeredCaptainIds", "declinedCaptainIds"]) delete source[key];
  return source;
}

function safeRideReference(ride: any) {
  if (!ride) return null;
  return {
    _id: String(ride._id), bookingNumber: ride.bookingNumber, status: ride.status,
    pickup: ride.pickup, destination: ride.destination,
    estimatedFarePaise: ride.estimatedFarePaise, finalFarePaise: ride.finalFarePaise ?? null,
    paymentMethod: ride.paymentMethod, paymentStatus: ride.paymentStatus,
  };
}

function activeRideError(ride: any): HttpError {
  return new HttpError(409, "You already have an active Bike Ride. Complete or cancel it before booking another ride.", "ACTIVE_RIDE_EXISTS", { activeRide: safeRideReference(ride) });
}

function sameCoordinate(a: any, b: { latitude: number; longitude: number }): boolean {
  return Math.abs(Number(a?.latitude) - b.latitude) <= 0.000001 && Math.abs(Number(a?.longitude) - b.longitude) <= 0.000001;
}

export async function createRideQuote(input: {
  customerId: string;
  pickup: { latitude: number; longitude: number };
  destination: { latitude: number; longitude: number };
}) {
  const pickup = validateCoordinate(input.pickup, "pickup");
  const destination = validateCoordinate(input.destination, "destination");
  const routeEstimate = await estimateRideRoute({ pickup, destination });
  const distanceKm = routeEstimate.distanceKm;
  if (distanceKm <= 0 || distanceKm > 100) throw new HttpError(422, "Ride destination distance is invalid", "INVALID_RIDE_DISTANCE");

  const issuedAt = new Date();
  const fare = await quoteRideFare(distanceKm, issuedAt, routeEstimate.durationMinutes ?? 0);
  const expiresAt = new Date(issuedAt.getTime() + env.rideQuoteTtlSeconds * 1000);
  const quoteId = crypto.randomUUID();
  const snapshot = {
    version: 1,
    quoteId,
    customerId: input.customerId,
    pickup: { latitude: pickup.latitude, longitude: pickup.longitude },
    destination: { latitude: destination.latitude, longitude: destination.longitude },
    estimatedDistanceKm: Number(distanceKm.toFixed(3)),
    estimatedDurationMinutes: routeEstimate.durationMinutes,
    distanceSource: routeEstimate.distanceSource,
    estimatedFarePaise: fare.farePaise,
    currency: fare.snapshot.currency,
    pricingVersion: fare.version,
    fareBreakdown: fare.fareBreakdown,
    pricingSnapshot: fare.snapshot,
    issuedAt: issuedAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
  };
  const snapshotSignature = signRideQuote(snapshot);
  await RideQuote.create({
    quoteId, customerId: input.customerId, pickup, destination,
    distanceKm: Number(distanceKm.toFixed(3)), estimatedDurationMinutes: routeEstimate.durationMinutes,
    distanceSource: routeEstimate.distanceSource, estimatedFarePaise: fare.farePaise,
    currency: fare.snapshot.currency, pricingVersion: fare.version,
    fareBreakdown: fare.fareBreakdown, pricingSnapshot: fare.snapshot,
    snapshot, snapshotSignature, issuedAt, expiresAt,
  });
  return {
    quoteId,
    expiresAt: expiresAt.toISOString(),
    distanceKm: Number(distanceKm.toFixed(3)),
    estimatedDistanceKm: Number(distanceKm.toFixed(3)),
    estimatedDurationMinutes: routeEstimate.durationMinutes,
    estimatedFarePaise: fare.farePaise,
    currency: fare.snapshot.currency,
    pricingVersion: fare.version,
    fareBreakdown: fare.fareBreakdown,
    distanceSource: routeEstimate.distanceSource,
    distanceNotice: routeEstimate.roadRouteVerified
      ? `Estimated route distance from ${routeEstimate.provider}. The final distance-based fare algorithm is deferred and requires the approved review process.`
      : "Provisional straight-line estimate only. Actual travelled road distance and the final distance-based fare algorithm are deferred; do not treat this estimate as travelled distance.",
    durationEstimateAvailable: routeEstimate.durationMinutes != null,
    routingProvider: routeEstimate.provider,
  };
}

export async function getActiveCustomerRide(customerId: string) {
  const ride = await RideBooking.findOne({ customerId, activeCustomerKey: customerId, status: { $in: [...ACTIVE_RIDE_STATUSES] } })
    .select(`${CUSTOMER_SAFE_RIDE_FIELDS} +pickupArrivalPinEncrypted +pickupCodeEncrypted`)
    .sort({ createdAt: -1 })
    .lean();
  return ride ? customerRidePayload(ride) : null;
}

export async function createRide(input: {
  customerId: string;
  pickup: { address: string; latitude: number; longitude: number };
  destination: { address: string; latitude: number; longitude: number };
  paymentMethod: "CASH" | "DIRECT_UPI";
  quoteId: string;
  idempotencyKey: string;
}) {
  if (!input.idempotencyKey || input.idempotencyKey.length < 8 || input.idempotencyKey.length > 160) {
    throw new HttpError(400, "A valid Idempotency-Key header is required", "IDEMPOTENCY_KEY_REQUIRED");
  }
  if (!input.quoteId || input.quoteId.length > 100) throw new HttpError(400, "A valid quoteId is required", "RIDE_QUOTE_REQUIRED");

  const existing = await RideBooking.findOne({ customerId: input.customerId, idempotencyKey: input.idempotencyKey }).select(`+pickupArrivalPinEncrypted +pickupCodeEncrypted`);
  if (existing) return { ride: customerRidePayload(existing), payment: existing._id ? await RidePayment.findOne({ rideId: existing._id }) : null, pickupCode: null, reused: true };

  const pickup = validateCoordinate(input.pickup, "pickup");
  const destination = validateCoordinate(input.destination, "destination");
  const pickupCode = secureCode();
  const pickupCodeHash = hashOtp(input.customerId, "RIDE_PICKUP", pickupCode);
  const pickupArrivalPin = secureCode();
  const pickupArrivalPinHash = hashOtp(input.customerId, "RIDE_PICKUP_ARRIVAL", pickupArrivalPin);
  let rideId: string;

  try {
    rideId = await inTransaction(async (session) => {
      const active = await RideBooking.findOne({ customerId: input.customerId, activeCustomerKey: input.customerId }).select(CUSTOMER_SAFE_RIDE_FIELDS).session(session);
      if (active) throw activeRideError(active);

      const quote = await RideQuote.findOne({ quoteId: input.quoteId, customerId: input.customerId }).session(session);
      if (!quote) throw new HttpError(404, "Ride quote not found for this Customer", "RIDE_QUOTE_NOT_FOUND");
      const now = new Date();
      if (quote.expiresAt.getTime() <= now.getTime()) throw new HttpError(409, "This Ride quote has expired. Request a fresh estimate before booking.", "RIDE_QUOTE_EXPIRED");
      if (quote.consumedAt) throw new HttpError(409, "This Ride quote has already been used", "RIDE_QUOTE_ALREADY_USED");
      const snapshot = quote.snapshot as any;
      if (!snapshot || !verifyRideQuote(snapshot, String(quote.snapshotSignature))) {
        throw new HttpError(409, "Ride quote integrity verification failed. Request a fresh estimate.", "RIDE_QUOTE_INTEGRITY_FAILED");
      }
      if (snapshot.customerId !== input.customerId || snapshot.quoteId !== input.quoteId || !sameCoordinate(snapshot.pickup, pickup) || !sameCoordinate(snapshot.destination, destination)) {
        throw new HttpError(409, "Ride pickup or destination does not match the signed quote", "RIDE_QUOTE_LOCATION_MISMATCH");
      }

      const newRideId = new mongoose.Types.ObjectId();
      const consumed = await RideQuote.updateOne(
        { _id: quote._id, customerId: input.customerId, consumedAt: null, expiresAt: { $gt: now }, snapshotSignature: quote.snapshotSignature },
        { $set: { consumedAt: now, consumedByRideId: newRideId } },
        { session },
      );
      if (consumed.modifiedCount !== 1) throw new HttpError(409, "This Ride quote was consumed by another booking request", "RIDE_QUOTE_ALREADY_USED");

      const created = await RideBooking.create([{
        _id: newRideId,
        bookingNumber: bookingNumber(),
        customerId: input.customerId,
        pickup: { ...input.pickup, location: { type: "Point", coordinates: [pickup.longitude, pickup.latitude] } },
        destination: { ...input.destination, location: { type: "Point", coordinates: [destination.longitude, destination.latitude] } },
        distanceKm: Number(snapshot.estimatedDistanceKm), estimatedFarePaise: Number(snapshot.estimatedFarePaise),
        paymentMethod: input.paymentMethod, paymentStatus: "PAYMENT_PENDING", paymentCollectionTiming: "COMPLETION",
        pickupCodeHash, pickupCodeEncrypted: encryptSensitive(pickupCode),
        pickupArrivalPinHash, pickupArrivalPinEncrypted: encryptSensitive(pickupArrivalPin), pickupArrivalPinAttempts: 0,
        pickupWaitingStatus: "NOT_STARTED", pickupWaitingChargePaise: 0,
        status: "SEARCHING_CAPTAIN", idempotencyKey: input.idempotencyKey,
        pricingVersion: Number(snapshot.pricingVersion), fareSnapshot: snapshot.pricingSnapshot,
        fareStatus: "ESTIMATED", distanceSource: String(snapshot.distanceSource), activeCustomerKey: input.customerId,
      }], { session });
      return String(created[0]!._id);
    });
  } catch (error: any) {
    if (error instanceof HttpError) throw error;
    if (error?.code !== 11000) throw error;
    const winner = await RideBooking.findOne({ customerId: input.customerId, idempotencyKey: input.idempotencyKey }).select("+pickupArrivalPinEncrypted +pickupCodeEncrypted");
    if (winner) return { ride: customerRidePayload(winner), payment: await RidePayment.findOne({ rideId: winner._id }), pickupCode: null, reused: true };
    const active = await RideBooking.findOne({ customerId: input.customerId, activeCustomerKey: input.customerId }).select(CUSTOMER_SAFE_RIDE_FIELDS).lean();
    if (active) throw activeRideError(active);
    const quote = await RideQuote.findOne({ quoteId: input.quoteId, customerId: input.customerId }).lean();
    if (quote?.consumedAt) throw new HttpError(409, "This Ride quote has already been used", "RIDE_QUOTE_ALREADY_USED");
    throw error;
  }

  const ride = await RideBooking.findById(rideId).select("+pickupArrivalPinEncrypted +pickupCodeEncrypted");
  if (!ride) throw new HttpError(500, "Ride booking was not created", "RIDE_CREATION_FAILED");
  if (ride.status === "SEARCHING_CAPTAIN") {
    await DurableJob.updateOne(
      { key: `captain-search:${String(ride._id)}` },
      { $setOnInsert: { type: "DISPATCH_CAPTAIN_SEARCH", key: `captain-search:${String(ride._id)}`, payload: { jobId: String(ride._id), jobType: "BIKE_RIDE" }, dueAt: new Date(), status: "PENDING" } },
      { upsert: true },
    );
    const expiryKey = `ride-expiry:${String(ride._id)}`;
    await DurableJob.updateOne(
      { key: expiryKey },
      { $setOnInsert: { type: "EXPIRE_RIDE_SEARCH", key: expiryKey, payload: { rideId: String(ride._id) }, dueAt: rideSearchExpiryAt(new Date(ride.createdAt ?? Date.now())), status: "PENDING" } },
      { upsert: true },
    );
  }
  // The arrival PIN is customer-facing; the ride-start PIN remains hidden until arrival verification.
  return { ride: customerRidePayload(ride), payment: await RidePayment.findOne({ rideId: ride._id }), pickupCode: null, reused: false };
}

export async function transitionRide(rideId: string, allowed: string[], status: string, changes: Record<string, unknown> = {}) {
  const terminal = (TERMINAL_RIDE_STATUSES as readonly string[]).includes(status);
  const update: Record<string, unknown> = { $set: { status, ...changes } };
  if (terminal) update.$unset = { activeCustomerKey: "" };
  const ride = await RideBooking.findOneAndUpdate({ _id: rideId, status: { $in: allowed } }, update, { new: true });
  if (!ride) throw new HttpError(409, "Ride status changed or the transition is not allowed", "INVALID_RIDE_TRANSITION");
  return captainRidePayload(ride);
}

export async function verifyRidePickupArrivalPin(rideId: string, captainId: string, suppliedPin: string) {
  if (!/^\d{4}$/.test(suppliedPin)) throw new HttpError(400, "Pickup arrival PIN must be four digits", "INVALID_RIDE_PICKUP_ARRIVAL_PIN");
  const snapshot = await RideBooking.findOne({ _id: rideId, captainId, status: "CAPTAIN_ARRIVING" })
    .select("+pickupArrivalPinHash pickupArrivalPinAttempts pickupArrivalPinVerifiedAt customerId pickupWaitingStartedAt");
  if (!snapshot) throw new HttpError(409, "Ride is not ready for pickup arrival verification", "INVALID_RIDE_TRANSITION");
  if (snapshot.pickupArrivalPinVerifiedAt || snapshot.pickupWaitingStartedAt) throw new HttpError(409, "Pickup arrival PIN has already been used", "RIDE_PICKUP_ARRIVAL_PIN_ALREADY_USED");
  if (!snapshot.pickupArrivalPinHash) throw new HttpError(409, "Pickup arrival PIN is unavailable", "RIDE_PICKUP_ARRIVAL_PIN_UNAVAILABLE");
  if (Number(snapshot.pickupArrivalPinAttempts ?? 0) >= 5) throw new HttpError(429, "Too many pickup arrival PIN attempts", "RIDE_PICKUP_ARRIVAL_PIN_ATTEMPTS_EXCEEDED");
  const suppliedHash = hashOtp(String(snapshot.customerId), "RIDE_PICKUP_ARRIVAL", suppliedPin);
  if (!safeEqualHex(snapshot.pickupArrivalPinHash, suppliedHash)) {
    const attempt = await RideBooking.updateOne({ _id: snapshot._id, captainId, status: "CAPTAIN_ARRIVING", pickupArrivalPinVerifiedAt: null, pickupArrivalPinAttempts: { $lt: 5 } }, { $inc: { pickupArrivalPinAttempts: 1 } });
    if (attempt.modifiedCount !== 1) throw new HttpError(429, "Too many pickup arrival PIN attempts", "RIDE_PICKUP_ARRIVAL_PIN_ATTEMPTS_EXCEEDED");
    throw new HttpError(400, "Pickup arrival PIN is incorrect", "RIDE_PICKUP_ARRIVAL_PIN_INVALID");
  }
  return inTransaction(async (session) => {
    const ride = await RideBooking.findOne({ _id: snapshot._id, captainId, status: "CAPTAIN_ARRIVING", pickupArrivalPinVerifiedAt: null, pickupWaitingStartedAt: null, pickupArrivalPinAttempts: { $lt: 5 } })
      .select("+pickupArrivalPinHash").session(session);
    if (!ride || !safeEqualHex(String(ride.pickupArrivalPinHash ?? ""), suppliedHash)) throw new HttpError(409, "Pickup arrival PIN is no longer valid", "RIDE_PICKUP_ARRIVAL_PIN_INVALID");
    const verifiedAt = new Date();
    ride.status = "CAPTAIN_ARRIVED";
    ride.pickupArrivalPinVerifiedAt = verifiedAt;
    ride.pickupWaitingStartedAt = verifiedAt;
    ride.pickupWaitingStatus = "ACTIVE";
    await ride.save({ session });
    return captainRidePayload(ride);
  });
}

export async function getRidePickupWaitingSnapshot(rideId: string, captainId?: string, customerId?: string) {
  const filter: Record<string, unknown> = { _id: rideId };
  if (captainId) filter.captainId = captainId;
  if (customerId) filter.customerId = customerId;
  const ride = await RideBooking.findOne(filter).select("pickupWaitingStartedAt pickupWaitingStoppedAt pickupWaitingElapsedSeconds pickupWaitingChargeableMinutes pickupWaitingChargePaise pickupWaitingStatus status startedAt customerId captainId").lean();
  if (!ride) throw new HttpError(404, "Ride not found", "RIDE_NOT_FOUND");
  const waiting = ride.pickupWaitingStatus === "CANCELLED"
    ? getPickupWaitingState(ride.pickupWaitingStartedAt, ride.pickupWaitingStoppedAt, new Date(), "CANCELLED")
    : getPickupWaitingState(ride.pickupWaitingStartedAt, ride.pickupWaitingStoppedAt, new Date(), String(ride.pickupWaitingStatus ?? "NOT_STARTED"));
  return { ...waiting, freeGraceSeconds: PICKUP_WAITING_FREE_GRACE_MS / 1000, chargeRatePaisePerStartedMinute: PICKUP_WAITING_RATE_PAISE_PER_STARTED_MINUTE, final: Boolean(ride.pickupWaitingStoppedAt), rideStartedAt: ride.startedAt ?? null };
}

export async function startRideWithPickupCode(rideId: string, captainId: string, suppliedCode: string) {
  if (!/^\d{4}$/.test(suppliedCode)) throw new HttpError(400, "Ride start PIN must be four digits", "INVALID_PICKUP_CODE");
  const ride = await RideBooking.findOne({ _id: rideId, captainId, status: "CAPTAIN_ARRIVED", pickupArrivalPinVerifiedAt: { $ne: null }, pickupCodeVerifiedAt: null, pickupWaitingStatus: "ACTIVE" });
  if (!ride) throw new HttpError(409, "Ride cannot be started before pickup arrival PIN verification", "INVALID_RIDE_TRANSITION");
  if (Number(ride.pickupCodeAttempts ?? 0) >= 5) throw new HttpError(429, "Too many invalid pickup code attempts", "PICKUP_CODE_ATTEMPTS_EXCEEDED");
  const candidate = hashOtp(String(ride.customerId), "RIDE_PICKUP", suppliedCode);
  if (!safeEqualHex(ride.pickupCodeHash, candidate)) {
    const attempt = await RideBooking.findOneAndUpdate({ _id: ride._id, status: "CAPTAIN_ARRIVED", pickupArrivalPinVerifiedAt: { $ne: null }, pickupCodeVerifiedAt: null, pickupCodeAttempts: { $lt: 5 } }, { $inc: { pickupCodeAttempts: 1 } }, { new: true });
    if (!attempt) throw new HttpError(429, "Too many invalid pickup code attempts", "PICKUP_CODE_ATTEMPTS_EXCEEDED");
    throw new HttpError(400, "The four-digit ride-start PIN is incorrect", "INVALID_PICKUP_CODE");
  }
  return inTransaction(async (session) => {
    const current = await RideBooking.findOne({ _id: ride._id, captainId, status: "CAPTAIN_ARRIVED", pickupArrivalPinVerifiedAt: { $ne: null }, pickupCodeVerifiedAt: null, pickupCodeAttempts: { $lt: 5 }, pickupWaitingStatus: "ACTIVE" }).session(session);
    if (!current || !safeEqualHex(String(current.pickupCodeHash), candidate) || !current.pickupWaitingStartedAt) throw new HttpError(409, "Ride changed while verifying the ride-start PIN", "INVALID_RIDE_TRANSITION");
    const startedAt = new Date();
    const waiting = calculatePickupWaitingCharge(current.pickupWaitingStartedAt, startedAt);
    current.pickupCodeVerifiedAt = startedAt;
    current.status = "RIDE_STARTED";
    current.startedAt = startedAt;
    current.pickupWaitingStoppedAt = startedAt;
    current.pickupWaitingElapsedSeconds = waiting.elapsedSeconds;
    current.pickupWaitingChargeableMinutes = waiting.chargeableMinutes;
    current.pickupWaitingChargePaise = waiting.waitingChargePaise;
    current.pickupWaitingStatus = "STOPPED";
    current.pickupWaitingChargePostedAt = null; // The charge is finalized here; it is posted only after confirmed Customer payment.
    current.gpsSampleCount = 0; current.gpsDistanceMeters = 0; current.gpsHasGap = false;
    current.gpsLastSampleAt = null; current.gpsLastServerReceivedAt = null; current.gpsLastLatitude = null;
    current.gpsLastLongitude = null; current.gpsLastAccuracyM = null;
    await current.save({ session });
    return captainRidePayload(current);
  });
}

export async function rotateRidePickupCode(rideId: string, customerId: string) {
  const current = await RideBooking.findOne({ _id: rideId, customerId, status: "CAPTAIN_ARRIVED", pickupArrivalPinVerifiedAt: { $ne: null }, pickupCodeVerifiedAt: null });
  if (!current) throw new HttpError(409, "Ride-start PIN is available only after pickup arrival verification", "PICKUP_PIN_UNAVAILABLE");
  if (Number(current.pickupCodeRotationCount ?? 0) >= 5) throw new HttpError(429, "Pickup PIN regeneration limit reached", "PICKUP_PIN_ROTATION_LIMIT");
  const now = new Date();
  const last = current.pickupCodeRotatedAt?.getTime?.() ?? 0;
  if (last && now.getTime() - last < 30_000) throw new HttpError(429, "Please wait before regenerating the pickup PIN", "PICKUP_PIN_COOLDOWN", { retryAfterSeconds: Math.ceil((30_000 - (now.getTime() - last)) / 1000) });
  const code = secureCode();
  const updated = await RideBooking.findOneAndUpdate(
    { _id: current._id, customerId, status: "CAPTAIN_ARRIVED", pickupArrivalPinVerifiedAt: { $ne: null }, pickupCodeVerifiedAt: null, pickupCodeRotationCount: Number(current.pickupCodeRotationCount ?? 0), pickupCodeRotatedAt: current.pickupCodeRotatedAt ?? null },
    { $set: { pickupCodeHash: hashOtp(customerId, "RIDE_PICKUP", code), pickupCodeEncrypted: encryptSensitive(code), pickupCodeAttempts: 0, pickupCodeRotatedAt: now }, $inc: { pickupCodeRotationCount: 1 } },
    { new: true },
  );
  if (!updated) throw new HttpError(409, "Ride changed while regenerating pickup PIN", "PICKUP_PIN_ROTATION_CONFLICT");
  return { pickupCode: code, rotatedAt: now.toISOString(), rotationsRemaining: 5 - Number(updated.pickupCodeRotationCount ?? 0) };
}

export async function updateCaptainLocation(
  captainId: string,
  latitude: number,
  longitude: number,
  direction: { headingDegrees?: unknown; speedMps?: unknown; accuracyM?: unknown } = {},
  captainSnapshot?: any,
  fixTimestampMs?: number,
  expectedDispatchEligibilityVersion?: number,
) {
  const requestStartedAt = Date.now();
  recordCaptainLocationUpdateReceived();
  const location = validateCoordinate({ latitude, longitude }, "captain location");
  const receivedAt = new Date();
  const receivedAtMs = receivedAt.getTime();
  if (expectedDispatchEligibilityVersion !== undefined &&
      (!Number.isInteger(expectedDispatchEligibilityVersion) || expectedDispatchEligibilityVersion < 0 ||
       Number(captainSnapshot?.dispatchEligibilityVersion ?? 0) !== expectedDispatchEligibilityVersion)) {
    recordCaptainLocationCheckpoint("SKIP", true, 0);
    recordCaptainLocationRequestLatency(Date.now() - requestStartedAt);
    return { accepted: false, stale: true, reason: "CAPTAIN_AVAILABILITY_GENERATION_CHANGED", updatedAt: receivedAt.toISOString(), checkpointed: false, liveIndexed: false };
  }
  const normalizedFixTimestampMs = fixTimestampMs === undefined ? null : Number(fixTimestampMs);
  if (normalizedFixTimestampMs !== null) {
    if (!Number.isFinite(normalizedFixTimestampMs) || !Number.isInteger(normalizedFixTimestampMs) || normalizedFixTimestampMs <= 0) {
      throw new HttpError(400, "Location fix timestamp is invalid", "INVALID_LOCATION_FIX_TIMESTAMP");
    }
    const fixAgeMs = receivedAtMs - normalizedFixTimestampMs;
    if (fixAgeMs < -15_000 || fixAgeMs > env.captainLocationMaxFixAgeSeconds * 1000) {
      throw new HttpError(422, "Location fix is too old or from the future", "STALE_LOCATION_FIX");
    }
    const persistedFix = Number(captainSnapshot?.locationFixTimestampMs ?? 0);
    if (persistedFix > 0 && normalizedFixTimestampMs <= persistedFix) {
      recordCaptainLocationCheckpoint("SKIP", true, 0);
      recordCaptainLocationRequestLatency(Date.now() - requestStartedAt);
      return { accepted: false, stale: true, reason: "OLDER_LOCATION_FIX", updatedAt: receivedAt.toISOString(), checkpointed: false, liveIndexed: false };
    }
  }

  const sanitizedDirection = sanitizeDispatchHeadingMetadata(direction, {
    minimumSpeedMps: env.captainDirectionMinSpeedMps,
    maximumAccuracyM: env.captainDirectionMaxAccuracyM,
  });
  const directionIsUsable = sanitizedDirection !== null;
  const directionMetadata = {
    headingDegrees: sanitizedDirection?.headingDegrees ?? null,
    headingSpeedMps: sanitizedDirection?.headingSpeedMps ?? null,
    headingAccuracyM: sanitizedDirection?.headingAccuracyM ?? null,
    headingUpdatedAt: directionIsUsable ? receivedAtMs : null,
  };

  const reservation = captainSnapshot?.dispatchReservation;
  const liveReservation = Boolean(reservation?.offerId && reservation.expiresAt && new Date(reservation.expiresAt).getTime() > receivedAtMs);
  const dispatchEligible = captainSnapshot?.status === "ACTIVE"
    && captainSnapshot?.isAvailable === true
    && !captainSnapshot?.activeJobId
    && !liveReservation;

  let geoResult = { eligible: dispatchEligible, redisAvailable: false, indexed: false, staleUpdate: false };
  if (captainSnapshot) {
    const redisStartedAt = Date.now();
    geoResult = await syncCaptainGeoMembershipFromLiveLocation(captainSnapshot, {
      latitude: location.latitude,
      longitude: location.longitude,
      receivedAt,
      fixTimestampMs: normalizedFixTimestampMs,
      direction: directionMetadata,
    });
    if (dispatchEligible && env.captainDispatchV2Mode !== "off" && env.upstashRedisEnabled) {
      recordCaptainLocationEligibleGeoUpsertAttempt(geoResult.redisAvailable && !geoResult.staleUpdate, Date.now() - redisStartedAt, geoResult.staleUpdate);
    }
  }

  if (geoResult.staleUpdate) {
    recordCaptainLocationCheckpoint("SKIP", true, 0);
    recordCaptainLocationRequestLatency(Date.now() - requestStartedAt);
    return { accepted: false, stale: true, reason: "OLDER_LOCATION_FIX", updatedAt: receivedAt.toISOString(), checkpointed: false, liveIndexed: false };
  }

  // Count only requests that passed coordinate, device-fix and Redis ordering validation.
  recordCaptainLocationUpdateValidated();

  const decision = decideCaptainLocationCheckpoint({
    mode: env.captainDispatchV2Mode,
    dispatchEligible: Boolean(captainSnapshot) && dispatchEligible,
    redisAvailable: geoResult.redisAvailable && geoResult.indexed,
    nowMs: receivedAtMs,
    lastCheckpointAtMs: captainSnapshot?.locationUpdatedAt ? new Date(captainSnapshot.locationUpdatedAt).getTime() : null,
    lastCheckpointLongitude: Array.isArray(captainSnapshot?.location?.coordinates) ? Number(captainSnapshot.location.coordinates[0]) : null,
    lastCheckpointLatitude: Array.isArray(captainSnapshot?.location?.coordinates) ? Number(captainSnapshot.location.coordinates[1]) : null,
    longitude: location.longitude,
    latitude: location.latitude,
    normalIntervalMs: env.captainLocationMongoCheckpointIntervalSeconds * 1000,
    outageIntervalMs: env.captainLocationMongoOutageCheckpointIntervalSeconds * 1000,
    movementThresholdMeters: env.captainLocationMongoCheckpointDistanceMeters,
  });

  let checkpointed = false;
  if (decision.shouldPersist) {
    const checkpointStartedAt = Date.now();
    let result;
    try {
      result = await persistCaptainLocationCheckpoint(Captain, {
        captainId,
        receivedAt,
        longitude: location.longitude,
        latitude: location.latitude,
        directionMetadata,
        fixTimestampMs: normalizedFixTimestampMs,
        dispatchEligibilityVersion: Number.isFinite(Number(captainSnapshot?.dispatchEligibilityVersion))
          ? Number(captainSnapshot.dispatchEligibilityVersion) : null,
      });
    } catch (error) {
      recordCaptainLocationCheckpoint(decision.reason, false, Date.now() - checkpointStartedAt);
      recordCaptainLocationRequestLatency(Date.now() - requestStartedAt);
      throw new HttpError(503, "Captain location checkpoint is temporarily unavailable", "CAPTAIN_LOCATION_CHECKPOINT_FAILED");
    }
    if (result.matchedCount !== 1) {
      recordCaptainLocationCheckpoint("SKIP", true, Date.now() - checkpointStartedAt);
      recordCaptainLocationRequestLatency(Date.now() - requestStartedAt);
      return { accepted: false, stale: true, reason: "NEWER_LOCATION_ALREADY_STORED", updatedAt: receivedAt.toISOString(), checkpointed: false, liveIndexed: geoResult.indexed };
    }
    checkpointed = true;
    recordCaptainLocationCheckpoint(decision.reason, true, Date.now() - checkpointStartedAt);
  } else {
    recordCaptainLocationCheckpoint("SKIP", true, 0);
  }

  // When Redis is down, do not acknowledge a snapshot until a durable fresh
  // checkpoint has been written. Captain App retains its one latest pending fix
  // after this non-2xx response and can safely flush it again on recovery.
  if (env.captainDispatchV2Mode === "active" && dispatchEligible && !geoResult.redisAvailable && !checkpointed) {
    recordCaptainLocationRequestLatency(Date.now() - requestStartedAt);
    throw new HttpError(503, "Live location index and durable checkpoint are temporarily unavailable", "CAPTAIN_LOCATION_SYNC_UNAVAILABLE");
  }

  if (!captainSnapshot && !checkpointed) {
    recordCaptainLocationRequestLatency(Date.now() - requestStartedAt);
    throw new HttpError(503, "Captain location could not be synchronized", "CAPTAIN_LOCATION_SYNC_UNAVAILABLE");
  }

  recordCaptainLocationRequestLatency(Date.now() - requestStartedAt);
  return {
    latitude,
    longitude,
    updatedAt: receivedAt.toISOString(),
    directionAvailable: directionIsUsable,
    liveIndexed: geoResult.indexed,
    checkpointed,
    checkpointReason: checkpointed ? decision.reason : "NOT_DUE",
  };
}

export async function recordRideGpsSample(input: {
  rideId: string; captainId: string; clientSampleId: string; clientTimestamp: string;
  latitude: number; longitude: number; accuracyM: number; isFinalSample?: boolean;
}) {
  if (!input.clientSampleId.trim() || input.clientSampleId.length > 128) throw new HttpError(400, "A valid GPS sample ID is required", "GPS_SAMPLE_ID_REQUIRED");
  const point = validateCoordinate({ latitude: input.latitude, longitude: input.longitude }, "GPS sample");
  if (!Number.isFinite(input.accuracyM) || input.accuracyM < 0 || input.accuracyM > env.rideGpsMaxAccuracyMeters) {
    return { accepted: false, reason: "LOW_GPS_ACCURACY", maximumAllowedAccuracyMeters: env.rideGpsMaxAccuracyMeters };
  }
  const clientTimestamp = new Date(input.clientTimestamp);
  if (!Number.isFinite(clientTimestamp.getTime())) throw new HttpError(400, "GPS sample timestamp is invalid", "INVALID_GPS_TIMESTAMP");
  const now = new Date();
  if (clientTimestamp.getTime() > now.getTime() + 15_000) throw new HttpError(422, "GPS sample timestamp is in the future", "FUTURE_GPS_SAMPLE");
  if (now.getTime() - clientTimestamp.getTime() > env.rideGpsMaxAgeSeconds * 1000) throw new HttpError(422, "GPS sample is too stale for Ride operational tracking", "STALE_GPS_SAMPLE");

  const acknowledgeDuplicate = async () => inTransaction(async (session) => {
    const activeRide = await RideBooking.findOne({ _id: input.rideId, captainId: input.captainId, status: "RIDE_STARTED" }).session(session);
    if (!activeRide) throw new HttpError(409, "GPS updates are accepted only from the assigned Captain during an active Ride", "RIDE_GPS_NOT_AUTHORIZED");
    const duplicate = await RideGpsSample.findOne({ rideId: input.rideId, captainId: input.captainId, clientSampleId: input.clientSampleId }).session(session);
    if (!duplicate) return null;
    if (!isSameGpsSamplePayload({
      clientTimestamp: new Date(duplicate.clientTimestamp), latitude: Number(duplicate.latitude),
      longitude: Number(duplicate.longitude), accuracyM: Number(duplicate.accuracyM),
    }, { clientTimestamp, latitude: point.latitude, longitude: point.longitude, accuracyM: input.accuracyM })) {
      throw new HttpError(409, "A GPS sample ID cannot be reused with a different location payload", "GPS_SAMPLE_ID_REUSED_WITH_DIFFERENT_PAYLOAD");
    }
    // A previous upload may have been stored but its HTTP acknowledgement lost.
    // Promote that exact sample to final without changing its server timestamp.
    if (input.isFinalSample === true && !duplicate.isFinalSample) {
      await RideGpsSample.updateOne({ _id: duplicate._id, isFinalSample: { $ne: true } }, { $set: { isFinalSample: true } }, { session });
    }
    return { accepted: true, duplicate: true, finalSample: input.isFinalSample === true, sampleCount: null, distanceUse: "OPERATIONAL_EVIDENCE_ONLY" };
  });

  try {
    return await inTransaction(async (session) => {
      const ride = await RideBooking.findOne({ _id: input.rideId, captainId: input.captainId, status: "RIDE_STARTED" }).session(session);
      if (!ride) throw new HttpError(409, "Only the assigned Captain can record GPS samples during an active Ride", "RIDE_GPS_NOT_AUTHORIZED");
      const existingSample = await RideGpsSample.findOne({ rideId: input.rideId, captainId: input.captainId, clientSampleId: input.clientSampleId }).session(session);
      if (existingSample) {
        if (!isSameGpsSamplePayload({
          clientTimestamp: new Date(existingSample.clientTimestamp), latitude: Number(existingSample.latitude),
          longitude: Number(existingSample.longitude), accuracyM: Number(existingSample.accuracyM),
        }, { clientTimestamp, latitude: point.latitude, longitude: point.longitude, accuracyM: input.accuracyM })) {
          throw new HttpError(409, "A GPS sample ID cannot be reused with a different location payload", "GPS_SAMPLE_ID_REUSED_WITH_DIFFERENT_PAYLOAD");
        }
        if (input.isFinalSample === true && !existingSample.isFinalSample) {
          await RideGpsSample.updateOne({ _id: existingSample._id, isFinalSample: { $ne: true } }, { $set: { isFinalSample: true } }, { session });
        }
        return { accepted: true, duplicate: true, finalSample: input.isFinalSample === true, sampleCount: null, distanceUse: "OPERATIONAL_EVIDENCE_ONLY" };
      }
      const previousAt = ride.gpsLastSampleAt ? new Date(ride.gpsLastSampleAt) : null;
      const previousServerAt = ride.gpsLastServerReceivedAt ? new Date(ride.gpsLastServerReceivedAt) : null;
      if (previousAt && clientTimestamp.getTime() <= previousAt.getTime()) throw new HttpError(409, "Out-of-order GPS sample rejected", "OUT_OF_ORDER_GPS_SAMPLE");
      const minimumSampleIntervalMs = env.rideGpsSampleIntervalSeconds * 1000;
      if (!input.isFinalSample && previousServerAt && now.getTime() - previousServerAt.getTime() < minimumSampleIntervalMs) {
        return { accepted: false, reason: "GPS_SAMPLE_INTERVAL_NOT_REACHED", retryAfterSeconds: Math.ceil((minimumSampleIntervalMs - (now.getTime() - previousServerAt.getTime())) / 1000), distanceUse: "OPERATIONAL_EVIDENCE_ONLY" };
      }

      // V3.1.2 stores GPS coordinates/timestamps as operational evidence only.
      // We deliberately do not aggregate sample-to-sample straight-line segments
      // into a travelled-distance value while the owner defers the fare algorithm.
      const segmentMeters = 0;
      let gapDetected = false;
      if (previousAt && previousServerAt && ride.gpsLastLatitude != null && ride.gpsLastLongitude != null) {
        // Speed and gap checks use server receive time, never a Captain-controlled clock.
        try {
          const segment = calculateValidatedGpsSegment({
            previous: { latitude: Number(ride.gpsLastLatitude), longitude: Number(ride.gpsLastLongitude) },
            current: point,
            previousServerReceivedAt: previousServerAt,
            serverReceivedAt: now,
            previousAccuracyM: Number(ride.gpsLastAccuracyM ?? 0),
            currentAccuracyM: input.accuracyM,
          });
          gapDetected = segment.gapDetected;
        } catch (error: any) {
          if (error?.code !== "GPS_SPEED_JUMP_REJECTED") throw error;
          // Do not store or credit an impossible jump, but permanently flag the
          // track for review so the missing segment cannot be silently ignored.
          ride.gpsHasGap = true;
          await ride.save({ session });
          return { accepted: false, reason: "GPS_SPEED_JUMP_REJECTED", qualityStatus: "REVIEW_REQUIRED" };
        }
      } else {
        if (!ride.pickup || !Number.isFinite(ride.pickup.latitude) || !Number.isFinite(ride.pickup.longitude)) {
          throw new HttpError(409, "Ride pickup location is missing or invalid", "RIDE_PICKUP_INVALID");
        }
        const sinceStartSeconds = Math.max(0, (now.getTime() - new Date(ride.startedAt ?? now).getTime()) / 1000);
        const fromPickup = haversineKm(
          { latitude: Number(ride.pickup.latitude), longitude: Number(ride.pickup.longitude) },
          point,
        ) * 1000;
        const initialSpeedMps = sinceStartSeconds > 0 ? fromPickup / sinceStartSeconds : Number.POSITIVE_INFINITY;
        if (sinceStartSeconds > 120 || fromPickup > 250 || initialSpeedMps > 55) gapDetected = true;
        // This is only a sanity check against an impossible initial jump; it is
        // not converted into a distance contribution.

      }

      await RideGpsSample.create([{
        rideId: ride._id, captainId: input.captainId, clientSampleId: input.clientSampleId,
        clientTimestamp, serverReceivedAt: now, isFinalSample: input.isFinalSample === true, latitude: point.latitude, longitude: point.longitude,
        accuracyM: input.accuracyM, segmentMeters,
      }], { session });
      // Keep the legacy counter at zero; no GPS aggregate is a fare distance.
      ride.gpsDistanceMeters = 0;
      ride.gpsSampleCount = Number(ride.gpsSampleCount ?? 0) + 1;
      ride.gpsLastSampleAt = clientTimestamp;
      ride.gpsLastServerReceivedAt = now;
      ride.gpsLastLatitude = point.latitude;
      ride.gpsLastLongitude = point.longitude;
      ride.gpsLastAccuracyM = input.accuracyM;
      ride.gpsHasGap = Boolean(ride.gpsHasGap) || gapDetected;
      await ride.save({ session });
      return {
        accepted: true, duplicate: false,
        sampleCount: Number(ride.gpsSampleCount),
        qualityStatus: ride.gpsHasGap ? "REVIEW_REQUIRED" : "COLLECTING",
        distanceUse: "OPERATIONAL_EVIDENCE_ONLY",
      };
    });
  } catch (error: any) {
    if (error?.code === 11000) {
      const duplicateResult = await acknowledgeDuplicate();
      if (duplicateResult) return duplicateResult;
    }
    throw error;
  }
}

export async function updateCaptainAvailability(captainId: string, available: boolean) {
  if (available) {
    if (env.captainVehicleCompatibilityMode === "active") {
      const captainProfile = await Captain.findById(captainId).select("vehicleType").lean();
      if (captainProfile?.vehicleType !== "BIKE" && captainProfile?.vehicleType !== "SCOOTY") throw new HttpError(409, "Select Bike or Scooty in your vehicle profile before going online", "CAPTAIN_VEHICLE_TYPE_REQUIRED");
    }
    if (await CaptainSuspension.exists({ captainId, active: true })) {
      throw new HttpError(409, "Suspended Captains cannot go online", "CAPTAIN_SUSPENDED");
    }
    const now = new Date();
    const captain = await Captain.findOneAndUpdate({
      _id: captainId, status: "ACTIVE", activeJobId: null,
      locationUpdatedAt: { $gte: new Date(now.getTime() - env.captainLocationMaxAgeSeconds * 1000) },
      $or: [
        { "dispatchReservation.offerId": null },
        { "dispatchReservation.offerId": { $exists: false } },
        { "dispatchReservation.expiresAt": { $lte: now } },
      ],
    }, { $set: { isAvailable: true, lastIdleStartedAt: now } }, { new: true });
    if (!captain) throw new HttpError(409, "Captain needs a fresh location and no active job or offer reservation to go online", "CAPTAIN_UNAVAILABLE");
    await syncCaptainGeoMembership(captainId).catch(() => undefined);
    return captain;
  }
  const captain = await Captain.findByIdAndUpdate(captainId, { $set: { isAvailable: false, lastIdleStartedAt: null } }, { new: true });
  if (env.captainDispatchV2Mode !== "off") {
    await releaseCaptainDispatchReservation(captainId, "SYSTEM").catch(() => undefined);
  }
  await syncCaptainGeoMembership(captainId).catch(() => undefined);
  return captain;
}

export async function completeRide(rideId: string, captainId: string, options: { allowGpsReview?: boolean } = {}) {
  const completed = await inTransaction(async (session) => {
    const current = await RideBooking.findOne({ _id: rideId, captainId }).session(session);
    if (current?.status === "RIDE_COMPLETED") return current;
    if (!current || current.status !== "RIDE_STARTED") throw new HttpError(409, "Ride cannot be completed from its current state", "INVALID_RIDE_TRANSITION");

    const completedAt = new Date();
    // The ordinary completion path requires an acknowledged final sample. A
    // separate explicit review path is available when the device/network cannot
    // provide one; neither path converts GPS into a final fare or road distance.
    const [latestSample, latestFinalSample] = await Promise.all([
      RideGpsSample.findOne({ rideId: current._id, captainId }).sort({ serverReceivedAt: -1, _id: -1 }).session(session),
      RideGpsSample.findOne({ rideId: current._id, captainId, isFinalSample: true }).sort({ serverReceivedAt: -1, _id: -1 }).session(session),
    ]);
    const finalSampleAssessment = assessFinalGpsSample({
      latestSample: latestSample ? { clientSampleId: latestSample.clientSampleId, serverReceivedAt: latestSample.serverReceivedAt, accuracyM: Number(latestSample.accuracyM) } : null,
      latestFinalSample: latestFinalSample ? { clientSampleId: latestFinalSample.clientSampleId, serverReceivedAt: latestFinalSample.serverReceivedAt, accuracyM: Number(latestFinalSample.accuracyM) } : null,
      now: completedAt, maxAgeSeconds: env.rideGpsMaxAgeSeconds, maxAccuracyMeters: env.rideGpsMaxAccuracyMeters,
    });
    const finalSampleAcknowledged = finalSampleAssessment.acknowledged;
    if (!finalSampleAcknowledged && options.allowGpsReview !== true) {
      throw new HttpError(409, "The Backend has not acknowledged a fresh, accurate final GPS sample. Retry the final GPS upload, or explicitly complete with distance/fare review.", "FINAL_GPS_SAMPLE_NOT_ACKNOWLEDGED", {
        latestSampleAt: latestSample?.serverReceivedAt?.toISOString?.() ?? null,
        requiredSampleIntervalSeconds: env.rideGpsSampleIntervalSeconds,
      });
    }
    const lastSampleAt = current.gpsLastServerReceivedAt ? new Date(current.gpsLastServerReceivedAt) : null;
    const sampleAgeMs = lastSampleAt ? completedAt.getTime() - lastSampleAt.getTime() : Number.POSITIVE_INFINITY;
    const hasFreshSample = Number.isFinite(sampleAgeMs) && sampleAgeMs >= 0 && sampleAgeMs <= env.rideGpsMaxAgeSeconds * 1000;
    const hasGoodAccuracy = Number(current.gpsLastAccuracyM ?? Number.POSITIVE_INFINITY) <= env.rideGpsMaxAccuracyMeters;
    let destinationDistanceMeters: number | null = null;
    const completionPoint = finalSampleAcknowledged && latestFinalSample
      ? { latitude: Number(latestFinalSample.latitude), longitude: Number(latestFinalSample.longitude) }
      : current.gpsLastLatitude != null && current.gpsLastLongitude != null
        ? { latitude: Number(current.gpsLastLatitude), longitude: Number(current.gpsLastLongitude) }
        : null;
    if (completionPoint) {
      if (!current.destination || !Number.isFinite(current.destination.latitude) || !Number.isFinite(current.destination.longitude)) {
        throw new HttpError(409, "Ride destination location is missing or invalid", "RIDE_DESTINATION_INVALID");
      }
      destinationDistanceMeters = haversineKm(
        completionPoint,
        { latitude: Number(current.destination.latitude), longitude: Number(current.destination.longitude) },
      ) * 1000;
    }
    const nearDestination = hasFreshSample && hasGoodAccuracy && destinationDistanceMeters != null &&
      destinationDistanceMeters <= Math.max(env.rideDestinationGeofenceMeters, Number(current.gpsLastAccuracyM ?? 0) * 2);
    if (finalSampleAcknowledged && !nearDestination && options.allowGpsReview !== true) {
      throw new HttpError(409, "The final GPS fix is not within the configured destination-proximity threshold. Retry at the destination or explicitly complete with distance/fare review.", "RIDE_DESTINATION_PROXIMITY_NOT_CONFIRMED", {
        destinationDistanceMeters: destinationDistanceMeters == null ? null : Number(destinationDistanceMeters.toFixed(1)),
        thresholdMeters: Math.max(env.rideDestinationGeofenceMeters, Number(current.gpsLastAccuracyM ?? 0) * 2),
      });
    }

    // V3.1.2 deliberately does not turn raw Captain GPS sample-to-sample
    // straight-line aggregation into road distance or a final fare. GPS is
    // retained only as operational evidence for a separately approved future algorithm.
    current.status = "RIDE_COMPLETED";
    current.completedAt = completedAt;
    current.actualDistanceKm = null;
    current.distanceSource = "UNAVAILABLE";
    current.fareStatus = "REVIEW_REQUIRED";
    current.fareReviewReason = "DISTANCE_FARE_ALGORITHM_DEFERRED";
    current.finalFarePaise = null;
    current.completionGpsCheckedAt = completedAt;
    current.completionGpsFinalSampleAcknowledged = finalSampleAcknowledged;
    current.completionGpsFinalSampleId = finalSampleAcknowledged && latestFinalSample ? latestFinalSample.clientSampleId : null;
    current.completionGpsReviewOverride = options.allowGpsReview === true && (!finalSampleAcknowledged || !nearDestination);
    current.completionGpsDestinationDistanceMeters = destinationDistanceMeters == null ? null : Number(destinationDistanceMeters.toFixed(1));
    current.completionGpsStatus = !hasFreshSample
      ? (lastSampleAt ? "STALE_SAMPLE" : "NOT_AVAILABLE")
      : !hasGoodAccuracy
        ? "LOW_ACCURACY_SAMPLE"
        : current.gpsHasGap
          ? "TRACK_HAS_GAPS"
          : nearDestination
            ? "FRESH_SAMPLE_NEAR_DESTINATION"
            : "FRESH_SAMPLE_AWAY_FROM_DESTINATION";
    await current.save({ session });
    await RideBooking.updateOne({ _id: current._id, status: "RIDE_COMPLETED" }, { $unset: { activeCustomerKey: "" } }, { session });
    await Captain.updateOne({ _id: captainId, activeJobId: current._id }, { $set: { activeJobId: null, isAvailable: true, lastIdleStartedAt: completedAt } }, { session });
    await DurableJob.updateMany(
      { type: "DISPATCH_CAPTAIN_SEARCH", "payload.jobId": String(current._id), status: { $in: ["PENDING", "PROCESSING"] } },
      { $set: { status: "COMPLETED", leaseUntil: null, lastError: "Ride completed before remaining dispatch retry." } },
      { session },
    );
    return current;
  });
  await syncCaptainGeoMembership(captainId).catch(() => undefined);
  return completed;
}

/** Derive the search timeout from configured dispatch offer and retry policies; no new business timeout is invented. */
export function rideSearchExpiryAt(createdAt: Date): Date {
  return calculateRideSearchExpiryAt(createdAt, {
    maxAttempts: env.captainDispatchMaxAttempts,
    offerTtlSeconds: env.captainOfferTtlSeconds,
    normalRetrySeconds: env.captainSearchRetrySeconds,
    escalatedRetrySeconds: env.captainSearchEscalatedRetrySeconds,
  });
}

export async function expireSearchingRide(rideId: string) {
  const result = await inTransaction(async (session) => {
    const ride = await RideBooking.findOne({ _id: rideId, status: "SEARCHING_CAPTAIN", captainId: null }).session(session);
    if (!ride) return { expired: false, skipped: true as const, releasedCaptainIds: [] as string[] };
    const now = new Date();
    if (ride.offerExpiresAt && new Date(ride.offerExpiresAt).getTime() > now.getTime()) {
      return { expired: false, deferUntil: new Date(ride.offerExpiresAt), skipped: false as const, releasedCaptainIds: [] as string[] };
    }
    const expiryAt = rideSearchExpiryAt(new Date(ride.createdAt ?? now));
    if (expiryAt.getTime() > now.getTime()) {
      return { expired: false, deferUntil: expiryAt, skipped: false as const, releasedCaptainIds: [] as string[] };
    }
    const updated = await RideBooking.findOneAndUpdate(
      { _id: ride._id, status: "SEARCHING_CAPTAIN", captainId: null, $or: [{ offerExpiresAt: null }, { offerExpiresAt: { $lte: now } }] },
      { $set: { status: "EXPIRED", offerExpiresAt: null, offeredCaptainIds: [] }, $unset: { activeCustomerKey: "" } },
      { new: true, session },
    );
    if (!updated) return { expired: false, skipped: true as const, releasedCaptainIds: [] as string[] };
    const releasedCaptainIds = await cancelCaptainDispatchOffersForJob({ jobId: String(ride._id), jobType: "BIKE_RIDE", actor: "SYSTEM", reasonCategory: "SYSTEM" }, session);
    await DurableJob.updateMany(
      { type: "DISPATCH_CAPTAIN_SEARCH", "payload.jobId": String(ride._id), status: { $in: ["PENDING", "PROCESSING"] } },
      { $set: { status: "COMPLETED", leaseUntil: null, lastError: "Ride expired after configured dispatch search window." } },
      { session },
    );
    return { expired: true, ride: updated, skipped: false as const, releasedCaptainIds };
  });
  await Promise.all(result.releasedCaptainIds.map((captainId) => syncCaptainGeoMembership(captainId).catch(() => undefined)));
  const { releasedCaptainIds: _released, ...publicResult } = result;
  return publicResult;
}

export async function markRidePaymentByCustomer(rideId: string, customerId: string) {
  return inTransaction(async (session) => {
    const current = await RideBooking.findOne({ _id: rideId, customerId, status: "RIDE_COMPLETED" }).session(session);
    if (!current || current.fareStatus !== "FINAL" || current.finalFarePaise == null) throw new HttpError(409, "Final fare is not available yet; this Ride requires fare review", "RIDE_FARE_REVIEW_REQUIRED");
    if (current.paymentMethod !== "DIRECT_UPI" || !current.assignedCaptainPaymentDestination?.upiId) throw new HttpError(409, "Direct UPI is unavailable for this Ride. Switch to Cash or contact support.", "CAPTAIN_UPI_NOT_AVAILABLE");
    const payment = await RidePayment.findOne({ rideId, customerId, method: "DIRECT_UPI" }).session(session);
    if (payment?.status === "CUSTOMER_MARKED_PAID") return payment;
    if (!payment || payment.status !== "PAYMENT_PENDING") throw new HttpError(409, "Only a pending Direct UPI payment can be marked paid", "INVALID_PAYMENT_TRANSITION");
    const now = new Date();
    payment.status = "CUSTOMER_MARKED_PAID";
    payment.customerMarkedAt = now;
    payment.audit.push({ actorId: customerId as any, actorRole: "CUSTOMER", action: "CUSTOMER_MARKED_PAID", at: now, metadata: { note: "Customer self-reported transfer; not proof of receipt." } } as any);
    await payment.save({ session });
    await RideBooking.updateOne({ _id: rideId, customerId, paymentStatus: "PAYMENT_PENDING" }, { $set: { paymentStatus: "CUSTOMER_MARKED_PAID" } }, { session });
    return payment;
  });
}

export async function changeRidePaymentMethod(rideId: string, customerId: string, method: "CASH" | "DIRECT_UPI") {
  return inTransaction(async (session) => {
    const ride = await RideBooking.findOne({ _id: rideId, customerId, status: "RIDE_COMPLETED", fareStatus: "FINAL" }).session(session);
    if (!ride) throw new HttpError(409, "Payment method cannot be changed for this Ride", "PAYMENT_METHOD_LOCKED");
    if (method === "DIRECT_UPI" && !ride.assignedCaptainPaymentDestination?.upiId) throw new HttpError(409, "The assigned Captain has no saved UPI ID. Cash is the available method.", "CAPTAIN_UPI_NOT_AVAILABLE");
    const payment = await RidePayment.findOneAndUpdate(
      { rideId, customerId, status: "PAYMENT_PENDING" },
      { $set: { method }, $push: { audit: { actorId: customerId, actorRole: "CUSTOMER", action: "PAYMENT_METHOD_CHANGED", at: new Date(), metadata: { method } } } },
      { new: true, session },
    );
    if (!payment) throw new HttpError(409, "Payment method can no longer be changed", "PAYMENT_METHOD_LOCKED");
    await RideBooking.updateOne({ _id: rideId, customerId, paymentStatus: "PAYMENT_PENDING" }, { $set: { paymentMethod: method } }, { session });
    return payment;
  });
}

export async function confirmRidePayment(rideId: string, captainId: string) {
  return inTransaction(async (session) => {
    const ride = await RideBooking.findOne({
      _id: rideId, captainId, status: "RIDE_COMPLETED", fareStatus: "FINAL", finalFarePaise: { $ne: null },
    }).session(session);
    if (!ride) throw new HttpError(409, "Ride fare is not finalized. Payment confirmation is unavailable until fare review is complete.", "RIDE_FARE_REVIEW_REQUIRED");
    const payment = await RidePayment.findOne({ rideId, captainId }).session(session);
    if (!payment) throw new HttpError(404, "This Ride payment is not assigned to this Captain", "RIDE_PAYMENT_NOT_FOUND");
    if (payment.finalFarePaise == null || Number(payment.finalFarePaise) !== Number(ride.finalFarePaise)) {
      throw new HttpError(409, "Ride payment amount does not match the finalized Ride fare", "RIDE_PAYMENT_AMOUNT_MISMATCH");
    }
    if (payment.status === "PAID") return payment;
    if (!(["PAYMENT_PENDING", "CUSTOMER_MARKED_PAID"] as string[]).includes(payment.status)) throw new HttpError(409, "This Ride payment cannot be confirmed in its current state", "INVALID_PAYMENT_TRANSITION");
    const now = new Date();
    payment.status = "PAID";
    payment.confirmedAt = now;
    payment.confirmedBy = captainId as any;
    payment.audit.push({ actorId: captainId as any, actorRole: "CAPTAIN", action: "CAPTAIN_CONFIRMED_RECEIPT", at: now, metadata: {} } as any);
    await payment.save({ session });
    const rideUpdate = await RideBooking.updateOne({ _id: rideId, captainId, paymentStatus: { $in: ["PAYMENT_PENDING", "CUSTOMER_MARKED_PAID"] } }, { $set: { paymentStatus: "PAID", paymentConfirmedAt: now, paymentConfirmedBy: captainId } }, { session });
    if (rideUpdate.modifiedCount !== 1) throw new HttpError(409, "Ride payment state changed; refresh and retry", "INVALID_PAYMENT_TRANSITION");
    await CaptainRideEarning.updateOne(
      { operationKey: `RIDE_PAID:${rideId}` },
      { $setOnInsert: { operationKey: `RIDE_PAID:${rideId}`, rideId, captainId, amountPaise: payment.finalFarePaise, pickupWaitingChargePaise: Number(payment.pickupWaitingChargePaise ?? ride.pickupWaitingChargePaise ?? 0), method: payment.method, paymentConfirmedAt: now } },
      { upsert: true, session, setDefaultsOnInsert: true },
    );
    if (Number(payment.pickupWaitingChargePaise ?? ride.pickupWaitingChargePaise ?? 0) > 0) {
      await RideBooking.updateOne({ _id: rideId, captainId, pickupWaitingChargePostedAt: null }, { $set: { pickupWaitingChargePostedAt: now } }, { session });
    }
    return payment;
  });
}

export async function createRidePaymentDispute(input: {
  rideId: string; customerId: string;
  category: "PAYMENT_NOT_RECEIVED" | "AMOUNT_DISAGREEMENT" | "WRONG_CONFIRMATION" | "DUPLICATE_PAYMENT" | "OTHER";
  description: string;
}) {
  try {
    return await inTransaction(async (session) => {
      const ride = await RideBooking.findOne({ _id: input.rideId, customerId: input.customerId, status: "RIDE_COMPLETED" }).session(session);
      if (!ride) throw new HttpError(404, "Completed Ride not found", "RIDE_NOT_FOUND");
      const payment = await RidePayment.findOne({ rideId: ride._id, customerId: input.customerId }).session(session);
      if (!payment) throw new HttpError(409, "A payment issue can be filed only after a final Ride fare/payment record exists", "RIDE_PAYMENT_NOT_AVAILABLE");
      const existing = await RidePaymentDispute.findOne({ rideId: ride._id }).session(session);
      if (existing) return { payment, dispute: existing, reused: true };
      const dispute = await RidePaymentDispute.create([{
        disputeNumber: `RPD-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`,
        rideId: ride._id, paymentId: payment._id, customerId: input.customerId, captainId: payment.captainId,
        originalPaymentAmountPaise: Number(payment.finalFarePaise), originalPaymentStatus: payment.status,
        originalPaymentConfirmedAt: payment.confirmedAt ?? null, paymentMethod: payment.method,
        category: input.category, description: input.description, status: "OPEN",
        resolutionHistory: [{ status: "OPEN", notes: "Customer reported a payment issue.", actorId: input.customerId, actorRole: "CUSTOMER", at: new Date() }],
      }], { session });
      return { payment, dispute: dispute[0], reused: false };
    });
  } catch (error: any) {
    if (error?.code === 11000) {
      const [payment, dispute] = await Promise.all([
        RidePayment.findOne({ rideId: input.rideId, customerId: input.customerId }).lean(),
        RidePaymentDispute.findOne({ rideId: input.rideId, customerId: input.customerId }).lean(),
      ]);
      if (payment && dispute) return { payment, dispute, reused: true };
    }
    throw error;
  }
}
