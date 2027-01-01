import crypto from "node:crypto";
import mongoose from "mongoose";
import { cert, getApps, initializeApp } from "firebase-admin/app";
import { getMessaging } from "firebase-admin/messaging";
import {
  AuditLog, Captain, CaptainSuspension, CaptainDispatchOffer, CaptainDispatchEvent,
  CaptainDeviceRegistration, DeliveryJob, DurableJob, FoodOrder, RideBooking,
} from "../models/index.js";
import { env } from "../config/env.js";
import { HttpError } from "../lib/errors.js";
import { inTransaction } from "../lib/transaction.js";
import { getCaptainPickupRoute } from "./foodRouting.service.js";
import { dispatchGeoService, type CaptainDispatchGeoCandidate } from "./redis-dispatch-geo.service.js";
import { removeInvalidRedisCandidateSnapshots, withRedisLiveCaptainLocation } from "./captain-geo-candidate-policy.js";
import { getCaptainLocationOptimizationMetrics, recordCaptainCandidateDiscoveryLatency, recordCaptainMongoFallbackSearch } from "./captain-location-checkpoint-policy.js";
import { captainMongoFreshLocationFilter } from "./captain-location-freshness-policy.js";
import { dispatchTravelModeForJobType, scoreAndAssignCaptainBatch, type CaptainFairnessSignals } from "./captain-matching.service.js";
import { syncCaptainGeoMembership } from "./captain-geo-membership.service.js";
import { resolveCaptainOfferReconciliation } from "./captain-offer-reconciliation.core.js";
import { decideFoodDeliveryDispatchTerminal } from "../lib/foodDeliveryDispatchTerminalPolicy.js";
import { calculateCaptainEdgeDirectionBonus, getUsableCaptainHeading, initialBearingFromEncodedPolyline, isCaptainVehicleCompatible, type CaptainServiceType, type CaptainVehicleType, type VehicleCompatibilityPolicy } from "./captain-vehicle-direction-policy.js";

type JobType = "BIKE_RIDE" | "FOOD_DELIVERY";
type DispatchInput = { jobId: string; jobType: JobType };
type Candidate = { _id: mongoose.Types.ObjectId; location: { coordinates: number[] }; locationUpdatedAt: Date; vehicleType?: CaptainVehicleType | null; headingDegrees?: number | null; headingSpeedMps?: number | null; headingAccuracyM?: number | null; headingUpdatedAt?: Date | null; status?: string; isAvailable?: boolean; activeJobId?: mongoose.Types.ObjectId | null };
type JobSnapshot = any;

const recentShadowMetrics = { comparisons: 0, equalSets: 0, redisUnavailable: 0, redisCandidateCount: 0, mongoCandidateCount: 0 };
const routeMetrics = { requested: 0, succeeded: 0, failed: 0, directionAvailable: 0, directionBonusApplied: 0, lastBatchAt: null as string | null };
const vehicleMetrics = { inspected: 0, bike: 0, scooty: 0, unknown: 0, incompatible: 0, shadowWouldExclude: 0 };

function pickupCoordinates(job: JobSnapshot): { longitude: number; latitude: number } | null {
  const coordinates = job?.pickup?.location?.coordinates;
  if (Array.isArray(coordinates) && coordinates.length === 2 && coordinates.every(Number.isFinite)) {
    return { longitude: Number(coordinates[0]), latitude: Number(coordinates[1]) };
  }
  const longitude = Number(job?.pickup?.longitude);
  const latitude = Number(job?.pickup?.latitude);
  return Number.isFinite(longitude) && Number.isFinite(latitude) ? { longitude, latitude } : null;
}

async function loadJob(input: DispatchInput): Promise<JobSnapshot | null> {
  return input.jobType === "FOOD_DELIVERY"
    ? DeliveryJob.findOne({ _id: input.jobId, status: "SEARCHING_CAPTAIN", captainId: null }).lean()
    : RideBooking.findOne({ _id: input.jobId, status: "SEARCHING_CAPTAIN", captainId: null }).lean();
}

function excludedCaptainIds(job: JobSnapshot, jobType: JobType, nextAttempt: number): any[] {
  const timedOut = job.offerExpiresAt && new Date(job.offerExpiresAt) <= new Date() ? (job.offeredCaptainIds ?? []) : [];
  const explicit = jobType === "FOOD_DELIVERY" && nextAttempt > env.captainDispatchEscalateAfter * 2
    ? [] : (job.declinedCaptainIds ?? []);
  return [...explicit, ...timedOut];
}

async function validateMongoCandidates(
  ids: string[],
  job: JobSnapshot,
  jobType: JobType,
  limit: number,
  geoCandidates: CaptainDispatchGeoCandidate[] = [],
): Promise<Candidate[]> {
  const now = new Date();
  const freshLocationFilter = captainMongoFreshLocationFilter(now.getTime(), env.captainLocationMaxAgeSeconds * 1000);
  const reservationAvailable = { $or: [
    { "dispatchReservation.offerId": null },
    { "dispatchReservation.offerId": { $exists: false } },
    { "dispatchReservation.expiresAt": { $lte: now } },
  ] };
  const pickup = pickupCoordinates(job);
  if (!pickup) throw new HttpError(409, "Job pickup location is missing or invalid", "PICKUP_LOCATION_INVALID");
  const radiusFilter = {
    location: { $near: {
      $geometry: { type: "Point", coordinates: [pickup.longitude, pickup.latitude] },
      $maxDistance: env.captainDispatchRadiusKm * 1000,
    } },
  };
  // ACTIVE vehicle compatibility is filtered in Mongo before the candidate
  // limit. It never changes the shared global GEO eligibility policy.
  const vehicleTypeFilter = env.captainVehicleCompatibilityMode === "active"
    ? { vehicleType: { $in: jobType === "FOOD_DELIVERY" ? env.captainFoodAllowedVehicleTypes : env.captainRideAllowedVehicleTypes } }
    : {};
  const candidateLimit = Math.min(50, Math.max(limit * 2, limit));
  let candidates: Candidate[] = [];

  if (ids.length) {
    const locationById = new Map(geoCandidates.map((candidate) => [candidate.captainId, candidate]));
    // Redis last-seen/coordinates are the primary live-location source here.
    // MongoDB is read once for authoritative eligibility and assignment state;
    // the older durable location checkpoint is deliberately not used for route
    // calculation while Redis is healthy.
    const globalRows = await Captain.find({
      _id: { $in: ids }, status: "ACTIVE", isAvailable: true, activeJobId: null,
      ...reservationAvailable, ...vehicleTypeFilter,
    }).select("_id lastIdleStartedAt vehicleType status isAvailable activeJobId").limit(Math.min(100, ids.length)).lean();
    const globallyEligibleIds = globalRows.map((row: any) => String(row._id));
    const suspendedRows = globallyEligibleIds.length
      ? await CaptainSuspension.find({ captainId: { $in: globallyEligibleIds }, active: true }).select("captainId").lean()
      : [];
    const suspendedIds = new Set(suspendedRows.map((row: any) => String(row.captainId)));
    const validGlobalIds = new Set(globallyEligibleIds.filter((id) => !suspendedIds.has(id)));
    const invalidGlobalIds = ids.filter((id) => !validGlobalIds.has(String(id)));
    if (invalidGlobalIds.length) {
      // MongoDB eligibility may change after this snapshot was read. Remove
      // only the exact Redis candidate version that was checked, never a
      // location refreshed concurrently by another request.
      await removeInvalidRedisCandidateSnapshots(
        invalidGlobalIds.map(String),
        geoCandidates,
        (id, snapshot) => dispatchGeoService.removeCaptainIfSnapshot(id, snapshot),
      );
    }
    const excluded = new Set(excludedCaptainIds(job, jobType, Number(job.dispatchAttempt ?? 0) + 1).map(String));
    const validRowsById = new Map(globalRows.map((row: any) => [String(row._id), row]));
    candidates = [...validGlobalIds]
      .filter((id) => !excluded.has(id) && locationById.has(id))
      .map((id) => {
        const row: any = validRowsById.get(id);
        const live = locationById.get(id)!;
        return withRedisLiveCaptainLocation(row, live) as Candidate;
      })
      .slice(0, candidateLimit);
  } else {
    const excluded = excludedCaptainIds(job, jobType, Number(job.dispatchAttempt ?? 0) + 1);
    const fallbackStartedAt = Date.now();
    const fallbackRows = await Captain.find({
      status: "ACTIVE", isAvailable: true, activeJobId: null,
      ...freshLocationFilter, ...reservationAvailable,
      _id: { $nin: excluded }, ...radiusFilter, ...vehicleTypeFilter,
    }).select("_id location locationUpdatedAt lastIdleStartedAt vehicleType headingDegrees headingSpeedMps headingAccuracyM headingUpdatedAt status isAvailable activeJobId").limit(candidateLimit).lean() as Candidate[];
    const candidateRows = fallbackRows.length;
    const maxCandidateAgeMs = fallbackRows.length
      ? Math.max(...fallbackRows.map((row) => Math.max(0, now.getTime() - new Date(row.locationUpdatedAt).getTime())))
      : null;
    candidates = fallbackRows;
    if (candidates.length) {
      const suspendedRows = await CaptainSuspension.find({ captainId: { $in: candidates.map((row) => row._id) }, active: true }).select("captainId").lean();
      const suspendedIds = new Set(suspendedRows.map((row: any) => String(row.captainId)));
      candidates = candidates.filter((row) => !suspendedIds.has(String(row._id)));
    }
    recordCaptainMongoFallbackSearch({
      elapsedMs: Date.now() - fallbackStartedAt,
      candidateRows,
      eligibleCandidates: candidates.length,
      maxCandidateAgeMs,
    });
  }
  return candidates.slice(0, limit);
}

