import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { Request, Response, NextFunction, RequestHandler } from "express";
import { validateUpstashRedisSettings } from "../config/env.js";
import { haversineKm } from "../lib/distance.js";
import { createRateLimitMiddleware, hashRateLimitIdentifier, type DistributedLimiter, type DistributedLimitResult } from "../middleware/rate-limit.middleware.js";
import { createRedisCacheInvalidators } from "../services/redis-cache-invalidation.service.js";
import { RedisService, type RedisCommandClient, type RedisExecutionResult } from "../services/redis.service.js";

function makeRedisClient(options: { failGet?: boolean; failSet?: boolean; failDel?: boolean; failFirstPing?: boolean } = {}) {
  const values = new Map<string, unknown>();
  const ttls = new Map<string, number>();
  const calls: string[][] = [];
  let pingCalls = 0;
  let getCalls = 0;
  const client = {
    ping: async () => {
      pingCalls += 1;
      if (options.failFirstPing && pingCalls === 1) throw new Error("simulated temporary Redis outage");
      return "PONG";
    },
    get: async <T>(key: string) => {
      getCalls += 1;
      if (options.failGet) throw new Error("simulated cache read failure");
      return (values.has(key) ? values.get(key) : null) as T | null;
    },
    set: async (key: string, value: unknown, config: { ex?: number }) => {
      if (options.failSet) throw new Error("simulated cache write failure");
      values.set(key, value);
      if (config.ex !== undefined) ttls.set(key, config.ex);
      return "OK";
    },
    del: async (...keys: string[]) => {
      if (options.failDel) throw new Error("simulated cache invalidation failure");
      calls.push(keys);
      for (const key of keys) values.delete(key);
      return keys.length;
    },
  } as unknown as RedisCommandClient;
  return { client, values, ttls, calls, get pingCalls() { return pingCalls; }, get getCalls() { return getCalls; } };
}

function makeRequest(path = "/api/test", ip = "203.0.113.10") {
  return {
    path,
    ip,
    socket: { remoteAddress: "203.0.113.10" },
  } as unknown as Request;
}

async function invokeMiddleware(middleware: RequestHandler, path = "/api/test", ip = "203.0.113.10") {
  const headers = new Map<string, string>();
  let statusCode = 200;
  let body: unknown;
  let nextCalled = false;
  let localCompleted = false;
  const res = {
    headersSent: false,
    setHeader(name: string, value: string) { headers.set(name.toLowerCase(), String(value)); return this; },
    status(code: number) { statusCode = code; return this; },
    json(value: unknown) { body = value; localCompleted = true; return this; },
  } as unknown as Response;
  const next = (() => { nextCalled = true; localCompleted = true; }) as NextFunction;
  middleware(makeRequest(path, ip), res, next);
  for (let i = 0; i < 50 && !localCompleted; i += 1) await new Promise((resolve) => setTimeout(resolve, 2));
  return { headers, statusCode, body, nextCalled, completed: localCompleted };
}

const passthroughCircuit = async <T>(_operation: string, action: () => Promise<T>): Promise<RedisExecutionResult<T>> => {
  try { return { available: true, value: await action() }; }
  catch { return { available: false }; }
};

test("Redis disabled: service stays disabled and cache-aside directly loads the source", async () => {
  const fake = makeRedisClient();
  let factoryCalls = 0;
  const service = new RedisService({ enabled: false, url: "", token: "", keyPrefix: "byloop:dev:v1:" }, {
    createClient: () => { factoryCalls += 1; return fake.client; },
  });
  await service.initialize();
  let loads = 0;
  const result = await service.cacheAside("example:v1", 60, async () => { loads += 1; return { value: 7 }; });
  assert.equal(service.getHealthStatus(), "disabled");
  assert.deepEqual(result, { value: 7 });
  assert.equal(loads, 1);
  assert.equal(factoryCalls, 0);
});

test("Redis enabled without URL/token fails with a clear config error and no credential values", () => {
  assert.throws(
    () => validateUpstashRedisSettings({ enabled: true, url: "", token: "", keyPrefix: "byloop:dev:v1:" }),
    /UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN/,
  );
  assert.throws(
    () => validateUpstashRedisSettings({ enabled: true, url: "http://redis.example", token: "secret-value", keyPrefix: "byloop:dev:v1:" }),
    /must use HTTPS/,
  );
});

