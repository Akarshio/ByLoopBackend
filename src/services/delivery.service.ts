import mongoose from "mongoose";
import { Captain, CaptainCollection, CaptainDispatchOffer, CaptainDispatchEvent, CaptainFoodDeliveryEarning, DeliveryJob, DurableJob, FoodOrder, RestaurantOutlet, RideBooking, RestaurantLedgerEntry } from "../models/index.js";
import { HttpError } from "../lib/errors.js";
import { haversineKm } from "../lib/distance.js";
import { hashOtp, safeEqualHex, secureCode, encryptSensitive, decryptSensitive } from "../lib/crypto.js";
import { buildRestaurantWaitingCancelPatch, buildRestaurantWaitingStopPatch, getRestaurantWaitingChargeState, restaurantWaitingChargeOperationKeys } from "../lib/restaurantWaitingChargePolicy.js";
import { inTransaction } from "../lib/transaction.js";
import { env } from "../config/env.js";
import { creditDeliveredFoodOrderIncentives } from "./incentive.service.js";
import { queueRestaurantRankingRefresh } from "./restaurantRanking.service.js";
import { creditRangeUnlockEarning } from "./rangeUnlock.service.js";
import { syncCaptainGeoMembership } from "./captain-geo-membership.service.js";

export async function createDeliveryJobForReadyOrder(orderId: string) {
  return inTransaction(async (session) => {
    const existing = await DeliveryJob.findOne({ foodOrderId: orderId }).select("+restaurantArrivalPinHash +restaurantArrivalPinEncrypted +customerArrivalPinHash +customerArrivalPinEncrypted").session(session);
    if (existing) {
      // Repair legacy jobs only before arrival has been verified. Never rotate an
      // arrival PIN after the Captain has already started the waiting session.
      let resolvedExisting: typeof existing | null = existing;
      const repair: Record<string, unknown> = {};
      if (!existing.waitingStartedAt && existing.waitingStatus !== "ACTIVE" &&
          (!existing.restaurantArrivalPinHash || !existing.restaurantArrivalPinEncrypted)) {
        const arrivalPin = secureCode();
        repair.restaurantArrivalPinHash = hashOtp(String(existing.foodOrderId), "RESTAURANT_ARRIVAL", arrivalPin);
        repair.restaurantArrivalPinEncrypted = encryptSensitive(arrivalPin);
        repair.restaurantArrivalPinAttempts = 0;
      }
      if (existing.status !== "DELIVERED" && existing.status !== "CANCELLED" &&
          !existing.customerArrivalPinVerifiedAt && (!existing.customerArrivalPinHash || !existing.customerArrivalPinEncrypted)) {
        const customerArrivalPin = secureCode();
        repair.customerArrivalPinHash = hashOtp(String(existing.foodOrderId), "FOOD_CUSTOMER_ARRIVAL", customerArrivalPin);
        repair.customerArrivalPinEncrypted = encryptSensitive(customerArrivalPin);
        repair.customerArrivalPinAttempts = 0;
      }
      if (Object.keys(repair).length) {
        const guard: Record<string, unknown> = { _id: existing._id, customerArrivalPinVerifiedAt: null };
        if ("restaurantArrivalPinHash" in repair) Object.assign(guard, { waitingStartedAt: null, waitingStatus: { $ne: "ACTIVE" } });
        await DeliveryJob.updateOne(guard, { $set: repair }, { session });
        resolvedExisting = await DeliveryJob.findById(existing._id)
          .select("+restaurantArrivalPinHash +restaurantArrivalPinEncrypted +customerArrivalPinHash +customerArrivalPinEncrypted")
          .session(session);
        if (!resolvedExisting) throw new HttpError(409, "Delivery job changed during PIN recovery", "DELIVERY_JOB_CHANGED");
      }
      if (existing.status === "SEARCHING_CAPTAIN" && !existing.captainId) {
        await FoodOrder.updateOne({ _id: existing.foodOrderId, orderStatus: "DELIVERY_JOB_CREATED", deliveryAssignmentStatus: { $in: [null, "SEARCHING_CAPTAIN"] } }, { $set: { deliveryAssignmentStatus: "SEARCHING_CAPTAIN", deliveryDispatchGeneration: Number(existing.dispatchGeneration ?? 1) } }, { session });
        const nextAttempt = Number(existing.dispatchAttempt ?? 0) + 1;
        const generation = Number(existing.dispatchGeneration ?? 1);
        const key = `captain-search:FOOD_DELIVERY:${String(existing._id)}:${generation}:${nextAttempt}`;
        await DurableJob.updateOne({ key }, { $setOnInsert: { type: "DISPATCH_CAPTAIN_SEARCH", key, payload: { jobId: String(existing._id), jobType: "FOOD_DELIVERY", dispatchGeneration: generation }, dueAt: existing.offerExpiresAt && new Date(existing.offerExpiresAt).getTime() > Date.now() ? new Date(existing.offerExpiresAt) : new Date(), status: "PENDING" } }, { upsert: true, session });
      }
      return resolvedExisting;
    }
    const order = await FoodOrder.findOne({ _id: orderId, orderStatus: "READY", paymentStatus: "PAID" }).session(session);
    if (!order) return null;
    const outlet = await RestaurantOutlet.findOne({ _id: order.outletId, restaurantId: order.restaurantId, active: true }).session(session);
    if (!outlet) throw new HttpError(409, "The order's original outlet is no longer available", "OUTLET_UNAVAILABLE");
    const address = order.customerAddressSnapshot;
    if (!address || !Number.isFinite(address.latitude) || !Number.isFinite(address.longitude)) {
      throw new HttpError(409, "The order does not contain a valid customer delivery address", "DELIVERY_ADDRESS_INVALID");
    }
    if (!Number.isFinite(outlet.latitude) || !Number.isFinite(outlet.longitude)) {
      throw new HttpError(409, "The restaurant pickup location is invalid", "PICKUP_LOCATION_INVALID");
    }
    const restaurantArrivalPin = secureCode();
    const customerArrivalPin = secureCode();
    const job = await DeliveryJob.findOneAndUpdate({ foodOrderId: order._id }, { $setOnInsert: {
      foodOrderId: order._id, orderNumber: order.orderNumber, customerId: order.customerId, restaurantId: order.restaurantId, outletId: order.outletId,
      pickup: { address: outlet.address, latitude: outlet.latitude, longitude: outlet.longitude, location: { type: "Point", coordinates: [outlet.longitude, outlet.latitude] } },
      drop: { address: address.addressLine, latitude: address.latitude, longitude: address.longitude, location: { type: "Point", coordinates: [address.longitude, address.latitude] } },
      parcelFarePaise: order.parcelFarePaise, customerDeliveryChargePaise: order.customerDeliveryChargePaise, totalCollectionPaise: order.captainCollectionPaise,
      baseCaptainEarningPaise: order.captainCollectionPaise, rangeUnlockFeePaise: Number(order.rangeUnlockFeePaise ?? 0), rangeUnlockEarningPaise: 0,
      totalCaptainEarningPaise: Number(order.captainCollectionPaise) + Number(order.rangeUnlockFeePaise ?? 0), cashToCollectFromCustomerPaise: 0,
      restaurantArrivalPinHash: hashOtp(String(order._id), "RESTAURANT_ARRIVAL", restaurantArrivalPin),
      restaurantArrivalPinEncrypted: encryptSensitive(restaurantArrivalPin), restaurantArrivalPinAttempts: 0,
      customerArrivalPinHash: hashOtp(String(order._id), "FOOD_CUSTOMER_ARRIVAL", customerArrivalPin),
      customerArrivalPinEncrypted: encryptSensitive(customerArrivalPin), customerArrivalPinAttempts: 0,
      waitingStatus: "NOT_STARTED", waitingChargePaise: 0,
      itemSummary: order.items.map((x: any) => ({ name: x.name, quantity: x.quantity })), status: "SEARCHING_CAPTAIN", dispatchGeneration: 1,
    } }, { upsert: true, new: true, session });
    order.orderStatus = "DELIVERY_JOB_CREATED";
    order.deliveryAssignmentStatus = "SEARCHING_CAPTAIN";
    order.deliveryDispatchGeneration = Number(job.dispatchGeneration ?? 1);
    await order.save({ session });
    const nextAttempt = Number(job.dispatchAttempt ?? 0) + 1;
    const generation = Number(job.dispatchGeneration ?? 1);
    const key = `captain-search:FOOD_DELIVERY:${String(job._id)}:${generation}:${nextAttempt}`;
    await DurableJob.updateOne({ key }, { $setOnInsert: { type: "DISPATCH_CAPTAIN_SEARCH", key, payload: { jobId: String(job._id), jobType: "FOOD_DELIVERY", dispatchGeneration: generation }, dueAt: new Date(), status: "PENDING" } }, { upsert: true, session });
    return job;
  });
}

