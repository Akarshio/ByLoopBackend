import { Captain, CaptainSuspension } from "../models/index.js";
import { env } from "../config/env.js";
import { dispatchGeoService, type CaptainDispatchGeoMetadata } from "./redis-dispatch-geo.service.js";

export type CaptainGeoSyncResult = "ADDED" | "REMOVED" | "SKIPPED" | "UNAVAILABLE";
export type LiveCaptainGeoSyncResult = {
  eligible: boolean;
  redisAvailable: boolean;
  indexed: boolean;
  staleUpdate: boolean;
};
export type CaptainLiveLocationSnapshot = {
  latitude: number;
  longitude: number;
  receivedAt: Date;
  fixTimestampMs: number | null;
  direction: CaptainDispatchGeoMetadata;
};

// Process-local keyset cursor: bounded batches rotate through all eligible Captains.
let lastReconciledCaptainId: string | null = null;

/**
 * Update the live GEO index using the Captain document already loaded by
 * requireCaptain(). This avoids a redundant Captain.findById() on every GPS
 * ping. Every suspension write also changes Captain.status to SUSPENDED; the
 * dispatch transaction still independently checks CaptainSuspension.
 */
export async function syncCaptainGeoMembershipFromLiveLocation(
  captain: any,
  location: CaptainLiveLocationSnapshot,
): Promise<LiveCaptainGeoSyncResult> {
  const now = location.receivedAt.getTime();
  const reservation = captain?.dispatchReservation;
  const hasLiveReservation = Boolean(
    reservation?.offerId && reservation.expiresAt && new Date(reservation.expiresAt).getTime() > now,
  );
  const eligible = captain?.status === "ACTIVE"
    && captain?.isAvailable === true
    && !captain?.activeJobId
    && !hasLiveReservation;

  if (env.captainDispatchV2Mode === "off" || !env.upstashRedisEnabled) {
    return { eligible, redisAvailable: false, indexed: false, staleUpdate: false };
  }
  if (!eligible) {
    // The decision is based on the authenticated Captain snapshot at this
    // request's server receive time. A later same-generation live location
    // update (notably one arriving after a reservation expires) must win.
    const removal = await dispatchGeoService.removeCaptainIfEligibilityVersion(
      String(captain?._id ?? ""),
      Number(captain?.dispatchEligibilityVersion ?? 0),
      { notAfterLastSeenAt: now },
    );
    return { eligible: false, redisAvailable: removal.available, indexed: false, staleUpdate: false };
  }

  const result = await dispatchGeoService.upsertCaptainSnapshot(
    String(captain._id),
    location.longitude,
    location.latitude,
    now,
    {
      ...location.direction,
      fixTimestampMs: location.fixTimestampMs,
      eligibilityVersion: Number(captain?.dispatchEligibilityVersion ?? 0),
    },
  );
  return {
    eligible: true,
    redisAvailable: result.available,
    indexed: result.available && result.applied,
    staleUpdate: result.available && !result.applied,
  };
}