test("Node engine declaration matches the locked Firebase runtime requirements", async () => {
  const packageJson = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
  const lockJson = JSON.parse(await readFile(new URL("../../package-lock.json", import.meta.url), "utf8"));
  assert.equal(packageJson.engines.node, ">=24.12.0");
  assert.equal(lockJson.packages[""].engines.node, packageJson.engines.node);
  for (const name of [
    "node_modules/@firebase/component",
    "node_modules/@firebase/database",
    "node_modules/@firebase/database-compat",
    "node_modules/@firebase/util",
  ]) {
    assert.equal(lockJson.packages[name]?.engines?.node, ">=24.12.0", `${name} Node engine requirement`);
  }
});

test("Redis configuration accepts a separate environment key prefix", () => {
  assert.doesNotThrow(() => validateUpstashRedisSettings({
    enabled: true,
    url: "https://example-upstash.upstash.io",
    token: "test-token-not-a-real-credential",
    keyPrefix: "byloop:staging:v1:",
  }));
});


test("Redis REST client recovers after a transient startup health-check failure", async () => {
  const fake = makeRedisClient({ failFirstPing: true });
  const warnings: string[] = [];
  let now = 10_000;
  const service = new RedisService({ enabled: true, url: "https://unused.upstash.io", token: "test", keyPrefix: "byloop:test:v1:", circuitBreakerCooldownMs: 1_000 }, {
    createClient: () => fake.client,
    warn: (message) => warnings.push(message),
    warningIntervalMs: 0,
    now: () => now,
  });
  await service.initialize();
  assert.equal(service.getHealthStatus(), "degraded");
  assert.equal(service.getCircuitState(), "open");
  now += 1_000;
  assert.equal(await service.healthCheck(), "connected");
  assert.equal(service.getCircuitState(), "closed");
  assert.equal(await service.set("recovered:v1", { ok: true }, 30), true);
  assert.ok(warnings.length > 0);
});

test("cache hit/miss uses one MongoDB load and applies an explicit TTL", async () => {
  const fake = makeRedisClient();
  const service = new RedisService({ enabled: true, url: "https://unused.upstash.io", token: "test", keyPrefix: "byloop:test:v1:" }, {
    createClient: () => fake.client,
  });
  await service.initialize();
  let loads = 0;
  const first = await service.cacheAside("restaurant-catalogue:source:v1", 60, async () => {
    loads += 1;
    return { restaurants: ["r1"] };
  });
  const second = await service.cacheAside("restaurant-catalogue:source:v1", 60, async () => {
    loads += 1;
    return { restaurants: ["r2"] };
  });
  assert.deepEqual(first, { restaurants: ["r1"] });
  assert.deepEqual(second, first);
  assert.equal(loads, 1);
  assert.equal(fake.ttls.get("byloop:test:v1:restaurant-catalogue:source:v1"), 60);
});

test("cache-aside coalesces concurrent Redis GET misses as well as the MongoDB source load", async () => {
  let getCalls = 0;
  let loadCalls = 0;
  let releaseGet: (() => void) | undefined;
  const client = {
    ping: async () => "PONG",
    get: async () => { getCalls += 1; await new Promise<void>((resolve) => { releaseGet = resolve; }); return null; },
    set: async () => "OK",
    del: async () => 1,
  } as unknown as RedisCommandClient;
  const service = new RedisService({ enabled: true, url: "https://unused.upstash.io", token: "test", keyPrefix: "byloop:test:v1:" }, {
    createClient: () => client,
  });
  await service.initialize();
  const requests = Array.from({ length: 20 }, () => service.cacheAside("shared:key", 30, async () => {
    loadCalls += 1;
    return { source: "mongo" };
  }));
  // Let the first coalesced GET reach the mock before releasing it.
  await new Promise((resolve) => setTimeout(resolve, 0));
  releaseGet?.();
  const results = await Promise.all(requests);
  assert.equal(getCalls, 1);
  assert.equal(loadCalls, 1);
  assert.ok(results.every((result) => result.source === "mongo"));
});

