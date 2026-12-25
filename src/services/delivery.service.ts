import crypto from "node:crypto";
import { Captain, CaptainCollection, DeliveryJob, DurableJob, FoodOrder, RestaurantOutlet, RideBooking, RestaurantLedgerEntry } from "../models/index.js";
import { HttpError } from "../lib/errors.js";
import { haversineKm } from "../lib/distance.js";
import { hashOtp, safeEqualHex } from "../lib/crypto.js";
import { inTransaction } from "../lib/transaction.js";
import { env } from "../config/env.js";

export async function createDeliveryJobForReadyOrder(orderId: string) {
  return inTransaction(async (session) => {
    const existing = await DeliveryJob.findOne({ foodOrderId: orderId }).session(session);
    if (existing) {
      if (existing.status === "SEARCHING_CAPTAIN" && !existing.captainId) {
        const nextAttempt = Number(existing.dispatchAttempt ?? 0) + 1;
        const key = `captain-search:FOOD_DELIVERY:${String(existing._id)}:${nextAttempt}`;
        await DurableJob.updateOne({ key }, { $setOnInsert: { type: "DISPATCH_CAPTAIN_SEARCH", key, payload: { jobId: String(existing._id), jobType: "FOOD_DELIVERY" }, dueAt: new Date(), status: "PENDING" } }, { upsert: true, session });
      }
      return existing;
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
    const job = await DeliveryJob.findOneAndUpdate({ foodOrderId: order._id }, { $setOnInsert: {
      foodOrderId: order._id, orderNumber: order.orderNumber, customerId: order.customerId, restaurantId: order.restaurantId, outletId: order.outletId,
      pickup: { address: outlet.address, latitude: outlet.latitude, longitude: outlet.longitude, location: { type: "Point", coordinates: [outlet.longitude, outlet.latitude] } },
      drop: { address: address.addressLine, latitude: address.latitude, longitude: address.longitude, location: { type: "Point", coordinates: [address.longitude, address.latitude] } },
      parcelFarePaise: order.parcelFarePaise, customerDeliveryChargePaise: order.customerDeliveryChargePaise, totalCollectionPaise: order.captainCollectionPaise,
      itemSummary: order.items.map((x: any) => ({ name: x.name, quantity: x.quantity })), status: "SEARCHING_CAPTAIN",
    } }, { upsert: true, new: true, session });
    order.orderStatus = "DELIVERY_JOB_CREATED";
    await order.save({ session });
    const nextAttempt = Number(job.dispatchAttempt ?? 0) + 1;
    const key = `captain-search:FOOD_DELIVERY:${String(job._id)}:${nextAttempt}`;
    await DurableJob.updateOne({ key }, { $setOnInsert: { type: "DISPATCH_CAPTAIN_SEARCH", key, payload: { jobId: String(job._id), jobType: "FOOD_DELIVERY" }, dueAt: new Date(), status: "PENDING" } }, { upsert: true, session });
    return job;
  });
}

export async function acceptCaptainJob(captainId: string, jobId: string) {
  return inTransaction(async (session) => {
    const now = new Date();
    const captain = await Captain.findOne({ _id: captainId, status: "ACTIVE", isAvailable: true, activeJobId: null, locationUpdatedAt: { $gte: new Date(now.getTime() - env.captainLocationMaxAgeSeconds * 1000) } }).session(session);
    if (!captain) throw new HttpError(409, "Captain is not available or location is stale", "CAPTAIN_UNAVAILABLE");
    if (await (await import("../models/index.js")).CaptainSuspension.exists({ captainId, active: true }).session(session)) throw new HttpError(409, "Suspended Captains cannot accept jobs", "CAPTAIN_SUSPENDED");
    const delivery = await DeliveryJob.findOneAndUpdate({ _id: jobId, status: "SEARCHING_CAPTAIN", captainId: null, offeredCaptainIds: captainId, offerExpiresAt: { $gt: now } }, { $set: { status: "CAPTAIN_ASSIGNED", captainId, assignedAt: now } }, { new: true, session });
    if (delivery) {
      const updatedCaptain = await Captain.updateOne({ _id: captainId, status: "ACTIVE", isAvailable: true, activeJobId: null, locationUpdatedAt: { $gte: new Date(Date.now() - env.captainLocationMaxAgeSeconds * 1000) } }, { $set: { isAvailable: false, activeJobId: delivery._id } }, { session });
      if (updatedCaptain.modifiedCount !== 1) throw new HttpError(409, "Captain became unavailable", "CAPTAIN_UNAVAILABLE");
      return { jobType: "FOOD_DELIVERY", job: delivery };
    }
    const { RideBooking } = await import("../models/index.js");
    const ride = await RideBooking.findOneAndUpdate(
      { _id: jobId, status: "SEARCHING_CAPTAIN", captainId: null, offeredCaptainIds: captainId, offerExpiresAt: { $gt: now } },
      { $set: {
        status: "CAPTAIN_ACCEPTED", captainId, assignedAt: now,
        assignedCaptainPaymentDestination: { upiId: captain.upiId ?? null, upiQrUrl: captain.upiQrUrl ?? null, capturedAt: now },
      } },
      { new: true, session },
    ).select("-pickupCodeHash -pickupCodeAttempts -activeCustomerKey -gpsDistanceMeters -gpsSampleCount -gpsLastSampleAt -gpsLastServerReceivedAt -gpsLastLatitude -gpsLastLongitude -gpsLastAccuracyM -gpsHasGap -fareSnapshot -offeredCaptainIds -declinedCaptainIds");
    if (!ride) throw new HttpError(409, "This ride offer has expired or was not assigned to this Captain", "JOB_OFFER_EXPIRED");
    const updatedCaptain = await Captain.updateOne({ _id: captainId, status: "ACTIVE", isAvailable: true, activeJobId: null, locationUpdatedAt: { $gte: new Date(Date.now() - env.captainLocationMaxAgeSeconds * 1000) } }, { $set: { isAvailable: false, activeJobId: ride._id } }, { session });
    if (updatedCaptain.modifiedCount !== 1) throw new HttpError(409, "Captain became unavailable", "CAPTAIN_UNAVAILABLE");
    return { jobType: "BIKE_RIDE", job: ride };
  });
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
    RideBooking.find(filter).select("-pickupCodeHash -pickupCodeAttempts -activeCustomerKey -gpsDistanceMeters -gpsSampleCount -gpsLastSampleAt -gpsLastServerReceivedAt -gpsLastLatitude -gpsLastLongitude -gpsLastAccuracyM -gpsHasGap -fareSnapshot -offeredCaptainIds -declinedCaptainIds").limit(50).lean(),
  ]);
  const current = { latitude, longitude };
  const format = (job: any, jobType: "FOOD_DELIVERY" | "BIKE_RIDE", pickup: any) => {
    if (!pickup || !Number.isFinite(pickup.latitude) || !Number.isFinite(pickup.longitude)) {
      throw new HttpError(409, "A job has no valid pickup location", "PICKUP_LOCATION_INVALID");
    }
    return { ...job, jobType, distanceToPickupKm: Number(haversineKm(current, { latitude: pickup.latitude, longitude: pickup.longitude }).toFixed(2)) };
  };
  return [
    ...deliveryJobs.map((job: any) => format(job, "FOOD_DELIVERY", job.pickup)),
    ...rides.map((job: any) => format(job, "BIKE_RIDE", job.pickup)),
  ].sort((a, b) => a.distanceToPickupKm - b.distanceToPickupKm);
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
  return inTransaction(async (session) => {
    const job = await DeliveryJob.findOne({ _id: deliveryJobId, captainId, status: "PICKUP_PAYMENT_CONFIRMED" }).session(session);
    if (!job) throw new HttpError(409, "Pickup payment must be confirmed by both parties first", "PICKUP_SETTLEMENT_REQUIRED");
    const order = await FoodOrder.findOne({ _id: job.foodOrderId, orderStatus: "DELIVERY_JOB_CREATED", paymentStatus: "PAID" }).session(session);
    if (!order) throw new HttpError(409, "Food order is not ready for pickup", "INVALID_ORDER_TRANSITION");
    job.status = "OUT_FOR_DELIVERY"; job.pickedUpAt = new Date();
    order.orderStatus = "OUT_FOR_DELIVERY";
    await job.save({ session }); await order.save({ session });
    return job;
  });
}