function currentVehiclePolicy(): VehicleCompatibilityPolicy {
  return {
    mode: env.captainVehicleCompatibilityMode,
    allowedByService: {
      FOOD_DELIVERY: env.captainFoodAllowedVehicleTypes,
      BIKE_RIDE: env.captainRideAllowedVehicleTypes,
    },
  };
}

function applyVehicleCompatibility(candidates: Candidate[], jobType: JobType): Candidate[] {
  const policy = currentVehiclePolicy();
  if (policy.mode === "off") return candidates;
  for (const candidate of candidates) {
    vehicleMetrics.inspected += 1;
    const type = candidate.vehicleType;
    if (type === "BIKE") vehicleMetrics.bike += 1;
    else if (type === "SCOOTY") vehicleMetrics.scooty += 1;
    else vehicleMetrics.unknown += 1;
    const compatible = isCaptainVehicleCompatible(jobType as CaptainServiceType, type, policy);
    const activeWouldExclude = !type || !policy.allowedByService[jobType as CaptainServiceType].includes(type as CaptainVehicleType);
    if (!compatible) vehicleMetrics.incompatible += 1;
    if (policy.mode === "shadow" && activeWouldExclude) vehicleMetrics.shadowWouldExclude += 1;
  }
  // Shadow reports coverage but must not alter the candidate/assignment behavior.
  return policy.mode === "active" ? candidates.filter((candidate) => isCaptainVehicleCompatible(jobType as CaptainServiceType, candidate.vehicleType, policy)) : candidates;
}

async function discoverCandidates(input: DispatchInput, job: JobSnapshot, compareOnly = false): Promise<{ candidates: Candidate[]; geoUsed: boolean; redisAvailable: boolean }> {
  const discoveryStartedAt = Date.now();
  try {
    const pickup = pickupCoordinates(job);
    if (!pickup) throw new HttpError(409, "Job pickup location is missing or invalid", "PICKUP_LOCATION_INVALID");
    const limit = env.captainDispatchCandidateLimit;
    const geo = await dispatchGeoService.searchNearby(pickup.longitude, pickup.latitude, env.captainDispatchRadiusKm, limit * 2);
    if (geo.available) {
      const mongoValidated = geo.captainIds.length
        ? await validateMongoCandidates(geo.captainIds, job, input.jobType, limit, geo.captains)
        : [];
      if (!compareOnly) return { candidates: applyVehicleCompatibility(mongoValidated, input.jobType), geoUsed: true, redisAvailable: true };
      return { candidates: applyVehicleCompatibility(await validateMongoCandidates([], job, input.jobType, limit), input.jobType), geoUsed: true, redisAvailable: true };
    }
    const fallback = await validateMongoCandidates([], job, input.jobType, limit);
    return { candidates: applyVehicleCompatibility(fallback, input.jobType), geoUsed: false, redisAvailable: false };
  } finally {
    recordCaptainCandidateDiscoveryLatency(Date.now() - discoveryStartedAt);
  }
}

async function collectFairnessSignals(captainIds: string[]): Promise<Map<string, CaptainFairnessSignals>> {
  if (!captainIds.length) return new Map();
  const since = new Date(Date.now() - 90 * 24 * 60 * 60_000);
  const objectIds = captainIds.map((id) => new mongoose.Types.ObjectId(id));
  const [rows, idleRows] = await Promise.all([
    CaptainDispatchEvent.aggregate([
      { $match: { captainId: { $in: objectIds }, createdAt: { $gte: since } } },
      { $group: {
        _id: "$captainId",
        acceptedOffers: { $sum: { $cond: [{ $eq: ["$eventType", "ACCEPTED"] }, 1, 0] } },
        explicitDeclines: { $sum: { $cond: [{ $eq: ["$eventType", "EXPLICITLY_DECLINED"] }, 1, 0] } },
        avoidableCaptainCancellations: { $sum: { $cond: [{ $and: [{ $eq: ["$eventType", "CANCELLED_BY_CAPTAIN"] }, { $eq: ["$reasonCategory", "AVOIDABLE_CAPTAIN"] }] }, 1, 0] } },
      } },
    ]),
    Captain.find({ _id: { $in: objectIds } }).select("_id lastIdleStartedAt").lean(),
  ]);
  const idleByCaptain = new Map(idleRows.map((row: any) => [String(row._id), row.lastIdleStartedAt ?? null]));
  return new Map(captainIds.map((id) => {
    const row = rows.find((entry: any) => String(entry._id) === id);
    return [id, {
      acceptedOffers: Number(row?.acceptedOffers ?? 0),
      explicitDeclines: Number(row?.explicitDeclines ?? 0),
      avoidableCaptainCancellations: Number(row?.avoidableCaptainCancellations ?? 0),
      lastIdleStartedAt: idleByCaptain.get(id) ?? null,
    }];
  }));
}