export async function acceptCaptainJob(captainId: string, jobId: string, submittedOfferId?: string) {
  const competingCaptainIds = new Set<string>();
  const accepted = await inTransaction(async (session) => {
    const now = new Date();
    const captainSnapshot = await Captain.findById(captainId).session(session);
    if (!captainSnapshot) throw new HttpError(409, "Captain is not available", "CAPTAIN_UNAVAILABLE");

    const v2Active = env.captainDispatchV2Mode === "active";
    if (v2Active && captainSnapshot.activeJobId && String(captainSnapshot.activeJobId) === String(jobId)) {
      const acceptedOffer = await CaptainDispatchOffer.findOne({ captainId, jobId, status: "ACCEPTED", ...(submittedOfferId ? { offerId: submittedOfferId } : {}) }).session(session);
      if (acceptedOffer) {
        const existing = acceptedOffer.jobType === "FOOD_DELIVERY"
          ? await DeliveryJob.findOne({ _id: jobId, captainId }).session(session)
          : await RideBooking.findOne({ _id: jobId, captainId }).session(session);
        if (existing) return { jobType: acceptedOffer.jobType, job: existing };
      }
    }
    let offer: any = null;
    let effectiveOfferId = submittedOfferId;
    if (v2Active) {
      const reservation = captainSnapshot.dispatchReservation as any;
      if (!effectiveOfferId && String(reservation?.jobId ?? "") === String(jobId)) effectiveOfferId = reservation?.offerId ?? undefined;
      if (!effectiveOfferId || String(reservation?.offerId ?? "") !== effectiveOfferId || String(reservation?.jobId ?? "") !== String(jobId) || !reservation?.expiresAt || new Date(reservation.expiresAt).getTime() <= now.getTime()) {
        throw new HttpError(409, "This Captain offer is expired or no longer reserved", "DISPATCH_OFFER_EXPIRED");
      }
      offer = await CaptainDispatchOffer.findOne({
        offerId: effectiveOfferId, captainId, jobId,
        status: { $in: ["OFFERED", "VIEWED"] }, expiresAt: { $gt: now },
      }).session(session);
      if (!offer) throw new HttpError(409, "This Captain offer is expired or no longer available", "DISPATCH_OFFER_EXPIRED");
    }

    // A retry after the transaction committed returns the same assignment.
    if (captainSnapshot.activeJobId && String(captainSnapshot.activeJobId) === String(jobId)) {
      if (!v2Active) throw new HttpError(409, "Captain already has an active job", "CAPTAIN_UNAVAILABLE");
      if (offer?.status === "ACCEPTED") {
        const existing = offer.jobType === "FOOD_DELIVERY"
          ? await DeliveryJob.findOne({ _id: jobId, captainId }).session(session)
          : await RideBooking.findOne({ _id: jobId, captainId }).session(session);
        if (existing) return { jobType: offer.jobType, job: existing };
      }
      throw new HttpError(409, "Captain already has an active job", "CAPTAIN_UNAVAILABLE");
    }

    const captain = await Captain.findOne({
      _id: captainId, status: "ACTIVE", isAvailable: true, activeJobId: null,
      locationUpdatedAt: { $gte: new Date(now.getTime() - env.captainLocationMaxAgeSeconds * 1000) },
    }).session(session);
    if (!captain) throw new HttpError(409, "Captain is not available or location is stale", "CAPTAIN_UNAVAILABLE");
    if (await (await import("../models/index.js")).CaptainSuspension.exists({ captainId, active: true }).session(session)) {
      throw new HttpError(409, "Suspended Captains cannot accept jobs", "CAPTAIN_SUSPENDED");
    }

    const expectedReservation = v2Active ? { "dispatchReservation.offerId": effectiveOfferId, "dispatchReservation.jobId": new mongoose.Types.ObjectId(jobId) } : {};
    const assignCaptain = async (jobDocument: any) => {
      const updatedCaptain = await Captain.updateOne({
        _id: captainId, status: "ACTIVE", isAvailable: true, activeJobId: null,
        locationUpdatedAt: { $gte: new Date(Date.now() - env.captainLocationMaxAgeSeconds * 1000) },
        ...expectedReservation,
      }, {
        $set: { isAvailable: false, activeJobId: jobDocument._id, lastIdleStartedAt: null },
        ...(v2Active ? { $unset: { dispatchReservation: "" } } : {}),
      }, { session });
      if (updatedCaptain.modifiedCount !== 1) throw new HttpError(409, "Captain became unavailable", "CAPTAIN_UNAVAILABLE");
    };
    const finalizeOffer = async () => {
      if (!v2Active || !offer) return;
      const updated = await CaptainDispatchOffer.updateOne({ _id: offer._id, status: { $in: ["OFFERED", "VIEWED"] }, expiresAt: { $gt: now } }, { $set: { status: "ACCEPTED", acceptedAt: now } }, { session });
      if (updated.modifiedCount !== 1) throw new HttpError(409, "Offer was already consumed", "DISPATCH_OFFER_EXPIRED");
      await CaptainDispatchEvent.updateOne({ eventId: `${effectiveOfferId}:accepted` }, { $setOnInsert: {
        eventId: `${effectiveOfferId}:accepted`, eventType: "ACCEPTED", offerId: effectiveOfferId,
        jobId, jobType: offer.jobType, captainId, actor: "CAPTAIN",
      } }, { upsert: true, session });
      // A job can have a small offer wave. Once one Captain accepts, cancel
      // every competing offer and release each matching reservation in this
      // same transaction so those Captains can receive future work.
      const competitors = await CaptainDispatchOffer.find({
        jobId: offer.jobId, jobType: offer.jobType, offerId: { $ne: effectiveOfferId },
        status: { $in: ["OFFERED", "VIEWED"] },
      }).session(session).select("offerId captainId jobId jobType").lean();
      for (const competing of competitors as any[]) {
        const released = await Captain.updateOne({
          _id: competing.captainId, "dispatchReservation.offerId": competing.offerId, activeJobId: null,
        }, { $unset: { dispatchReservation: "" }, $set: { lastIdleStartedAt: now } }, { session });
        if (released.modifiedCount === 1) {
          competingCaptainIds.add(String(competing.captainId));
          await CaptainDispatchEvent.updateOne({ eventId: `idle-start:${competing.offerId}` }, { $setOnInsert: {
            eventId: `idle-start:${competing.offerId}`, eventType: "IDLE_STARTED", offerId: competing.offerId,
            jobId: competing.jobId, jobType: competing.jobType, captainId: competing.captainId, actor: "SYSTEM",
          } }, { upsert: true, session });
        }
        const cancelled = await CaptainDispatchOffer.updateOne({ _id: competing._id, status: { $in: ["OFFERED", "VIEWED"] } }, { $set: { status: "CANCELLED" } }, { session });
        if (cancelled.modifiedCount === 1) {
          await CaptainDispatchEvent.updateOne({ eventId: `${competing.offerId}:cancelled:job-assigned` }, { $setOnInsert: {
            eventId: `${competing.offerId}:cancelled:job-assigned`, eventType: "CANCELLED_BY_SYSTEM",
            offerId: competing.offerId, jobId: competing.jobId, jobType: competing.jobType,
            captainId: competing.captainId, actor: "SYSTEM", reasonCategory: "SYSTEM",
            metadata: { reason: "JOB_ASSIGNED_TO_ANOTHER_CAPTAIN" },
          } }, { upsert: true, session });
        }
      }
      // Clean up any legacy live offers for the accepting Captain as well.
      await CaptainDispatchOffer.updateMany({ captainId, offerId: { $ne: effectiveOfferId }, status: { $in: ["OFFERED", "VIEWED"] } }, { $set: { status: "CANCELLED" } }, { session });
    };

    if (!v2Active || offer?.jobType === "FOOD_DELIVERY") {
      const delivery = await DeliveryJob.findOneAndUpdate({ _id: jobId, status: "SEARCHING_CAPTAIN", captainId: null, offeredCaptainIds: captainId, offerExpiresAt: { $gt: now } }, { $set: { status: "CAPTAIN_ASSIGNED", captainId, assignedAt: now } }, { new: true, session });
      if (delivery) {
        await FoodOrder.updateOne({ _id: delivery.foodOrderId, orderStatus: "DELIVERY_JOB_CREATED", deliveryAssignmentStatus: { $in: [null, "SEARCHING_CAPTAIN"] } }, { $set: { deliveryAssignmentStatus: "CAPTAIN_ASSIGNED", deliveryDispatchGeneration: Number(delivery.dispatchGeneration ?? 1) } }, { session });
        await assignCaptain(delivery);
        await finalizeOffer();
        return { jobType: "FOOD_DELIVERY", job: delivery };
      }
    }

    if (!v2Active || offer?.jobType === "BIKE_RIDE") {
      const ride = await RideBooking.findOneAndUpdate(
        { _id: jobId, status: "SEARCHING_CAPTAIN", captainId: null, offeredCaptainIds: captainId, offerExpiresAt: { $gt: now } },
        { $set: {
          status: "CAPTAIN_ACCEPTED", captainId, assignedAt: now,
          assignedCaptainPaymentDestination: { upiId: captain.upiId ?? null, upiQrUrl: captain.upiQrUrl ?? null, capturedAt: now },
        } },
        { new: true, session },
      ).select("-pickupCodeHash -pickupCodeEncrypted -pickupCodeAttempts -pickupArrivalPinHash -pickupArrivalPinEncrypted -pickupArrivalPinAttempts -activeCustomerKey -gpsDistanceMeters -gpsSampleCount -gpsLastSampleAt -gpsLastServerReceivedAt -gpsLastLatitude -gpsLastLongitude -gpsLastAccuracyM -gpsHasGap -fareSnapshot -offeredCaptainIds -declinedCaptainIds");
      if (ride) {
        await assignCaptain(ride);
        await finalizeOffer();
        return { jobType: "BIKE_RIDE", job: ride };
      }
    }
    throw new HttpError(409, "This job offer has expired or was not assigned to this Captain", "JOB_OFFER_EXPIRED");
  });
  if (env.captainDispatchV2Mode === "active") {
    await syncCaptainGeoMembership(captainId).catch(() => undefined);
    await Promise.all([...competingCaptainIds].map((id) => syncCaptainGeoMembership(id).catch(() => undefined)));
  }
  return accepted;
}

