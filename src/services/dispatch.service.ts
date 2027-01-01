import mongoose from "mongoose";
import { AuditLog, Captain, CaptainSuspension, DeliveryJob, DurableJob, FoodOrder, RideBooking } from "../models/index.js";
import { env } from "../config/env.js";
import { HttpError } from "../lib/errors.js";
import { inTransaction } from "../lib/transaction.js";
import { dispatchCaptainSearchBatch, shadowCaptainDispatchCandidateSearch, declineCaptainDispatchOffer, recordCaptainDispatchCancellation, finalizeLegacyFoodNoCaptain } from "./captain-dispatch-v2.service.js";
import { syncCaptainGeoMembership } from "./captain-geo-membership.service.js";

type JobType = "BIKE_RIDE" | "FOOD_DELIVERY";

export async function queueCaptainDispatch(jobId: string, jobType: JobType, dueAt = new Date()) {
  const job = jobType === "FOOD_DELIVERY"
    ? await DeliveryJob.findById(jobId).select("dispatchAttempt dispatchGeneration status offerExpiresAt").lean()
    : await RideBooking.findById(jobId).select("dispatchAttempt status offerExpiresAt").lean();
  if (!job || job.status !== "SEARCHING_CAPTAIN") return null;
  const generation = Number((job as any).dispatchGeneration ?? 1);
  const nextAttempt = Number(job.dispatchAttempt ?? 0) + 1;
  const protectedDueAt = job.offerExpiresAt && new Date(job.offerExpiresAt).getTime() > dueAt.getTime() ? new Date(job.offerExpiresAt) : dueAt;
  const key = `captain-search:${jobType}:${jobId}:${generation}:${nextAttempt}`;
  const existing = await DurableJob.findOne({ key });
  if (existing?.status === "PENDING") {
    if (new Date(existing.dueAt).getTime() < protectedDueAt.getTime()) { existing.dueAt = protectedDueAt; existing.nextAttemptAt = protectedDueAt; await existing.save(); }
    return key;
  }
  if (existing?.status === "FAILED") {
    await DurableJob.updateOne({ key, status: "FAILED" }, { $set: {
      status: "PENDING", dueAt: protectedDueAt, nextAttemptAt: null, attempts: 0, leaseUntil: null, lastError: null,
    } });
    return key;
  }
  await DurableJob.updateOne({ key }, { $setOnInsert: {
    type: "DISPATCH_CAPTAIN_SEARCH", key, payload: { jobId, jobType, dispatchGeneration: generation }, dueAt: protectedDueAt, status: "PENDING", attempts: 0,
  } }, { upsert: true });
  return key;
}

