import type { Redis } from "@upstash/redis";
import { env } from "../config/env.js";
import { redisService } from "./redis.service.js";
import { createDispatchGeoService } from "./redis-dispatch-geo.core.js";

export { createDispatchGeoService, DispatchGeoCircuit } from "./redis-dispatch-geo.core.js";
export type { CaptainDispatchGeoCandidate, CaptainDispatchGeoMetadata, CaptainDispatchGeoSnapshotToken } from "./redis-dispatch-geo.core.js";

export const dispatchGeoService = createDispatchGeoService({
  getClient: () => redisService.getRawClientForIndependentSubsystem() as unknown as Pick<Redis, "eval"> | null,
  key: (value) => redisService.key(value),
  enabled: () => redisService.isEnabled(),
  cooldownMs: env.captainDispatchCircuitCooldownMs,
  geoTtlSeconds: env.captainDispatchGeoTtlSeconds,
  locationMaxAgeMs: env.captainLocationMaxAgeSeconds * 1000,
  maxFixAgeMs: env.captainLocationMaxFixAgeSeconds * 1000,
  operationTimeoutMs: env.captainDispatchRedisTimeoutMs,
  maxSearchLimit: 100,
});