export async function listNearbyCaptainJobs(captainId: string) {
  const captain = await Captain.findOne({ _id: captainId, status: "ACTIVE", isAvailable: true, activeJobId: null, locationUpdatedAt: { $gte: new Date(Date.now() - env.captainLocationMaxAgeSeconds * 1000) } });
  if (!captain?.location?.coordinates?.length) throw new HttpError(409, "Update your current location before searching for jobs", "CAPTAIN_LOCATION_REQUIRED");
  const [longitude, latitude] = captain.location.coordinates;
  if (typeof latitude !== "number" || !Number.isFinite(latitude) || typeof longitude !== "number" || !Number.isFinite(longitude)) {
    throw new HttpError(409, "Your current location is invalid", "CAPTAIN_LOCATION_INVALID");
  }
  const filter = { status: "SEARCHING_CAPTAIN", captainId: null, offeredCaptainIds: captain._id, offerExpiresAt: { $gt: new Date() } };
  const [deliveryJobs, rides] = await Promise.all([
    DeliveryJob.find(filter).limit(50).lean(),
    RideBooking.find(filter).select("-pickupCodeHash -pickupCodeEncrypted -pickupCodeAttempts -pickupArrivalPinHash -pickupArrivalPinEncrypted -pickupArrivalPinAttempts -activeCustomerKey -gpsDistanceMeters -gpsSampleCount -gpsLastSampleAt -gpsLastServerReceivedAt -gpsLastLatitude -gpsLastLongitude -gpsLastAccuracyM -gpsHasGap -fareSnapshot -offeredCaptainIds -declinedCaptainIds").limit(50).lean(),
  ]);
  const deliveryIds = new Set(deliveryJobs.map((job: any) => String(job._id)));
  let jobsWithOfferIds: Array<{ job: any; jobType: "FOOD_DELIVERY" | "BIKE_RIDE"; offerId?: string }> = [
    ...deliveryJobs.map((job: any) => ({ job, jobType: "FOOD_DELIVERY" as const })),
    ...rides.map((job: any) => ({ job, jobType: "BIKE_RIDE" as const })),
  ];
  if (env.captainDispatchV2Mode === "active") {
    const reservationOfferId = String((captain as any).dispatchReservation?.offerId ?? "");
    const offers = reservationOfferId ? await CaptainDispatchOffer.find({
      captainId, offerId: reservationOfferId, status: { $in: ["OFFERED", "VIEWED"] }, expiresAt: { $gt: new Date() },
    }).select("offerId jobId jobType expiresAt").lean() : [];
    const offerMap = new Map(offers.map((offer: any) => [`${offer.jobType}:${String(offer.jobId)}`, offer.offerId]));
    jobsWithOfferIds = jobsWithOfferIds.map(({ job, jobType }) => ({ job, jobType, offerId: offerMap.get(`${jobType}:${String(job._id)}`) }))
      .filter(({ offerId }) => Boolean(offerId));
  } else {
    jobsWithOfferIds = jobsWithOfferIds.map(({ job, jobType }) => ({ job, jobType }));
  }

  const current = { latitude, longitude };
  const format = (job: any, jobType: "FOOD_DELIVERY" | "BIKE_RIDE", pickup: any) => {
    if (!pickup || !Number.isFinite(pickup.latitude) || !Number.isFinite(pickup.longitude)) {
      throw new HttpError(409, "A job has no valid pickup location", "PICKUP_LOCATION_INVALID");
    }
    return { ...job, jobType, distanceToPickupKm: Number(haversineKm(current, { latitude: pickup.latitude, longitude: pickup.longitude }).toFixed(2)) };
  };
  return jobsWithOfferIds.map(({ job, jobType, offerId }) => ({
    ...format(job, jobType, job.pickup),
    ...(offerId ? { offerId } : {}),
  })).sort((a, b) => a.distanceToPickupKm - b.distanceToPickupKm);
}

