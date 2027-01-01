import type { Redis } from "@upstash/redis";
import { isCaptainServerLocationFresh } from "./captain-location-freshness-policy.js";

type CircuitState = "closed" | "open" | "half-open";
type GeoClient = Pick<Redis, "eval">;
export type GeoDependencies = {
  getClient: () => GeoClient | null;
  key: (key: string) => string;
  now?: () => number;
  enabled: () => boolean;
  cooldownMs: number;
  geoTtlSeconds: number;
  locationMaxAgeMs: number;
  /** Maximum device-fix age at the time the Backend received the location. */
  maxFixAgeMs?: number;
  operationTimeoutMs?: number;
  maxSearchLimit?: number;
};

export type CaptainDispatchGeoMetadata = {
  fixTimestampMs?: number | null;
  /** Current MongoDB Captain dispatch eligibility generation. */
  eligibilityVersion?: number;
  headingDegrees?: number | null;
  headingSpeedMps?: number | null;
  headingAccuracyM?: number | null;
  headingUpdatedAt?: number | null;
};
type GeoMetadata = CaptainDispatchGeoMetadata & {
  /** Monotonic generation incremented atomically for every accepted upsert. */
  generation?: number;
  eligibilityVersion?: number;
  /** Physical fix timestamp for this coordinate only; null for legacy requests. */
  fixTimestampMs?: number | null;
  /** Monotonic watermark of accepted timestamped fixes, including across legacy updates. */
  lastAcceptedFixTimestampMs?: number | null;
  removed?: boolean;
  lastSeenAt: number;
  longitude: number;
  latitude: number;
};
export type CaptainDispatchGeoSnapshotToken = {
  /** Exact Redis metadata value observed with this candidate. Empty means missing. */
  metadataRaw: string;
  /** Exact ZSCORE value observed with this candidate. Empty means missing. */
  lastSeenScore: string;
};
export type CaptainDispatchGeoCandidate = {
  captainId: string;
  snapshotToken: CaptainDispatchGeoSnapshotToken;
  longitude: number;
  latitude: number;
  lastSeenAt: number;
  fixTimestampMs: number | null;
  headingDegrees: number | null;
  headingSpeedMps: number | null;
  headingAccuracyM: number | null;
  headingUpdatedAt: number | null;
};

