import { randomUUID } from "node:crypto";
import { DurableJob, DeliveryJob, FoodOrder, RideBooking, RideGpsSample, RidePaymentDispute, Captain, CaptainSuspension, CaptainStrikePolicy, CouponReservation, DurableWorkerHeartbeat } from "../models/index.js";
import { buildDurableWorkerIdentity } from "../services/durable-worker-identity-policy.js";
import { env } from "../config/env.js";
import { createDeliveryJobForReadyOrder } from "../services/delivery.service.js";
import { dispatchOrderAlert } from "../services/alert-dispatcher.service.js";
import { dispatchCaptainSearch, queueCaptainDispatch } from "../services/dispatch.service.js";
import { reconcileCouponReservation } from "../services/foodOrder.service.js";
import { expireSearchingRide, rideSearchExpiryAt } from "../services/ride.service.js";
import { processCoalescedRestaurantRankingRefresh, queueRestaurantRankingRefresh, recoverRestaurantRankingRefreshJob } from "../services/restaurantRanking.service.js";
import { dispatchCaptainOfferNotification, dispatchCaptainSearchBatch, expireCaptainDispatchOffersBatch } from "../services/captain-dispatch-v2.service.js";
import { pruneCaptainGeoMembershipBatch, reconcileCaptainGeoMembershipBatch, syncCaptainGeoMembership } from "../services/captain-geo-membership.service.js";

let stopped = false;
let running = false;
let lastRecoveryAt = 0;
let lastRideGpsCleanupAt = 0;
let lastRankingRefreshQueuedAt = 0;
let lastCaptainGeoReconcileAt = 0;
let lastCaptainOfferExpiryAt = 0;
let lastSuccessfulWorkerCycleAt: Date | null = null;
let activeWorkerOperationStartedAt: Date | null = null;
let lastWorkerErrorAt: Date | null = null;
let failedWorkerJobs = 0;
let heartbeatWriteChain: Promise<unknown> = Promise.resolve();
const WORKER_HEARTBEAT_ID = buildDurableWorkerIdentity({
  service: process.env.K_SERVICE ?? "byloop-worker",
  revision: process.env.K_REVISION ?? "local",
  processId: process.pid,
  instanceNonce: randomUUID(),
});
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function persistWorkerHeartbeat(status: "RUNNING" | "STOPPING" | "STOPPED") {
  const now = new Date();
  const payload = {
    workerId: WORKER_HEARTBEAT_ID, status, heartbeatAt: now, expiresAt: new Date(now.getTime() + 60 * 60_000),
    lastSuccessfulCycleAt: lastSuccessfulWorkerCycleAt,
    activeOperationStartedAt: activeWorkerOperationStartedAt,
    ...(lastWorkerErrorAt ? { lastErrorAt: lastWorkerErrorAt } : {}),
    failedJobCount: failedWorkerJobs,
  };
  heartbeatWriteChain = heartbeatWriteChain.then(() => DurableWorkerHeartbeat.updateOne(
    { workerId: WORKER_HEARTBEAT_ID }, { $set: payload, ...(status === "RUNNING" ? { $setOnInsert: { startedAt: now } } : {}) }, { upsert: true },
  )).catch((error) => {
    // Health remains stale when persistence fails; business work continues.
    console.warn("[DURABLE WORKER] heartbeat persistence unavailable", error instanceof Error ? error.name : "UNKNOWN_ERROR");
  });
  return heartbeatWriteChain;
}

async function processJob(job: any) {
  if (job.type === "CREATE_FOOD_DELIVERY") {
    const order = await FoodOrder.findById(job.payload.orderId).select("orderStatus paymentStatus");
    if (!order || order.orderStatus === "CANCELLED") return;
    if (order.orderStatus !== "READY" || order.paymentStatus !== "PAID") throw new Error("Food order is not ready for delivery dispatch");
    await createDeliveryJobForReadyOrder(String(job.payload.orderId));
    return;
  }
  if (job.type === "DISPATCH_ORDER_ALERT") {
    await dispatchOrderAlert(String(job.payload.eventId));
    return;
  }
  if (job.type === "DISPATCH_CAPTAIN_SEARCH") {
    await dispatchCaptainSearch(String(job.payload.jobId), String(job.payload.jobType), Number(job.payload.dispatchGeneration ?? 1));
    return;
  }
  if (job.type === "DISPATCH_CAPTAIN_OFFER_NOTIFICATION") {
    await dispatchCaptainOfferNotification(String(job.payload.offerId));
    return;
  }
  if (job.type === "RELEASE_COUPON_RESERVATION") {
    return await reconcileCouponReservation(String(job.payload.orderId)) === "DEFER" ? "DEFER" : undefined;
  }
  if (job.type === "EXPIRE_RIDE_SEARCH") {
    const result = await expireSearchingRide(String(job.payload.rideId));
    return result.deferUntil ? { deferUntil: result.deferUntil } : undefined;
  }
  if (job.type === "REBUILD_RESTAURANT_RANKINGS") {
    return await processCoalescedRestaurantRankingRefresh(String(job._id));
  }
  throw new Error(`Unsupported durable job type: ${job.type}`);
}


