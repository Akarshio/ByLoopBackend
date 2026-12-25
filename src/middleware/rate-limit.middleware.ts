import { createHash } from "node:crypto";
import type { Request, RequestHandler, Response } from "express";
import { rateLimit } from "express-rate-limit";
import { Ratelimit } from "@upstash/ratelimit";
import { env } from "../config/env.js";
import { redisService, type RedisExecutionResult } from "../services/redis.service.js";

export interface RateLimitPolicy {
  id: "global-api" | "otp";
  windowMs: number;
  limit: number;
  message?: Record<string, unknown> | string;
}

export interface DistributedLimitResult {
  success: boolean;
  limit: number;
  remaining: number;
  reset: number;
  reason?: string;
}

export interface DistributedLimiter {
  limit(identifier: string): Promise<DistributedLimitResult>;
}

export interface RateLimitMiddlewareDependencies {
  enabled?: () => boolean;
  getLimiter?: (policy: RateLimitPolicy) => DistributedLimiter | null;
  localMiddleware?: RequestHandler;
  onRedisFailure?: () => void;
  runWithCircuit?: <T>(operation: string, action: () => Promise<T>) => Promise<RedisExecutionResult<T>>;
}

const upstashLimiters = new Map<string, DistributedLimiter>();

export function hashRateLimitIdentifier(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function isRazorpayWebhook(req: Request): boolean {
  return req.path.endsWith("/razorpay/webhook");
}

function getClientIdentifier(req: Request): string {
  // app.set("trust proxy", 1) is configured before these middlewares.
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  return hashRateLimitIdentifier(ip);
}

function createUpstashLimiter(policy: RateLimitPolicy): DistributedLimiter | null {
  const redis = redisService.getRawClient();
  if (!redis) return null;
  const key = `${policy.id}:${policy.limit}:${policy.windowMs}`;
  const existing = upstashLimiters.get(key);
  if (existing) return existing;

  const windowSeconds = Math.max(1, Math.floor(policy.windowMs / 1000));
  const limiter = new Ratelimit({
    redis,
    limiter: Ratelimit.fixedWindow(policy.limit, `${windowSeconds} s`),
    analytics: false,
    timeout: 1_500,
    prefix: redisService.key(`ratelimit:${policy.id}:v1`),
  });
  upstashLimiters.set(key, limiter);
  return limiter;
}

function setDistributedRateLimitHeaders(res: Response, result: DistributedLimitResult, windowMs: number): void {
  const resetSeconds = Math.max(0, Math.ceil((result.reset - Date.now()) / 1000));
  const windowSeconds = Math.max(1, Math.floor(windowMs / 1000));
  // Keep draft-7 style headers used by the existing Express rate limiter,
  // plus the widely supported individual fields for older clients.
  res.setHeader("RateLimit-Policy", `${result.limit};w=${windowSeconds}`);
  res.setHeader("RateLimit", `"${result.limit}-in-${windowSeconds}s";r=${result.remaining};t=${resetSeconds}`);
  res.setHeader("RateLimit-Limit", String(result.limit));
  res.setHeader("RateLimit-Remaining", String(result.remaining));
  res.setHeader("RateLimit-Reset", String(resetSeconds));
  if (!result.success) res.setHeader("Retry-After", String(Math.max(1, resetSeconds)));
}

export function createRateLimitMiddleware(
  policy: RateLimitPolicy,
  dependencies: RateLimitMiddlewareDependencies = {},
): RequestHandler {
  const localMiddleware = dependencies.localMiddleware ?? rateLimit({
    windowMs: policy.windowMs,
    limit: policy.limit,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    ...(policy.message ? { message: policy.message } : {}),
    skip: isRazorpayWebhook,
  });
  const isEnabled = dependencies.enabled ?? (() => env.upstashRedisEnabled);
  const getLimiter = dependencies.getLimiter ?? createUpstashLimiter;
  const onRedisFailure = dependencies.onRedisFailure ?? (() => redisService.markDegraded(`rate_limit_${policy.id}`));
  const runWithCircuit = dependencies.runWithCircuit ?? ((operation, action) =>
    redisService.runWithCircuit(operation, () => action()));

  return (req, res, next) => {
    if (isRazorpayWebhook(req)) return next();
    if (!isEnabled()) return localMiddleware(req, res, next);

    let limiter: DistributedLimiter | null;
    try {
      limiter = getLimiter(policy);
    } catch {
      onRedisFailure();
      return localMiddleware(req, res, next);
    }
    if (!limiter) return localMiddleware(req, res, next);

    void runWithCircuit(`rate_limit_${policy.id}`, () => limiter!.limit(getClientIdentifier(req))).then((execution) => {
      // An OPEN circuit or failed HALF-OPEN probe immediately uses the local
      // Express limiter. The Upstash SDK may also resolve with reason=timeout
      // rather than reject; that is treated as a Redis failure too.
      if (!execution.available || !execution.value) {
        // The shared RedisService has already opened the circuit for command
        // failures. Do not re-open it here: repeated fallback traffic must not
        // reset the cooldown and starve the HALF-OPEN recovery probe.
        if (!res.headersSent) return localMiddleware(req, res, next);
        return undefined;
      }
      const result = execution.value;
      if (result.reason === "timeout") {
        onRedisFailure();
        if (!res.headersSent) return localMiddleware(req, res, next);
        return undefined;
      }
      setDistributedRateLimitHeaders(res, result, policy.windowMs);
      if (result.success) return next();
      const body = policy.message ?? { message: "Too many requests, please try again later." };
      return res.status(429).json(body);
    }).catch(() => {
      // Redis outages must degrade to per-instance in-memory protection,
      // never to an unthrottled request path.
      onRedisFailure();
      if (!res.headersSent) return localMiddleware(req, res, next);
      return undefined;
    });
  };
}

export const globalApiRateLimit = createRateLimitMiddleware({
  id: "global-api",
  windowMs: 60_000,
  limit: 240,
});

export const otpRateLimit = createRateLimitMiddleware({
  id: "otp",
  windowMs: 15 * 60_000,
  limit: 8,
  message: {
    success: false,
    code: "OTP_RATE_LIMITED",
    message: "Too many OTP requests. Try again later.",
  },
});

/** Test-only reset for deterministic limiter construction; does not touch Redis data. */
export function resetUpstashLimiterInstancesForTests(): void {
  upstashLimiters.clear();
}