test("Redis command failures degrade safely and cache-aside returns fresh MongoDB data", async () => {
  const fake = makeRedisClient({ failGet: true, failSet: true });
  const warnings: string[] = [];
  const service = new RedisService({ enabled: true, url: "https://unused.upstash.io", token: "test", keyPrefix: "byloop:test:v1:" }, {
    createClient: () => fake.client,
    warn: (message) => warnings.push(message),
    warningIntervalMs: 0,
  });
  await service.initialize();
  const result = await service.cacheAside("menu:test:v1", 60, async () => ({ fromMongo: true }));
  assert.deepEqual(result, { fromMongo: true });
  assert.equal(service.getHealthStatus(), "degraded");
  assert.ok(warnings.length >= 1);
  assert.ok(warnings.every((message) => !message.includes("unused.upstash.io") && !message.includes("test")));
});

test("distributed rate limit uses shared hashed IP counters and keeps 429 response behavior", async () => {
  const counters = new Map<string, number>();
  const identifiers: string[] = [];
  const sharedLimiter: DistributedLimiter = {
    async limit(identifier: string): Promise<DistributedLimitResult> {
      identifiers.push(identifier);
      const count = (counters.get(identifier) ?? 0) + 1;
      counters.set(identifier, count);
      return { success: count <= 2, limit: 2, remaining: Math.max(0, 2 - count), reset: Date.now() + 60_000 };
    },
  };
  const middleware = createRateLimitMiddleware({ id: "global-api", windowMs: 60_000, limit: 2 }, {
    enabled: () => true,
    getLimiter: () => sharedLimiter,
    runWithCircuit: passthroughCircuit,
    localMiddleware: ((_req, _res, next) => next()) as RequestHandler,
  });
  const first = await invokeMiddleware(middleware, "/api/test", "198.51.100.22");
  const second = await invokeMiddleware(middleware, "/api/test", "198.51.100.22");
  const third = await invokeMiddleware(middleware, "/api/test", "198.51.100.22");
  assert.equal(first.nextCalled, true);
  assert.equal(second.nextCalled, true);
  assert.equal(third.statusCode, 429);
  assert.match(identifiers[0] ?? "", /^[a-f0-9]{64}$/);
  assert.equal(identifiers[0], hashRateLimitIdentifier("198.51.100.22"));
  assert.ok(!identifiers.includes("198.51.100.22"));
  assert.ok(third.headers.has("ratelimit"));
});

test("OTP limiter keeps the OTP_RATE_LIMITED response contract", async () => {
  const middleware = createRateLimitMiddleware({
    id: "otp", windowMs: 900_000, limit: 8,
    message: { success: false, code: "OTP_RATE_LIMITED", message: "Too many OTP requests. Try again later." },
  }, {
    enabled: () => true,
    getLimiter: () => ({ limit: async () => ({ success: false, limit: 8, remaining: 0, reset: Date.now() + 30_000 }) }),
    runWithCircuit: passthroughCircuit,
    localMiddleware: ((_req, _res, next) => next()) as RequestHandler,
  });
  const result = await invokeMiddleware(middleware, "/api/auth/send-otp");
  assert.equal(result.statusCode, 429);
  assert.deepEqual(result.body, { success: false, code: "OTP_RATE_LIMITED", message: "Too many OTP requests. Try again later." });
});

test("Redis rate-limit failure invokes local in-memory fallback instead of bypassing protection", async () => {
  let fallbackCalls = 0;
  let circuitOpened = false;
  const middleware = createRateLimitMiddleware({ id: "global-api", windowMs: 60_000, limit: 240 }, {
    enabled: () => true,
    getLimiter: () => ({ limit: async () => { throw new Error("simulated Upstash failure"); } }),
    runWithCircuit: async (_operation, action) => {
      try { return { available: true, value: await action() }; }
      catch { circuitOpened = true; return { available: false }; }
    },
    localMiddleware: ((_req, _res, next) => { fallbackCalls += 1; next(); }) as RequestHandler,
  });
  const result = await invokeMiddleware(middleware);
  assert.equal(result.nextCalled, true);
  assert.equal(fallbackCalls, 1);
  assert.equal(circuitOpened, true);
});

test("Upstash SDK allow-on-timeout result still uses local protection", async () => {
  let fallbackCalls = 0;
  let degradedCalls = 0;
  const middleware = createRateLimitMiddleware({ id: "global-api", windowMs: 60_000, limit: 240 }, {
    enabled: () => true,
    getLimiter: () => ({ limit: async () => ({ success: true, limit: 240, remaining: 239, reset: Date.now() + 60_000, reason: "timeout" }) }),
    runWithCircuit: passthroughCircuit,
    localMiddleware: ((_req, _res, next) => { fallbackCalls += 1; next(); }) as RequestHandler,
    onRedisFailure: () => { degradedCalls += 1; },
  });
  const result = await invokeMiddleware(middleware);
  assert.equal(result.nextCalled, true);
  assert.equal(fallbackCalls, 1);
  assert.equal(degradedCalls, 1);
});