// @upstash/redis 1.41.1 documents Redis.eval(script, keys, args). Using EVAL
// keeps GEO command support on the SDK's stable generic command surface.
const GEO_UPSERT_SCRIPT = `
  local previousRaw = redis.call('GET', KEYS[3])
  local previousGeneration = 0
  local previousEligibilityVersion = 0
  local previousFixWatermark = 0
  local incomingRaw = cjson.decode(ARGV[5])
  local incomingSeen = tonumber(ARGV[4])
  local incomingEligibilityVersion = tonumber(incomingRaw.eligibilityVersion or '0') or 0
  if previousRaw then
    local ok, previous = pcall(cjson.decode, previousRaw)
    if ok and previous then
      previousGeneration = tonumber(previous.generation or '0') or 0
      previousEligibilityVersion = tonumber(previous.eligibilityVersion or '0') or 0
      previousFixWatermark = tonumber(previous.lastAcceptedFixTimestampMs or previous.fixTimestampMs or '0') or 0
      -- A stale Captain snapshot cannot resurrect GEO after a newer lifecycle
      -- transition has removed the member on another Backend instance.
      if previousEligibilityVersion > incomingEligibilityVersion then return 0 end
      -- Tombstones retain the last server receive time and physical-fix
      -- watermark. A stale in-flight legacy request cannot resurrect them.
      local previousSeen = tonumber(previous.lastSeenAt or '0')
      local incomingFix = tonumber(incomingRaw.fixTimestampMs or '0') or 0
      if previousSeen and previousSeen > incomingSeen then return 0 end
      if previousFixWatermark > 0 and incomingFix > 0 and incomingFix < previousFixWatermark then return 0 end
    end
  end
  local incomingFix = tonumber(incomingRaw.fixTimestampMs or '0') or 0
  if incomingFix > 0 then
    incomingRaw.lastAcceptedFixTimestampMs = incomingFix
  elseif previousFixWatermark > 0 then
    incomingRaw.lastAcceptedFixTimestampMs = previousFixWatermark
  else
    incomingRaw.lastAcceptedFixTimestampMs = nil
  end
  incomingRaw.generation = previousGeneration + 1
  incomingRaw.eligibilityVersion = incomingEligibilityVersion
  incomingRaw.removed = nil
  redis.call('GEOADD', KEYS[1], ARGV[1], ARGV[2], ARGV[3])
  redis.call('ZADD', KEYS[2], ARGV[4], ARGV[3])
  redis.call('SET', KEYS[3], cjson.encode(incomingRaw), 'EX', ARGV[6])
  return 1
`;
const GEO_REMOVE_SCRIPT = `
  redis.call('ZREM', KEYS[1], ARGV[1])
  redis.call('ZREM', KEYS[2], ARGV[1])
  redis.call('DEL', KEYS[3])
  return 1
`;
// Stale-search/invalid-candidate deletion compares the exact metadata + ZSET
// score and leaves a tombstone so an older request cannot re-add the member.
const GEO_REMOVE_IF_SNAPSHOT_SCRIPT = `
  local currentMetadata = redis.call('GET', KEYS[3]) or ''
  local currentLastSeen = redis.call('ZSCORE', KEYS[2], ARGV[1]) or ''
  if currentMetadata ~= ARGV[2] then return 0 end
  if currentLastSeen ~= ARGV[3] then return 0 end
  local prior = {}
  if currentMetadata ~= '' then
    local ok, decoded = pcall(cjson.decode, currentMetadata)
    if ok and decoded then prior = decoded end
  end
  local tombstone = {
    lastSeenAt = tonumber(prior.lastSeenAt or '0') or 0,
    eligibilityVersion = tonumber(prior.eligibilityVersion or '0') or 0,
    lastAcceptedFixTimestampMs = tonumber(prior.lastAcceptedFixTimestampMs or prior.fixTimestampMs or '0') or nil,
    generation = (tonumber(prior.generation or '0') or 0) + 1,
    removed = true
  }
  redis.call('ZREM', KEYS[1], ARGV[1])
  redis.call('ZREM', KEYS[2], ARGV[1])
  redis.call('SET', KEYS[3], cjson.encode(tombstone), 'EX', ARGV[4])
  return 1
`;
// Lifecycle removals compare both the authoritative Mongo generation and,
// when the ineligibility decision depends on location freshness or a timed
// reservation, the last-seen snapshot on which that decision was based.
// A same-generation live upsert received after that snapshot must survive.
// Static lifecycle transitions (offline, assigned, suspended) are fenced by
// the monotonically advanced Mongo eligibility version and may remove the
// prior generation immediately.
const GEO_REMOVE_IF_ELIGIBILITY_VERSION_SCRIPT = `
  local currentMetadata = redis.call('GET', KEYS[3]) or ''
  local prior = {}
  if currentMetadata ~= '' then
    local ok, decoded = pcall(cjson.decode, currentMetadata)
    if ok and decoded then prior = decoded end
  end
  local currentVersion = tonumber(prior.eligibilityVersion or '0') or 0
  local expectedVersion = tonumber(ARGV[2]) or 0
  if currentVersion > expectedVersion then return 0 end

  -- ARGV[3] is an optional server-time ordering fence, not a client timestamp.
  -- Apply it only to a member already at the same lifecycle generation. If
  -- metadata still belongs to an older generation, the authoritative newer
  -- lifecycle transition wins and its prior GEO member must be removed.
  local notAfterLastSeenAt = tonumber(ARGV[3] or '')
  if currentVersion == expectedVersion and notAfterLastSeenAt then
    local metadataLastSeen = tonumber(prior.lastSeenAt or '0') or 0
    local indexedLastSeen = tonumber(redis.call('ZSCORE', KEYS[2], ARGV[1]) or '0') or 0
    if metadataLastSeen > notAfterLastSeenAt or indexedLastSeen > notAfterLastSeenAt then
      return 0
    end
  end

  local tombstone = {
    lastSeenAt = tonumber(prior.lastSeenAt or '0') or 0,
    eligibilityVersion = expectedVersion,
    lastAcceptedFixTimestampMs = tonumber(prior.lastAcceptedFixTimestampMs or prior.fixTimestampMs or '0') or nil,
    generation = (tonumber(prior.generation or '0') or 0) + 1,
    removed = true
  }
  redis.call('ZREM', KEYS[1], ARGV[1])
  redis.call('ZREM', KEYS[2], ARGV[1])
  redis.call('SET', KEYS[3], cjson.encode(tombstone), 'EX', ARGV[4])
  return 1
`;