export async function verifyRestaurantArrivalPin(deliveryJobId: string, captainId: string, arrivalPin: string) {
  if (!/^\d{4}$/.test(arrivalPin)) throw new HttpError(400, "Restaurant arrival PIN must be four digits", "INVALID_RESTAURANT_ARRIVAL_PIN");
  const snapshot = await DeliveryJob.findOne({ _id: deliveryJobId, captainId }).select("+restaurantArrivalPinHash restaurantArrivalPinAttempts status waitingStartedAt restaurantArrivalPinVerifiedAt");
  if (!snapshot) throw new HttpError(404, "Delivery job not found for this Captain", "DELIVERY_JOB_NOT_FOUND");
  if (snapshot.restaurantArrivalPinVerifiedAt || (snapshot.waitingStartedAt && ["ARRIVED_AT_RESTAURANT", "PICKUP_PAYMENT_CONFIRMED", "OUT_FOR_DELIVERY", "DELIVERED"].includes(snapshot.status))) return snapshot;
  if (snapshot.status !== "CAPTAIN_ARRIVING" || !snapshot.restaurantArrivalPinHash) throw new HttpError(409, "Delivery job is not ready for restaurant arrival verification", "INVALID_DELIVERY_TRANSITION");
  if (Number(snapshot.restaurantArrivalPinAttempts ?? 0) >= 5) throw new HttpError(429, "Too many restaurant arrival PIN attempts", "RESTAURANT_ARRIVAL_PIN_ATTEMPTS_EXCEEDED");
  const suppliedHash = hashOtp(String(snapshot.foodOrderId), "RESTAURANT_ARRIVAL", arrivalPin);
  if (!safeEqualHex(snapshot.restaurantArrivalPinHash, suppliedHash)) {
    const attempt = await DeliveryJob.updateOne({ _id: snapshot._id, status: "CAPTAIN_ARRIVING", restaurantArrivalPinAttempts: { $lt: 5 } }, { $inc: { restaurantArrivalPinAttempts: 1 } });
    if (attempt.modifiedCount !== 1) throw new HttpError(429, "Too many restaurant arrival PIN attempts", "RESTAURANT_ARRIVAL_PIN_ATTEMPTS_EXCEEDED");
    throw new HttpError(400, "Restaurant arrival PIN is incorrect", "RESTAURANT_ARRIVAL_PIN_INVALID");
  }
  return inTransaction(async session => {
    const job = await DeliveryJob.findOne({ _id: snapshot._id, captainId, status: "CAPTAIN_ARRIVING", waitingStartedAt: null, restaurantArrivalPinVerifiedAt: null }).select("+restaurantArrivalPinHash").session(session);
    if (!job || !safeEqualHex(String(job.restaurantArrivalPinHash ?? ""), suppliedHash)) throw new HttpError(409, "Restaurant arrival was already verified or the job changed", "INVALID_DELIVERY_TRANSITION");
    const verifiedAt = new Date();
    job.status = "ARRIVED_AT_RESTAURANT"; job.arrivedAt = verifiedAt; job.restaurantArrivalPinVerifiedAt = verifiedAt; job.waitingStartedAt = verifiedAt; job.waitingStatus = "ACTIVE";
    await job.save({ session });
    return job;
  });
}