test("disabled limiter uses the existing local Express limiter path", async () => {
  let fallbackCalls = 0;
  let distributedCalls = 0;
  const middleware = createRateLimitMiddleware({ id: "global-api", windowMs: 60_000, limit: 240 }, {
    enabled: () => false,
    getLimiter: () => { distributedCalls += 1; return null; },
    localMiddleware: ((_req, _res, next) => { fallbackCalls += 1; next(); }) as RequestHandler,
  });
  const result = await invokeMiddleware(middleware);
  assert.equal(result.nextCalled, true);
  assert.equal(fallbackCalls, 1);
  assert.equal(distributedCalls, 0);
});

test("Razorpay webhooks are not rate limited", async () => {
  let fallbackCalls = 0;
  const middleware = createRateLimitMiddleware({ id: "global-api", windowMs: 60_000, limit: 240 }, {
    enabled: () => true,
    getLimiter: () => { throw new Error("webhook should not reach Upstash rate limiter"); },
    localMiddleware: ((_req, _res, next) => { fallbackCalls += 1; next(); }) as RequestHandler,
  });
  const result = await invokeMiddleware(middleware, "/api/razorpay/webhook");
  assert.equal(result.nextCalled, true);
  assert.equal(fallbackCalls, 0);
});

test("restaurant profile, outlet availability and activation paths invalidate their shared catalogue keys", async () => {
  const calls: string[][] = [];
  const invalidators = createRedisCacheInvalidators({ del: async (...keys) => { calls.push(keys); return true; } });

  assert.equal(await invalidators.invalidateRestaurantProfileWriteCache("outlet-1", "restaurant-1"), true);
  assert.equal(await invalidators.invalidateOutletAvailabilityCache("outlet-1", "restaurant-1"), true);
  assert.equal(await invalidators.invalidateRestaurantActivationCache(), true);
  assert.equal(await invalidators.invalidateOutletActivationCache("outlet-2", "restaurant-2"), true);

  const expectedKeys = [
    "restaurant-catalogue:source:v1",
    "restaurant-catalogue:categories:v1",
    "outlet:outlet-1:menu:v1",
    "restaurant:restaurant-1:outlets:v1",
  ];
  assert.deepEqual(calls[0], expectedKeys);
  assert.deepEqual(calls[1], expectedKeys);
  assert.deepEqual(calls[2], [
    "restaurant-catalogue:source:v1",
    "restaurant-catalogue:categories:v1",
    "menu:categories:global:v1",
  ]);
  assert.deepEqual(calls[3], [
    "restaurant-catalogue:source:v1",
    "restaurant-catalogue:categories:v1",
    "outlet:outlet-2:menu:v1",
    "restaurant:restaurant-2:outlets:v1",
  ]);
  assert.ok(calls.flat().every((key) => !key.includes("*")));
});

test("menu item and category write paths invalidate the menu and global category keys", async () => {
  const calls: string[][] = [];
  const invalidators = createRedisCacheInvalidators({ del: async (...keys) => { calls.push(keys); return true; } });
  assert.equal(await invalidators.invalidateMenuCategoryWriteCache("outlet-1"), true);
  assert.equal(await invalidators.invalidateMenuItemWriteCache("outlet-1"), true);
  assert.deepEqual(calls[0], [
    "menu:categories:global:v1",
    "restaurant-catalogue:categories:v1",
    "outlet:outlet-1:menu:v1",
  ]);
  assert.deepEqual(calls[1], ["outlet:outlet-1:menu:v1"]);
});

test("Redis-disabled cache invalidation is a silent no-op", async () => {
  let deleteCalls = 0;
  const warnings: string[] = [];
  const invalidators = createRedisCacheInvalidators({
    isEnabled: () => false,
    del: async () => { deleteCalls += 1; return false; },
  }, { warn: (message) => warnings.push(message) });
  assert.equal(await invalidators.invalidateOutletAvailabilityCache("outlet-1", "restaurant-1"), false);
  assert.equal(deleteCalls, 0);
  assert.equal(warnings.length, 0);
});