/** Rebuild missing durable tasks from MongoDB business state after deployments/restarts. */
async function recoverMissingDurableTasks() {
  const now = new Date();
  // Cursor through every active READY order and SEARCHING job; fixed limits can starve older records.
  for await (const order of FoodOrder.find({ orderStatus: "READY", paymentStatus: "PAID", readyAt: { $ne: null } }).select("_id readyAt").lean().cursor({ batchSize: 200 })) {
    const key = `food-delivery:${String(order._id)}`;
    const dueAt = new Date(new Date(order.readyAt as any).getTime() + 30_000);
    const existing = await DurableJob.findOne({ key }).select("status").lean();
    if (!existing) {
      await DurableJob.create({ type: "CREATE_FOOD_DELIVERY", key, payload: { orderId: String(order._id) }, dueAt: dueAt > now ? dueAt : now, status: "PENDING" }).catch((error: any) => { if (error?.code !== 11000) throw error; });
    }
  }

  for await (const reservation of CouponReservation.find({ status: "RESERVED", expiresAt: { $lte: now } }).select("orderId").lean().cursor({ batchSize: 200 })) {
    const key = `coupon-reservation-recovery:${String(reservation.orderId)}`;
    await DurableJob.updateOne({ key, status: { $in: ["FAILED"] } }, { $set: { status: "PENDING", dueAt: now, attempts: 0, nextAttemptAt: null, lastError: null, leaseUntil: null } });
    await DurableJob.updateOne({ key }, { $setOnInsert: { type: "RELEASE_COUPON_RESERVATION", key, payload: { orderId: String(reservation.orderId) }, dueAt: now, status: "PENDING" } }, { upsert: true });
  }

  for await (const job of DeliveryJob.find({ status: "SEARCHING_CAPTAIN", captainId: null }).select("_id").lean().cursor({ batchSize: 200 })) {
    await queueCaptainDispatch(String(job._id), "FOOD_DELIVERY");
  }
  for await (const ride of RideBooking.find({ status: "SEARCHING_CAPTAIN", captainId: null }).select("_id createdAt").lean().cursor({ batchSize: 200 })) {
    await queueCaptainDispatch(String(ride._id), "BIKE_RIDE");
    const key = `ride-expiry:${String(ride._id)}`;
    const expiryAt = rideSearchExpiryAt(new Date(ride.createdAt ?? now));
    const existing = await DurableJob.findOne({ key }).select("status").lean();
    if (!existing || ["FAILED", "COMPLETED"].includes(existing.status)) {
      await DurableJob.updateOne({ key }, { $set: {
        type: "EXPIRE_RIDE_SEARCH", key, payload: { rideId: String(ride._id) },
        dueAt: expiryAt > now ? expiryAt : now, status: "PENDING", attempts: 0,
        nextAttemptAt: null, leaseUntil: null, lastError: null,
      } }, { upsert: true });
    }
  }
  await recoverRestaurantRankingRefreshJob();
}


/** Retain operational GPS evidence for the configured period after completion.
 * Unresolved payment disputes extend retention until an Admin resolves them.
 */
async function cleanupExpiredRideGpsSamples() {
  const now = new Date();
  const cutoff = new Date(now.getTime() - env.rideGpsRetentionDays * 24 * 60 * 60_000);
  for await (const ride of RideBooking.find({ status: "RIDE_COMPLETED", completedAt: { $lte: cutoff } }).select("_id completedAt").lean().cursor({ batchSize: 200 })) {
    const unresolved = await RidePaymentDispute.exists({ rideId: ride._id, status: { $in: ["OPEN", "UNDER_REVIEW"] } });
    if (!unresolved) await RideGpsSample.deleteMany({ rideId: ride._id, serverReceivedAt: { $lte: cutoff } });
  }
}

