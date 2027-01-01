import "dotenv/config";
import type { CaptainVehicleType } from "../services/captain-vehicle-direction-policy.js";

function parseVehicleTypes(
  value: string | undefined,
  fallback: readonly CaptainVehicleType[],
): CaptainVehicleType[] {
  if (value === undefined) return [...fallback];
  return value
    .split(",")
    .map((item) => item.trim().toUpperCase())
    .filter((item): item is CaptainVehicleType => item === "BIKE" || item === "SCOOTY");
}

const captainLocationMaxAgeSeconds = Math.max(15, Number(process.env.CAPTAIN_LOCATION_MAX_AGE_SECONDS ?? 120));
const captainLocationMaxFixAgeSeconds = Math.min(120, Math.max(10, Number(process.env.CAPTAIN_LOCATION_MAX_FIX_AGE_SECONDS ?? 60)));

export const env = {
  nodeEnv: process.env.NODE_ENV ?? "development",
  port: Number(process.env.PORT ?? 4000),
  apiBasePath: process.env.API_BASE_PATH ?? "/api",
  mongoUri: process.env.MONGODB_URI ?? "mongodb://127.0.0.1:27017/byloop",
  jwtAccessSecret: process.env.JWT_ACCESS_SECRET ?? "",
  jwtAccessTtl: process.env.JWT_ACCESS_TTL ?? "15m",
  refreshTokenTtlDays: Number(process.env.REFRESH_TOKEN_TTL_DAYS ?? 30),
  onboardingSessionTtlHours: Math.min(72, Math.max(1, Number(process.env.ONBOARDING_SESSION_TTL_HOURS ?? 24))),
  otpPepper: process.env.OTP_PEPPER ?? "",
  otpTtlSeconds: Number(process.env.OTP_TTL_SECONDS ?? 300),
  otpCooldownSeconds: Number(process.env.OTP_RESEND_COOLDOWN_SECONDS ?? 30),
  otpMaxAttempts: Number(process.env.OTP_MAX_ATTEMPTS ?? 5),
  fast2SmsApiKey: process.env.FAST2SMS_API_KEY ?? "",
  fast2SmsOtpId: process.env.FAST2SMS_OTP_ID ?? "",
  razorpayKeyId: process.env.RAZORPAY_KEY_ID ?? "",
  razorpayKeySecret: process.env.RAZORPAY_KEY_SECRET ?? "",
  razorpayWebhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET ?? "",
  googleRoutesApiKey: process.env.GOOGLE_ROUTES_API_KEY?.trim() ?? "",
  firebaseServiceAccountJsonBase64: process.env.FIREBASE_SERVICE_ACCOUNT_JSON_BASE64 ?? "",
  corsOrigins: (process.env.CORS_ORIGINS ?? "").split(",").map((v) => v.trim()).filter(Boolean),
  workerPollMs: Number(process.env.WORKER_POLL_MS ?? 2000),
  workerBatchSize: Number(process.env.WORKER_BATCH_SIZE ?? 25),
  runWorkerInApi: process.env.RUN_WORKER_IN_API === "true" || (process.env.NODE_ENV ?? "development") !== "production",
  // Dispatch freshness is measured from server receive/last-seen time. It is
  // intentionally unchanged from the approved 120s semantics. A supplied
  // timestamped device fix may already be up to 60s old at receipt, so its
  // maximum provable physical age at the end of the server window is 180s
  // (120 + 60). Legacy callers without a fix timestamp have unknown fix age.
  captainLocationMaxAgeSeconds,
  captainLocationMaxFixAgeSeconds,
  captainLocationMaxEffectiveFixAgeSecondsForTimestampedUpdates: captainLocationMaxAgeSeconds + captainLocationMaxFixAgeSeconds,
  // MongoDB checkpoints stay comfortably inside the existing 120s dispatch-freshness window.
  captainLocationMongoCheckpointIntervalSeconds: Math.min(90, Math.max(15, Number(process.env.CAPTAIN_LOCATION_MONGO_CHECKPOINT_INTERVAL_SECONDS ?? 60))),
  captainLocationMongoCheckpointDistanceMeters: Math.min(1000, Math.max(25, Number(process.env.CAPTAIN_LOCATION_MONGO_CHECKPOINT_DISTANCE_METERS ?? 250))),
  // During a GEO outage the fallback checkpoint window is reduced to 15s, matching the approved Captain location heartbeat.
  captainLocationMongoOutageCheckpointIntervalSeconds: Math.min(30, Math.max(5, Number(process.env.CAPTAIN_LOCATION_MONGO_OUTAGE_CHECKPOINT_INTERVAL_SECONDS ?? 15))),
  captainDispatchRadiusKm: Math.max(0.5, Number(process.env.CAPTAIN_DISPATCH_RADIUS_KM ?? 15)),
  captainOfferTtlSeconds: Math.max(10, Number(process.env.CAPTAIN_OFFER_TTL_SECONDS ?? 35)),
  captainSearchRetrySeconds: Math.max(5, Number(process.env.CAPTAIN_SEARCH_RETRY_SECONDS ?? 20)),
  captainSearchEscalatedRetrySeconds: Math.max(5, Number(process.env.CAPTAIN_SEARCH_ESCALATED_RETRY_SECONDS ?? 60)),
  captainDispatchEscalateAfter: Math.max(2, Number(process.env.CAPTAIN_DISPATCH_ESCALATE_AFTER ?? 8)),
  captainDispatchMaxAttempts: Math.max(4, Number(process.env.CAPTAIN_DISPATCH_MAX_ATTEMPTS ?? 16)),
  captainVehicleCompatibilityMode: (["off", "shadow", "active"].includes((process.env.CAPTAIN_VEHICLE_COMPATIBILITY_MODE ?? "shadow").trim().toLowerCase()) ? (process.env.CAPTAIN_VEHICLE_COMPATIBILITY_MODE ?? "shadow").trim().toLowerCase() : "shadow") as "off" | "shadow" | "active",
  captainFoodAllowedVehicleTypes: parseVehicleTypes(process.env.CAPTAIN_FOOD_ALLOWED_VEHICLE_TYPES, ["BIKE", "SCOOTY"]),
  captainRideAllowedVehicleTypes: parseVehicleTypes(process.env.CAPTAIN_RIDE_ALLOWED_VEHICLE_TYPES, ["BIKE", "SCOOTY"]),
  captainDirectionEnabled: (process.env.CAPTAIN_DIRECTION_MATCHING_ENABLED ?? "true").trim().toLowerCase() === "true",
  captainDirectionMinSpeedMps: Math.min(10, Math.max(0, Number(process.env.CAPTAIN_DIRECTION_MIN_SPEED_MPS ?? 2))),
  captainDirectionMaxAccuracyM: Math.min(100, Math.max(1, Number(process.env.CAPTAIN_DIRECTION_MAX_ACCURACY_M ?? 35))),
  captainDirectionFreshnessSeconds: Math.min(60, Math.max(5, Number(process.env.CAPTAIN_DIRECTION_FRESHNESS_SECONDS ?? 30))),
  captainDirectionMaxBonusSeconds: Math.min(3, Math.max(0, Number(process.env.CAPTAIN_DIRECTION_MAX_BONUS_SECONDS ?? 3))),
  captainDispatchV2Mode: (["off", "shadow", "active"].includes((process.env.CAPTAIN_DISPATCH_V2_MODE ?? "off").trim().toLowerCase()) ? (process.env.CAPTAIN_DISPATCH_V2_MODE ?? "off").trim().toLowerCase() : "off") as "off" | "shadow" | "active",
  captainDispatchFcmEnabled: (process.env.CAPTAIN_DISPATCH_FCM_ENABLED ?? "false").trim().toLowerCase() === "true",
  captainDispatchBatchWindowMs: Math.min(5000, Math.max(0, Number(process.env.CAPTAIN_DISPATCH_BATCH_WINDOW_MS ?? 0))),
  captainDispatchMaxBatchJobs: Math.min(20, Math.max(1, Number(process.env.CAPTAIN_DISPATCH_MAX_BATCH_JOBS ?? 10))),
  captainDispatchCandidateLimit: Math.min(20, Math.max(1, Number(process.env.CAPTAIN_DISPATCH_CANDIDATE_LIMIT ?? 12))),
  captainDispatchOfferWaveSize: Math.min(3, Math.max(1, Number(process.env.CAPTAIN_DISPATCH_OFFER_WAVE_SIZE ?? 2))),
  captainDispatchGeoTtlSeconds: Math.max(30, Number(process.env.CAPTAIN_DISPATCH_GEO_TTL_SECONDS ?? 180)),
  captainDispatchCircuitCooldownMs: Math.min(60_000, Math.max(1_000, Number(process.env.CAPTAIN_DISPATCH_CIRCUIT_COOLDOWN_MS ?? 10_000))),
  captainDispatchRedisTimeoutMs: Math.min(15_000, Math.max(250, Number(process.env.CAPTAIN_DISPATCH_REDIS_TIMEOUT_MS ?? 3_000))),
  // Matching scoring is configurable but clamped so fairness can never dominate road ETA.
  captainDispatchEtaWeight: Math.min(2, Math.max(1, Number(process.env.CAPTAIN_DISPATCH_ETA_WEIGHT ?? 1))),
  captainDispatchIdleFairnessWeight: Math.min(1, Math.max(0, Number(process.env.CAPTAIN_DISPATCH_IDLE_FAIRNESS_WEIGHT ?? 0.25))),
  captainDispatchIdleFairnessCapSeconds: Math.min(15, Math.max(0, Number(process.env.CAPTAIN_DISPATCH_IDLE_FAIRNESS_CAP_SECONDS ?? 15))),
  captainDispatchAcceptancePenaltyCapSeconds: Math.min(2, Math.max(0, Number(process.env.CAPTAIN_DISPATCH_ACCEPTANCE_PENALTY_CAP_SECONDS ?? 2))),
  captainDispatchCancellationPenaltyCapSeconds: Math.min(10, Math.max(0, Number(process.env.CAPTAIN_DISPATCH_CANCELLATION_PENALTY_CAP_SECONDS ?? 10))),
  captainDispatchMinimumAcceptanceSamples: Math.min(100, Math.max(5, Math.floor(Number(process.env.CAPTAIN_DISPATCH_MIN_ACCEPTANCE_SAMPLES ?? 10)))),
  maxFoodDeliveryRadiusKm: Math.min(7, Math.max(0.1, Number(process.env.MAX_FOOD_DELIVERY_RADIUS_KM ?? 7))),
  rideQuoteTtlSeconds: Math.min(600, Math.max(60, Number(process.env.RIDE_QUOTE_TTL_SECONDS ?? 180))),
  rideBusinessTimeZone: process.env.RIDE_BUSINESS_TIME_ZONE ?? "Asia/Kolkata",
  rideGpsSampleIntervalSeconds: Math.max(10, Number(process.env.RIDE_GPS_SAMPLE_INTERVAL_SECONDS ?? 15)),
  rideGpsMaxAccuracyMeters: Math.max(10, Number(process.env.RIDE_GPS_MAX_ACCURACY_METERS ?? 50)),
  rideGpsMaxAgeSeconds: Math.max(30, Number(process.env.RIDE_GPS_MAX_AGE_SECONDS ?? 120)),
  rideDestinationGeofenceMeters: Math.max(25, Number(process.env.RIDE_DESTINATION_GEOFENCE_METERS ?? 200)),
  rideGpsRetentionDays: Math.max(30, Number(process.env.RIDE_GPS_RETENTION_DAYS ?? 90)),
  upstashRedisEnabled: (process.env.UPSTASH_REDIS_ENABLED ?? "false").trim().toLowerCase() === "true",
  upstashRedisRestUrl: process.env.UPSTASH_REDIS_REST_URL?.trim() ?? "",
  upstashRedisRestToken: process.env.UPSTASH_REDIS_REST_TOKEN?.trim() ?? "",
  upstashRedisCircuitBreakerCooldownMs: Number(process.env.UPSTASH_REDIS_CIRCUIT_BREAKER_COOLDOWN_MS ?? 10_000),
  upstashRedisKeyPrefix: process.env.UPSTASH_REDIS_KEY_PREFIX?.trim() || (
    (process.env.NODE_ENV ?? "development") === "production" ? "byloop:prod:v1:" :
    (process.env.NODE_ENV ?? "development") === "staging" ? "byloop:staging:v1:" :
    "byloop:dev:v1:"
  ),
};

