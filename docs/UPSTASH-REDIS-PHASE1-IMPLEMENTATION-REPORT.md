# ByLoop Backend — Upstash Redis Phase 1 Final Reliability Report

## Source baseline

The final reliability update is based on the supplied `ByLoopBackend-Upstash-Redis-Phase1(1).zip`. The supplied archive was not modified; work was performed on a separate copy.

## Preserved architecture and business invariants

- Google Cloud Run continues to host the shared Express API.
- The dedicated Cloud Run Worker Pool and its durable MongoDB job processing remain unchanged.
- MongoDB remains the authoritative source for all accounts, food orders, rides, payments, settlements, audit records, GPS evidence and durable jobs.
- Upstash Redis remains optional and is used only for temporary catalogue caching and distributed IP rate limiting.
- No Redis lock, transaction, Pub/Sub, Socket.IO, GPS-history or durable-job behavior was introduced.
- Food Order checkout still validates current menu prices and availability from MongoDB. Razorpay webhook bypass and payment flows remain unchanged.

## Final reliability changes

### 1. Shared Redis circuit breaker

`src/services/redis.service.ts` now owns one per-process circuit breaker used by cache commands and distributed rate limiting.

- States: `closed`, `open`, and `half-open`.
- A Redis command failure opens the circuit.
- While OPEN, cache requests immediately use MongoDB loaders and rate-limit requests immediately use the existing local Express limiter. They do not each wait through another 1.5-second Redis timeout.
- The configurable cooldown defaults to 10,000 ms. Accepted configuration range is 1,000–60,000 ms.
- After the cooldown, only one caller can enter HALF-OPEN. It performs a Redis `PING` probe before attempting its requested Redis operation. Concurrent callers remain on fallback while the probe is in progress.
- A successful probe and operation close the circuit. A failed probe/operation reopens it.
- Local fallback requests do not reset the OPEN timer, so a busy API cannot starve recovery indefinitely.
- Redis failure warnings remain throttled and never include tokens, URLs, headers or raw command errors.

New environment setting:

```dotenv
UPSTASH_REDIS_CIRCUIT_BREAKER_COOLDOWN_MS=10000
```

If Redis is disabled, the Redis circuit has no effect and cache invalidation becomes a silent no-op.

### 2. Node engine correction

The exact supplied lockfile resolves these Firebase transitive packages with `engines.node: >=24.12.0`:

- `@firebase/component@0.7.6`
- `@firebase/database@1.1.8`
- `@firebase/database-compat@2.1.10`
- `@firebase/util@1.15.4`

The following are now aligned to the actual locked requirements:

- `package.json` `engines.node`: `>=24.12.0`
- `package-lock.json` root package `engines.node`: `>=24.12.0`
- `.nvmrc`: `24.12.0`

No dependencies were upgraded, downgraded or repinned for this change. The package and lockfile dependency declarations remain identical.

### 3. Invalidation service and write paths

`src/services/redis-cache-invalidation.service.ts` now exposes explicit write-path invalidators and contains both thrown Redis errors and `false` responses. Cache invalidation failure returns `false`, logs a throttled non-sensitive warning, and does not throw back into an already committed MongoDB write. When Redis is disabled, it silently skips invalidation.

Runtime-tested invalidation paths cover:

- Restaurant profile update.
- Restaurant activation/deactivation.
- Outlet profile update.
- Outlet availability update.
- Outlet activation/deactivation, including onboarding activation.
- Menu category creation/update.
- Menu item creation/update/price/availability changes.

Only the exact known cache keys are deleted. No Redis SCAN is used.

### 4. Preserved existing Redis behavior

- Redis default remains disabled.
- Credentials are not embedded in source or tests.
- URL/token validation and HTTPS requirement remain in place.
- Cache TTLs, catalogue endpoints, hashed IP rate-limit keys, global and OTP thresholds, OTP response contract, and webhook bypass remain unchanged.
- Location-specific distance/serviceability/pricing is recalculated per request.
- Food checkout continues to use MongoDB-authoritative menu data.

## Files changed in this final reliability update

- `.nvmrc` (new)
- `.env.example`
- `package.json`
- `package-lock.json`
- `src/config/env.ts`
- `src/middleware/rate-limit.middleware.ts`
- `src/services/redis.service.ts`
- `src/services/redis-cache-invalidation.service.ts`
- `src/routes/admin.routes.ts`
- `src/routes/restaurant.routes.ts`
- `src/tests/upstash-redis.test.ts`
- `docs/UPSTASH-REDIS.md`
- `docs/UPSTASH-REDIS-PHASE1-IMPLEMENTATION-REPORT.md`
- `V3.1-UPSTASH-REDIS-PHASE1-CHANGELOG.md`

No MongoDB model, transaction, Food Order service, Razorpay handler, durable worker, Ride/dispatch service, GPS persistence or settlement logic was changed.

## Verification results — exact environment limitations

The execution environment provided Node.js `v22.16.0` and npm `10.9.2`; Node.js `24.12.0` was not installed. Outbound access to the npm registry was unavailable.

| Check | Actual result |
|---|---|
| Locked Firebase engine inspection | Passed; all four listed packages require `>=24.12.0` |
| package/lock engine consistency | Passed; root engine and dependency declarations match |
| JSON parsing (`package.json`, `package-lock.json`) | Passed |
| Changed TypeScript module syntax parsing | Passed; zero syntax diagnostics |
| Targeted TypeScript semantic check with temporary external-package declaration stubs | Passed; changed Redis/config/middleware/invalidation/test modules only |
| Isolated credential-free runtime test harness | 23 passed, 0 failed; Node 22.16.0 with injected Redis fakes and test-only external module stubs |
| `npm ci --offline` | Blocked: npm cache did not contain `zod@3.25.76` tarball (`ENOTCACHED`) |
| `npm ci` online attempt | Timed out; registry access unavailable. It also reported the expected `EBADENGINE` warning because local Node was 22.16.0 |
| `npm run typecheck` | Not completed: local `node_modules/typescript/bin/tsc` unavailable because dependency installation did not complete |
| `npm run build` | Not completed for the same missing local TypeScript dependency |
| `npm test` | Not completed: `tsx` unavailable because dependency installation did not complete |

The 23 runtime tests exercised the circuit cooldown, half-open recovery, single concurrent probe, rate-limit local fallback during OPEN, cache hit/miss, TTL, configuration, no-credential mode, webhook bypass, Redis-disabled invalidation, invalidation-failure containment, restaurant/outlet/menu invalidation paths, and MongoDB-authoritative checkout guard. The harness used injected Redis fakes; it did not contact a real Upstash database.

The isolated typecheck used temporary ambient declarations for unavailable external packages. It is not a replacement for the requested full project typecheck under Node.js 24.12.0. The full `npm ci`, `npm run typecheck`, `npm run build` and `npm test` remain to be run in an environment with Node.js >=24.12.0 and npm registry access.

## Deployment notes

1. First deploy with `UPSTASH_REDIS_ENABLED=false`; credentials are not needed in this state.
2. Use Node.js >=24.12.0 in the API Cloud Run build/runtime image.
3. Later add the real `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` as Google Cloud Secret Manager-backed variables.
4. Set `UPSTASH_REDIS_KEY_PREFIX` separately for dev, staging and production.
5. Configure `UPSTASH_REDIS_CIRCUIT_BREAKER_COOLDOWN_MS` only if the 10-second default needs adjustment.
6. Enable Redis only after staging verification and confirm `/health` reports the expected `redis` state.
7. Do not add Redis credentials to the durable Worker Pool for Phase 1.