async function routeEdges(jobs: Array<{ input: DispatchInput; job: JobSnapshot; candidates: Candidate[]; attempt: number }>, allCaptainIds: string[]) {
  const captainMap = new Map<string, Candidate>();
  for (const entry of jobs) for (const candidate of entry.candidates) captainMap.set(String(candidate._id), candidate);
  const captains = allCaptainIds.map((id) => captainMap.get(id)).filter(Boolean) as Candidate[];
  const etaMatrix: Array<Array<number | null>> = jobs.map(() => captains.map(() => null));
  const distanceMatrix: Array<Array<number | null>> = jobs.map(() => captains.map(() => null));
  const directionBonusMatrix: Array<Array<number | null>> = jobs.map(() => captains.map(() => 0));
  const tasks: Array<() => Promise<void>> = [];
  let batchFailures = 0;
  for (let jobIndex = 0; jobIndex < jobs.length; jobIndex += 1) {
    const jobEntry = jobs[jobIndex];
    if (!jobEntry) continue;
    const pickup = pickupCoordinates(jobEntry.job);
    if (!pickup) continue;
    const candidateIds = new Set(jobEntry.candidates.map((c) => String(c._id)));
    const etaRow = etaMatrix[jobIndex];
    const distanceRow = distanceMatrix[jobIndex];
    const directionRow = directionBonusMatrix[jobIndex];
    if (!etaRow || !distanceRow || !directionRow) continue;
    for (let captainIndex = 0; captainIndex < captains.length; captainIndex += 1) {
      const candidate = captains[captainIndex];
      if (!candidate || !candidateIds.has(String(candidate._id))) continue;
      const coordinates = candidate.location.coordinates;
      const longitude = coordinates[0];
      const latitude = coordinates[1];
      if (typeof longitude !== "number" || typeof latitude !== "number") continue;
      const origin = { latitude: Number(latitude), longitude: Number(longitude) };
      if (!Number.isFinite(origin.latitude) || !Number.isFinite(origin.longitude)) continue;
      tasks.push(async () => {
        routeMetrics.requested += 1;
        try {
          const travelMode = dispatchTravelModeForJobType(jobEntry.input.jobType);
          // Dispatch batches share the route client's coordinate+mode semantic
          // cache and in-flight coalescing. A force refresh here caused duplicate
          // Google calls for identical Captain/pickup edges in the same wave.
          const route = await getCaptainPickupRoute(origin, { latitude: pickup.latitude, longitude: pickup.longitude }, travelMode, { includePolyline: env.captainDirectionEnabled });
          if (!Number.isFinite(route.distanceMeters) || route.distanceMeters <= 0 || !Number.isFinite(route.durationSeconds) || route.durationSeconds <= 0) {
            throw new Error("Google Routes returned an invalid dispatch route");
          }
          etaRow[captainIndex] = route.durationSeconds;
          distanceRow[captainIndex] = route.distanceMeters;
          if (route.encodedPolyline) {
            try {
              const bearing = initialBearingFromEncodedPolyline(route.encodedPolyline);
              const bonus = calculateCaptainEdgeDirectionBonus(candidate, bearing, new Date(), {
                enabled: env.captainDirectionEnabled,
                minimumSpeedMps: env.captainDirectionMinSpeedMps,
                maximumAccuracyM: env.captainDirectionMaxAccuracyM,
                freshnessSeconds: env.captainDirectionFreshnessSeconds,
                maximumBonusSeconds: env.captainDirectionMaxBonusSeconds,
              });
              const usableHeading = getUsableCaptainHeading(candidate, new Date(), {
                enabled: env.captainDirectionEnabled,
                minimumSpeedMps: env.captainDirectionMinSpeedMps,
                maximumAccuracyM: env.captainDirectionMaxAccuracyM,
                freshnessSeconds: env.captainDirectionFreshnessSeconds,
                maximumBonusSeconds: env.captainDirectionMaxBonusSeconds,
              });
              if (usableHeading !== null) routeMetrics.directionAvailable += 1;
              directionRow[captainIndex] = bonus;
              routeMetrics.directionBonusApplied += bonus > 0 ? 1 : 0;
            } catch {
              // Polyline is an optional preference only. Valid road ETA remains eligible.
              directionRow[captainIndex] = 0;
            }
          }
          routeMetrics.succeeded += 1;
        } catch {
          batchFailures += 1;
          routeMetrics.failed += 1;
          // A failed road-route edge is ineligible; never use straight-line distance.
          etaRow[captainIndex] = null;
          distanceRow[captainIndex] = null;
          directionRow[captainIndex] = 0;
        }
      });
    }
  }
  // Bounded route task creation/execution, in addition to the shared provider semaphore.
  let cursor = 0;
  const workerCount = Math.min(8, tasks.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (cursor < tasks.length) {
      const task = tasks[cursor++];
      if (!task) break;
      await task();
    }
  }));
  routeMetrics.lastBatchAt = new Date().toISOString();
  return { captains, etaMatrix, distanceMatrix, directionBonusMatrix, routeFailures: batchFailures };
}

async function claimJobAttempt(input: DispatchInput, expectedAttempt: number): Promise<number | null> {
  const now = new Date();
  const nextAttempt = expectedAttempt + 1;
  const claimed = await inTransaction(async (session) => {
    const filter = { _id: input.jobId, status: "SEARCHING_CAPTAIN", captainId: null, dispatchAttempt: expectedAttempt };
    const before = input.jobType === "FOOD_DELIVERY"
      ? await DeliveryJob.findOne(filter).session(session).select("dispatchEscalatedAt").lean()
      : await RideBooking.findOne(filter).session(session).select("dispatchEscalatedAt").lean();
    if (!before) return null;
    const escalationIsNew = nextAttempt >= env.captainDispatchEscalateAfter && !before.dispatchEscalatedAt;
    const set = {
      lastDispatchAt: now,
      offerExpiresAt: null,
      offeredCaptainIds: [],
      ...(escalationIsNew ? { dispatchEscalatedAt: now } : {}),
    };
    const result = input.jobType === "FOOD_DELIVERY"
      ? await DeliveryJob.findOneAndUpdate(filter, { $set: set, $inc: { dispatchAttempt: 1 } }, { new: true, session }).select("dispatchAttempt").lean()
      : await RideBooking.findOneAndUpdate(filter, { $set: set, $inc: { dispatchAttempt: 1 } }, { new: true, session }).select("dispatchAttempt").lean();
    if (!result) return null;
    if (escalationIsNew) {
      await AuditLog.create([{
        actorRole: "SYSTEM", action: "CAPTAIN_DISPATCH_ESCALATED", entityType: input.jobType,
        entityId: new mongoose.Types.ObjectId(input.jobId),
        metadata: { attempts: nextAttempt, jobId: input.jobId, jobType: input.jobType },
      }], { session });
    }

    // A new dispatch attempt supersedes any still-open offer wave. Release the
    // matching Captain reservations in the same transaction before clearing
    // the job's current offeredCaptainIds/expiry fields.
    const liveOffers = await CaptainDispatchOffer.find({
      jobId: input.jobId,
      jobType: input.jobType,
      status: { $in: ["OFFERED", "VIEWED"] },
    }).session(session).select("_id offerId captainId jobId jobType").lean();
    const releasedCaptainIds: string[] = [];
    for (const offer of liveOffers as any[]) {
      const released = await Captain.updateOne({
        _id: offer.captainId,
        "dispatchReservation.offerId": offer.offerId,
        activeJobId: null,
      }, { $unset: { dispatchReservation: "" }, $set: { lastIdleStartedAt: now } }, { session });
      if (released.modifiedCount === 1) {
        releasedCaptainIds.push(String(offer.captainId));
        await CaptainDispatchEvent.updateOne({ eventId: `idle-start:${offer.offerId}` }, { $setOnInsert: {
          eventId: `idle-start:${offer.offerId}`, eventType: "IDLE_STARTED", offerId: offer.offerId,
          jobId: offer.jobId, jobType: offer.jobType, captainId: offer.captainId, actor: "SYSTEM",
        } }, { upsert: true, session });
      }
      const changed = await CaptainDispatchOffer.updateOne(
        { _id: offer._id, status: { $in: ["OFFERED", "VIEWED"] } },
        { $set: { status: "CANCELLED" } },
        { session },
      );
      if (changed.modifiedCount === 1) {
        await CaptainDispatchEvent.updateOne({ eventId: `${offer.offerId}:cancelled:attempt:${nextAttempt}` }, { $setOnInsert: {
          eventId: `${offer.offerId}:cancelled:attempt:${nextAttempt}`,
          eventType: "CANCELLED_BY_SYSTEM",
          offerId: offer.offerId,
          jobId: offer.jobId,
          jobType: offer.jobType,
          captainId: offer.captainId,
          actor: "SYSTEM",
          reasonCategory: "SYSTEM",
          metadata: { reason: "DISPATCH_ATTEMPT_SUPERSEDED" },
        } }, { upsert: true, session });
      }
    }
    return { attempt: Number(result.dispatchAttempt), releasedCaptainIds };
  });
  if (claimed?.releasedCaptainIds.length) {
    await Promise.all(claimed.releasedCaptainIds.map((captainId) => syncCaptainGeoMembership(captainId).catch(() => undefined)));
  }
  return claimed?.attempt ?? null;
}

