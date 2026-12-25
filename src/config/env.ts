import "dotenv/config";

export const env = {
  nodeEnv: process.env.NODE_ENV ?? "development",
  port: Number(process.env.PORT ?? 4000),
  apiBasePath: process.env.API_BASE_PATH ?? "/api",
  mongoUri: process.env.MONGODB_URI ?? "mongodb://127.0.0.1:27017/byloop",
  jwtAccessSecret: process.env.JWT_ACCESS_SECRET ?? "",
  jwtAccessTtl: process.env.JWT_ACCESS_TTL ?? "15m",
  refreshTokenTtlDays: Number(process.env.REFRESH_TOKEN_TTL_DAYS ?? 30),
  otpPepper: process.env.OTP_PEPPER ?? "",
  otpTtlSeconds: Number(process.env.OTP_TTL_SECONDS ?? 300),
  otpCooldownSeconds: Number(process.env.OTP_RESEND_COOLDOWN_SECONDS ?? 30),
  otpMaxAttempts: Number(process.env.OTP_MAX_ATTEMPTS ?? 5),
  fast2SmsApiKey: process.env.FAST2SMS_API_KEY ?? "",
  fast2SmsOtpId: process.env.FAST2SMS_OTP_ID ?? "",
  razorpayKeyId: process.env.RAZORPAY_KEY_ID ?? "",
  razorpayKeySecret: process.env.RAZORPAY_KEY_SECRET ?? "",
  razorpayWebhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET ?? "",
  firebaseServiceAccountJsonBase64: process.env.FIREBASE_SERVICE_ACCOUNT_JSON_BASE64 ?? "",
  corsOrigins: (process.env.CORS_ORIGINS ?? "").split(",").map((v) => v.trim()).filter(Boolean),
  workerPollMs: Number(process.env.WORKER_POLL_MS ?? 2000),
  workerBatchSize: Number(process.env.WORKER_BATCH_SIZE ?? 25),
  runWorkerInApi: process.env.RUN_WORKER_IN_API === "true" || (process.env.NODE_ENV ?? "development") !== "production",
  captainLocationMaxAgeSeconds: Math.max(15, Number(process.env.CAPTAIN_LOCATION_MAX_AGE_SECONDS ?? 120)),
  captainDispatchRadiusKm: Math.max(0.5, Number(process.env.CAPTAIN_DISPATCH_RADIUS_KM ?? 15)),
  captainOfferTtlSeconds: Math.max(10, Number(process.env.CAPTAIN_OFFER_TTL_SECONDS ?? 35)),
  captainSearchRetrySeconds: Math.max(5, Number(process.env.CAPTAIN_SEARCH_RETRY_SECONDS ?? 20)),
  captainSearchEscalatedRetrySeconds: Math.max(5, Number(process.env.CAPTAIN_SEARCH_ESCALATED_RETRY_SECONDS ?? 60)),
  captainDispatchEscalateAfter: Math.max(2, Number(process.env.CAPTAIN_DISPATCH_ESCALATE_AFTER ?? 8)),
  captainDispatchMaxAttempts: Math.max(4, Number(process.env.CAPTAIN_DISPATCH_MAX_ATTEMPTS ?? 16)),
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