/** MongoDB remains authoritative; Redis GEO is only a bounded candidate index. */
export async function syncCaptainGeoMembership(captainId: string): Promise<CaptainGeoSyncResult> {
  if (env.captainDispatchV2Mode === "off" || !env.upstashRedisEnabled) return "SKIPPED";
  const captain = await Captain.findById(captainId)
    .select("status isAvailable activeJobId dispatchReservation dispatchEligibilityVersion location locationUpdatedAt locationFixTimestampMs headingDegrees headingSpeedMps headingAccuracyM headingUpdatedAt")
    .lean();
  if (!captain) {
    return await dispatchGeoService.removeCaptain(captainId) ? "REMOVED" : "UNAVAILABLE";
  }
  const now = Date.now();
  const suspension = captain.status === "ACTIVE" ? await CaptainSuspension.exists({ captainId, active: true }) : null;
  const reservation = captain.dispatchReservation;
  const hasLiveReservation = Boolean(reservation?.offerId && reservation.expiresAt && new Date(reservation.expiresAt).getTime() > now);
  const coordinates = captain.location?.coordinates;
  const checkpointAt = captain.locationUpdatedAt ? new Date(captain.locationUpdatedAt).getTime() : null;
  const fresh = Boolean(checkpointAt !== null && Number.isFinite(checkpointAt) && now - checkpointAt <= env.captainLocationMaxAgeSeconds * 1000);
  const longitudeCoordinate = coordinates?.[0];
  const latitudeCoordinate = coordinates?.[1];
  const validCoordinates = Array.isArray(coordinates) && coordinates.length === 2
    && typeof longitudeCoordinate === "number" && Number.isFinite(longitudeCoordinate) && longitudeCoordinate >= -180 && longitudeCoordinate <= 180
    && typeof latitudeCoordinate === "number" && Number.isFinite(latitudeCoordinate) && latitudeCoordinate >= -85.05112878 && latitudeCoordinate <= 85.05112878;
  const lifecycleIneligible = captain.status !== "ACTIVE" || Boolean(suspension) || captain.isAvailable !== true || Boolean(captain.activeJobId);
  const eligible = !lifecycleIneligible && !hasLiveReservation && fresh && validCoordinates;
  if (!eligible) {
    // Static lifecycle changes advance dispatchEligibilityVersion and remove
    // the prior version immediately. Time-dependent decisions do not advance
    // that version: reservation expiry uses the decision time as a fence,
    // while stale/missing Mongo checkpoints use the checkpoint timestamp.
    // This prevents an older Mongo snapshot from deleting Redis-only live
    // coordinates accepted after that snapshot within the same generation.
    let notAfterLastSeenAt: number | undefined;
    if (!lifecycleIneligible) {
      const sameGenerationFences: number[] = [];
      if (hasLiveReservation) sameGenerationFences.push(now);
      if (!fresh) sameGenerationFences.push(checkpointAt ?? now);
      if (!validCoordinates) sameGenerationFences.push(now);
      if (sameGenerationFences.length) notAfterLastSeenAt = Math.min(...sameGenerationFences);
    }
    const removal = await dispatchGeoService.removeCaptainIfEligibilityVersion(
      captainId,
      Number((captain as any).dispatchEligibilityVersion ?? 0),
      notAfterLastSeenAt === undefined ? {} : { notAfterLastSeenAt },
    );
    if (!removal.available) return "UNAVAILABLE";
    return removal.removed ? "REMOVED" : "SKIPPED";
  }
  const longitude = longitudeCoordinate;
  const latitude = latitudeCoordinate;
  if (typeof longitude !== "number" || typeof latitude !== "number" || !Number.isFinite(longitude) || !Number.isFinite(latitude)) return "SKIPPED";
  const result = await dispatchGeoService.upsertCaptainSnapshot(
    captainId,
    longitude,
    latitude,
    new Date(captain.locationUpdatedAt!).getTime(),
    {
      fixTimestampMs: Number.isFinite(captain.locationFixTimestampMs) ? Number(captain.locationFixTimestampMs) : null,
      eligibilityVersion: Number((captain as any).dispatchEligibilityVersion ?? 0),
      headingDegrees: captain.headingDegrees ?? null,
      headingSpeedMps: captain.headingSpeedMps ?? null,
      headingAccuracyM: captain.headingAccuracyM ?? null,
      headingUpdatedAt: captain.headingUpdatedAt ? new Date(captain.headingUpdatedAt).getTime() : null,
    },
  );
  return result.available ? "ADDED" : "UNAVAILABLE";
}

/** Bounded recovery batch; Mongo remains the source of truth. */
export async function reconcileCaptainGeoMembershipBatch(limit = 200): Promise<{ scanned: number; indexed: number; unavailable: number }> {
  if (env.captainDispatchV2Mode === "off" || !env.upstashRedisEnabled) return { scanned: 0, indexed: 0, unavailable: 0 };
  const freshAfter = new Date(Date.now() - env.captainLocationMaxAgeSeconds * 1000);
  const pageLimit = Math.min(500, Math.max(1, limit));
  const baseFilter: Record<string, any> = { status: "ACTIVE", isAvailable: true, activeJobId: null, locationUpdatedAt: { $gte: freshAfter }, location: { $ne: null } };
  let rows = await Captain.find({ ...baseFilter, ...(lastReconciledCaptainId ? { _id: { $gt: lastReconciledCaptainId } } : {}) })
    .select("_id").sort({ _id: 1 }).limit(pageLimit).lean();
  if (!rows.length && lastReconciledCaptainId) {
    lastReconciledCaptainId = null;
    rows = await Captain.find(baseFilter).select("_id").sort({ _id: 1 }).limit(pageLimit).lean();
  }
  const lastRow = rows[rows.length - 1];
  if (lastRow) lastReconciledCaptainId = String(lastRow._id);
  let indexed = 0;
  let unavailable = 0;
  for (const row of rows) {
    const result = await syncCaptainGeoMembership(String(row._id));
    if (result === "ADDED") indexed += 1;
    else if (result === "UNAVAILABLE") unavailable += 1;
  }
  return { scanned: rows.length, indexed, unavailable };
}

/** Bounded Redis-only cleanup of expired and pre-index GEO members. */
export async function pruneCaptainGeoMembershipBatch(limit = 200) {
  if (env.captainDispatchV2Mode === "off" || !env.upstashRedisEnabled) {
    return { stalePruned: 0, orphanedPruned: 0, available: true };
  }
  const [stale, orphaned] = await Promise.all([
    dispatchGeoService.pruneStaleCaptains(limit),
    dispatchGeoService.pruneOrphanedGeoMembers(limit),
  ]);
  return {
    stalePruned: stale.pruned,
    orphanedPruned: orphaned.removed,
    available: stale.available && orphaned.available,
  };
}