const GEO_SEARCH_SCRIPT = `\n  return redis.call('GEOSEARCH', KEYS[1], 'FROMLONLAT', ARGV[1], ARGV[2], 'BYRADIUS', ARGV[3], 'km', 'ASC', 'COUNT', ARGV[4], 'WITHCOORD')\n`;
const GEO_READ_METADATA_SCRIPT = `
  -- KEYS[1] is the last-seen ZSET; KEYS[2..N] are metadata keys.
  -- Return exact metadata and ZSCORE snapshots as alternating strings.
  local values = {}
  for index = 2, #KEYS do
    local captainId = ARGV[index - 1]
    values[#values + 1] = redis.call('GET', KEYS[index]) or ''
    values[#values + 1] = redis.call('ZSCORE', KEYS[1], captainId) or ''
  end
  return values
`;

// Redis GEO stores geohash cells rather than the exact input floating point
// pair. Allow a small bounded quantization drift when comparing GEOSEARCH
// WITHCOORD to the exact coordinate stored atomically in the companion metadata.
const MAX_GEO_QUANTIZATION_DRIFT_METERS = 3;
function coordinateDriftMeters(
  geo: { longitude: number; latitude: number },
  exact: { longitude: number; latitude: number },
): number {
  const latitudeDeltaMeters = (geo.latitude - exact.latitude) * 111_320;
  const longitudeDeltaMeters = (geo.longitude - exact.longitude)
    * 111_320 * Math.cos((exact.latitude * Math.PI) / 180);
  return Math.hypot(latitudeDeltaMeters, longitudeDeltaMeters);
}
// Prune only a bounded range from the dispatch last-seen index. The timestamp
// is rechecked inside the same Lua operation so a concurrent location refresh
// cannot be removed by a stale worker snapshot.
const GEO_LIST_STALE_SCRIPT = `
  return redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, ARGV[2])
`;

/** Independent GEO circuit: never touches redisService's cache/rate-limit breaker. */
export class DispatchGeoCircuit {
  private state: CircuitState = "closed";
  private openedAt = 0;
  private probeInFlight = false;
  private readonly samples: number[] = [];
  private successes = 0;
  private failures = 0;
  private readonly cooldownMs: number;
  private readonly now: () => number;

  constructor(cooldownMs: number, now: () => number) {
    this.cooldownMs = cooldownMs;
    this.now = now;
  }
  async run<T>(operation: () => Promise<T>): Promise<{ available: boolean; value?: T }> {
    if (this.state === "open") {
      if (this.now() - this.openedAt < this.cooldownMs || this.probeInFlight) return { available: false };
      this.state = "half-open";
      this.probeInFlight = true;
    } else if (this.state === "half-open") return { available: false };
    const started = this.now();
    try {
      const value = await operation();
      this.successes += 1;
      this.state = "closed";
      this.probeInFlight = false;
      return { available: true, value };
    } catch {
      this.failures += 1;
      this.state = "open";
      this.openedAt = this.now();
      this.probeInFlight = false;
      return { available: false };
    } finally {
      this.samples.push(Math.max(0, this.now() - started));
      if (this.samples.length > 512) this.samples.shift();
    }
  }
  snapshot() {
    const sorted = [...this.samples].sort((a, b) => a - b);
    const percentile = (p: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))] : null;
    return { state: this.state, successes: this.successes, failures: this.failures, p50Ms: percentile(.5), p95Ms: percentile(.95), p99Ms: percentile(.99) };
  }
}