async function createReservedOffer(input: { job: JobSnapshot; jobType: JobType; captainId: string; attempt: number; expiresAt: Date }): Promise<string | null> {
  const offerId = crypto.randomUUID();
  const now = new Date();
  try {
    await inTransaction(async (session) => {
      const liveJob = input.jobType === "FOOD_DELIVERY"
        ? await DeliveryJob.findOne({ _id: input.job._id, status: "SEARCHING_CAPTAIN", captainId: null, dispatchAttempt: input.attempt }).session(session)
        : await RideBooking.findOne({ _id: input.job._id, status: "SEARCHING_CAPTAIN", captainId: null, dispatchAttempt: input.attempt }).session(session);
      if (!liveJob) throw new HttpError(409, "Dispatch job changed before the offer was reserved", "DISPATCH_JOB_CHANGED");
      if (await CaptainSuspension.exists({ captainId: input.captainId, active: true }).session(session)) throw new HttpError(409, "Captain is suspended", "CAPTAIN_SUSPENDED");
      const previousCaptain = await Captain.findOne({ _id: input.captainId }).select("dispatchReservation").session(session).lean();
      const previousReservation = (previousCaptain as any)?.dispatchReservation;
      if (previousReservation?.offerId && previousReservation?.expiresAt && new Date(previousReservation.expiresAt).getTime() <= now.getTime()) {
        const previousOffer = await CaptainDispatchOffer.findOne({ offerId: previousReservation.offerId, status: { $in: ["OFFERED", "VIEWED"] } }).session(session);
        if (previousOffer) {
          previousOffer.status = "EXPIRED";
          await previousOffer.save({ session });
        }
        if (previousOffer && previousOffer.status === "EXPIRED" && !previousOffer.viewedAt) {
          await CaptainDispatchEvent.updateOne({ eventId: `${previousReservation.offerId}:expired-unviewed` }, { $setOnInsert: {
            eventId: `${previousReservation.offerId}:expired-unviewed`, eventType: "OFFER_EXPIRED_UNVIEWED", offerId: previousReservation.offerId,
            jobId: previousOffer.jobId, jobType: previousOffer.jobType, captainId: input.captainId, actor: "SYSTEM",
          } }, { upsert: true, session });
        }
      }
      const captain = await Captain.findOneAndUpdate({
        _id: input.captainId, status: "ACTIVE", isAvailable: true, activeJobId: null,
        locationUpdatedAt: { $gte: new Date(now.getTime() - env.captainLocationMaxAgeSeconds * 1000) },
        $or: [
          { "dispatchReservation.offerId": null },
          { "dispatchReservation.offerId": { $exists: false } },
          { "dispatchReservation.expiresAt": { $lte: now } },
        ],
      }, { $set: {
        dispatchReservation: { offerId, jobId: input.job._id, jobType: input.jobType, expiresAt: input.expiresAt, generation: input.attempt },
        lastIdleStartedAt: null,
      } }, { new: true, session }).select("_id");
      if (!captain) throw new HttpError(409, "Captain already has an active job or offer reservation", "CAPTAIN_DISPATCH_RESERVED");
      const update = {
        $addToSet: { offeredCaptainIds: new mongoose.Types.ObjectId(input.captainId) },
        $set: { offerExpiresAt: input.expiresAt },
      };
      const updatedJob = input.jobType === "FOOD_DELIVERY"
        ? await DeliveryJob.updateOne({ _id: input.job._id, status: "SEARCHING_CAPTAIN", captainId: null, dispatchAttempt: input.attempt }, update, { session })
        : await RideBooking.updateOne({ _id: input.job._id, status: "SEARCHING_CAPTAIN", captainId: null, dispatchAttempt: input.attempt }, update, { session });
      if (updatedJob.modifiedCount !== 1) throw new HttpError(409, "Dispatch job changed while creating offer", "DISPATCH_JOB_CHANGED");
      await CaptainDispatchOffer.create([{
        offerId, jobId: input.job._id, jobType: input.jobType, captainId: input.captainId,
        dispatchAttempt: input.attempt, status: "OFFERED", expiresAt: input.expiresAt,
      }], { session });
      await CaptainDispatchEvent.create([{
        eventId: `${offerId}:created`, eventType: "OFFER_CREATED", offerId, jobId: input.job._id,
        jobType: input.jobType, captainId: input.captainId, actor: "SYSTEM",
      }], { session });
      if (env.captainDispatchFcmEnabled) {
        const key = `captain-offer-notification:${offerId}`;
        await DurableJob.updateOne({ key }, { $setOnInsert: {
          type: "DISPATCH_CAPTAIN_OFFER_NOTIFICATION", key,
          payload: { offerId, captainId: input.captainId, jobId: String(input.job._id), jobType: input.jobType },
          dueAt: now, status: "PENDING", attempts: 0,
        } }, { upsert: true, session });
      }
    });
    await syncCaptainGeoMembership(input.captainId).catch(() => undefined);
    return offerId;
  } catch (error: any) {
    if (error?.code === 11000 || error?.code === "CAPTAIN_DISPATCH_RESERVED" || error?.code === "DISPATCH_JOB_CHANGED") return null;
    throw error;
  }
}

async function enqueueNextSearch(jobId: string, jobType: JobType, dueAt: Date) {
  const job = jobType === "FOOD_DELIVERY"
    ? await DeliveryJob.findById(jobId).select("dispatchAttempt dispatchGeneration status offerExpiresAt").lean()
    : await RideBooking.findById(jobId).select("dispatchAttempt dispatchGeneration status offerExpiresAt").lean();
  if (!job || job.status !== "SEARCHING_CAPTAIN") return;
  const generation = Number((job as any).dispatchGeneration ?? 1);
  const protectedDueAt = job.offerExpiresAt && new Date(job.offerExpiresAt).getTime() > dueAt.getTime() ? new Date(job.offerExpiresAt) : dueAt;
  const key = `captain-search:${jobType}:${jobId}:${generation}:${Number(job.dispatchAttempt ?? 0) + 1}`;
  const existing = await DurableJob.findOne({ key }).select("status dueAt").lean();
  if (existing?.status === "PENDING") {
    if (new Date(existing.dueAt).getTime() < protectedDueAt.getTime()) {
      await DurableJob.updateOne({ key, status: "PENDING" }, { $set: { dueAt: protectedDueAt, nextAttemptAt: protectedDueAt } });
    }
    return;
  }
  if (existing?.status === "FAILED") {
    await DurableJob.updateOne({ key, status: "FAILED" }, { $set: {
      status: "PENDING", dueAt: protectedDueAt, nextAttemptAt: null, attempts: 0, leaseUntil: null, lastError: null,
    } });
    return;
  }
  if (existing) return;
  await DurableJob.updateOne({ key }, { $setOnInsert: {
    type: "DISPATCH_CAPTAIN_SEARCH", key, payload: { jobId, jobType, dispatchGeneration: generation }, dueAt: protectedDueAt, status: "PENDING", attempts: 0,
  } }, { upsert: true });
}

async function finalizeNoCaptain(input: DispatchInput, attempt: number, reason: "NO_ELIGIBLE_CAPTAIN" | "OFFER_WAVE_EXHAUSTED" = "NO_ELIGIBLE_CAPTAIN", attemptAlreadyClaimed = true) {
  if (input.jobType === "FOOD_DELIVERY") {
    const result = await inTransaction(async (session) => {
      const filter = { _id: input.jobId, status: "SEARCHING_CAPTAIN", captainId: null, dispatchAttempt: attemptAlreadyClaimed ? attempt : attempt - 1 };
      const before = await DeliveryJob.findOne(filter).session(session).select("dispatchGeneration dispatchEligibleAttemptCount searchAttempts").lean();
      if (!before) return null;
      const previousEligibleAttempts = before.dispatchEligibleAttemptCount == null
        ? Number((before as any).searchAttempts ?? 0)
        : Number(before.dispatchEligibleAttemptCount ?? 0);
      const eligibleAttempt = previousEligibleAttempts + 1;
      const decision = decideFoodDeliveryDispatchTerminal({ attempt: eligibleAttempt, maxAttempts: env.captainDispatchMaxAttempts, routeFailures: 0, reason });
      const terminalAt = new Date();
      const update: Record<string, any> = {
        $set: { dispatchEligibleAttemptCount: eligibleAttempt },
        $inc: { searchAttempts: 1, ...(attemptAlreadyClaimed ? {} : { dispatchAttempt: 1 }) },
      };
      if (decision.terminal) update.$set = {
        ...update.$set,
        status: "NO_CAPTAIN", offeredCaptainIds: [], offerExpiresAt: null,
        dispatchTerminalReason: reason, dispatchTerminalAttemptCount: eligibleAttempt,
        dispatchTerminalAt: terminalAt, dispatchTerminalGeneration: Number(before.dispatchGeneration ?? 1),
        dispatchRetrySkippedInfrastructure: false,
      };
      const job = await DeliveryJob.findOneAndUpdate(filter, update, { new: true, session });
      if (!job) return null;
      if (!decision.terminal) return { terminal: false, releasedCaptainIds: [] as string[] };
      const order = await FoodOrder.findOneAndUpdate(
        { _id: job.foodOrderId, orderStatus: "DELIVERY_JOB_CREATED", deliveryAssignmentStatus: { $in: [null, "SEARCHING_CAPTAIN"] } },
        { $set: { deliveryAssignmentStatus: "NO_CAPTAIN", deliveryDispatchGeneration: Number(job.dispatchGeneration ?? 1) } },
        { new: true, session },
      ).select("_id orderNumber");
      if (!order) throw new Error("Food order changed before no-Captain terminal transition");
      const releasedCaptainIds = await cancelCaptainDispatchOffersForJob({ jobId: String(job._id), jobType: "FOOD_DELIVERY", actor: "SYSTEM", reasonCategory: "SYSTEM" }, session);
      await AuditLog.create([{
        actorRole: "SYSTEM", action: "FOOD_DELIVERY_NO_CAPTAIN_TERMINAL", entityType: "FOOD_DELIVERY", entityId: job._id,
        metadata: { jobId: input.jobId, orderId: String(job.foodOrderId), orderNumber: job.orderNumber, attempts: eligibleAttempt, finalAttemptAt: job.dispatchTerminalAt, dispatchGeneration: job.dispatchGeneration, terminalReason: reason, retrySkippedInfrastructure: false },
      }], { session });
      return { terminal: true, releasedCaptainIds };
    });
    if (!result) return false;
    await Promise.all(result.releasedCaptainIds.map((captainId) => syncCaptainGeoMembership(captainId).catch(() => undefined)));
    return result.terminal;
  }
  const result = await inTransaction(async (session) => {
    const ride = await RideBooking.findOneAndUpdate(
      { _id: input.jobId, status: "SEARCHING_CAPTAIN", captainId: null, dispatchAttempt: attempt },
      { $set: { status: "NO_CAPTAIN", offeredCaptainIds: [], offerExpiresAt: null }, $unset: { activeCustomerKey: "" } },
      { new: true, session },
    );
    if (!ride) return null;
    const releasedCaptainIds = await cancelCaptainDispatchOffersForJob({ jobId: String(ride._id), jobType: "BIKE_RIDE", actor: "SYSTEM", reasonCategory: "SYSTEM" }, session);
    await AuditLog.create([{ actorRole: "SYSTEM", action: "RIDE_NO_CAPTAIN_AVAILABLE", entityType: "BIKE_RIDE", entityId: ride._id, metadata: { attempts: attempt, jobId: input.jobId, jobType: input.jobType } }], { session });
    return { ride, releasedCaptainIds };
  });
  if (!result) return false;
  await Promise.all(result.releasedCaptainIds.map((captainId) => syncCaptainGeoMembership(captainId).catch(() => undefined)));
  return true;
}