export async function dispatchCaptainSearch(jobId: string, jobTypeValue: string, expectedGeneration?: number) {
  const jobType = jobTypeValue as JobType;
  if (jobType !== "BIKE_RIDE" && jobType !== "FOOD_DELIVERY") throw new Error(`Unsupported captain dispatch type ${jobTypeValue}`);
  if (jobType === "FOOD_DELIVERY") {
    const current = await DeliveryJob.findById(jobId).select("dispatchGeneration status").lean();
    const expected = Number(expectedGeneration ?? 1);
    if (!current || current.status !== "SEARCHING_CAPTAIN" || Number(current.dispatchGeneration ?? 1) !== expected) {
      return { skipped: true, reason: "stale_dispatch_generation" };
    }
  }
  if (env.captainDispatchV2Mode === "active") {
    return dispatchCaptainSearchBatch([{ jobId, jobType }]);
  }
  if (env.captainDispatchV2Mode === "shadow") {
    await shadowCaptainDispatchCandidateSearch({ jobId, jobType });
  }
  const job = jobType === "FOOD_DELIVERY"
    ? await DeliveryJob.findOne({ _id: jobId, status: "SEARCHING_CAPTAIN", captainId: null }).lean()
    : await RideBooking.findOne({ _id: jobId, status: "SEARCHING_CAPTAIN", captainId: null }).lean();
  if (!job) return { skipped: true };
  const pickupLocation = job.pickup?.location;
  if (!pickupLocation || !Array.isArray(pickupLocation.coordinates) || pickupLocation.coordinates.length !== 2 ||
      !Number.isFinite(pickupLocation.coordinates[0]) || !Number.isFinite(pickupLocation.coordinates[1])) {
    throw new HttpError(409, "Job pickup location is missing or invalid", "PICKUP_LOCATION_INVALID");
  }

  const now = new Date();
  const attempt = Number(job.dispatchAttempt ?? 0) + 1;
  const locationFreshAfter = new Date(now.getTime() - env.captainLocationMaxAgeSeconds * 1000);
  const timedOutOffers = job.offerExpiresAt && new Date(job.offerExpiresAt) <= now ? (job.offeredCaptainIds ?? []) : [];
  const excluded = jobType === "BIKE_RIDE" ? [...(job.declinedCaptainIds ?? []), ...timedOutOffers] : attempt > env.captainDispatchEscalateAfter * 2 ? [] : [...(job.declinedCaptainIds ?? []), ...timedOutOffers];
  const [suspendedRows, candidates] = await Promise.all([
    CaptainSuspension.find({ active: true }).select("captainId").lean(),
    Captain.find({
      status: "ACTIVE", isAvailable: true, activeJobId: null,
      locationUpdatedAt: { $gte: locationFreshAfter },
      ...(excluded.length ? { _id: { $nin: excluded } } : {}),
      location: { $near: { $geometry: pickupLocation, $maxDistance: env.captainDispatchRadiusKm * 1000 } },
    }).select("_id").limit(20).lean(),
  ]);
  const suspendedIds = new Set(suspendedRows.map(row => String(row.captainId)));
  const eligible = candidates.filter(captain => !suspendedIds.has(String(captain._id))).slice(0, 12);
  const previousEligibleAttempts = jobType === "FOOD_DELIVERY"
    ? ((job as any).dispatchEligibleAttemptCount == null ? Number((job as any).searchAttempts ?? 0) : Number((job as any).dispatchEligibleAttemptCount ?? 0))
    : 0;
  const eligibleAttempt = previousEligibleAttempts + 1;
  if (jobType === "FOOD_DELIVERY" && eligibleAttempt > env.captainDispatchMaxAttempts) {
    const terminal = await finalizeLegacyFoodNoCaptain(
      jobId,
      Number(job.dispatchAttempt ?? 0),
      eligible.length ? "OFFER_WAVE_EXHAUSTED" : "NO_ELIGIBLE_CAPTAIN",
    );
    return { noCaptain: terminal, attempt, terminalReason: eligible.length ? "OFFER_WAVE_EXHAUSTED" : "NO_ELIGIBLE_CAPTAIN" };
  }

  const offerExpiresAt = new Date(now.getTime() + env.captainOfferTtlSeconds * 1000);

  const filter = { _id: job._id, status: "SEARCHING_CAPTAIN" as const, captainId: null, dispatchAttempt: Number(job.dispatchAttempt ?? 0) };
  const commonSet = { lastDispatchAt: now, offeredCaptainIds: eligible.map(captain => captain._id), offerExpiresAt,
    ...(jobType === "FOOD_DELIVERY" ? { dispatchEligibleAttemptCount: eligibleAttempt } : {}),
    ...(attempt >= env.captainDispatchEscalateAfter && !job.dispatchEscalatedAt ? { dispatchEscalatedAt: now } : {}) };
  const changed = jobType === "FOOD_DELIVERY"
    ? await DeliveryJob.findOneAndUpdate(filter, { $set: commonSet, $addToSet: { declinedCaptainIds: { $each: timedOutOffers } }, $inc: { dispatchAttempt: 1, searchAttempts: 1 } }, { new: true })
    : await RideBooking.findOneAndUpdate(filter, { $set: commonSet, $addToSet: { declinedCaptainIds: { $each: timedOutOffers } }, $inc: { dispatchAttempt: 1 } }, { new: true });
  if (!changed) return { skipped: true, reason: "state_changed" };

  if (attempt === env.captainDispatchEscalateAfter && !job.dispatchEscalatedAt) {
    await AuditLog.create({ actorRole: "SYSTEM", action: "CAPTAIN_DISPATCH_ESCALATED", entityType: jobType, entityId: job._id, metadata: { attempts: attempt, jobId, jobType } });
  }
  if (jobType === "BIKE_RIDE" && attempt > env.captainDispatchMaxAttempts && eligible.length === 0) {
    const terminal = await RideBooking.findOneAndUpdate(
      { _id: job._id, status: "SEARCHING_CAPTAIN", captainId: null, dispatchAttempt: attempt },
      { $set: { status: "NO_CAPTAIN", offeredCaptainIds: [], offerExpiresAt: null }, $unset: { activeCustomerKey: "" } },
      { new: true },
    );
    if (terminal) await AuditLog.create({ actorRole: "SYSTEM", action: "RIDE_NO_CAPTAIN_AVAILABLE", entityType: jobType, entityId: job._id, metadata: { attempts: attempt, jobId, jobType } });
    return { noCaptain: Boolean(terminal), attempt };
  }
  const delaySeconds = eligible.length ? env.captainOfferTtlSeconds : (attempt >= env.captainDispatchEscalateAfter ? env.captainSearchEscalatedRetrySeconds : env.captainSearchRetrySeconds);
  await queueCaptainDispatch(jobId, jobType, new Date(now.getTime() + delaySeconds * 1000));
  return { offeredCount: eligible.length, attempt, offerExpiresAt, escalated: Boolean(changed.dispatchEscalatedAt) };
}