export function createDispatchGeoService(dependencies: GeoDependencies) {
  const { getClient, key: makeKey, enabled } = dependencies;
  const now = dependencies.now ?? Date.now;
  const cooldownMs = dependencies.cooldownMs;
  const circuit = new DispatchGeoCircuit(cooldownMs, now);
  const geoKey = makeKey("dispatch:v1:captains:geo");
  const lastSeenKey = makeKey("dispatch:v1:captains:last-seen");
  const metadataKey = (captainId: string) => makeKey(`dispatch:v1:captains:meta:${captainId}`);
  const counters = { add: 0, remove: 0, conditionalRemove: 0, conditionalRemoveSkipped: 0, search: 0, staleRemoved: 0, orphanedRemoved: 0, concurrentUpdateSkipped: 0, staleUpdatesIgnored: 0, pruneRuns: 0, unavailable: 0 };
  let orphanScanCursor = "0";

  async function execute<T>(operation: (client: GeoClient) => Promise<T>): Promise<{ available: boolean; value?: T }> {
    if (!enabled()) return { available: false };
    const client = getClient();
    if (!client) { counters.unavailable += 1; return { available: false }; }
    const result = await circuit.run(() => {
      const timeoutMs = Math.max(100, dependencies.operationTimeoutMs ?? 3_000);
      let timeout: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([
        operation(client),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error("Captain dispatch GEO operation timed out")), timeoutMs);
        }),
      ]).finally(() => { if (timeout) clearTimeout(timeout); });
    });
    if (!result.available) counters.unavailable += 1;
    return result;
  }

  async function upsertCaptainSnapshot(
    captainId: string,
    longitude: number,
    latitude: number,
    lastSeenAt = now(),
    liveMetadata: CaptainDispatchGeoMetadata = {},
  ): Promise<{ available: boolean; applied: boolean }> {
    if (!captainId || !Number.isFinite(longitude) || longitude < -180 || longitude > 180 || !Number.isFinite(latitude) || latitude < -85.05112878 || latitude > 85.05112878) {
      throw new TypeError("Valid Captain ID and Redis GEO coordinates are required");
    }
    const metadataTtlSeconds = Math.max(
      30,
      Math.ceil(dependencies.geoTtlSeconds),
      Math.ceil(dependencies.locationMaxAgeMs / 1000) + 30,
    );
    const metadata: GeoMetadata = {
      lastSeenAt,
      longitude,
      latitude,
      eligibilityVersion: Number.isFinite(liveMetadata.eligibilityVersion) ? Math.max(0, Math.floor(Number(liveMetadata.eligibilityVersion))) : 0,
      fixTimestampMs: Number.isFinite(liveMetadata.fixTimestampMs) ? Number(liveMetadata.fixTimestampMs) : null,
      headingDegrees: Number.isFinite(liveMetadata.headingDegrees) ? Number(liveMetadata.headingDegrees) : null,
      headingSpeedMps: Number.isFinite(liveMetadata.headingSpeedMps) ? Number(liveMetadata.headingSpeedMps) : null,
      headingAccuracyM: Number.isFinite(liveMetadata.headingAccuracyM) ? Number(liveMetadata.headingAccuracyM) : null,
      headingUpdatedAt: Number.isFinite(liveMetadata.headingUpdatedAt) ? Number(liveMetadata.headingUpdatedAt) : null,
    };
    const result = await execute(async (client) => client.eval<unknown[]>(GEO_UPSERT_SCRIPT, [geoKey, lastSeenKey, metadataKey(captainId)], [
      String(longitude), String(latitude), captainId, String(lastSeenAt), JSON.stringify(metadata), String(metadataTtlSeconds),
    ]));
    if (!result.available) return { available: false, applied: false };
    const applied = Number(result.value) === 1;
    if (applied) counters.add += 1;
    else counters.staleUpdatesIgnored += 1;
    return { available: true, applied };
  }

  async function upsertCaptain(captainId: string, longitude: number, latitude: number, lastSeenAt = now(), liveMetadata: CaptainDispatchGeoMetadata = {}) {
    const result = await upsertCaptainSnapshot(captainId, longitude, latitude, lastSeenAt, liveMetadata);
    return result.available;
  }

  async function removeCaptain(captainId: string) {
    if (!captainId) return false;
    const result = await execute(async (client) => {
      await client.eval<unknown[]>(GEO_REMOVE_SCRIPT, [geoKey, lastSeenKey, metadataKey(captainId)], [captainId]);
      return true;
    });
    if (result.available) counters.remove += 1;
    return result.available;
  }

  async function removeCaptainIfSnapshot(
    captainId: string,
    expected: CaptainDispatchGeoSnapshotToken,
  ): Promise<{ available: boolean; removed: boolean }> {
    if (!captainId || !expected) return { available: false, removed: false };
    const result = await execute(async (client) => client.eval<unknown[]>(
      GEO_REMOVE_IF_SNAPSHOT_SCRIPT,
      [geoKey, lastSeenKey, metadataKey(captainId)],
      [captainId, expected.metadataRaw, expected.lastSeenScore, String(Math.max(30, Math.ceil(dependencies.locationMaxAgeMs / 1000) + 30))],
    ));
    if (!result.available) return { available: false, removed: false };
    const removed = Number(result.value) === 1;
    if (removed) {
      counters.conditionalRemove += 1;
      counters.staleRemoved += 1;
    } else {
      counters.conditionalRemoveSkipped += 1;
      counters.concurrentUpdateSkipped += 1;
    }
    return { available: true, removed };
  }

  async function removeCaptainIfEligibilityVersion(
    captainId: string,
    expectedEligibilityVersion: number,
    options: { notAfterLastSeenAt?: number } = {},
  ): Promise<{ available: boolean; removed: boolean }> {
    if (!captainId || !Number.isFinite(expectedEligibilityVersion) || expectedEligibilityVersion < 0
      || (options.notAfterLastSeenAt !== undefined && (!Number.isFinite(options.notAfterLastSeenAt) || options.notAfterLastSeenAt < 0))) {
      return { available: false, removed: false };
    }
    const ttlSeconds = Math.max(30, Math.ceil(dependencies.geoTtlSeconds), Math.ceil(dependencies.locationMaxAgeMs / 1000) + 30);
    const result = await execute(async (client) => client.eval<unknown[]>(
      GEO_REMOVE_IF_ELIGIBILITY_VERSION_SCRIPT,
      [geoKey, lastSeenKey, metadataKey(captainId)],
      [
        captainId,
        String(Math.floor(expectedEligibilityVersion)),
        options.notAfterLastSeenAt === undefined ? "" : String(options.notAfterLastSeenAt),
        String(ttlSeconds),
      ],
    ));
    if (!result.available) return { available: false, removed: false };
    const removed = Number(result.value) === 1;
    if (removed) counters.remove += 1;
    else counters.conditionalRemoveSkipped += 1;
    return { available: true, removed };
  }

  async function searchNearby(longitude: number, latitude: number, radiusKm: number, limit: number): Promise<{ available: boolean; captainIds: string[]; captains: CaptainDispatchGeoCandidate[] }> {
    if (![longitude, latitude, radiusKm, limit].every(Number.isFinite) || longitude < -180 || longitude > 180 || latitude < -85.05112878 || latitude > 85.05112878 || radiusKm <= 0 || limit < 1) {
      throw new TypeError("Invalid Redis GEO search arguments");
    }
    counters.search += 1;
    const boundedLimit = Math.min(dependencies.maxSearchLimit ?? 100, Math.floor(limit));
    const found = await execute(async (client) => client.eval<unknown[]>(GEO_SEARCH_SCRIPT, [geoKey], [
      String(longitude), String(latitude), String(radiusKm), String(boundedLimit),
    ]));
    if (!found.available || !Array.isArray(found.value)) return { available: false, captainIds: [], captains: [] };

    const geoRows = found.value.map((value: unknown) => {
      if (!Array.isArray(value)) return null;
      const captainId = String(value[0] ?? "");
      const rawCoordinates = value[1];
      const geoLongitude = Array.isArray(rawCoordinates) ? Number(rawCoordinates[0]) : NaN;
      const geoLatitude = Array.isArray(rawCoordinates) ? Number(rawCoordinates[1]) : NaN;
      return captainId && Number.isFinite(geoLongitude) && Number.isFinite(geoLatitude)
        ? { captainId, longitude: geoLongitude, latitude: geoLatitude }
        : null;
    }).filter((value): value is { captainId: string; longitude: number; latitude: number } => Boolean(value));

    const valid: CaptainDispatchGeoCandidate[] = [];
    // Bounded metadata reads. Coordinate equality ensures a concurrent upsert
    // between GEOSEARCH and metadata fetch cannot route using a mismatched point.
    for (let index = 0; index < geoRows.length; index += 10) {
      const chunk = geoRows.slice(index, index + 10);
      const metadataResult = await execute((client) => client.eval<unknown[]>(
        GEO_READ_METADATA_SCRIPT,
        [lastSeenKey, ...chunk.map((row) => metadataKey(row.captainId))],
        chunk.map((row) => row.captainId),
      ));
      if (!metadataResult.available || !Array.isArray(metadataResult.value) || metadataResult.value.length !== chunk.length * 2) {
        return { available: false, captainIds: [], captains: [] };
      }
      for (let itemIndex = 0; itemIndex < chunk.length; itemIndex += 1) {
        const row = chunk[itemIndex];
        if (!row) continue;
        const rawValue = metadataResult.value[itemIndex * 2];
        const raw = typeof rawValue === "string" ? rawValue : rawValue == null ? "" : JSON.stringify(rawValue);
        const lastSeenScoreValue = metadataResult.value[itemIndex * 2 + 1];
        const lastSeenScore = lastSeenScoreValue == null ? "" : String(lastSeenScoreValue);
        const snapshotToken: CaptainDispatchGeoSnapshotToken = { metadataRaw: raw, lastSeenScore };
        let parsed: GeoMetadata | null = null;
        try {
          if (raw) parsed = JSON.parse(raw) as GeoMetadata;
        } catch { parsed = null; }
        if (!parsed || parsed.removed === true) {
          await removeCaptainIfSnapshot(row.captainId, snapshotToken);
          continue;
        }
        const seen = Number(parsed.lastSeenAt ?? 0);
        const scoreSeen = lastSeenScore ? Number(lastSeenScore) : NaN;
        const lastSeenConsistent = Number.isFinite(scoreSeen) && Math.abs(scoreSeen - seen) < 0.001;
        const nowMs = now();
        const maxFixAgeMs = Math.max(0, dependencies.maxFixAgeMs ?? 60_000);
        const hasDeviceFixTimestamp = parsed.fixTimestampMs !== null && parsed.fixTimestampMs !== undefined;
        const fixTimestampMs = hasDeviceFixTimestamp ? Number(parsed.fixTimestampMs) : null;
        const invalidDeviceFix = hasDeviceFixTimestamp && (
          !Number.isFinite(fixTimestampMs)
          || Number(fixTimestampMs) <= 0
          || seen - Number(fixTimestampMs) < -15_000
          || seen - Number(fixTimestampMs) > maxFixAgeMs
        );
        if (!lastSeenConsistent || !isCaptainServerLocationFresh(seen, nowMs, dependencies.locationMaxAgeMs) || invalidDeviceFix) {
          await removeCaptainIfSnapshot(row.captainId, snapshotToken);
          continue;
        }
        const exactLongitude = Number(parsed.longitude);
        const exactLatitude = Number(parsed.latitude);
        if (!Number.isFinite(exactLongitude) || !Number.isFinite(exactLatitude)
          || exactLongitude < -180 || exactLongitude > 180
          || exactLatitude < -85.05112878 || exactLatitude > 85.05112878
          || coordinateDriftMeters(row, { longitude: exactLongitude, latitude: exactLatitude }) > MAX_GEO_QUANTIZATION_DRIFT_METERS) {
          counters.concurrentUpdateSkipped += 1;
          continue;
        }
        valid.push({
          captainId: row.captainId,
          snapshotToken,
          // Use exact live coordinates from the matching Redis metadata snapshot;
          // GEOSEARCH coordinates are quantized and used only to detect a race.
          longitude: exactLongitude,
          latitude: exactLatitude,
          lastSeenAt: seen,
          fixTimestampMs: Number.isFinite(parsed.fixTimestampMs) ? Number(parsed.fixTimestampMs) : null,
          headingDegrees: Number.isFinite(parsed.headingDegrees) ? Number(parsed.headingDegrees) : null,
          headingSpeedMps: Number.isFinite(parsed.headingSpeedMps) ? Number(parsed.headingSpeedMps) : null,
          headingAccuracyM: Number.isFinite(parsed.headingAccuracyM) ? Number(parsed.headingAccuracyM) : null,
          headingUpdatedAt: Number.isFinite(parsed.headingUpdatedAt) ? Number(parsed.headingUpdatedAt) : null,
        });
      }
    }
    const captains = valid.slice(0, Math.floor(limit));
    return { available: true, captainIds: captains.map((candidate) => candidate.captainId), captains };
  }

  async function pruneStaleCaptains(limit = 200) {
    const boundedLimit = Math.min(500, Math.max(1, Math.floor(limit)));
    const cutoff = now() - dependencies.locationMaxAgeMs;
    const result = await execute(async (client) => client.eval<unknown[]>(GEO_LIST_STALE_SCRIPT, [lastSeenKey], [String(cutoff), String(boundedLimit)]));
    if (!result.available) return { available: false, pruned: 0 };
    const ids = Array.isArray(result.value) ? result.value.map(String).filter(Boolean) : [];
    if (!ids.length) { counters.pruneRuns += 1; return { available: true, pruned: 0 }; }
    const snapshots = await execute((client) => client.eval<unknown[]>(
      GEO_READ_METADATA_SCRIPT,
      [lastSeenKey, ...ids.map(metadataKey)],
      ids,
    ));
    if (!snapshots.available || !Array.isArray(snapshots.value) || snapshots.value.length !== ids.length * 2) {
      return { available: false, pruned: 0 };
    }
    const ttlSeconds = Math.max(30, Math.ceil(dependencies.geoTtlSeconds), Math.ceil(dependencies.locationMaxAgeMs / 1000) + 30);
    const args: string[] = [];
    for (let index = 0; index < ids.length; index += 1) {
      const metadataRawValue = snapshots.value[index * 2];
      const scoreValue = snapshots.value[index * 2 + 1];
      const captainId = ids[index];
      if (captainId === undefined) throw new Error("Redis GEO snapshot index did not contain a Captain ID");
      args.push(
        captainId,
        typeof metadataRawValue === "string" ? metadataRawValue : metadataRawValue == null ? "" : JSON.stringify(metadataRawValue),
        scoreValue == null ? "" : String(scoreValue),
      );
    }
    args.push(String(cutoff), String(ttlSeconds));
    const cleanup = await execute(async (client) => client.eval<unknown[]>(`
      local removed = {}
      local cutoffScore = tonumber(ARGV[#ARGV - 1])
      local ttlSeconds = ARGV[#ARGV]
      for index = 1, #ARGV - 2, 3 do
        local captainId = ARGV[index]
        local expectedMetadata = ARGV[index + 1]
        local expectedScore = ARGV[index + 2]
        local currentMetadata = redis.call('GET', KEYS[index + 2]) or ''
        local currentScore = redis.call('ZSCORE', KEYS[2], captainId) or ''
        local numericScore = tonumber(currentScore)
        if currentMetadata == expectedMetadata and currentScore == expectedScore and numericScore and numericScore <= cutoffScore then
          local prior = {}
          if currentMetadata ~= '' then
            local ok, decoded = pcall(cjson.decode, currentMetadata)
            if ok and decoded then prior = decoded end
          end
          local tombstone = {
            lastSeenAt = tonumber(prior.lastSeenAt or '0') or 0,
            eligibilityVersion = tonumber(prior.eligibilityVersion or '0') or 0,
            lastAcceptedFixTimestampMs = tonumber(prior.lastAcceptedFixTimestampMs or prior.fixTimestampMs or '0') or nil,
            generation = (tonumber(prior.generation or '0') or 0) + 1,
            removed = true
          }
          redis.call('ZREM', KEYS[1], captainId)
          redis.call('ZREM', KEYS[2], captainId)
          redis.call('SET', KEYS[index + 2], cjson.encode(tombstone), 'EX', ttlSeconds)
          table.insert(removed, captainId)
        end
      end
      return removed
    `, [geoKey, lastSeenKey, ...ids.map(metadataKey)], args));
    if (!cleanup.available || !Array.isArray(cleanup.value)) return { available: false, pruned: 0 };
    const pruned = cleanup.value.length;
    counters.staleRemoved += pruned;
    counters.pruneRuns += 1;
    return { available: true, pruned };
  }

  async function pruneOrphanedGeoMembers(limit = 200) {
    const boundedLimit = Math.min(500, Math.max(1, Math.floor(limit)));
    // ZSCAN output is discovered first in a bounded page. The page's member
    // metadata is then checked/removed atomically in a second bounded script.
    const scanResult = await execute(async (client) => client.eval<unknown[]>(`
      return redis.call('ZSCAN', KEYS[1], ARGV[1], 'COUNT', ARGV[2])
    `, [geoKey], [orphanScanCursor, String(boundedLimit)]));
    if (!scanResult.available || !Array.isArray(scanResult.value)) return { available: false, removed: 0 };
    const scan = scanResult.value as unknown[];
    orphanScanCursor = String(scan[0] ?? "0");
    const rawPairs = Array.isArray(scan[1]) ? scan[1] as unknown[] : [];
    const ids: string[] = [];
    for (let index = 0; index < rawPairs.length && ids.length < boundedLimit; index += 2) {
      const id = String(rawPairs[index] ?? "");
      if (id) ids.push(id);
    }
    if (!ids.length) return { available: true, removed: 0 };
    const prune = await execute(async (client) => client.eval<unknown[]>(`
      local removed = {}
      for index = 1, #ARGV - 1 do
        local captainId = ARGV[index]
        local hasLastSeen = redis.call('ZSCORE', KEYS[2], captainId)
        local metadata = redis.call('GET', KEYS[index + 2])
        if (not hasLastSeen) or (not metadata) then
          local prior = {}
          if metadata then
            local ok, decoded = pcall(cjson.decode, metadata)
            if ok and decoded then prior = decoded end
          end
          redis.call('ZREM', KEYS[1], captainId)
          redis.call('ZREM', KEYS[2], captainId)
          if metadata then
            local tombstone = {
              lastSeenAt = tonumber(prior.lastSeenAt or '0') or 0,
              eligibilityVersion = tonumber(prior.eligibilityVersion or '0') or 0,
              lastAcceptedFixTimestampMs = tonumber(prior.lastAcceptedFixTimestampMs or prior.fixTimestampMs or '0') or nil,
              generation = (tonumber(prior.generation or '0') or 0) + 1,
              removed = true
            }
            redis.call('SET', KEYS[index + 2], cjson.encode(tombstone), 'EX', ARGV[#ARGV] or '180')
          else
            redis.call('DEL', KEYS[index + 2])
          end
          table.insert(removed, captainId)
        end
      end
      return removed
    `, [geoKey, lastSeenKey, ...ids.map(metadataKey)], [...ids, String(Math.max(30, Math.ceil(dependencies.geoTtlSeconds), Math.ceil(dependencies.locationMaxAgeMs / 1000) + 30))]));
    if (!prune.available || !Array.isArray(prune.value)) return { available: false, removed: 0 };
    const removed = prune.value.length;
    counters.orphanedRemoved += removed;
    return { available: true, removed };
  }

  return {
    upsertCaptain,
    upsertCaptainSnapshot,
    removeCaptain,
    removeCaptainIfSnapshot,
    removeCaptainIfEligibilityVersion,
    searchNearby,
    pruneStaleCaptains,
    pruneOrphanedGeoMembers,
    getMetrics: () => ({ ...counters, circuit: circuit.snapshot(), geoKeyNamespace: "dispatch:v1:captains:geo", lastSeenKeyNamespace: "dispatch:v1:captains:last-seen" }),
  };
}