export function restaurantArrivalPinForStaff(encryptedPin?: string | null) {
  if (!encryptedPin) return null;
  // Callers must enforce outlet authorization and the one-time CAPTAIN_ARRIVING
  // disclosure policy before decrypting this value for a Restaurant response.
  return decryptSensitive(encryptedPin);
}

export function customerArrivalPinForCustomer(encryptedPin?: string | null) {
  if (!encryptedPin) return null;
  return decryptSensitive(encryptedPin);
}

export async function ensureCustomerArrivalPin(deliveryJobId: string, customerId: string) {
  return inTransaction(async (session) => {
    const job = await DeliveryJob.findOne({ _id: deliveryJobId, customerId, status: "OUT_FOR_DELIVERY", customerArrivalPinVerifiedAt: null })
      .select("+customerArrivalPinHash +customerArrivalPinEncrypted").session(session);
    if (!job) throw new HttpError(404, "Active delivery job not found", "DELIVERY_JOB_NOT_FOUND");
    if (!job.customerArrivalPinHash || !job.customerArrivalPinEncrypted) {
      const pin = secureCode();
      job.customerArrivalPinHash = hashOtp(String(job.foodOrderId), "FOOD_CUSTOMER_ARRIVAL", pin);
      job.customerArrivalPinEncrypted = encryptSensitive(pin);
      job.customerArrivalPinAttempts = 0;
      await job.save({ session });
    }
    return { job, customerArrivalPin: customerArrivalPinForCustomer(job.customerArrivalPinEncrypted) };
  });
}