export async function declineCaptainJob(captainId: string, jobId: string, jobType: JobType) {
  if (env.captainDispatchV2Mode === "active") {
    const captain = await Captain.findOne({ _id: captainId, "dispatchReservation.jobId": jobId, "dispatchReservation.jobType": jobType }).select("dispatchReservation").lean();
    const offerId = (captain as any)?.dispatchReservation?.offerId;
    if (offerId) return declineCaptainDispatchOffer(captainId, offerId);
  }
  return inTransaction(async (session) => {
    const expected = jobType === "FOOD_DELIVERY" ? ["CAPTAIN_ASSIGNED", "CAPTAIN_ARRIVING"] : ["CAPTAIN_ACCEPTED", "CAPTAIN_ARRIVING"];
    const filter = { _id: jobId, captainId, status: { $in: expected } };
    const update = { $set: { captainId: null, status: "SEARCHING_CAPTAIN" as const, assignedAt: null, offeredCaptainIds: [], offerExpiresAt: null }, $addToSet: { declinedCaptainIds: new mongoose.Types.ObjectId(captainId) } };
    const job = jobType === "FOOD_DELIVERY"
      ? await DeliveryJob.findOneAndUpdate(filter, update, { new: true, session })
      : await RideBooking.findOneAndUpdate(filter, update, { new: true, session });
    if (!job) throw new HttpError(409, "Job cannot be declined in its current state", "INVALID_JOB_TRANSITION");
    if (jobType === "FOOD_DELIVERY") {
      await FoodOrder.updateOne(
        { _id: (job as any).foodOrderId, orderStatus: "DELIVERY_JOB_CREATED", deliveryAssignmentStatus: "CAPTAIN_ASSIGNED" },
        { $set: { deliveryAssignmentStatus: "SEARCHING_CAPTAIN", deliveryDispatchGeneration: Number((job as any).dispatchGeneration ?? 1) } },
        { session },
      );
    }
    const released = await Captain.updateOne({ _id: captainId, activeJobId: job._id }, { $set: { activeJobId: null, isAvailable: true, lastIdleStartedAt: new Date() } }, { session });
    if (released.modifiedCount !== 1) throw new HttpError(409, "Captain assignment changed while declining", "CAPTAIN_ASSIGNMENT_CONFLICT");
    await recordCaptainDispatchCancellation({ jobId: String(job._id), jobType, captainId, actor: "CAPTAIN", reasonCategory: "UNKNOWN" }, session);
    return job;
  }).then(async (job) => { await syncCaptainGeoMembership(captainId).catch(() => undefined); await queueCaptainDispatch(jobId, jobType); return job; });
}