async function reactivateExpiredCaptains() {
  const policy = await CaptainStrikePolicy.findOne({ key: "ACTIVE", active: true }).select("reactivationPolicy").lean();
  if (policy?.reactivationPolicy !== "AUTO_AFTER_DURATION") return;
  const expired = await CaptainSuspension.find({ source: { $in: ["AUTOMATIC", "MANUAL"] }, active: true, endsAt: { $ne: null, $lte: new Date() } }).limit(100);
  for (const suspension of expired) {
    suspension.active = false; suspension.reactivatedAt = new Date();
    await suspension.save();
    const stillSuspended = await CaptainSuspension.exists({ captainId: suspension.captainId, active: true });
    if (!stillSuspended) {
      await Captain.updateOne({ _id: suspension.captainId, status: "SUSPENDED" }, { $set: { status: "ACTIVE", isAvailable: false, lastIdleStartedAt: null } });
      await syncCaptainGeoMembership(String(suspension.captainId)).catch(() => undefined);
    }
  }
}

async function claimOne() {
  const now = new Date();
  return DurableJob.findOneAndUpdate({
    $or: [
      { status: "PENDING", dueAt: { $lte: now }, $or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: now } }] },
      { status: "PROCESSING", leaseUntil: { $lte: now } },
    ],
  }, { $set: { status: "PROCESSING", leaseUntil: new Date(now.getTime() + 60_000) }, $inc: { attempts: 1 } }, { new: true, sort: { dueAt: 1 } });
}

async function claimAdditionalDispatchSearchJob() {
  const now = new Date();
  return DurableJob.findOneAndUpdate({
    type: "DISPATCH_CAPTAIN_SEARCH", status: "PENDING", dueAt: { $lte: now },
    $or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: now } }],
  }, { $set: { status: "PROCESSING", leaseUntil: new Date(now.getTime() + 60_000) }, $inc: { attempts: 1 } }, { new: true, sort: { dueAt: 1 } });
}

async function finalizeDurableJobs(jobs: any[]) {
  await DurableJob.updateMany({ _id: { $in: jobs.map((job) => job._id) }, status: "PROCESSING" }, { $set: { status: "COMPLETED", leaseUntil: null, lastError: null } });
}

async function retryDurableJobs(jobs: any[], error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  await Promise.all(jobs.map(async (job) => {
    const final = job.attempts >= job.maxAttempts;
    const delay = Math.min(15 * 60_000, 1_000 * 2 ** Math.min(job.attempts, 10));
    await DurableJob.updateOne({ _id: job._id, status: "PROCESSING" }, { $set: {
      status: final ? "FAILED" : "PENDING", leaseUntil: null,
      nextAttemptAt: final ? null : new Date(Date.now() + delay), lastError: message.slice(0, 1000),
    } });
  }));
}