export async function finalizeLegacyFoodNoCaptain(jobId: string, previousAttempt: number, reason: "NO_ELIGIBLE_CAPTAIN" | "OFFER_WAVE_EXHAUSTED") {
  const expectedAttempt = previousAttempt + 1;
  return finalizeNoCaptain({ jobId, jobType: "FOOD_DELIVERY" }, expectedAttempt, reason, false);
}

/** Safe shadow parity: GEO results are compared, but legacy Mongo dispatch remains authoritative. */
export async function shadowCaptainDispatchCandidateSearch(input: DispatchInput): Promise<void> {
  const job = await loadJob(input);
  if (!job) return;
  const pickup = pickupCoordinates(job);
  if (!pickup) return;
  const geoResult = await dispatchGeoService.searchNearby(pickup.longitude, pickup.latitude, env.captainDispatchRadiusKm, env.captainDispatchCandidateLimit * 2);
  const geoCandidates = geoResult.available
    ? await validateMongoCandidates(geoResult.captainIds, job, input.jobType, env.captainDispatchCandidateLimit, geoResult.captains)
    : [];
  const mongoCandidates = await validateMongoCandidates([], job, input.jobType, env.captainDispatchCandidateLimit);
  recentShadowMetrics.comparisons += 1;
  if (!geoResult.available) recentShadowMetrics.redisUnavailable += 1;
  recentShadowMetrics.redisCandidateCount = geoCandidates.length;
  recentShadowMetrics.mongoCandidateCount = mongoCandidates.length;
  const geoIds = geoCandidates.map((row) => String(row._id)).sort();
  const mongoIds = mongoCandidates.map((row) => String(row._id)).sort();
  if (geoResult.available && JSON.stringify(geoIds) === JSON.stringify(mongoIds)) recentShadowMetrics.equalSets += 1;
}


/**
 * Shared dispatch batch. Each job keeps its service type and pickup policy;
 * all candidate reservations are performed against the single Captain record.
 */
export async function dispatchCaptainSearchBatch(inputs: DispatchInput[]) {
  const uniqueInputs = [...new Map(inputs.map((item) => [`${item.jobType}:${item.jobId}`, item])).values()].slice(0, env.captainDispatchMaxBatchJobs);
  const snapshots: Array<{ input: DispatchInput; job: JobSnapshot; candidates: Candidate[]; attempt: number }> = [];
  for (const input of uniqueInputs) {
    if (input.jobType !== "BIKE_RIDE" && input.jobType !== "FOOD_DELIVERY") continue;
    const job = await loadJob(input);
    if (!job) continue;
    const discovered = await discoverCandidates(input, job);
    snapshots.push({ input, job, candidates: discovered.candidates, attempt: Number(job.dispatchAttempt ?? 0) + 1 });
  }
  if (!snapshots.length) return { skipped: true, offeredCount: 0 };

  const allCaptainIds = [...new Set(snapshots.flatMap((item) => item.candidates.map((row) => String(row._id))))].sort();
  const { captains, etaMatrix, distanceMatrix, directionBonusMatrix, routeFailures } = await routeEdges(snapshots, allCaptainIds);
  const signals = await collectFairnessSignals(captains.map((row) => String(row._id)));
  const assignments = scoreAndAssignCaptainBatch({
    jobs: snapshots.map((item) => ({ id: `${item.input.jobType}:${item.input.jobId}` })),
    captains: captains.map((row) => ({ id: String(row._id), signals: signals.get(String(row._id)) })),
    roadEtaSeconds: etaMatrix,
    directionBonusSeconds: directionBonusMatrix,
    scoringConfig: {
      etaWeight: env.captainDispatchEtaWeight,
      idleFairnessWeight: env.captainDispatchIdleFairnessWeight,
      idleFairnessCapSeconds: env.captainDispatchIdleFairnessCapSeconds,
      acceptancePenaltyCapSeconds: env.captainDispatchAcceptancePenaltyCapSeconds,
      cancellationPenaltyCapSeconds: env.captainDispatchCancellationPenaltyCapSeconds,
      minimumAcceptanceSamples: env.captainDispatchMinimumAcceptanceSamples,
    },
  });
  const now = new Date();
  const claimedAttempts = new Map<string, number>();
  for (const item of snapshots) {
    const claimed = await claimJobAttempt(item.input, Number(item.job.dispatchAttempt ?? 0));
    if (claimed) claimedAttempts.set(`${item.input.jobType}:${item.input.jobId}`, claimed);
  }

  const reservedCaptains = new Set<string>();
  const offerCountByJob = new Map<string, number>();
  const offerExpiry = new Date(now.getTime() + env.captainOfferTtlSeconds * 1000);
  const pendingCandidates = new Map<string, Array<{ captainIndex: number; eta: number }>>();
  snapshots.forEach((item, jobIndex) => {
    const key = `${item.input.jobType}:${item.input.jobId}`;
    const assignment = assignments[jobIndex];
    const ranked: Array<{ captainIndex: number; eta: number }> = [];
    const etaRow = etaMatrix[jobIndex];
    if (etaRow) etaRow.forEach((eta, captainIndex) => { if (typeof eta === "number" && Number.isFinite(eta) && captains[captainIndex]) ranked.push({ captainIndex, eta }); });
    ranked.sort((a, b) => a.eta - b.eta || String(captains[a.captainIndex]?._id ?? "").localeCompare(String(captains[b.captainIndex]?._id ?? "")));
    const assignedIndex = assignment ? captains.findIndex((row) => String(row._id) === assignment.captainId) : -1;
    const assignedCandidate = assignedIndex >= 0 ? ranked.find((candidate) => candidate.captainIndex === assignedIndex) : undefined;
    const ordered = assignedCandidate ? [assignedCandidate, ...ranked.filter((candidate) => candidate.captainIndex !== assignedIndex)] : ranked;
    pendingCandidates.set(key, ordered);
  });

  // Offer waves are bounded globally: no Captain is reserved for two jobs in this batch.
  for (let wave = 0; wave < env.captainDispatchOfferWaveSize; wave += 1) {
    for (const item of snapshots) {
      const key = `${item.input.jobType}:${item.input.jobId}`;
      const attempt = claimedAttempts.get(key);
      if (!attempt || (offerCountByJob.get(key) ?? 0) >= env.captainDispatchOfferWaveSize) continue;
      const candidates = pendingCandidates.get(key) ?? [];
      let chosen: { captainIndex: number; eta: number } | undefined;
      while (candidates.length) {
        const next = candidates.shift();
        if (!next) break;
        const nextCaptain = captains[next.captainIndex];
        if (!nextCaptain) continue;
        const captainId = String(nextCaptain._id);
        if (!reservedCaptains.has(captainId)) { chosen = next; break; }
      }
      if (!chosen) continue;
      const selectedCaptain = captains[chosen.captainIndex];
      if (!selectedCaptain) continue;
      const captainId = String(selectedCaptain._id);
      const offerId = await createReservedOffer({ job: item.job, jobType: item.input.jobType, captainId, attempt, expiresAt: offerExpiry });
      if (offerId) {
        reservedCaptains.add(captainId);
        offerCountByJob.set(key, (offerCountByJob.get(key) ?? 0) + 1);
      }
    }
  }

  for (const item of snapshots) {
    const key = `${item.input.jobType}:${item.input.jobId}`;
    const attempt = claimedAttempts.get(key);
    if (!attempt) continue;
    const count = offerCountByJob.get(key) ?? 0;
    if (item.input.jobType === "FOOD_DELIVERY" && count > 0) {
      const currentFoodJob = await DeliveryJob.findOne({ _id: item.input.jobId, status: "SEARCHING_CAPTAIN", captainId: null, dispatchAttempt: attempt }).select("dispatchEligibleAttemptCount searchAttempts").lean();
      if (currentFoodJob) {
        const previousEligibleAttempts = currentFoodJob.dispatchEligibleAttemptCount == null
          ? Number(currentFoodJob.searchAttempts ?? 0)
          : Number(currentFoodJob.dispatchEligibleAttemptCount ?? 0);
        await DeliveryJob.updateOne(
          { _id: item.input.jobId, status: "SEARCHING_CAPTAIN", captainId: null, dispatchAttempt: attempt },
          { $set: { dispatchEligibleAttemptCount: previousEligibleAttempts + 1 }, $inc: { searchAttempts: 1 } },
        );
      }
    }
    if (!count && routeFailures === 0) {
      const noCaptain = await finalizeNoCaptain(item.input, attempt, (item.job?.declinedCaptainIds?.length ?? 0) > 0 ? "OFFER_WAVE_EXHAUSTED" : "NO_ELIGIBLE_CAPTAIN");
      if (noCaptain) continue;
    }
    const delaySeconds = count ? env.captainOfferTtlSeconds
      : attempt >= env.captainDispatchEscalateAfter ? env.captainSearchEscalatedRetrySeconds : env.captainSearchRetrySeconds;
    await enqueueNextSearch(item.input.jobId, item.input.jobType, new Date(Date.now() + delaySeconds * 1000));
  }
  return {
    batchJobs: snapshots.length,
    candidateCaptains: captains.length,
    assignments: assignments.filter(Boolean).length,
    offeredCount: [...offerCountByJob.values()].reduce((sum, count) => sum + count, 0),
    routeFailures,
    validRoadRouteEdges: distanceMatrix.reduce((sum, row) => sum + row.filter((value) => value != null).length, 0),
  };
}