export async function completeFoodDelivery(deliveryJobId: string, captainId: string, pickupCode: string) {
  const assigned = await DeliveryJob.findOne({ _id: deliveryJobId, captainId, status: "OUT_FOR_DELIVERY" });
  if (!assigned) throw new HttpError(409, "Delivery job is not out for delivery", "INVALID_DELIVERY_TRANSITION");
  const verified = await verifyPickupCode(String(assigned.foodOrderId), String(assigned.customerId), pickupCode);
  return inTransaction(async (session) => {
    const job = await DeliveryJob.findOne({ _id: deliveryJobId, captainId, status: "OUT_FOR_DELIVERY" }).session(session);
    const order = await FoodOrder.findOne({ _id: assigned.foodOrderId, customerId: assigned.customerId, orderStatus: "OUT_FOR_DELIVERY", paymentStatus: "PAID" }).session(session);
    if (!job || !order) throw new HttpError(409, "Delivery state changed while verifying handover", "INVALID_DELIVERY_TRANSITION");
    if (Number(order.pickupCodeAttempts ?? 0) >= 5 || !safeEqualHex(order.pickupCodeHash, verified.suppliedHash)) throw new HttpError(409, "Handover code is no longer valid", "PICKUP_CODE_INVALID");
    const deliveredAt = new Date();
    job.status = "DELIVERED"; job.deliveredAt = deliveredAt;
    order.orderStatus = "DELIVERED"; order.deliveredAt = deliveredAt; order.completedAt = deliveredAt; order.pickupCodeVerifiedAt = deliveredAt;
    await job.save({ session }); await order.save({ session });
    const released = await Captain.updateOne({ _id: captainId, activeJobId: job._id }, { $set: { activeJobId: null, isAvailable: true } }, { session });
    if (released.modifiedCount !== 1) throw new HttpError(409, "Captain active job could not be released", "CAPTAIN_ASSIGNMENT_CONFLICT");
    return job;
  });
}
