# ByLoop Backend Google Cloud Staging Checklist

This checklist is for a future staging rollout. It does not authorize or perform a production deployment.

## Repository and build

- [ ] Confirm the existing `ByLoopBackend` Git repository and remote before committing or creating a deployment trigger.
- [ ] Keep backend source and its root `package.json`, `package-lock.json`, and `tsconfig.json` at the repository root.
- [ ] Build the API and worker from the backend root using Node.js 24.12.0 or newer and `npm ci`.
- [ ] Keep the API and worker as separate Cloud Run services or equivalent independently deployable processes.
- [ ] Do not install, build, or package Admin frontend dependencies. No Admin frontend is included in this baseline.
- [ ] Confirm generated `dist` output and `node_modules` are not committed or included as source artifacts.

## Staging configuration

- [ ] Use staging-only Google Cloud project resources and staging-only environment configuration.
- [ ] Keep `UPSTASH_REDIS_ENABLED=false` for this phase. Do not add real Upstash credentials.
- [ ] Store staging secrets in Google Secret Manager; do not place secret values in source, build arguments, logs, or this checklist.
- [ ] Configure a staging MongoDB URI and staging JWT/OTP/payment provider values without changing production secrets.
- [ ] Set staging CORS origins to the approved staging clients only.
- [ ] Configure API and worker settings independently, including `RUN_WORKER_IN_API=false` when running a separate worker.
- [ ] Confirm the API service uses the backend `start` command and the worker uses `worker:start`.

## Pre-deployment checks

- [ ] Run `npm ci`, `npm run typecheck`, `npm run build`, and `npm test` in the staging build environment.
- [ ] Confirm health endpoints report MongoDB/API readiness and Redis as `disabled`.
- [ ] Confirm no live Upstash endpoint or token is configured.
- [ ] Confirm API and worker share the same staging MongoDB and compatible application version.
- [ ] Confirm readiness/liveness probes, request timeouts, memory limits, worker concurrency, and log retention.
- [ ] Review Cloud Build or container configuration to ensure it builds only the backend root and excludes `node_modules`, local `.env` files, and unrelated application repositories.

## Staging smoke checks

- [ ] Verify authentication and OTP paths with staging-only providers or approved test doubles.
- [ ] Verify customer catalogue/menu reads and restaurant/menu write invalidation with Redis disabled.
- [ ] Verify Food Order checkout, payment callbacks, Ride lifecycle, delivery dispatch, GPS evidence, and settlement workflows against staging data only.
- [ ] Verify worker durable-job processing and recovery without duplicating active dispatch attempts.
- [ ] Review logs for secrets, credentials, personal data, or payment data before enabling broader traffic.
- [ ] Record the deployed image digest, source revision, test results, and rollback target.

## Rollback and promotion gate

- [ ] Keep the prior staging revision available for rollback.
- [ ] Roll back the staging API and worker together if their shared contracts or database behavior diverge.
- [ ] Do not promote to production until staging checks pass and production deployment is separately approved.
- [ ] Enabling Redis or connecting real Upstash credentials requires a separate approved phase and staging validation.
