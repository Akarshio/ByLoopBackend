import mongoose from "mongoose";
import { AuditLog, Captain, CaptainSuspension, DeliveryJob, DurableJob, RideBooking } from "../models/index.js";
import { env } from "../config/env.js";
import { HttpError } from "../lib/errors.js";
import { inTransaction } from "../lib/transaction.js";

type JobType = "BIKE_RIDE" | "FOOD_DELIVERY";

export async function queueCaptainDispatch(jobId: string, jobType: JobType, dueAt = new Date()) {
  const job = jobType === "FOOD_DELIVERY"
    ? await DeliveryJob.findById(jobId).select("dispatchAttempt status").lean()
    : await RideBooking.findById(jobId).select("dispatchAttempt status").lean();
  if (!job) return null;
  const nextAttempt = Number(job.dispatchAttempt ?? 0) + 1;
  const key = `captain-search:${jobType}:${jobId}:${nextAttempt}`;
  const existing = await DurableJob.findOne({ key });
  if (existing?.status === "PENDING") {
    if (dueAt < existing.dueAt) { existing.dueAt = dueAt; existing.nextAttemptAt = dueAt; await existing.save(); }
    return key;
  }
  await DurableJob.updateOne({ key }, { $setOnInsert: {
    type: "DISPATCH_CAPTAIN_SEARCH", key, payload: { jobId, jobType }, dueAt, status: "PENDING", attempts: 0,
  } }, { upsert: true });
  return key;
}

export async function dispatchCaptainSearch(jobId: string, jobTypeValue: string) {
  const jobType = jobTypeValue as JobType;
  if (jobType !== "BIKE_RIDE" && jobType !== "FOOD_DELIVERY") throw new Error(`Unsupported captain dispatch type ${jobTypeValue}`);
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
  const offerExpiresAt = new Date(now.getTime() + env.captainOfferTtlSeconds * 1000);

  const filter = { _id: job._id, status: "SEARCHING_CAPTAIN" as const, captainId: null, dispatchAttempt: Number(job.dispatchAttempt ?? 0) };
  const commonSet = { lastDispatchAt: now, offeredCaptainIds: eligible.map(captain => captain._id), offerExpiresAt,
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
  return inTransaction(async (session) => {
    const expected = jobType === "FOOD_DELIVERY" ? ["CAPTAIN_ASSIGNED", "CAPTAIN_ARRIVING"] : ["CAPTAIN_ACCEPTED", "CAPTAIN_ARRIVING"];
    const filter = { _id: jobId, captainId, status: { $in: expected } };
    const update = { $set: { captainId: null, status: "SEARCHING_CAPTAIN" as const, assignedAt: null, offeredCaptainIds: [], offerExpiresAt: null }, $addToSet: { declinedCaptainIds: new mongoose.Types.ObjectId(captainId) } };
    const job = jobType === "FOOD_DELIVERY"
      ? await DeliveryJob.findOneAndUpdate(filter, update, { new: true, session })
      : await RideBooking.findOneAndUpdate(filter, update, { new: true, session });
    if (!job) throw new HttpError(409, "Job cannot be declined in its current state", "INVALID_JOB_TRANSITION");
    const released = await Captain.updateOne({ _id: captainId, activeJobId: job._id }, { $set: { activeJobId: null, isAvailable: true } }, { session });
    if (released.modifiedCount !== 1) throw new HttpError(409, "Captain assignment changed while declining", "CAPTAIN_ASSIGNMENT_CONFLICT");
    return job;
  }).then(async (job) => { await queueCaptainDispatch(jobId, jobType); return job; });
}
