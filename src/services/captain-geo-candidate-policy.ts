import type { CaptainDispatchGeoCandidate, CaptainDispatchGeoSnapshotToken } from "./redis-dispatch-geo.core.js";

export type CaptainWithAuthoritativeEligibility = {
  _id: unknown;
  [key: string]: unknown;
};

/**
 * Compose a MongoDB-authorized Captain with the current Redis live-location
 * snapshot. MongoDB fields decide whether the Captain may be considered; Redis
 * supplies only the volatile coordinates/freshness/direction used for routing.
 */
export function withRedisLiveCaptainLocation<T extends CaptainWithAuthoritativeEligibility>(
  captain: T,
  live: CaptainDispatchGeoCandidate,
): T & {
  location: { type: "Point"; coordinates: [number, number] };
  locationUpdatedAt: Date;
  headingDegrees: number | null;
  headingSpeedMps: number | null;
  headingAccuracyM: number | null;
  headingUpdatedAt: Date | null;
} {
  return {
    ...captain,
    location: { type: "Point", coordinates: [live.longitude, live.latitude] },
    // For this dispatch-only in-memory candidate, this is Redis server last-seen.
    // It is not persisted into MongoDB or exposed through API payloads.
    locationUpdatedAt: new Date(live.lastSeenAt),
    headingDegrees: live.headingDegrees,
    headingSpeedMps: live.headingSpeedMps,
    headingAccuracyM: live.headingAccuracyM,
    headingUpdatedAt: live.headingUpdatedAt ? new Date(live.headingUpdatedAt) : null,
  };
}

/**
 * Remove MongoDB-ineligible GEO rows only if the Redis snapshot that was
 * validated is still current. A later location upsert must survive cleanup.
 */
export async function removeInvalidRedisCandidateSnapshots(
  invalidCaptainIds: string[],
  geoCandidates: CaptainDispatchGeoCandidate[],
  removeIfSnapshot: (captainId: string, token: CaptainDispatchGeoSnapshotToken) => Promise<{ available: boolean; removed: boolean }>,
): Promise<void> {
  const snapshotById = new Map(geoCandidates.map((candidate) => [candidate.captainId, candidate.snapshotToken]));
  await Promise.all(invalidCaptainIds.map(async (captainId) => {
    const snapshot = snapshotById.get(String(captainId));
    // No snapshot means there is no safe compare token; do not perform an
    // unconditional deletion based on an unrelated or missing read.
    if (!snapshot) return;
    await removeIfSnapshot(String(captainId), snapshot).catch(() => ({ available: false, removed: false }));
  }));
}