export const assertProductionSecrets = (): void => {
  if (env.nodeEnv !== "production") return;
  const required: Array<[string, string]> = [
    ["JWT_ACCESS_SECRET", env.jwtAccessSecret],
    ["OTP_PEPPER", env.otpPepper],
    ["RAZORPAY_KEY_ID", env.razorpayKeyId],
    ["RAZORPAY_KEY_SECRET", env.razorpayKeySecret],
    ["RAZORPAY_WEBHOOK_SECRET", env.razorpayWebhookSecret],
    ["FAST2SMS_API_KEY", env.fast2SmsApiKey],
    ["GOOGLE_ROUTES_API_KEY", env.googleRoutesApiKey],
  ];
  const missing = required.filter(([, value]) => !value || value.length < 24).map(([name]) => name);
  if (missing.length) throw new Error(`Missing or weak production secrets: ${missing.join(", ")}`);
};


export interface UpstashRedisSettings {
  enabled: boolean;
  url: string;
  token: string;
  keyPrefix: string;
}

export const validateUpstashRedisSettings = (settings: UpstashRedisSettings): void => {
  if (!settings.enabled) return;
  const missing = [
    ["UPSTASH_REDIS_REST_URL", settings.url],
    ["UPSTASH_REDIS_REST_TOKEN", settings.token],
  ].filter(([, value]) => !value).map(([name]) => name);
  if (missing.length) {
    throw new Error(`Upstash Redis is enabled but required configuration is missing: ${missing.join(", ")}`);
  }

  let parsed: URL;
  try {
    parsed = new URL(settings.url);
  } catch {
    throw new Error("UPSTASH_REDIS_REST_URL must be a valid HTTPS URL");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("UPSTASH_REDIS_REST_URL must use HTTPS");
  }
  if (!/^[a-zA-Z0-9:_-]+$/.test(settings.keyPrefix)) {
    throw new Error("UPSTASH_REDIS_KEY_PREFIX may contain only letters, numbers, colon, underscore and hyphen");
  }
  if (!settings.keyPrefix.endsWith(":")) {
    throw new Error("UPSTASH_REDIS_KEY_PREFIX must end with a colon");
  }
};

/** Validate optional Upstash configuration without revealing credential values. */
export const assertUpstashRedisConfiguration = (): void => {
  const rawEnabled = process.env.UPSTASH_REDIS_ENABLED;
  if (rawEnabled !== undefined && !["true", "false"].includes(rawEnabled.trim().toLowerCase())) {
    throw new Error("UPSTASH_REDIS_ENABLED must be either true or false");
  }
  if (env.upstashRedisEnabled) {
    const cooldownMs = env.upstashRedisCircuitBreakerCooldownMs;
    if (!Number.isInteger(cooldownMs) || cooldownMs < 1_000 || cooldownMs > 60_000) {
      throw new Error("UPSTASH_REDIS_CIRCUIT_BREAKER_COOLDOWN_MS must be an integer between 1000 and 60000");
    }
  }
  validateUpstashRedisSettings({
    enabled: env.upstashRedisEnabled,
    url: env.upstashRedisRestUrl,
    token: env.upstashRedisRestToken,
    keyPrefix: env.upstashRedisKeyPrefix,
  });
};