export type CaptainDispatchCancellationActor = "CAPTAIN" | "CUSTOMER" | "SYSTEM";

/** Cancel every still-live offer for a job inside the caller's Mongo transaction. */
export async function cancelCaptainDispatchOffersForJob(input: {
  jobId: string; jobType: JobType; actor: CaptainDispatchCancellationActor;
  reasonCategory?: "SAFETY" | "CUSTOMER" | "RESTAURANT" | "SYSTEM" | "NETWORK" | "UNKNOWN";
}, session: mongoose.ClientSession): Promise<string[]> {
  const offers = await CaptainDispatchOffer.find({
    jobId: input.jobId, jobType: input.jobType, status: { $in: ["OFFERED", "VIEWED"] },
  }).session(session).select("offerId captainId status").lean();
  const releasedCaptainIds: string[] = [];
  const eventType = input.actor === "CAPTAIN" ? "CANCELLED_BY_CAPTAIN" : input.actor === "CUSTOMER" ? "CANCELLED_BY_CUSTOMER" : "CANCELLED_BY_SYSTEM";
  const now = new Date();
  for (const offer of offers as any[]) {
    const reservation = await Captain.updateOne(
      { _id: offer.captainId, "dispatchReservation.offerId": offer.offerId, activeJobId: null },
      { $unset: { dispatchReservation: "" }, $set: { lastIdleStartedAt: now } },
      { session },
    );
    if (reservation.modifiedCount === 1) {
      releasedCaptainIds.push(String(offer.captainId));
      await CaptainDispatchEvent.updateOne({ eventId: `idle-start:${offer.offerId}` }, { $setOnInsert: {
        eventId: `idle-start:${offer.offerId}`, eventType: "IDLE_STARTED", offerId: offer.offerId,
        jobId: offer.jobId, jobType: offer.jobType, captainId: offer.captainId, actor: "SYSTEM",
      } }, { upsert: true, session });
    }
    const changed = await CaptainDispatchOffer.updateOne({ _id: offer._id, status: { $in: ["OFFERED", "VIEWED"] } }, { $set: { status: "CANCELLED" } }, { session });
    if (changed.modifiedCount === 1) {
      await CaptainDispatchEvent.updateOne({ eventId: `${offer.offerId}:cancelled:${input.actor.toLowerCase()}` }, { $setOnInsert: {
        eventId: `${offer.offerId}:cancelled:${input.actor.toLowerCase()}`, eventType, offerId: offer.offerId,
        jobId: input.jobId, jobType: input.jobType, captainId: offer.captainId, actor: input.actor,
        reasonCategory: input.reasonCategory ?? (input.actor === "CUSTOMER" ? "CUSTOMER" : "UNKNOWN"),
      } }, { upsert: true, session });
    }
  }
  return releasedCaptainIds;
}

/** Record cancellation of an already accepted offer without changing job or financial state. */
export async function recordCaptainDispatchCancellation(input: {
  jobId: string; jobType: JobType; captainId: string; actor: CaptainDispatchCancellationActor;
  reasonCategory?: "AVOIDABLE_CAPTAIN" | "SAFETY" | "CUSTOMER" | "RESTAURANT" | "SYSTEM" | "NETWORK" | "UNKNOWN";
}, session?: mongoose.ClientSession): Promise<boolean> {
  let query = CaptainDispatchOffer.findOne({ jobId: input.jobId, jobType: input.jobType, captainId: input.captainId, status: "ACCEPTED" }).sort({ createdAt: -1 });
  if (session) query = query.session(session);
  const offer = await query.select("offerId").lean();
  if (!offer) return false;
  const eventType = input.actor === "CAPTAIN" ? "CANCELLED_BY_CAPTAIN" : input.actor === "CUSTOMER" ? "CANCELLED_BY_CUSTOMER" : "CANCELLED_BY_SYSTEM";
  await CaptainDispatchEvent.updateOne({ eventId: `${offer.offerId}:cancelled:${input.actor.toLowerCase()}` }, { $setOnInsert: {
    eventId: `${offer.offerId}:cancelled:${input.actor.toLowerCase()}`, eventType, offerId: offer.offerId,
    jobId: input.jobId, jobType: input.jobType, captainId: input.captainId, actor: input.actor,
    reasonCategory: input.reasonCategory ?? (input.actor === "CUSTOMER" ? "CUSTOMER" : "UNKNOWN"),
  } }, session ? { upsert: true, session } : { upsert: true });
  return true;
}

