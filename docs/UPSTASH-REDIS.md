# ByLoop Backend — Upstash Redis (Phase 1)

## Architecture and source of truth

- Google Cloud Run hosts the shared Express API.
- The dedicated Cloud Run Worker Pool continues using the existing durable worker and MongoDB job state.
- MongoDB Atlas remains authoritative for accounts, orders, rides, payments, settlements, audit records, GPS evidence and durable jobs.
- Upstash Redis is an optional HTTPS/REST optimization for temporary catalogue cache and distributed IP rate limits.
- Cloudflare R2 is separate and is not part of this phase.

Redis is not a database replacement, transaction coordinator, lock service, dispatch store, job queue, payment store or source of business truth. No Pub/Sub, Socket.IO, GPS-sample writes or durable work was moved to Redis.

## Packages

The backend uses the official Upstash packages:

- `@upstash/redis` — REST/HTTPS client.
- `@upstash/ratelimit` — distributed fixed-window rate limiter.

The Redis SDK is connectionless and uses HTTPS REST requests, so no Redis TCP service, VPC connector or persistent Redis socket is required. See the [Upstash Redis client documentation](https://upstash.com/docs/redis/howto/connect-with-upstash-redis) and [rate-limit SDK documentation](https://upstash.com/docs/redis/sdks/ratelimit-ts/gettingstarted).

## Runtime requirement

Use **Node.js >=24.12.0** for this lockfile. The locked Firebase dependency tree declares this minimum in its package metadata: `@firebase/component@0.7.6`, `@firebase/database@1.1.8`, `@firebase/database-compat@2.1.10`, and `@firebase/util@1.15.4` each declare `engines.node: >=24.12.0`. The root `package.json`, root package entry in `package-lock.json`, and `.nvmrc` are aligned to `24.12.0`. This is based on the exact locked transitive dependencies, not a guessed Firebase Admin version.

## Redis circuit breaker

Cache commands and distributed Upstash rate-limit commands share one per-process circuit breaker. A failed REST operation opens the circuit. While OPEN, cache reads immediately fall back to MongoDB and rate limiting immediately falls back to the existing local Express limiter; requests do not each wait through another REST timeout. The default cooldown is 10,000 ms and can be set with `UPSTASH_REDIS_CIRCUIT_BREAKER_COOLDOWN_MS` (valid range: 1,000–60,000 ms).

After the cooldown, exactly one request can move the breaker to HALF-OPEN. That request sends a Redis `PING` probe; only if the probe succeeds does it run the requested Redis operation. Concurrent requests remain on fallback while the probe is in flight. A successful probe/operation closes the breaker and restores Redis operations. A failed probe or command reopens it for another cooldown. The circuit is process-local by design; Upstash counters themselves remain shared across Cloud Run API instances whenever each instance's circuit is CLOSED.

## Environment configuration

Redis is disabled by default. Add these variables only when ready to enable it:

```dotenv
UPSTASH_REDIS_ENABLED=false
UPSTASH_REDIS_REST_URL=
UPSTASH_REDIS_REST_TOKEN=
UPSTASH_REDIS_KEY_PREFIX=byloop:dev:v1:
UPSTASH_REDIS_CIRCUIT_BREAKER_COOLDOWN_MS=10000
```

When `UPSTASH_REDIS_ENABLED=true`, both REST URL and token are required. The URL must use HTTPS. Startup produces a configuration error naming missing variable names only; credential values are never printed.

Recommended separate prefixes:

| Environment | Prefix |
|---|---|
| Development | `byloop:dev:v1:` |
| Staging | `byloop:staging:v1:` |
| Production | `byloop:prod:v1:` |

The config derives `byloop:staging:v1:` and `byloop:prod:v1:` when the variable is omitted and `NODE_ENV` is `staging` or `production`; development defaults to `byloop:dev:v1:`. Set the prefix explicitly in Secret Manager/Cloud Run for each environment to prevent accidental cross-environment key sharing.

Do not put values in source control. Add `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` as Google Cloud Secret Manager-backed Cloud Run environment variables when credentials are available. The API can remain deployed with Redis disabled until then.

## Shared Redis service

`src/services/redis.service.ts` owns one initialized SDK client per Node process and exposes health, namespaced `get`, `set` (explicit TTL), `del`, and cache-aside helpers. Cache-aside coalesces concurrent fills for the same key within a process. Each REST command has a 1.5-second abort timeout, so unavailable Redis does not hold a catalogue request indefinitely. Upstash client serialization/deserialization is used for JSON values; command, timeout and serialization errors are caught and logged without credentials or raw error data.

Cache read failures behave as misses and load MongoDB. Cache write and invalidation failures do not fail a successful MongoDB operation. Warning logs are throttled. If Redis is disabled, every cache helper directly uses its MongoDB loader.

Every application cache key has both an environment prefix and an explicit `v1` key namespace. Cache values are temporary and TTL-bound.

## Distributed rate limits

When Redis is enabled, `src/middleware/rate-limit.middleware.ts` uses `Ratelimit.fixedWindow`:

- Global API: 240 requests per IP per 60 seconds.
- OTP send: 8 requests per IP per 15 minutes.

The request IP is read using the existing Express `trust proxy` setting and SHA-256 hashed before becoming a Redis identifier. Raw IP addresses are not stored as rate-limit keys. Global and OTP counters use separate versioned prefixes and share state across API instances.

When Redis is disabled, the existing `express-rate-limit` in-memory behavior is used. The Upstash limiter has a 1.5-second request timeout. A timeout result (which the SDK otherwise treats as allow-by-default) is detected and sent through the existing local in-memory limiter, just like a rejected Upstash REST request. It is never silently unthrottled. Once a Redis failure is observed, the shared Redis circuit breaker prevents subsequent requests from waiting through repeated timeouts during the configured cooldown. This local fallback is per API instance, so distributed enforcement is degraded until Upstash recovers. The OTP response remains:

```json
{
  "success": false,
  "code": "OTP_RATE_LIMITED",
  "message": "Too many OTP requests. Try again later."
}
```

The Razorpay webhook route (`/api/razorpay/webhook`) is explicitly skipped by the global limiter so webhook deliveries are not blocked by API traffic counters. Webhook signature verification and idempotency remain unchanged.

## Catalogue caching

| Endpoint | Cached source | TTL |
|---|---|---:|
| `GET /restaurants` | Active, delivery-enabled outlet and active restaurant catalogue; category rows | 60 sec |
| `GET /customer/location/serviceability` | Active, delivery-enabled outlets and active restaurant names | 60 sec |
| `GET /restaurants/:restaurantId/outlets` | Active, delivery-enabled outlet list | 60 sec |
| `GET /outlets/:outletId/menu` | Active outlet, active categories and available items | 60 sec |
| `GET /menu/categories` | Aggregated global category catalogue | 300 sec |

The location endpoints do **not** cache customer-specific results. They cache only static source documents. Customer coordinates are validated and distance, delivery radius, pricing/serviceability and sorting are recalculated on every request. Active pricing is still read from MongoDB per request.

Food checkout and order creation are intentionally not cached. `foodOrder.service.ts` continues to read the current available `MenuItem` documents from MongoDB and validates submitted cart contents/prices against the authoritative database. Cache entries never authorize a Food Order.

## Cache invalidation

`src/services/redis-cache-invalidation.service.ts` deletes only known exact keys; it does not scan Redis keys. Invalidations happen after successful MongoDB writes (and after transaction commit where applicable):

- Restaurant create/profile/activation: restaurant catalogue source.
- Outlet create/profile/availability/activation: restaurant source, matching restaurant outlet list and that outlet's menu cache.
- Menu category create/update: global categories, catalogue categories and that outlet's menu.
- Menu item create/update/price/availability change: that outlet's menu.

Redis invalidation errors are contained by the invalidation service and warning-logged; invalidation returns a degraded result rather than throwing into an already committed business write. They never roll back committed MongoDB data. The short TTL remains the secondary stale-data safeguard. Restaurant profile, outlet availability, restaurant/outlet activation, menu-category writes and menu-item writes use explicit named invalidation paths with exact keys.

## Health/readiness

`GET /health` and `GET /ready` include a non-sensitive `redis` field:

- `disabled` — `UPSTASH_REDIS_ENABLED=false`.
- `connected` — most recent Redis health/command succeeded.
- `degraded` — Redis is configured but unavailable or a Redis command failed.

Redis degraded does not make `/ready` fail when MongoDB is connected. MongoDB remains the readiness gate. No URL, token or internal connection detail is returned.

## Explicitly deferred

- Captain location and GPS history remain in MongoDB.
- MongoDB geospatial dispatch remains unchanged.
- Durable worker jobs, Ride expiry and financial state remain MongoDB-backed.
- No Redis Pub/Sub or Socket.IO is introduced in Phase 1.
- No Cloudflare R2 changes are included.

## Deployment checklist

1. Deploy code with `UPSTASH_REDIS_ENABLED=false` (safe default).
2. Create the Upstash Redis database and add its REST URL/token to Secret Manager when ready.
3. Set the two Cloud Run secret environment variables and the environment-specific key prefix.
4. Set `UPSTASH_REDIS_ENABLED=true` and roll out the API service.
5. Confirm `/health` and `/ready` report `redis: connected`.
6. Monitor `[REDIS]` warnings and the `redis` field. If Redis fails, the API falls back to MongoDB reads and per-instance rate limiting during the circuit cooldown; a single half-open probe checks for recovery after the cooldown.
7. Do not add Redis credentials to the Worker Pool unless a future worker feature explicitly requires Redis.