export async function verifyCustomerArrivalPin(deliveryJobId: string, captainId: string, arrivalPin: string) {
  if (!/^\d{4}$/.test(arrivalPin)) throw new HttpError(400, "Customer arrival PIN must be four digits", "INVALID_CUSTOMER_ARRIVAL_PIN");
  const snapshot = await DeliveryJob.findOne({ _id: deliveryJobId, captainId, status: "OUT_FOR_DELIVERY" })
    .select("+customerArrivalPinHash customerArrivalPinAttempts customerArrivalPinVerifiedAt foodOrderId customerId");
  if (!snapshot) throw new HttpError(404, "Active delivery job not found for this Captain", "DELIVERY_JOB_NOT_FOUND");
  if (snapshot.customerArrivalPinVerifiedAt) throw new HttpError(409, "Customer arrival PIN has already been used", "CUSTOMER_ARRIVAL_PIN_ALREADY_USED");
  if (!snapshot.customerArrivalPinHash) throw new HttpError(409, "Customer arrival PIN is unavailable", "CUSTOMER_ARRIVAL_PIN_UNAVAILABLE");
  if (Number(snapshot.customerArrivalPinAttempts ?? 0) >= 5) throw new HttpError(429, "Too many Customer arrival PIN attempts", "CUSTOMER_ARRIVAL_PIN_ATTEMPTS_EXCEEDED");
  const suppliedHash = hashOtp(String(snapshot.foodOrderId), "FOOD_CUSTOMER_ARRIVAL", arrivalPin);
  if (!safeEqualHex(snapshot.customerArrivalPinHash, suppliedHash)) {
    const attempt = await DeliveryJob.updateOne({ _id: snapshot._id, captainId, status: "OUT_FOR_DELIVERY", customerArrivalPinVerifiedAt: null, customerArrivalPinAttempts: { $lt: 5 } }, { $inc: { customerArrivalPinAttempts: 1 } });
    if (attempt.modifiedCount !== 1) throw new HttpError(429, "Too many Customer arrival PIN attempts", "CUSTOMER_ARRIVAL_PIN_ATTEMPTS_EXCEEDED");
    throw new HttpError(400, "Customer arrival PIN is incorrect", "CUSTOMER_ARRIVAL_PIN_INVALID");
  }
  return inTransaction(async (session) => {
    const job = await DeliveryJob.findOne({ _id: snapshot._id, captainId, status: "OUT_FOR_DELIVERY", customerArrivalPinVerifiedAt: null, customerArrivalPinAttempts: { $lt: 5 } })
      .select("+customerArrivalPinHash").session(session);
    const order = await FoodOrder.findOne({ _id: snapshot.foodOrderId, customerId: snapshot.customerId, orderStatus: "OUT_FOR_DELIVERY", paymentStatus: "PAID" }).session(session);
    if (!job || !order || !safeEqualHex(String(job.customerArrivalPinHash ?? ""), suppliedHash)) {
      throw new HttpError(409, "Customer arrival PIN is no longer valid for this delivery", "CUSTOMER_ARRIVAL_PIN_INVALID");
    }
    job.customerArrivalPinVerifiedAt = new Date();
    await job.save({ session });
    return job;
  });
}

export async function getDeliveryWaitingSnapshot(deliveryJobId: string, captainId?: string, outletId?: string) {
  const filter: Record<string, unknown> = { _id: deliveryJobId };
  if (captainId) filter.captainId = captainId;
  if (outletId) filter.outletId = outletId;
  const job = await DeliveryJob.findOne(filter).select("waitingStartedAt waitingStoppedAt waitingElapsedSeconds waitingChargeableMinutes waitingChargePaise waitingStatus status pickedUpAt restaurantId outletId captainId").lean();
  if (!job) throw new HttpError(404, "Delivery job not found", "DELIVERY_JOB_NOT_FOUND");
  const waiting = job.waitingStatus === "CANCELLED"
    ? { status: "CANCELLED", waitingStartedAt: job.waitingStartedAt ?? null, waitingStoppedAt: job.waitingStoppedAt ?? null, elapsedSeconds: Number(job.waitingElapsedSeconds ?? 0), chargeableMinutes: 0, waitingChargePaise: 0, freeSecondsRemaining: 0 }
    : getRestaurantWaitingChargeState(job.waitingStartedAt, job.waitingStoppedAt);
  return { ...waiting, chargeRatePaisePerStartedMinute: 150, freeGraceSeconds: 180, final: Boolean(job.waitingStoppedAt), pickupConfirmedAt: job.pickedUpAt ?? null };
}

export async function cancelWaitingSessionBeforePickup(deliveryJobId: string, session: any) {
  const job = await DeliveryJob.findById(deliveryJobId).session(session);
  if (!job || job.pickedUpAt || job.waitingStatus === "STOPPED") return job;
  Object.assign(job, buildRestaurantWaitingCancelPatch(job.waitingStartedAt, new Date()));
  await job.save({ session });
  return job;
}

export async function submitCaptainCollection(input: { captainId: string; deliveryJobId: string; method: "CASH" | "CAPTAIN_UPI"; utr?: string }) {
  return inTransaction(async (session) => {
    const job = await DeliveryJob.findOne({ _id: input.deliveryJobId, captainId: input.captainId, status: "ARRIVED_AT_RESTAURANT" }).session(session);
    if (!job) throw new HttpError(409, "Captain must arrive at the restaurant before recording collection", "INVALID_DELIVERY_TRANSITION");
    const existing = await CaptainCollection.findOne({ deliveryJobId: job._id }).session(session);
    if (existing) return existing;
    if (input.method === "CAPTAIN_UPI") {
      const captain = await Captain.findById(input.captainId).session(session);
      if (!captain?.upiId) throw new HttpError(422, "Register a personal UPI ID before accepting UPI collection", "CAPTAIN_UPI_NOT_CONFIGURED");
    }
    const collectionRows = await CaptainCollection.create([{
      deliveryJobId: job._id, foodOrderId: job.foodOrderId, captainId: input.captainId, restaurantId: job.restaurantId, outletId: job.outletId,
      baseParcelFarePaise: job.parcelFarePaise, customerDeliveryChargePaise: job.customerDeliveryChargePaise,
      totalDuePaise: job.totalCollectionPaise, method: input.method, utr: input.utr?.slice(0, 80), captainConfirmedAt: new Date(), status: "CAPTAIN_CONFIRMED",
    }], { session });
    const collection = collectionRows[0];
    if (!collection) throw new HttpError(500, "Captain collection could not be created", "COLLECTION_CREATION_FAILED");
    await DeliveryJob.updateOne({ _id: job._id }, { $set: { collectionId: collection._id } }, { session });
    return collection;
  });
}

