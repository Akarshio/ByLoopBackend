export type CaptainLocationCheckpointReason =
  | "COMPATIBILITY_MODE"
  | "NOT_DISPATCH_ELIGIBLE"
  | "INITIAL_CHECKPOINT"
  | "TIME_INTERVAL"
  | "DISTANCE_THRESHOLD"
  | "REDIS_UNAVAILABLE"
  | "SKIP";

export type CaptainLocationCheckpointDecision = {
  shouldPersist: boolean;
  reason: CaptainLocationCheckpointReason;
  distanceFromCheckpointMeters: number | null;
  checkpointAgeMs: number | null;
};

export type CaptainLocationCheckpointInput = {
  mode: "off" | "shadow" | "active";
  dispatchEligible: boolean;
  redisAvailable: boolean;
  nowMs: number;
  lastCheckpointAtMs?: number | null;
  lastCheckpointLongitude?: number | null;
  lastCheckpointLatitude?: number | null;
  longitude: number;
  latitude: number;
  normalIntervalMs: number;
  outageIntervalMs: number;
  movementThresholdMeters: number;
};

const EARTH_RADIUS_METERS = 6_371_000;
const toRadians = (degrees: number) => (degrees * Math.PI) / 180;

export function distanceBetweenCoordinatesMeters(
  a: { latitude: number; longitude: number },
  b: { latitude: number; longitude: number },
): number {
  const lat1 = toRadians(a.latitude);
  const lat2 = toRadians(b.latitude);
  const deltaLat = lat2 - lat1;
  const deltaLon = toRadians(b.longitude - a.longitude);
  const h = Math.sin(deltaLat / 2) ** 2
    + Math.cos(lat1) * Math.cos(lat2) * Math.sin(deltaLon / 2) ** 2;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Decide whether a live GPS ping needs a durable Captain-document checkpoint.
 * Redis-primary operation uses bounded time/distance checkpoints; a Redis
 * outage checkpoints each accepted heartbeat so the MongoDB $near fallback
 * remains fresh. OFF/SHADOW and non-dispatch-eligible callers preserve the
 * legacy per-update persistence behavior.
 */
export function decideCaptainLocationCheckpoint(
  input: CaptainLocationCheckpointInput,
): CaptainLocationCheckpointDecision {
  if (input.mode !== "active") {
    return { shouldPersist: true, reason: "COMPATIBILITY_MODE", distanceFromCheckpointMeters: null, checkpointAgeMs: null };
  }
  if (!input.dispatchEligible) {
    return { shouldPersist: true, reason: "NOT_DISPATCH_ELIGIBLE", distanceFromCheckpointMeters: null, checkpointAgeMs: null };
  }

  const lastAt = Number(input.lastCheckpointAtMs ?? 0);
  const hasCheckpoint = Number.isFinite(lastAt) && lastAt > 0
    && Number.isFinite(input.lastCheckpointLongitude)
    && Number.isFinite(input.lastCheckpointLatitude);
  if (!hasCheckpoint) {
    return { shouldPersist: true, reason: "INITIAL_CHECKPOINT", distanceFromCheckpointMeters: null, checkpointAgeMs: null };
  }

  const checkpointAgeMs = Math.max(0, input.nowMs - lastAt);
  const distanceFromCheckpointMeters = distanceBetweenCoordinatesMeters(
    { latitude: Number(input.lastCheckpointLatitude), longitude: Number(input.lastCheckpointLongitude) },
    { latitude: input.latitude, longitude: input.longitude },
  );

  if (!input.redisAvailable) {
    if (distanceFromCheckpointMeters >= input.movementThresholdMeters || checkpointAgeMs >= input.outageIntervalMs) {
      return {
        shouldPersist: true,
        reason: "REDIS_UNAVAILABLE",
        distanceFromCheckpointMeters,
        checkpointAgeMs,
      };
    }
    return { shouldPersist: false, reason: "SKIP", distanceFromCheckpointMeters, checkpointAgeMs };
  }
  if (distanceFromCheckpointMeters >= input.movementThresholdMeters) {
    return { shouldPersist: true, reason: "DISTANCE_THRESHOLD", distanceFromCheckpointMeters, checkpointAgeMs };
  }
  if (checkpointAgeMs >= input.normalIntervalMs) {
    return { shouldPersist: true, reason: "TIME_INTERVAL", distanceFromCheckpointMeters, checkpointAgeMs };
  }
  return { shouldPersist: false, reason: "SKIP", distanceFromCheckpointMeters, checkpointAgeMs };
}

const requestLatencySamplesMs: number[] = [];
const checkpointLatencySamplesMs: number[] = [];
const redisLatencySamplesMs: number[] = [];
const candidateDiscoveryLatencySamplesMs: number[] = [];
const mongoFallbackLatencySamplesMs: number[] = [];
const metrics = {
  mongoFallbackSearches: 0,
  mongoFallbackCandidateRows: 0,
  mongoFallbackEligibleCandidates: 0,
  mongoFallbackMaxCandidateAgeMs: null as number | null,
  mongoFallbackLastDurationMs: null as number | null,
  locationUpdateRequestsReceived: 0,
  locationUpdatesValidated: 0,
  captainAuthSnapshotReads: 0,
  mongoCheckpointAttempts: 0,
  mongoCheckpointWrites: 0,
  mongoCheckpointFailures: 0,
  mongoCheckpointSkipped: 0,
  eligibleRedisGeoUpsertAttempts: 0,
  eligibleRedisGeoUpsertSuccesses: 0,
  eligibleRedisGeoUpsertFailures: 0,
  redisStaleUpdatesIgnored: 0,
  checkpointByReason: {
    COMPATIBILITY_MODE: 0,
    NOT_DISPATCH_ELIGIBLE: 0,
    INITIAL_CHECKPOINT: 0,
    TIME_INTERVAL: 0,
    DISTANCE_THRESHOLD: 0,
    REDIS_UNAVAILABLE: 0,
  } as Record<Exclude<CaptainLocationCheckpointReason, "SKIP">, number>,
};

function addSample(samples: number[], elapsedMs: number): void {
  samples.push(Math.max(0, elapsedMs));
  if (samples.length > 512) samples.shift();
}
function latencySummary(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const percentile = (p: number) => {
    if (!sorted.length) return null;
    const value = sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))];
    return typeof value === "number" ? Number(value.toFixed(2)) : null;
  };
  return { sampleCount: sorted.length, p50Ms: percentile(0.5), p95Ms: percentile(0.95), p99Ms: percentile(0.99) };
}