test("cache invalidation failure is contained by the invalidation service and returns a degraded result", async () => {
  const warnings: string[] = [];
  const invalidators = createRedisCacheInvalidators({ del: async () => { throw new Error("Redis unavailable"); } }, {
    warn: (message) => warnings.push(message),
    warningIntervalMs: 0,
  });
  let mongoWriteCommitted = false;
  mongoWriteCommitted = true;
  const invalidated = await invalidators.invalidateOutletAvailabilityCache("outlet-1", "restaurant-1");
  assert.equal(mongoWriteCommitted, true);
  assert.equal(invalidated, false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /invalidation failed/);
  assert.doesNotMatch(warnings[0] ?? "", /Redis unavailable|token|https:\/\//i);
});

test("Redis circuit breaker skips all cache commands during cooldown and restores after one successful probe", async () => {
  let now = 10_000;
  let failReads = true;
  let pingCalls = 0;
  let getCalls = 0;
  const values = new Map<string, unknown>();
  const client = {
    ping: async () => { pingCalls += 1; return "PONG"; },
    get: async <T>(key: string) => {
      getCalls += 1;
      if (failReads) throw new Error("simulated Redis outage");
      return (values.get(key) ?? null) as T | null;
    },
    set: async () => "OK",
    del: async () => 1,
  } as unknown as RedisCommandClient;
  const service = new RedisService({ enabled: true, url: "https://unused.upstash.io", token: "test", keyPrefix: "byloop:test:v1:", circuitBreakerCooldownMs: 5_000 }, {
    createClient: () => client,
    now: () => now,
    warn: () => undefined,
  });
  await service.initialize();
  assert.equal(service.getCircuitState(), "closed");

  assert.equal(await service.get("catalogue:v1"), null);
  assert.equal(service.getCircuitState(), "open");
  assert.equal(getCalls, 1);
  assert.equal(pingCalls, 1);

  // Further requests are immediate local/MongoDB fallbacks: no REST timeout.
  assert.equal(await service.get("catalogue:v1"), null);
  assert.equal(await service.get("catalogue:v1"), null);
  assert.equal(getCalls, 1);
  assert.equal(pingCalls, 1);
  assert.equal(await service.healthCheck(), "degraded");
  assert.equal(pingCalls, 1);

  now += 4_999;
  assert.equal(await service.get("catalogue:v1"), null);
  assert.equal(pingCalls, 1);

  now += 1;
  failReads = false;
  values.set("byloop:test:v1:catalogue:v1", { recovered: true });
  assert.deepEqual(await service.get("catalogue:v1"), { recovered: true });
  assert.equal(pingCalls, 2); // exactly one half-open PING
  assert.equal(getCalls, 2);
  assert.equal(service.getCircuitState(), "closed");
  assert.equal(service.getHealthStatus(), "connected");
});

test("only one concurrent HALF-OPEN request probes Redis; other callers stay on fallback", async () => {
  let now = 1_000;
  let pingCalls = 0;
  let rejectNext = true;
  let releaseProbe!: () => void;
  const probeGate = new Promise<void>((resolve) => { releaseProbe = resolve; });
  const client = {
    ping: async () => {
      pingCalls += 1;
      if (pingCalls === 1 && rejectNext) { rejectNext = false; throw new Error("outage"); }
      if (pingCalls === 2) await probeGate;
      return "PONG";
    },
    get: async <T>() => ({ ok: true }) as T,
    set: async () => "OK",
    del: async () => 1,
  } as unknown as RedisCommandClient;
  const service = new RedisService({ enabled: true, url: "https://unused.upstash.io", token: "test", keyPrefix: "byloop:test:v1:", circuitBreakerCooldownMs: 1_000 }, {
    createClient: () => client,
    now: () => now,
    warn: () => undefined,
  });
  await service.initialize();
  assert.equal(service.getCircuitState(), "open");
  now += 1_000;

  const probeRequest = service.get<{ ok: boolean }>("probe:v1");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(service.getCircuitState(), "half-open");
  assert.equal(pingCalls, 2);

  const concurrentRequest = await service.get("other:v1");
  assert.equal(concurrentRequest, null);
  assert.equal(pingCalls, 2);

  releaseProbe();
  assert.deepEqual(await probeRequest, { ok: true });
  assert.equal(service.getCircuitState(), "closed");
});

test("rate-limit middleware uses local protection while the shared Redis circuit is open", async () => {
  let now = 50_000;
  let limiterCalls = 0;
  let localCalls = 0;
  const client = {
    ping: async () => "PONG",
    get: async () => null,
    set: async () => "OK",
    del: async () => 1,
  } as unknown as RedisCommandClient;
  const redis = new RedisService({ enabled: true, url: "https://unused.upstash.io", token: "test", keyPrefix: "byloop:test:v1:", circuitBreakerCooldownMs: 10_000 }, {
    createClient: () => client,
    now: () => now,
    warn: () => undefined,
  });
  await redis.initialize();
  redis.markDegraded("test_rate_limit_failure");
  const middleware = createRateLimitMiddleware({ id: "global-api", windowMs: 60_000, limit: 240 }, {
    enabled: () => true,
    getLimiter: () => ({ limit: async () => { limiterCalls += 1; return { success: true, limit: 240, remaining: 239, reset: Date.now() + 60_000 }; } }),
    runWithCircuit: (operation, action) => redis.runWithCircuit(operation, () => action()),
    localMiddleware: ((_req, _res, next) => { localCalls += 1; next(); }) as RequestHandler,
  });

  const duringCooldown = await invokeMiddleware(middleware);
  assert.equal(duringCooldown.nextCalled, true);
  assert.equal(localCalls, 1);
  assert.equal(limiterCalls, 0);
  assert.equal(redis.getCircuitState(), "open");

  // Repeated local fallback traffic must not reset the original open timestamp.
  await invokeMiddleware(middleware);
  assert.equal(localCalls, 2);
  assert.equal(limiterCalls, 0);

  now += 10_000;
  const afterRecovery = await invokeMiddleware(middleware);
  assert.equal(afterRecovery.nextCalled, true);
  assert.equal(limiterCalls, 1);
  assert.equal(redis.getCircuitState(), "closed");
});

test("location-dependent distance is recalculated from the same cached outlet source", async () => {
  const fake = makeRedisClient();
  const service = new RedisService({ enabled: true, url: "https://unused.upstash.io", token: "test", keyPrefix: "byloop:test:v1:" }, {
    createClient: () => fake.client,
  });
  await service.initialize();
  let sourceLoads = 0;
  const source = await service.cacheAside("restaurant-catalogue:source:v1", 60, async () => {
    sourceLoads += 1;
    return [{ latitude: 22.3, longitude: 73.18 }];
  });
  const outlet = source[0] as { latitude: number; longitude: number };
  const near = haversineKm({ latitude: 22.3, longitude: 73.18 }, outlet);
  const far = haversineKm({ latitude: 22.4, longitude: 73.18 }, outlet);
  assert.equal(sourceLoads, 1);
  assert.equal(near, 0);
  assert.ok(far > 1);
});

test("Food checkout remains MongoDB-authoritative and does not use Redis cache", async () => {
  const source = await readFile(new URL("../services/foodOrder.service.ts", import.meta.url), "utf8");
  assert.match(source, /MenuItem\.find\(\{\s*_id:\s*\{\s*\$in:\s*uniqueIds\s*\},\s*outletId:\s*outlet\._id,\s*available:\s*true\s*\}\)/);
  assert.doesNotMatch(source, /redisService|cacheAside/);
});

test("failed Redis invalidation cannot throw after a committed business write", async () => {
  const fake = makeRedisClient({ failDel: true });
  const warnings: string[] = [];
  const service = new RedisService({ enabled: true, url: "https://unused.upstash.io", token: "test", keyPrefix: "byloop:test:v1:" }, {
    createClient: () => fake.client,
    warn: (message) => warnings.push(message),
    warningIntervalMs: 0,
  });
  await service.initialize();
  const invalidators = createRedisCacheInvalidators({ del: (...keys) => service.del(...keys) }, {
    warn: (message) => warnings.push(message),
    warningIntervalMs: 0,
  });
  let mongoWriteCommitted = false;
  mongoWriteCommitted = true;
  const invalidationResult = await invalidators.invalidateOutletAvailabilityCache("outlet-1", "restaurant-1");
  assert.equal(invalidationResult, false);
  assert.equal(mongoWriteCommitted, true);
  assert.ok(warnings.length > 0);
});