export async function confirmRestaurantCollection(deliveryJobId: string, outletId: string, confirmedAmountPaise: number) {
  return inTransaction(async (session) => {
    const job = await DeliveryJob.findOne({ _id: deliveryJobId, outletId, status: { $in: ["ARRIVED_AT_RESTAURANT", "PICKUP_PAYMENT_CONFIRMED"] } }).session(session);
    if (!job) throw new HttpError(404, "Pickup job not found", "DELIVERY_JOB_NOT_FOUND");
    if (confirmedAmountPaise !== job.totalCollectionPaise) throw new HttpError(409, "Confirmed collection amount does not match the order ledger", "COLLECTION_AMOUNT_MISMATCH", { expectedPaise: job.totalCollectionPaise });
    const collection = await CaptainCollection.findOne({ deliveryJobId: job._id }).session(session);
    if (job.status === "PICKUP_PAYMENT_CONFIRMED" && collection?.status === "SETTLED") return collection;
    if (!collection || !collection.captainConfirmedAt) throw new HttpError(409, "Captain collection confirmation is required first", "CAPTAIN_CONFIRMATION_REQUIRED");
    const settledAt = new Date();
    collection.restaurantConfirmedAt = settledAt; collection.status = "SETTLED"; collection.settledAt = settledAt; await collection.save({ session });
    await RestaurantLedgerEntry.create([{
      operationKey: `captain-collection:${String(collection._id)}:settled`, eventType: "CAPTAIN_COLLECTION_SETTLED",
      restaurantId: collection.restaurantId, outletId: collection.outletId, foodOrderId: collection.foodOrderId,
      deliveryJobId: job._id, captainCollectionId: collection._id, captainId: collection.captainId,
      amountPaise: collection.totalDuePaise, parcelFarePaise: collection.baseParcelFarePaise,
      customerDeliveryChargePaise: collection.customerDeliveryChargePaise, captainCollectionPaise: collection.totalDuePaise,
      collectionMethod: collection.method, captainConfirmedAt: collection.captainConfirmedAt,
      restaurantConfirmedAt: settledAt, settledAt,
    }], { session });
    if (Number(collection.baseParcelFarePaise) > 0) {
      await RestaurantLedgerEntry.create([{
        operationKey: `captain-collection:${String(collection._id)}:parcel-liability`, eventType: "RESTAURANT_PARCEL_FARE_LIABILITY",
        restaurantId: collection.restaurantId, outletId: collection.outletId, foodOrderId: collection.foodOrderId,
        deliveryJobId: job._id, captainCollectionId: collection._id, captainId: collection.captainId,
        amountPaise: collection.baseParcelFarePaise, parcelFarePaise: collection.baseParcelFarePaise,
        customerDeliveryChargePaise: collection.customerDeliveryChargePaise, captainCollectionPaise: collection.totalDuePaise,
        collectionMethod: collection.method, captainConfirmedAt: collection.captainConfirmedAt,
        restaurantConfirmedAt: settledAt, settledAt,
      }], { session });
    }
    await DeliveryJob.updateOne({ _id: job._id }, { $set: { status: "PICKUP_PAYMENT_CONFIRMED", pickupPaidAt: settledAt } }, { session });
    return collection;
  });
}

export async function verifyPickupCode(orderId: string, customerId: string, code: string) {
  const order = await FoodOrder.findOne({ _id: orderId, customerId, orderStatus: "OUT_FOR_DELIVERY", paymentStatus: "PAID" });
  if (!order) throw new HttpError(404, "Active delivered order not found", "ORDER_NOT_FOUND");
  const delivery = await DeliveryJob.findOne({ foodOrderId: order._id, customerId, status: "OUT_FOR_DELIVERY", customerArrivalPinVerifiedAt: { $ne: null } }).select("_id");
  if (!delivery) throw new HttpError(409, "Customer arrival PIN must be verified before delivery completion", "CUSTOMER_ARRIVAL_NOT_VERIFIED");
  if (!/^\d{4}$/.test(code)) throw new HttpError(400, "Pickup code must be four digits", "INVALID_PICKUP_CODE");
  if (Number(order.pickupCodeAttempts ?? 0) >= 5) throw new HttpError(429, "Too many handover code attempts", "PICKUP_CODE_ATTEMPTS_EXCEEDED");
  const supplied = hashOtp(customerId, "FOOD_PICKUP", code);
  if (!safeEqualHex(order.pickupCodeHash, supplied)) {
    const attempt = await FoodOrder.findOneAndUpdate({ _id: order._id, pickupCodeAttempts: { $lt: 5 } }, { $inc: { pickupCodeAttempts: 1 } }, { new: true });
    if (!attempt) throw new HttpError(429, "Too many handover code attempts", "PICKUP_CODE_ATTEMPTS_EXCEEDED");
    throw new HttpError(400, "The four-digit handover code is incorrect", "PICKUP_CODE_INVALID");
  }
  return { orderId: String(order._id), suppliedHash: supplied };
}