/** Releases the single live offer reservation when an online Captain goes offline. */
export async function releaseCaptainDispatchReservation(captainId: string, reasonCategory: "SYSTEM" | "UNKNOWN" = "SYSTEM") {
  const released = await inTransaction(async (session) => {
    const captain = await Captain.findById(captainId).session(session).select("dispatchReservation");
    const reservation = captain?.dispatchReservation as any;
    if (!captain || !reservation?.offerId) return null;
    const offer = await CaptainDispatchOffer.findOne({ offerId: reservation.offerId, captainId, status: { $in: ["OFFERED", "VIEWED"] } }).session(session);
    await Captain.updateOne(
      { _id: captainId, "dispatchReservation.offerId": reservation.offerId, activeJobId: null },
      { $unset: { dispatchReservation: "" }, $set: { lastIdleStartedAt: null } },
      { session },
    );
    if (!offer) return null;
    offer.status = "CANCELLED";
    await offer.save({ session });
    await CaptainDispatchEvent.updateOne({ eventId: `${offer.offerId}:cancelled:offline` }, { $setOnInsert: {
      eventId: `${offer.offerId}:cancelled:offline`, eventType: "CANCELLED_BY_SYSTEM", offerId: offer.offerId,
      jobId: offer.jobId, jobType: offer.jobType, captainId, actor: "SYSTEM", reasonCategory,
    } }, { upsert: true, session });
    return { jobId: String(offer.jobId), jobType: offer.jobType as JobType };
  });
  await syncCaptainGeoMembership(captainId).catch(() => undefined);
  if (released) await enqueueNextSearch(released.jobId, released.jobType, new Date());
  return { released: Boolean(released) };
}

export async function getCaptainDispatchOffer(captainId: string, offerId: string) {
  const now = new Date();
  const offer = await CaptainDispatchOffer.findOne({ offerId, captainId, status: { $in: ["OFFERED", "VIEWED"] }, expiresAt: { $gt: now } }).lean();
  if (!offer) throw new HttpError(404, "Dispatch offer is expired or unavailable", "DISPATCH_OFFER_UNAVAILABLE");
  const captain = await Captain.findOne({ _id: captainId, status: "ACTIVE", isAvailable: true, activeJobId: null,
    locationUpdatedAt: { $gte: new Date(now.getTime() - env.captainLocationMaxAgeSeconds * 1000) },
    "dispatchReservation.offerId": offerId, "dispatchReservation.jobId": offer.jobId,
    "dispatchReservation.expiresAt": { $gt: now } }).select("_id").lean();
  if (!captain || await CaptainSuspension.exists({ captainId, active: true })) throw new HttpError(409, "Dispatch offer reservation is no longer valid", "DISPATCH_OFFER_EXPIRED");
  const job = offer.jobType === "FOOD_DELIVERY"
    ? await DeliveryJob.findOne({ _id: offer.jobId, status: "SEARCHING_CAPTAIN", captainId: null, offeredCaptainIds: captainId, offerExpiresAt: { $gt: now } })
      .select("_id orderNumber pickup drop itemSummary parcelFarePaise customerDeliveryChargePaise totalCollectionPaise rangeUnlockFeePaise totalCaptainEarningPaise cashToCollectFromCustomerPaise distanceKm status")
      .lean()
    : await RideBooking.findOne({ _id: offer.jobId, status: "SEARCHING_CAPTAIN", captainId: null, offeredCaptainIds: captainId, offerExpiresAt: { $gt: now } })
      .select("_id bookingNumber pickup destination estimatedFarePaise distanceKm status paymentMethod")
      .lean();
  if (!job) throw new HttpError(409, "Dispatch job is no longer searching", "DISPATCH_JOB_UNAVAILABLE");
  if (offer.status === "OFFERED") {
    await CaptainDispatchOffer.updateOne({ _id: offer._id, status: "OFFERED" }, { $set: { status: "VIEWED", viewedAt: now } });
    await CaptainDispatchEvent.updateOne({ eventId: `${offerId}:viewed` }, { $setOnInsert: { eventId: `${offerId}:viewed`, eventType: "OFFER_RECEIVED", offerId, jobId: offer.jobId, jobType: offer.jobType, captainId, actor: "CAPTAIN" } }, { upsert: true });
  }
  return { offerId, jobId: String(offer.jobId), jobType: offer.jobType, expiresAt: offer.expiresAt, job };
}

/**
 * Reconcile an ambiguous Captain accept response. The offer must belong to the
 * authenticated Captain. Job details are returned only when MongoDB confirms
 * that this same Captain owns the assignment; another Captain's data is never
 * exposed through this endpoint.
 */
export async function reconcileCaptainDispatchOffer(captainId: string, offerId: string) {
  const offer = await CaptainDispatchOffer.findOne({ offerId, captainId })
    .select("offerId captainId jobId jobType status expiresAt")
    .lean();
  if (!offer) throw new HttpError(404, "Dispatch offer was not found for this Captain", "DISPATCH_OFFER_UNAVAILABLE");

  const job = offer.jobType === "FOOD_DELIVERY"
    ? await DeliveryJob.findById(offer.jobId)
      .select("_id captainId orderNumber pickup drop itemSummary parcelFarePaise customerDeliveryChargePaise totalCollectionPaise rangeUnlockFeePaise totalCaptainEarningPaise cashToCollectFromCustomerPaise distanceKm status")
      .lean()
    : await RideBooking.findById(offer.jobId)
      .select("_id captainId bookingNumber pickup destination estimatedFarePaise distanceKm status paymentMethod")
      .lean();

  const reconciliation = resolveCaptainOfferReconciliation({
    jobExists: Boolean(job),
    captainId: String(captainId),
    assignedCaptainId: job?.captainId ? String(job.captainId) : null,
    jobStatus: job?.status ?? null,
    offerStatus: String(offer.status),
    expiresAt: offer.expiresAt,
  });
  if (reconciliation === "ACCEPTED" && job) {
    const { captainId: _owner, ...safeJob } = job as any;
    return { status: "ACCEPTED" as const, offerId, jobId: String(offer.jobId), jobType: offer.jobType, job: safeJob };
  }
  if (reconciliation === "ASSIGNED_ELSEWHERE") {
    return { status: "ASSIGNED_ELSEWHERE" as const, offerId, jobId: String(offer.jobId), jobType: offer.jobType };
  }
  if (reconciliation === "EXPIRED_UNASSIGNED") {
    return { status: "EXPIRED_UNASSIGNED" as const, offerId, jobId: String(offer.jobId), jobType: offer.jobType };
  }
  if (reconciliation === "OFFER_AVAILABLE") {
    return { status: "OFFER_AVAILABLE" as const, offerId, jobId: String(offer.jobId), jobType: offer.jobType, expiresAt: offer.expiresAt };
  }
  return { status: "UNAVAILABLE" as const, offerId, jobId: String(offer.jobId), jobType: offer.jobType };
}

/** Expire offers in bounded batches and release only the matching reservation generation. */
export async function expireCaptainDispatchOffersBatch(limit = 200) {
  const now = new Date();
  const due = await CaptainDispatchOffer.find({ status: { $in: ["OFFERED", "VIEWED"] }, expiresAt: { $lte: now } })
    .select("offerId jobId jobType captainId status expiresAt").sort({ expiresAt: 1 }).limit(Math.min(500, Math.max(1, limit))).lean();
  let expired = 0;
  for (const offer of due as any[]) {
    await inTransaction(async (session) => {
      const changed = await CaptainDispatchOffer.findOneAndUpdate({ _id: offer._id, status: { $in: ["OFFERED", "VIEWED"] }, expiresAt: { $lte: now } }, { $set: { status: "EXPIRED" } }, { new: true, session });
      if (!changed) return;
      const reservationReleased = await Captain.updateOne({ _id: offer.captainId, "dispatchReservation.offerId": offer.offerId, activeJobId: null }, { $unset: { dispatchReservation: "" }, $set: { lastIdleStartedAt: now } }, { session });
      if (reservationReleased.modifiedCount === 1) {
        await CaptainDispatchEvent.updateOne({ eventId: `idle-start:${offer.offerId}` }, { $setOnInsert: {
          eventId: `idle-start:${offer.offerId}`, eventType: "IDLE_STARTED", offerId: offer.offerId,
          jobId: offer.jobId, jobType: offer.jobType, captainId: offer.captainId, actor: "SYSTEM",
        } }, { upsert: true, session });
      }
      if (offer.status === "OFFERED") {
        await CaptainDispatchEvent.updateOne({ eventId: `${offer.offerId}:expired-unviewed` }, { $setOnInsert: {
          eventId: `${offer.offerId}:expired-unviewed`, eventType: "OFFER_EXPIRED_UNVIEWED", offerId: offer.offerId,
          jobId: offer.jobId, jobType: offer.jobType, captainId: offer.captainId, actor: "SYSTEM",
        } }, { upsert: true, session });
      }
      expired += 1;
    });
    await syncCaptainGeoMembership(String(offer.captainId)).catch(() => undefined);
  }
  return { scanned: due.length, expired };
}