export function recordCaptainLocationUpdateReceived(): void {
  metrics.locationUpdateRequestsReceived += 1;
}
export function recordCaptainLocationUpdateValidated(): void {
  metrics.locationUpdatesValidated += 1;
}
export function recordCaptainLocationAuthSnapshotRead(): void {
  metrics.captainAuthSnapshotReads += 1;
}
export function recordCaptainLocationEligibleGeoUpsertAttempt(success: boolean, elapsedMs: number, stale = false): void {
  metrics.eligibleRedisGeoUpsertAttempts += 1;
  if (success) metrics.eligibleRedisGeoUpsertSuccesses += 1;
  else metrics.eligibleRedisGeoUpsertFailures += 1;
  if (stale) metrics.redisStaleUpdatesIgnored += 1;
  addSample(redisLatencySamplesMs, elapsedMs);
}
export function recordCaptainLocationCheckpoint(reason: CaptainLocationCheckpointReason, success: boolean, elapsedMs: number): void {
  if (reason === "SKIP") {
    metrics.mongoCheckpointSkipped += 1;
    return;
  }
  metrics.mongoCheckpointAttempts += 1;
  if (success) metrics.mongoCheckpointWrites += 1;
  else metrics.mongoCheckpointFailures += 1;
  metrics.checkpointByReason[reason] += 1;
  addSample(checkpointLatencySamplesMs, elapsedMs);
}
export function recordCaptainLocationRequestLatency(elapsedMs: number): void {
  addSample(requestLatencySamplesMs, elapsedMs);
}
export function recordCaptainCandidateDiscoveryLatency(elapsedMs: number): void {
  addSample(candidateDiscoveryLatencySamplesMs, elapsedMs);
}
export function recordCaptainMongoFallbackSearch(input: {
  elapsedMs: number;
  candidateRows: number;
  eligibleCandidates: number;
  maxCandidateAgeMs: number | null;
}): void {
  metrics.mongoFallbackSearches += 1;
  metrics.mongoFallbackCandidateRows += Math.max(0, input.candidateRows);
  metrics.mongoFallbackEligibleCandidates += Math.max(0, input.eligibleCandidates);
  metrics.mongoFallbackMaxCandidateAgeMs = input.maxCandidateAgeMs;
  metrics.mongoFallbackLastDurationMs = Math.max(0, input.elapsedMs);
  addSample(mongoFallbackLatencySamplesMs, input.elapsedMs);
}
export function getCaptainLocationOptimizationMetrics() {
  return {
    ...metrics,
    validatedUpdateRatio: metrics.locationUpdateRequestsReceived
      ? Number((metrics.locationUpdatesValidated / metrics.locationUpdateRequestsReceived).toFixed(4)) : null,
    captainAuthSnapshotReadsPerValidatedLocationUpdate: metrics.locationUpdatesValidated
      ? Number((metrics.captainAuthSnapshotReads / metrics.locationUpdatesValidated).toFixed(4)) : null,
    mongoCheckpointWritesPerValidatedLocationUpdate: metrics.locationUpdatesValidated
      ? Number((metrics.mongoCheckpointWrites / metrics.locationUpdatesValidated).toFixed(4)) : null,
    mongoCheckpointAttemptsPerValidatedLocationUpdate: metrics.locationUpdatesValidated
      ? Number((metrics.mongoCheckpointAttempts / metrics.locationUpdatesValidated).toFixed(4)) : null,
    eligibleRedisGeoUpsertAttemptsPerValidatedLocationUpdate: metrics.locationUpdatesValidated
      ? Number((metrics.eligibleRedisGeoUpsertAttempts / metrics.locationUpdatesValidated).toFixed(4)) : null,
    requestLatency: latencySummary(requestLatencySamplesMs),
    candidateDiscoveryLatency: latencySummary(candidateDiscoveryLatencySamplesMs),
    mongoFallback: {
      searches: metrics.mongoFallbackSearches,
      candidateRows: metrics.mongoFallbackCandidateRows,
      eligibleCandidates: metrics.mongoFallbackEligibleCandidates,
      lastDurationMs: metrics.mongoFallbackLastDurationMs,
      maxCandidateAgeMs: metrics.mongoFallbackMaxCandidateAgeMs,
      latency: latencySummary(mongoFallbackLatencySamplesMs),
    },
    mongoCheckpointLatency: latencySummary(checkpointLatencySamplesMs),
    eligibleRedisGeoUpsertLatency: latencySummary(redisLatencySamplesMs),
    measurementScope: "process-local bounded rolling samples; no cross-instance aggregation",
    measurementDefinitions: {
      locationUpdateRequestsReceived: "Authenticated /captain/location service calls after route body-schema parsing; counted before coordinate and device-fix validation.",
      locationUpdatesValidated: "Service calls that pass coordinate and optional device-fix freshness/order validation.",
      captainAuthSnapshotReads: "Explicit Captain auth snapshot reads counted by the location route; not every MongoDB read in dispatch or the wider system.",
      eligibleRedisGeoUpsertAttempts: "Redis GEO upsert attempts for dispatch-eligible Captains while GEO mode is enabled; not a count of all Redis commands.",
    },
  };
}