export async function markDeliveryPickedUp(deliveryJobId: string, captainId: string) {
  return inTransaction(async session => {
    const job = await DeliveryJob.findOne({ _id: deliveryJobId, captainId, status: { $in: ["PICKUP_PAYMENT_CONFIRMED", "OUT_FOR_DELIVERY"] } }).session(session);
    if (!job) throw new HttpError(409, "Pickup payment must be confirmed by both parties first", "PICKUP_SETTLEMENT_REQUIRED");
    // A retry after the committed pickup returns the original result without reposting either ledger side.
    if (job.status === "OUT_FOR_DELIVERY" && job.pickedUpAt) return job;
    const order = await FoodOrder.findOne({ _id: job.foodOrderId, orderStatus: "DELIVERY_JOB_CREATED", paymentStatus: "PAID" }).session(session);
    if (!order) throw new HttpError(409, "Food order is not ready for pickup", "INVALID_ORDER_TRANSITION");
    if (job.waitingStatus !== "ACTIVE" || !job.waitingStartedAt) throw new HttpError(409, "Restaurant arrival PIN must be verified before pickup", "RESTAURANT_ARRIVAL_NOT_VERIFIED");
    const pickedUpAt = new Date();
    const waiting = buildRestaurantWaitingStopPatch(job.waitingStartedAt, pickedUpAt);
    Object.assign(job, waiting);
    job.status = "OUT_FOR_DELIVERY"; job.pickedUpAt = pickedUpAt;
    job.totalCaptainEarningPaise = Number(job.baseCaptainEarningPaise ?? job.totalCollectionPaise ?? 0) + Math.max(Number(job.rangeUnlockFeePaise ?? 0), Number(job.rangeUnlockEarningPaise ?? 0)) + waiting.waitingChargePaise;
    order.orderStatus = "OUT_FOR_DELIVERY";
    await job.save({ session }); await order.save({ session });
    if (waiting.waitingChargePaise > 0) {
      const operationKeys = restaurantWaitingChargeOperationKeys(String(job._id));
      await RestaurantLedgerEntry.create([{
        operationKey: operationKeys.restaurantDebit, eventType: "RESTAURANT_WAITING_CHARGE_DEBIT",
        restaurantId: job.restaurantId, outletId: job.outletId, foodOrderId: job.foodOrderId, deliveryJobId: job._id, captainId: job.captainId,
        amountPaise: waiting.waitingChargePaise, waitingChargePaise: waiting.waitingChargePaise,
        parcelFarePaise: Number(job.parcelFarePaise ?? 0), customerDeliveryChargePaise: Number(job.customerDeliveryChargePaise ?? 0), captainCollectionPaise: Number(job.totalCollectionPaise ?? 0),
        waitingStartedAt: job.waitingStartedAt, waitingStoppedAt: pickedUpAt, waitingElapsedSeconds: waiting.waitingElapsedSeconds, waitingChargeableMinutes: waiting.waitingChargeableMinutes,
      }], { session });
      await CaptainFoodDeliveryEarning.create([{
        operationKey: operationKeys.captainCredit, deliveryJobId: job._id, foodOrderId: job.foodOrderId,
        captainId: job.captainId, restaurantId: job.restaurantId, outletId: job.outletId, eventType: "RESTAURANT_WAITING_CHARGE",
        amountPaise: waiting.waitingChargePaise, waitingStartedAt: job.waitingStartedAt, waitingStoppedAt: pickedUpAt,
        elapsedSeconds: waiting.waitingElapsedSeconds, chargeableMinutes: waiting.waitingChargeableMinutes, earnedAt: pickedUpAt,
      }], { session });
    }
    return job;
  });
}

export async function completeFoodDelivery(deliveryJobId: string, captainId: string, pickupCode: string) {
  const assigned = await DeliveryJob.findOne({ _id: deliveryJobId, captainId, status: "OUT_FOR_DELIVERY" });
  if (!assigned) throw new HttpError(409, "Delivery job is not out for delivery", "INVALID_DELIVERY_TRANSITION");
  const verified = await verifyPickupCode(String(assigned.foodOrderId), String(assigned.customerId), pickupCode);
  const completedJob = await inTransaction(async (session) => {
    const job = await DeliveryJob.findOne({ _id: deliveryJobId, captainId, status: "OUT_FOR_DELIVERY" }).session(session);
    const order = await FoodOrder.findOne({ _id: assigned.foodOrderId, customerId: assigned.customerId, orderStatus: "OUT_FOR_DELIVERY", paymentStatus: "PAID" }).session(session);
    if (!job || !order) throw new HttpError(409, "Delivery state changed while verifying handover", "INVALID_DELIVERY_TRANSITION");
    if (!job.customerArrivalPinVerifiedAt) throw new HttpError(409, "Customer arrival PIN must be verified before delivery completion", "CUSTOMER_ARRIVAL_NOT_VERIFIED");
    if (Number(order.pickupCodeAttempts ?? 0) >= 5 || !safeEqualHex(order.pickupCodeHash, verified.suppliedHash)) throw new HttpError(409, "Handover code is no longer valid", "PICKUP_CODE_INVALID");
    const deliveredAt = new Date();
    job.status = "DELIVERED"; job.deliveredAt = deliveredAt;
    order.orderStatus = "DELIVERED"; order.deliveredAt = deliveredAt; order.completedAt = deliveredAt; order.pickupCodeVerifiedAt = deliveredAt;
    await job.save({ session }); await order.save({ session });
    // Incentive progress is credited atomically with the verified final delivery.
    // The persisted job.captainId is authoritative after any reassignment.
    await creditDeliveredFoodOrderIncentives(job as any, order as any, session);
    await creditRangeUnlockEarning({ order, job, session, outcome: "DELIVERED", verifiedOutForDelivery: true, captainHadCustodyAtDeparture: true, earnedAt: deliveredAt });
    const released = await Captain.updateOne({ _id: captainId, activeJobId: job._id }, { $set: { activeJobId: null, isAvailable: true, lastIdleStartedAt: deliveredAt } }, { session });
    if (released.modifiedCount !== 1) throw new HttpError(409, "Captain active job could not be released", "CAPTAIN_ASSIGNMENT_CONFLICT");
    return job;
  });
  await queueRestaurantRankingRefresh("FOOD_ORDER_DELIVERED", String(completedJob.restaurantId), String(completedJob.foodOrderId));
  await syncCaptainGeoMembership(captainId).catch(() => undefined);
  return completedJob;
}