export async function declineCaptainDispatchOffer(captainId: string, offerId: string) {
  const result = await inTransaction(async (session) => {
    const now = new Date();
    const offer = await CaptainDispatchOffer.findOne({ offerId, captainId, status: { $in: ["OFFERED", "VIEWED"] }, expiresAt: { $gt: now } }).session(session);
    if (!offer) throw new HttpError(409, "Dispatch offer is expired or no longer available", "DISPATCH_OFFER_EXPIRED");
    if (offer.jobType === "FOOD_DELIVERY") {
      await DeliveryJob.updateOne({ _id: offer.jobId, status: "SEARCHING_CAPTAIN", captainId: null }, { $addToSet: { declinedCaptainIds: captainId } }, { session });
    } else {
      await RideBooking.updateOne({ _id: offer.jobId, status: "SEARCHING_CAPTAIN", captainId: null }, { $addToSet: { declinedCaptainIds: captainId } }, { session });
    }
    const released = await Captain.updateOne({ _id: captainId, "dispatchReservation.offerId": offerId, activeJobId: null }, { $unset: { dispatchReservation: "" }, $set: { lastIdleStartedAt: now } }, { session });
    if (released.modifiedCount !== 1) throw new HttpError(409, "Offer reservation changed", "DISPATCH_OFFER_RESERVATION_CHANGED");
    offer.status = "DECLINED"; offer.declinedAt = now; await offer.save({ session });
    await CaptainDispatchEvent.create([
      { eventId: `${offerId}:declined`, eventType: "EXPLICITLY_DECLINED", offerId, jobId: offer.jobId, jobType: offer.jobType, captainId, actor: "CAPTAIN" },
      { eventId: `idle-start:${offerId}`, eventType: "IDLE_STARTED", offerId, jobId: offer.jobId, jobType: offer.jobType, captainId, actor: "SYSTEM" },
    ], { session });
    return { jobId: String(offer.jobId), jobType: offer.jobType as JobType };
  });
  await syncCaptainGeoMembership(captainId).catch(() => undefined);
  await enqueueNextSearch(result.jobId, result.jobType, new Date());
  return { declined: true };
}

function messagingOrNull() {
  if (!env.firebaseServiceAccountJsonBase64) return null;
  if (!getApps().length) {
    const json = JSON.parse(Buffer.from(env.firebaseServiceAccountJsonBase64, "base64").toString("utf8"));
    initializeApp({ credential: cert(json) });
  }
  return getMessaging();
}

export async function registerCaptainDispatchDevice(input: { captainId: string; token: string; platform: "android" | "ios"; appInstanceId?: string }) {
  if (!input.token || input.token.length > 4096) throw new HttpError(400, "A valid FCM token is required", "CAPTAIN_FCM_TOKEN_INVALID");
  const tokenHash = crypto.createHash("sha256").update(input.token).digest("hex");
  await CaptainDeviceRegistration.updateOne({ tokenHash }, { $set: {
    captainId: input.captainId, token: input.token, platform: input.platform,
    appInstanceId: input.appInstanceId ?? null, active: true, lastSeenAt: new Date(),
  } }, { upsert: true });
  return { registered: true };
}

export async function unregisterCaptainDispatchDevice(captainId: string, token: string) {
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  await CaptainDeviceRegistration.updateOne({ captainId, tokenHash, active: true }, { $set: { active: false, lastSeenAt: new Date() } });
  return { unregistered: true };
}

export async function dispatchCaptainOfferNotification(offerId: string) {
  if (!env.captainDispatchFcmEnabled) return { skipped: true, reason: "fcm_disabled" };
  const now = new Date();
  const offer = await CaptainDispatchOffer.findOne({ offerId, status: { $in: ["OFFERED", "VIEWED"] }, expiresAt: { $gt: now } }).lean();
  if (!offer) return { skipped: true, reason: "offer_expired" };
  const captain = await Captain.findOne({ _id: offer.captainId, status: "ACTIVE", isAvailable: true, activeJobId: null,
    locationUpdatedAt: { $gte: new Date(now.getTime() - env.captainLocationMaxAgeSeconds * 1000) },
    "dispatchReservation.offerId": offerId, "dispatchReservation.jobId": offer.jobId,
    "dispatchReservation.expiresAt": { $gt: now } }).select("_id").lean();
  if (!captain || await CaptainSuspension.exists({ captainId: offer.captainId, active: true })) return { skipped: true, reason: "reservation_changed" };
  const devices = await CaptainDeviceRegistration.find({ captainId: offer.captainId, active: true }).select("+token tokenHash platform").limit(500).lean();
  const messaging = messagingOrNull();
  if (!messaging || !devices.length) {
    await CaptainDispatchEvent.updateOne({ eventId: `${offerId}:fcm-failed` }, { $setOnInsert: { eventId: `${offerId}:fcm-failed`, eventType: "FCM_SEND_FAILED", offerId, jobId: offer.jobId, jobType: offer.jobType, captainId: offer.captainId, actor: "FCM_PROVIDER", metadata: { reason: !messaging ? "firebase_not_configured" : "no_active_token" } } }, { upsert: true });
    throw new Error("Captain dispatch notification is unavailable; offer remains valid for polling fallback");
  }
  const ttl = Math.max(1_000, offer.expiresAt.getTime() - Date.now());
  const response = await messaging.sendEachForMulticast({
    tokens: devices.map((device: any) => String(device.token)),
    // Android must receive data-only FCM so the native service can persist the
    // identifier before RNFirebase headless handling. No offer is actionable
    // until the Captain app completes its authenticated Backend GET.
    data: { type: "CAPTAIN_DISPATCH_OFFER", offerId, jobId: String(offer.jobId), jobType: offer.jobType, expiresAt: offer.expiresAt.toISOString(), eventId: `${offerId}:notification` },
    android: { priority: "high", ttl, collapseKey: "captain_dispatch_offer" },
    // Keep the iOS alert fallback without a top-level notification object that
    // would divert Android away from the native data-only service.
    apns: {
      headers: { "apns-priority": "10", "apns-expiration": String(Math.floor(offer.expiresAt.getTime() / 1000)) },
      payload: { aps: { alert: { title: "New ByLoop offer", body: "Open ByLoop Captain to review the offer." }, sound: "default" } },
    },
  });
  const invalidHashes: string[] = [];
  response.responses.forEach((item, index) => {
    const code = item.error?.code ?? "";
    const device = devices[index];
    if (device && (code.includes("registration-token-not-registered") || code.includes("invalid-registration-token"))) invalidHashes.push(device.tokenHash);
  });
  if (invalidHashes.length) await CaptainDeviceRegistration.updateMany({ tokenHash: { $in: invalidHashes } }, { $set: { active: false } });
  const eventType = response.successCount > 0 ? "FCM_SEND_ACCEPTED_BY_PROVIDER" : "FCM_SEND_FAILED";
  await CaptainDispatchEvent.updateOne({ eventId: `${offerId}:fcm:${eventType}` }, { $setOnInsert: {
    eventId: `${offerId}:fcm:${eventType}`, eventType, offerId, jobId: offer.jobId, jobType: offer.jobType,
    captainId: offer.captainId, actor: "FCM_PROVIDER", metadata: { sentCount: response.successCount, totalCount: devices.length },
  } }, { upsert: true });
  if (response.successCount === 0) throw new Error("FCM provider did not accept the Captain offer notification");
  return { acceptedByProvider: response.successCount, total: devices.length };
}

export function getCaptainDispatchV2Metrics() {
  return { mode: env.captainDispatchV2Mode, vehicleCompatibility: { mode: env.captainVehicleCompatibilityMode, ...vehicleMetrics }, geo: dispatchGeoService.getMetrics(), locationOptimization: getCaptainLocationOptimizationMetrics(), shadow: { ...recentShadowMetrics }, routes: { ...routeMetrics }, direction: { enabled: env.captainDirectionEnabled, freshnessSeconds: env.captainDirectionFreshnessSeconds, maxBonusSeconds: env.captainDirectionMaxBonusSeconds }, limits: {
    batchJobs: env.captainDispatchMaxBatchJobs, candidates: env.captainDispatchCandidateLimit,
    offerWave: env.captainDispatchOfferWaveSize, providerConcurrency: 16,
  } };
}