export async function runDurableWorker() {
  if (running) return;
  running = true;
  stopped = false;
  (globalThis as any).__byloopDurableWorkerStartedAt = Date.now();
  await persistWorkerHeartbeat("RUNNING");
  const heartbeatTimer = setInterval(() => { void persistWorkerHeartbeat("RUNNING"); }, 10_000);
  heartbeatTimer.unref?.();
  try {
    while (!stopped) {
      let claimed = false;
      let cycleFailed = false;
      activeWorkerOperationStartedAt = new Date();
      await persistWorkerHeartbeat("RUNNING");
      try {
        await reactivateExpiredCaptains();
        if (Date.now() - lastRecoveryAt >= 15_000) {
          await recoverMissingDurableTasks();
          lastRecoveryAt = Date.now();
        }
        if (Date.now() - lastRideGpsCleanupAt >= 24 * 60 * 60_000) {
          await cleanupExpiredRideGpsSamples();
          lastRideGpsCleanupAt = Date.now();
        }
        if (Date.now() - lastRankingRefreshQueuedAt >= 5 * 60_000) {
          await queueRestaurantRankingRefresh("PERIODIC_RECONCILIATION", undefined, String(Math.floor(Date.now() / (5 * 60_000))));
          lastRankingRefreshQueuedAt = Date.now();
        }
        if (env.captainDispatchV2Mode !== "off" && Date.now() - lastCaptainGeoReconcileAt >= 30_000) {
          await reconcileCaptainGeoMembershipBatch(200);
          await pruneCaptainGeoMembershipBatch(200);
          lastCaptainGeoReconcileAt = Date.now();
        }
        if (env.captainDispatchV2Mode === "active" && Date.now() - lastCaptainOfferExpiryAt >= 15_000) {
          await expireCaptainDispatchOffersBatch(200);
          lastCaptainOfferExpiryAt = Date.now();
        }
        for (let i = 0; i < env.workerBatchSize && !stopped; i += 1) {
          const job = await claimOne();
          if (!job) break;
          claimed = true;
          if (job.type === "DISPATCH_CAPTAIN_SEARCH" && env.captainDispatchV2Mode === "active") {
            const batch = [job];
            try {
              if (env.captainDispatchBatchWindowMs > 0) await sleep(env.captainDispatchBatchWindowMs);
              for (let j = 1; j < env.captainDispatchMaxBatchJobs; j += 1) {
                const additional = await claimAdditionalDispatchSearchJob();
                if (!additional) break;
                batch.push(additional);
              }
              await dispatchCaptainSearchBatch(batch.map((item) => ({ jobId: String(item.payload.jobId), jobType: String(item.payload.jobType) as "FOOD_DELIVERY" | "BIKE_RIDE" })));
              await finalizeDurableJobs(batch);
            } catch (error) {
              failedWorkerJobs += batch.length;
              lastWorkerErrorAt = new Date();
              await retryDurableJobs(batch, error);
              const message = error instanceof Error ? error.message : String(error);
              console.error(`[DURABLE JOB] captain dispatch batch (${batch.length}): ${message}`);
            }
            continue;
          }
          try {
            const outcome = await processJob(job);
            if (outcome && typeof outcome === "object" && outcome.deferUntil instanceof Date) {
              await DurableJob.updateOne({ _id: job._id, status: "PROCESSING" }, { $set: {
                status: "PENDING", dueAt: outcome.deferUntil, nextAttemptAt: null, attempts: 0,
                leaseUntil: null, lastError: `Deferred until the active ${String(job.type)} operation can be retried.`,
              } });
            } else if (outcome === "DEFER") {
              await DurableJob.updateOne({ _id: job._id, status: "PROCESSING" }, { $set: { status: "PENDING", dueAt: new Date(Date.now() + 15 * 60_000), nextAttemptAt: null, attempts: 0, leaseUntil: null, lastError: "Provider has not confirmed a terminal payment state; coupon reservation remains active." } });
            } else {
              await DurableJob.updateOne({ _id: job._id, status: "PROCESSING" }, { $set: { status: "COMPLETED", leaseUntil: null, lastError: null } });
            }
          } catch (error) {
            failedWorkerJobs += 1;
            lastWorkerErrorAt = new Date();
            const message = error instanceof Error ? error.message : String(error);
            const final = job.attempts >= job.maxAttempts;
            const delay = Math.min(15 * 60_000, 1_000 * 2 ** Math.min(job.attempts, 10));
            await DurableJob.updateOne({ _id: job._id, status: "PROCESSING" }, { $set: {
              status: final ? "FAILED" : "PENDING", leaseUntil: null,
              nextAttemptAt: final ? null : new Date(Date.now() + delay), lastError: message.slice(0, 1000),
            } });
            console.error(`[DURABLE JOB] ${job.type} ${job.key}: ${message}`);
          }
        }
      } catch (error) {
        cycleFailed = true;
        lastWorkerErrorAt = new Date();
        console.error("[DURABLE WORKER] polling error", error);
      }
      activeWorkerOperationStartedAt = null;
      if (!cycleFailed) lastSuccessfulWorkerCycleAt = new Date();
      await persistWorkerHeartbeat("RUNNING");
      if (!claimed) await sleep(env.workerPollMs);
    }
  } finally {
    clearInterval(heartbeatTimer);
    activeWorkerOperationStartedAt = null;
    await persistWorkerHeartbeat("STOPPED");
    running = false;
  }
}

export function stopDurableWorker() { stopped = true; }
