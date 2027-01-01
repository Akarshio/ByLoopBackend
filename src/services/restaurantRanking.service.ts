import { randomUUID } from "node:crypto";
import { Restaurant, RestaurantOutlet, MenuItem, FoodOrder, RestaurantReview, RestaurantRankingConfig, RestaurantRankingSnapshot, RestaurantRankingRefreshState, RestaurantRankingOverride, RestaurantRankingAudit, DurableJob } from "../models/index.js";
import { env } from "../config/env.js";
import { mapOutletRangeForListing } from "./foodDeliveryRange.service.js";
import { groupOutletsByRestaurant, paginateRankedRestaurants } from "../lib/restaurantOutletCartPolicy.js";
import { buildOrganicScores, compareRestaurantRankings, DEFAULT_RANKING_CONFIG, isOverrideEffective, platformRatingPrior, validateRankingConfiguration, getRankingDayWindow, resolvePrecomputedRestaurantRanking, type RankingConfig } from "../lib/restaurantRankingPolicy.js";
import { inTransaction } from "../lib/transaction.js";
import { mapWithConcurrency } from "../lib/bounded.js";

const DEFAULTS = { ...DEFAULT_RANKING_CONFIG, businessTimeZone: "Asia/Kolkata" };
const normalizeText = (value: unknown) => String(value ?? "").normalize("NFKC").trim().toLocaleLowerCase();
const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const RESTAURANT_DISCOVERY_GROUP_CONCURRENCY = 4;
export const RESTAURANT_DISCOVERY_OUTLET_CONCURRENCY = 4;


export async function getActiveRestaurantRankingConfig() {
  const active: any = await RestaurantRankingConfig.findOne({ key: "ACTIVE", active: true }).sort({ version: -1 }).lean();
  return active ?? { ...DEFAULTS, key: "ACTIVE", version: 0 };
}


type RankingAuditIdentity = { idempotencyKey?: string; requestHash?: string };

async function findIdempotentRankingAudit(session: import("mongoose").ClientSession, identity: RankingAuditIdentity | undefined, action: string | string[]) {
  if (!identity?.idempotencyKey) return null;
  const prior: any = await RestaurantRankingAudit.findOne({ idempotencyKey: identity.idempotencyKey }).session(session).lean();
  if (!prior) return null;
  const allowedActions = Array.isArray(action) ? action : [action];
  if (!allowedActions.includes(prior.action) || (identity.requestHash && prior.requestHash !== identity.requestHash)) {
    throw new Error("Idempotency-Key was already used for a different ranking request");
  }
  return prior;
}

function rankingAuditIdentityFields(identity?: RankingAuditIdentity) {
  if (!identity?.idempotencyKey) return {};
  if (identity.idempotencyKey.length < 8 || identity.idempotencyKey.length > 120) throw new Error("Ranking idempotency key must contain 8 to 120 characters");
  return { idempotencyKey: identity.idempotencyKey, requestHash: identity.requestHash ?? "" };
}

async function currentRankingConfigurationVersion(session: import("mongoose").ClientSession) {
  const current: any = await RestaurantRankingConfig.findOne({ key: "ACTIVE", active: true })
    .sort({ version: -1 }).select("version").session(session).lean();
  return Number(current?.version ?? 0);
}

export async function updateRestaurantRankingConfig(input: RankingConfig & { businessTimeZone: string; reason: string }, adminId: string, identity?: RankingAuditIdentity) {
  const reason = String(input.reason ?? "").trim();
  if (reason.length < 3 || reason.length > 1000) throw new Error("A mandatory configuration-change reason is required");
  const { reason: _reason, businessTimeZone, ...rankingConfig } = input;
  const configuration = { ...rankingConfig, businessTimeZone };
  const errors = validateRankingConfiguration(rankingConfig);
  if (errors.length) throw new Error(errors.join("; "));
  try { new Intl.DateTimeFormat("en", { timeZone: businessTimeZone }); } catch { throw new Error("businessTimeZone must be a valid IANA timezone"); }
  const identityFields = rankingAuditIdentityFields(identity);
  return inRankingTransaction(async (session) => {
    const duplicate: any = await findIdempotentRankingAudit(session, identity, "CONFIGURATION_UPDATED");
    if (duplicate) {
      const priorConfig = await RestaurantRankingConfig.findById(duplicate.newState?._id).session(session);
      if (!priorConfig) throw new Error("Idempotent ranking configuration result is no longer available");
      return priorConfig.toObject();
    }
    const latest: any = await RestaurantRankingConfig.findOne({ key: "ACTIVE" }).sort({ version: -1 }).session(session).lean();
    const version = Number(latest?.version ?? 0) + 1;
    const [created] = await RestaurantRankingConfig.create([{
      ...configuration, key: "ACTIVE", version, active: true, effectiveFrom: new Date(), createdBy: adminId,
    }], { session });
    if (!created) throw new Error("Restaurant ranking configuration could not be created");
    await RestaurantRankingAudit.create([{
      restaurantId: null, scopeKey: "GLOBAL", action: "CONFIGURATION_UPDATED", adminId,
      reason,
      previousState: latest ? { version: latest.version, ...DEFAULTS, ...latest } : null,
      newState: { _id: created._id, version, ...configuration }, configurationVersion: version,
      ...identityFields,
    }], { session });
    return created.toObject();
  });
}

const GLOBAL_RANKING_REFRESH_KEY = "restaurant-ranking-refresh:global";
const RANKING_REFRESH_LEASE_MS = 5 * 60_000;
const STALE_LISTING_REFRESH_THROTTLE_MS = 30_000;

async function inRankingTransaction<T>(work: (session: import("mongoose").ClientSession) => Promise<T>): Promise<T> {
  // withTransaction already retries transient transaction errors. A duplicate
  // key can also be a concurrent version/idempotency race, so retry that
  // transaction once it is known to have rolled back.
  for (let attempt = 0; ; attempt += 1) {
    try { return await inTransaction(work); }
    catch (error: any) {
      if (Number(error?.code) !== 11000 || attempt >= 2) throw error;
    }
  }
}

function globalRankingRefreshJob(now = new Date()) {
  return {
    type: "REBUILD_RESTAURANT_RANKINGS", key: GLOBAL_RANKING_REFRESH_KEY,
    payload: { restaurantId: null, reason: "COALESCED_RESTAURANT_RANKING_REFRESH" },
    dueAt: now, status: "PENDING", attempts: 0, maxAttempts: 10,
    nextAttemptAt: null, leaseUntil: null, lastError: null,
  };
}

/**
 * Persist a dirty generation and one global durable job in the same MongoDB
 * transaction. Order/review events are represented by the monotonically
 * increasing generation; the rebuild reads the authoritative business rows,
 * so duplicate queue deliveries cannot inflate order or rating counts.
 */
export async function queueRestaurantRankingRefresh(reason: string, restaurantId?: string, referenceId?: string) {
  const now = new Date();
  // Bootstrap the singleton separately; the event generation and durable job
  // are still committed atomically below. Keeping $inc off an upsert avoids
  // conflicting $setOnInsert/$inc paths on first use.
  await ensureRankingRefreshState();
  await inRankingTransaction(async (session) => {
    const generationUpdate = await RestaurantRankingRefreshState.updateOne({ _id: "GLOBAL" }, {
      $inc: { requestedGeneration: 1 },
      $set: { lastRequestedAt: now, lastReason: reason, lastRestaurantId: restaurantId ?? null, lastReferenceId: referenceId ?? null },
    }, { session });
    if (generationUpdate.matchedCount !== 1) throw new Error("Global restaurant ranking refresh state is unavailable");
    const job = globalRankingRefreshJob(now);
    const requeued = await DurableJob.updateOne({ key: GLOBAL_RANKING_REFRESH_KEY, status: { $in: ["COMPLETED", "FAILED"] } }, { $set: job }, { session });
    if (!requeued.matchedCount) {
      await DurableJob.updateOne({ key: GLOBAL_RANKING_REFRESH_KEY }, { $setOnInsert: job }, { upsert: true, session });
    }
  });
}

/** Requeue only when the generation counter proves work remains unprocessed. */
export async function recoverRestaurantRankingRefreshJob() {
  const state: any = await RestaurantRankingRefreshState.findById("GLOBAL").select("requestedGeneration completedGeneration").lean();
  if (!state || Number(state.requestedGeneration ?? 0) <= Number(state.completedGeneration ?? 0)) return false;
  const now = new Date();
  const job = globalRankingRefreshJob(now);
  const requeued = await DurableJob.updateOne({ key: GLOBAL_RANKING_REFRESH_KEY, status: { $in: ["COMPLETED", "FAILED"] } }, { $set: job });
  if (!requeued.matchedCount) {
    await DurableJob.updateOne({ key: GLOBAL_RANKING_REFRESH_KEY }, { $setOnInsert: job }, { upsert: true });
  }
  return true;
}

async function scheduleStaleRestaurantRankingRefresh() {
  const now = new Date();
  const cutoff = new Date(now.getTime() - STALE_LISTING_REFRESH_THROTTLE_MS);
  await RestaurantRankingRefreshState.updateOne({ _id: "GLOBAL" }, {
    $setOnInsert: { requestedGeneration: 0, completedGeneration: 0 },
  }, { upsert: true });
  const claimed = await RestaurantRankingRefreshState.findOneAndUpdate({
    _id: "GLOBAL",
    $or: [{ lastFallbackRefreshQueuedAt: null }, { lastFallbackRefreshQueuedAt: { $lte: cutoff } }],
  }, { $set: { lastFallbackRefreshQueuedAt: now } }, { new: true }).select("_id").lean();
  if (claimed) await queueRestaurantRankingRefresh("CUSTOMER_LISTING_SNAPSHOT_MISSING_OR_STALE");
}

async function ensureRankingRefreshState() {
  try {
    await RestaurantRankingRefreshState.updateOne({ _id: "GLOBAL" }, {
      $setOnInsert: { requestedGeneration: 0, completedGeneration: 0 },
    }, { upsert: true });
  } catch (error: any) {
    if (Number(error?.code) !== 11000) throw error;
  }
  return RestaurantRankingRefreshState.findById("GLOBAL").select("requestedGeneration completedGeneration").lean();
}

async function markRankingRefreshGenerationCompleted(generation: number, completedAt: Date, configurationVersion: number) {
  await RestaurantRankingRefreshState.updateOne({
    _id: "GLOBAL", requestedGeneration: generation, completedGeneration: { $lte: generation },
  }, { $set: { completedGeneration: generation, completedAt, completedConfigurationVersion: configurationVersion } });
}


/**
 * Worker entry point for the coalesced global job. A renewable MongoDB lease
 * prevents two workers from rebuilding the marketplace concurrently. The
 * generation is checked after every pass, so events arriving during an active
 * rebuild force a subsequent pass instead of being acknowledged accidentally.
 */
export async function processCoalescedRestaurantRankingRefresh(
  jobId: string,
  rebuild: () => Promise<unknown> = () => rebuildRestaurantRankingSnapshots(),
) {
  await ensureRankingRefreshState();
  const now = new Date();
  const leaseToken = `${String(jobId)}:${randomUUID()}`;
  const acquired = await RestaurantRankingRefreshState.findOneAndUpdate({
    _id: "GLOBAL",
    $or: [{ leaseUntil: null }, { leaseUntil: { $exists: false } }, { leaseUntil: { $lte: now } }],
  }, { $set: { leaseToken, leaseUntil: new Date(now.getTime() + RANKING_REFRESH_LEASE_MS) } }, { new: true }).select("leaseUntil").lean();
  if (!acquired) {
    const current: any = await RestaurantRankingRefreshState.findById("GLOBAL").select("leaseUntil").lean();
    return { deferUntil: current?.leaseUntil instanceof Date && current.leaseUntil > now ? current.leaseUntil : new Date(now.getTime() + 5_000) };
  }

  let heartbeatFailure: unknown = null;
  let heartbeatChain = Promise.resolve();
  const heartbeat = setInterval(() => {
    heartbeatChain = heartbeatChain.then(async () => {
      const leaseUntil = new Date(Date.now() + RANKING_REFRESH_LEASE_MS);
      const [stateResult, jobResult] = await Promise.all([
        RestaurantRankingRefreshState.updateOne({ _id: "GLOBAL", leaseToken }, { $set: { leaseUntil } }),
        DurableJob.updateOne({ _id: jobId, status: "PROCESSING" }, { $set: { leaseUntil } }),
      ]);
      if (stateResult.matchedCount !== 1 || jobResult.matchedCount !== 1) {
        heartbeatFailure = new Error("Restaurant ranking refresh lease was lost");
      }
    }).catch((error) => { heartbeatFailure = error; });
  }, 20_000);
  heartbeat.unref?.();

  try {
    for (let pass = 0; pass < 5; pass += 1) {
      if (heartbeatFailure) throw heartbeatFailure;
      const state: any = await RestaurantRankingRefreshState.findById("GLOBAL").select("requestedGeneration completedGeneration").lean();
      const requested = Number(state?.requestedGeneration ?? 0);
      const completed = Number(state?.completedGeneration ?? 0);
      if (requested <= completed) return;
      await rebuild();
      await heartbeatChain;
      if (heartbeatFailure) throw heartbeatFailure;
      const after: any = await RestaurantRankingRefreshState.findById("GLOBAL").select("requestedGeneration completedGeneration").lean();
      if (Number(after?.requestedGeneration ?? 0) <= Number(after?.completedGeneration ?? 0)) return;
    }
    // A sustained stream of events can outlive one bounded batch. The dirty
    // generation remains durable and the worker recovery loop will requeue it.
  } finally {
    clearInterval(heartbeat);
    await heartbeatChain;
    await RestaurantRankingRefreshState.updateOne({ _id: "GLOBAL", leaseToken }, { $set: { leaseToken: null, leaseUntil: null } });
  }
}

/** Rebuilds one restaurant-level snapshot per active restaurant using all its outlets. */
export async function rebuildRestaurantRankingSnapshots(onlyRestaurantId?: string) {
  const config: any = await getActiveRestaurantRankingConfig();
  const timeZone = String(config.businessTimeZone ?? "Asia/Kolkata");
  const now = new Date();
  await ensureRankingRefreshState();
  const refreshStateAtStart: any = await RestaurantRankingRefreshState.findById("GLOBAL").select("requestedGeneration").lean();
  const refreshGenerationAtStart = Number(refreshStateAtStart?.requestedGeneration ?? 0);
  const { previousSevenStart, todayStart, tomorrowStart } = getRankingDayWindow(now, timeZone);
  const eligibleOutletQuery: any = { active: true, deliveryEnabled: true };
  if (onlyRestaurantId) eligibleOutletQuery.restaurantId = onlyRestaurantId;
  const restaurantIds = await RestaurantOutlet.distinct("restaurantId", eligibleOutletQuery);
  const restaurantFilter: any = { active: true, _id: { $in: restaurantIds } };
  if (onlyRestaurantId) restaurantFilter._id = onlyRestaurantId;
  const restaurants = await Restaurant.find(restaurantFilter).select("_id").lean();
  const ids = restaurants.map((item: any) => item._id);
  if (!ids.length) {
    if (onlyRestaurantId) {
      await RestaurantRankingSnapshot.updateOne({ restaurantId: onlyRestaurantId }, { $set: { active: false } });
      // Removing the last active outlet changes the comparison population and
      // platform prior. Rebuild the remaining marketplace rather than leaving
      // their percentiles and Bayesian baselines anchored to the old population.
      return rebuildRestaurantRankingSnapshots();
    }
    await RestaurantRankingSnapshot.updateMany({ active: true }, { $set: { active: false } });
    await markRankingRefreshGenerationCompleted(refreshGenerationAtStart, now, Number(config.version ?? 0));
    return { calculated: 0, updatedSnapshots: 0, calculatedAt: now, configurationVersion: Number(config.version ?? 0) };
  }

  // Targeted refreshes update one restaurant's metrics, but the platform-wide
  // rating prior must always use every currently eligible restaurant.
  const platformRestaurantIds = onlyRestaurantId
    ? await Restaurant.distinct("_id", { active: true, _id: { $in: await RestaurantOutlet.distinct("restaurantId", { active: true, deliveryEnabled: true }) } })
    : ids;

  const [orderRows, reviewRows, platformRows] = await Promise.all([
    FoodOrder.aggregate([
      { $match: { restaurantId: { $in: ids }, orderStatus: { $in: ["DELIVERED", "COMPLETED"] }, paymentStatus: "PAID", completedAt: { $gte: previousSevenStart, $lt: tomorrowStart }, isTestOrder: { $ne: true }, rankingExcludedAt: null } },
      { $group: { _id: "$restaurantId", todayCount: { $sum: { $cond: [{ $gte: ["$completedAt", todayStart] }, 1, 0] } }, previousSevenTotal: { $sum: { $cond: [{ $lt: ["$completedAt", todayStart] }, 1, 0] } } } },
    ]),
    RestaurantReview.aggregate([
      { $match: { restaurantId: { $in: ids }, moderationStatus: "PUBLISHED", rating: { $gte: 1, $lte: 5 } } },
      { $lookup: { from: FoodOrder.collection.name, localField: "foodOrderId", foreignField: "_id", as: "rankingOrder" } },
      { $unwind: "$rankingOrder" },
      { $match: {
        "rankingOrder.orderStatus": { $in: ["DELIVERED", "COMPLETED"] }, "rankingOrder.paymentStatus": "PAID",
        "rankingOrder.isTestOrder": { $ne: true }, "rankingOrder.rankingExcludedAt": null, "rankingOrder.completedAt": { $ne: null },
        $expr: { $and: [ { $eq: ["$rankingOrder.restaurantId", "$restaurantId"] }, { $eq: ["$rankingOrder.outletId", "$outletId"] }, { $eq: ["$rankingOrder.customerId", "$customerId"] } ] },
      } },
      { $group: { _id: "$restaurantId", count: { $sum: 1 }, ratingTotal: { $sum: "$rating" } } },
    ]),
    RestaurantReview.aggregate([
      { $match: { restaurantId: { $in: platformRestaurantIds }, moderationStatus: "PUBLISHED", rating: { $gte: 1, $lte: 5 } } },
      { $lookup: { from: FoodOrder.collection.name, localField: "foodOrderId", foreignField: "_id", as: "rankingOrder" } },
      { $unwind: "$rankingOrder" },
      { $match: {
        "rankingOrder.orderStatus": { $in: ["DELIVERED", "COMPLETED"] }, "rankingOrder.paymentStatus": "PAID",
        "rankingOrder.isTestOrder": { $ne: true }, "rankingOrder.rankingExcludedAt": null, "rankingOrder.completedAt": { $ne: null },
        $expr: { $and: [ { $eq: ["$rankingOrder.restaurantId", "$restaurantId"] }, { $eq: ["$rankingOrder.outletId", "$outletId"] }, { $eq: ["$rankingOrder.customerId", "$customerId"] } ] },
      } },
      { $group: { _id: null, count: { $sum: 1 }, ratingTotal: { $sum: "$rating" } } },
    ]),
  ]);
  const ordersById = new Map(orderRows.map((row: any) => [String(row._id), row]));
  const reviewsById = new Map(reviewRows.map((row: any) => [String(row._id), row]));
  const platformCount = Number(platformRows[0]?.count ?? 0);
  const platformAverage = platformRatingPrior({ count: platformCount, total: Number(platformRows[0]?.ratingTotal ?? 0), stabilityCount: Number(config.platformRatingStabilityCount ?? 100), fallbackRating: Number(config.fallbackRating ?? 4.2) });
  const metrics = ids.map((id: any) => {
    const order = ordersById.get(String(id)); const review = reviewsById.get(String(id));
    const count = Number(review?.count ?? 0);
    return { restaurantId: String(id), todayOrders: Number(order?.todayCount ?? 0), previousSevenDayAverage: Number(order?.previousSevenTotal ?? 0) / 7, ratingCount: count, averageRating: count > 0 ? Number(review?.ratingTotal ?? 0) / count : null };
  });
  const calculated = buildOrganicScores(metrics, config, platformAverage);
  const existingMetrics = await RestaurantRankingSnapshot.find({ restaurantId: { $in: ids } })
    .select("restaurantId active todayCompletedOrderCount previousSevenDayAverageDailyOrders validRatingCount platformValidRatingCount platformRatingTotal platformAverageRating combinedAverageRating adjustedRating calculationStartedAt configurationVersion")
    .lean();
  const existingById = new Map(existingMetrics.map((row: any) => [String(row.restaurantId), row]));
  const sameNumber = (left: any, right: number) => left != null && Number(left) === right;
  const sameDate = (left: any, right: Date) => left != null && new Date(left).getTime() === right.getTime();
  const writes = calculated.flatMap((row) => {
    const existing: any = existingById.get(row.restaurantId);
    const values = {
      active: true,
      todayCompletedOrderCount: row.todayOrders,
      previousSevenDayAverageDailyOrders: row.previousSevenDayAverage,
      validRatingCount: row.ratingCount,
      platformValidRatingCount: platformCount,
      platformRatingTotal: Number(platformRows[0]?.ratingTotal ?? 0),
      platformAverageRating: platformAverage,
      combinedAverageRating: row.averageRating,
      adjustedRating: row.adjustedRating,
      calculationStartedAt: previousSevenStart,
      configurationVersion: Number(config.version ?? 0),
    };
    const changed = !existing || existing.active !== true
      || !sameNumber(existing.todayCompletedOrderCount, values.todayCompletedOrderCount)
      || !sameNumber(existing.previousSevenDayAverageDailyOrders, values.previousSevenDayAverageDailyOrders)
      || !sameNumber(existing.validRatingCount, values.validRatingCount)
      || !sameNumber(existing.platformValidRatingCount, values.platformValidRatingCount)
      || !sameNumber(existing.platformRatingTotal, values.platformRatingTotal)
      || !sameNumber(existing.platformAverageRating, values.platformAverageRating)
      || (existing.combinedAverageRating == null ? values.combinedAverageRating != null : !sameNumber(existing.combinedAverageRating, Number(values.combinedAverageRating)))
      || !sameNumber(existing.adjustedRating, values.adjustedRating)
      || !sameDate(existing.calculationStartedAt, values.calculationStartedAt)
      || Number(existing.configurationVersion) !== values.configurationVersion;
    return changed ? [{ updateOne: { filter: { restaurantId: row.restaurantId }, update: { $set: { ...values, calculatedAt: now } }, upsert: true } }] : [];
  });
  if (writes.length) await RestaurantRankingSnapshot.bulkWrite(writes, { ordered: false });
  if (onlyRestaurantId) {
    // A single-restaurant refresh must never deactivate the rest of the marketplace.
    await RestaurantRankingSnapshot.updateOne({ restaurantId: onlyRestaurantId }, { $set: { active: ids.some((id: any) => String(id) === String(onlyRestaurantId)) } });
  } else {
    await RestaurantRankingSnapshot.updateMany({ restaurantId: { $nin: ids }, active: true }, { $set: { active: false } });
  }

  // Targeted refreshes update one restaurant's metrics, while scores are
  // normalized against every active marketplace snapshot.
  const population = await RestaurantRankingSnapshot.find({ active: true })
    .select("restaurantId todayCompletedOrderCount previousSevenDayAverageDailyOrders validRatingCount combinedAverageRating adjustedRating todayOrderScore previousSevenDayAverageScore orderScore ratingScore organicScore platformValidRatingCount platformRatingTotal platformAverageRating configurationVersion")
    .lean();
  const populationMetrics = population.map((row: any) => ({
    restaurantId: String(row.restaurantId), todayOrders: Number(row.todayCompletedOrderCount ?? 0),
    previousSevenDayAverage: Number(row.previousSevenDayAverageDailyOrders ?? 0),
    ratingCount: Number(row.validRatingCount ?? 0), averageRating: row.combinedAverageRating == null ? null : Number(row.combinedAverageRating),
  }));
  const populationScores = buildOrganicScores(populationMetrics, config, platformAverage);
  const scoreById = new Map(population.map((row: any) => [String(row.restaurantId), row]));
  const scoreWrites = populationScores.flatMap((row) => {
    const existing: any = scoreById.get(row.restaurantId);
    const values = {
      platformValidRatingCount: platformCount,
      platformRatingTotal: Number(platformRows[0]?.ratingTotal ?? 0),
      platformAverageRating: platformAverage,
      adjustedRating: row.adjustedRating,
      todayOrderScore: row.todayOrderScore,
      previousSevenDayAverageScore: row.previousSevenDayAverageScore,
      orderScore: row.orderScore,
      ratingScore: row.ratingScore,
      organicScore: row.organicScore,
      configurationVersion: Number(config.version ?? 0),
    };
    const changed = !existing
      || !sameNumber(existing.platformValidRatingCount, values.platformValidRatingCount)
      || !sameNumber(existing.platformRatingTotal, values.platformRatingTotal)
      || !sameNumber(existing.platformAverageRating, values.platformAverageRating)
      || !sameNumber(existing.adjustedRating, values.adjustedRating)
      || !sameNumber(existing.todayOrderScore, values.todayOrderScore)
      || !sameNumber(existing.previousSevenDayAverageScore, values.previousSevenDayAverageScore)
      || !sameNumber(existing.orderScore, values.orderScore)
      || !sameNumber(existing.ratingScore, values.ratingScore)
      || !sameNumber(existing.organicScore, values.organicScore)
      || Number(existing.configurationVersion) !== values.configurationVersion;
    return changed ? [{ updateOne: { filter: { restaurantId: row.restaurantId }, update: { $set: { ...values, calculatedAt: now } } } }] : [];
  });
  if (scoreWrites.length) await RestaurantRankingSnapshot.bulkWrite(scoreWrites, { ordered: false });
  if (onlyRestaurantId) {
    // A targeted Admin refresh cannot acknowledge a marketplace-wide dirty
    // generation: other restaurants may have changed while this one rebuilt.
    // Queue one global pass so the entire percentile population is reconciled.
    await queueRestaurantRankingRefresh("TARGETED_RESTAURANT_REFRESH_REQUIRES_GLOBAL_RECONCILIATION", onlyRestaurantId);
  } else {
    await markRankingRefreshGenerationCompleted(refreshGenerationAtStart, now, Number(config.version ?? 0));
  }

  return { calculated: calculated.length, updatedSnapshots: writes.length + scoreWrites.length, populationCount: populationScores.length, calculatedAt: now, configurationVersion: Number(config.version ?? 0), previousSevenStart, todayStart, tomorrowStart, platformAverageRating: platformAverage, platformValidRatingCount: platformCount };
}

async function chooseOutlet(input: { outlets: any[]; destination: { latitude: number; longitude: number } | null; pricing: any; serviceability: any; unlockConfig: any; menuAvailableOutletIds?: Set<string>; signal?: AbortSignal }) {
  const rows = await mapWithConcurrency(input.outlets, RESTAURANT_DISCOVERY_OUTLET_CONCURRENCY, async (outlet, _index, signal) => {
    const range = await mapOutletRangeForListing({ outlet, destination: input.destination, pricing: input.pricing, serviceabilityMaxRadiusKm: input.serviceability?.maxDeliveryRadiusKm ?? null, unlockConfig: input.unlockConfig, signal });
    const accepting = Boolean(outlet.active && outlet.deliveryEnabled && outlet.acceptingOrders);
    const menuAvailable = input.menuAvailableOutletIds ? input.menuAvailableOutletIds.has(String(outlet._id)) : true;
    const rangePriority = range.status === "SERVICEABLE" ? 0 : range.status === "UNLOCK_REQUIRED" && range.eligibleForUnlock ? 1 : range.status === "CHECK_REQUIRED" ? 2 : 3;
    return { outlet, range, accepting, menuAvailable, rangePriority };
  }, input.signal);
  rows.sort((a, b) => Number(b.accepting && b.menuAvailable) - Number(a.accepting && a.menuAvailable)
    || Number(b.accepting) - Number(a.accepting) || Number(b.menuAvailable) - Number(a.menuAvailable)
    || a.rangePriority - b.rangePriority
    || (a.range.distanceKm ?? Number.MAX_SAFE_INTEGER) - (b.range.distanceKm ?? Number.MAX_SAFE_INTEGER)
    || String(a.outlet._id).localeCompare(String(b.outlet._id)));
  return rows[0] ?? null;
}

export async function buildRestaurantRankedListing(input: {
  outlets: any[]; restaurants: any[]; categories: any[]; destination: { latitude: number; longitude: number } | null;
  pricing: any; serviceability: any; rangeConfig: any; query?: string; category?: string; vegOnly?: boolean; serviceableOnly?: boolean; page?: number; limit?: number; signal?: AbortSignal;
}) {
  const restaurantById = new Map(input.restaurants.map((r: any) => [String(r._id), r]));
  const allOutletGroups = groupOutletsByRestaurant(input.outlets);
  const outletGroups = new Map([...allOutletGroups.entries()].filter(([restaurantId]) => restaurantById.has(restaurantId)));
  const categoryMap = new Map<string, string[]>();
  for (const row of input.categories) {
    const key = String(row.outletId); const list = categoryMap.get(key) ?? []; list.push(String(row.name)); categoryMap.set(key, list);
  }
  const restaurantIds = [...outletGroups.keys()];
  const outletIds = [...outletGroups.values()].flat().map((outlet: any) => outlet._id);
  let snapshotReadFailed = false;
  let refreshStateReadFailed = false;
  let configReadFailed = false;
  const [snapshots, refreshState, overrides, menuAvailableOutletRows, dishMatchOutletRows, config] = await Promise.all([
    RestaurantRankingSnapshot.find({ restaurantId: { $in: restaurantIds }, active: true }).lean().catch((error: unknown) => {
      snapshotReadFailed = true;
      console.error("[RESTAURANT RANKING] Snapshot read failed; serving neutral ranking fallback", error);
      return [] as any[];
    }),
    RestaurantRankingRefreshState.findById("GLOBAL").lean().catch((error: unknown) => {
      refreshStateReadFailed = true;
      console.error("[RESTAURANT RANKING] Refresh-state read failed; serving neutral ranking fallback", error);
      return null;
    }),
    RestaurantRankingOverride.find({ restaurantId: { $in: restaurantIds }, scopeKey: "GLOBAL" }).lean(),
    MenuItem.distinct("outletId", { outletId: { $in: outletIds }, available: true }),
    normalizeText(input.query) ? MenuItem.find({ outletId: { $in: outletIds }, available: true, name: { $regex: escapeRegex(normalizeText(input.query)), $options: "i" } }).select("outletId").lean() : Promise.resolve([]),
    getActiveRestaurantRankingConfig().catch((error: unknown) => {
      configReadFailed = true;
      console.error("[RESTAURANT RANKING] Config read failed; serving neutral ranking fallback", error);
      return { ...DEFAULTS, key: "ACTIVE", version: 0 };
    }),
  ]);
  const menuAvailableOutletIds = new Set(menuAvailableOutletRows.map((id: any) => String(id)));
  const dishMatchOutletIds = new Set(dishMatchOutletRows.map((row: any) => String(row.outletId)));
  const snapshotById = new Map(snapshots.map((row: any) => [String(row.restaurantId), row]));
  const overrideById = new Map(overrides.map((row: any) => [String(row.restaurantId), row]));
  const unlockConfig = { enabled: Boolean(input.rangeConfig.enabled), feePaise: Number(input.rangeConfig.feePaise ?? 1000), extendedMaxRadiusKm: input.rangeConfig.extendedMaxRadiusKm == null ? null : Number(input.rangeConfig.extendedMaxRadiusKm) };
  const q = normalizeText(input.query); const category = normalizeText(input.category);
  let staleSnapshotDetected = snapshotReadFailed || refreshStateReadFailed || configReadFailed;
  const rows: any[] = [];
  // Group workers and nested outlet workers bound application-level route-task
  // creation before the process-wide provider semaphore. Both mappers preserve
  // input ordering; ranking and pagination still run over the complete candidate set.
  const rankedRows = await mapWithConcurrency([...outletGroups.entries()], RESTAURANT_DISCOVERY_GROUP_CONCURRENCY, async ([restaurantId, allOutlets], _groupIndex, signal) => {
    const restaurant: any = restaurantById.get(restaurantId);
    const allowedOutlets = allOutlets.filter((outlet) => !input.vegOnly || Boolean(outlet.isPureVeg));
    if (!allowedOutlets.length) return null;
    const allCategories = [...new Set(allowedOutlets.flatMap((outlet) => categoryMap.get(String(outlet._id)) ?? []))].sort((a, b) => a.localeCompare(b));
    const categoryMatchedOutlets = category
      ? allowedOutlets.filter((outlet) => (categoryMap.get(String(outlet._id)) ?? []).some((name) => normalizeText(name) === category))
      : allowedOutlets;
    if (category && !categoryMatchedOutlets.length) return null;
    const restaurantName = normalizeText(restaurant.name);
    const outletText = normalizeText(allowedOutlets.map((outlet) => `${outlet.name} ${outlet.address}`).join(" "));
    const cuisineText = normalizeText(restaurant.cuisine ?? "");
    const directNameMatch = Boolean(q && restaurantName.includes(q));
    const directOutletMatch = Boolean(q && outletText.includes(q));
    const cuisineMatch = Boolean(q && cuisineText.includes(q));
    const dishMatchedOutlets = categoryMatchedOutlets.filter((outlet) => dishMatchOutletIds.has(String(outlet._id)));
    if (q && !directNameMatch && !directOutletMatch && !cuisineMatch && !dishMatchedOutlets.length) return null;
    // A category/dish result must select an outlet that actually carries the
    // requested category or dish. Direct restaurant/outlet/cuisine searches
    // can choose the best fulfilment outlet across the restaurant.
    const outletCandidates = q && !directNameMatch && !directOutletMatch && !cuisineMatch
      ? dishMatchedOutlets
      : categoryMatchedOutlets;
    const selected = await chooseOutlet({ outlets: outletCandidates, destination: input.destination, pricing: input.pricing, serviceability: input.serviceability, unlockConfig, menuAvailableOutletIds, signal });
    if (!selected) return null;
    const orderable = selected.accepting && selected.menuAvailable && (selected.range.status === "SERVICEABLE" || (selected.range.status === "UNLOCK_REQUIRED" && selected.range.eligibleForUnlock));
    const searchRelevance = !q ? 0 : restaurantName === q ? 500 : restaurantName.startsWith(q) ? 400 : restaurantName.includes(q) ? 300 : cuisineMatch ? 220 : directOutletMatch ? 180 : dishMatchedOutlets.length ? 100 : 0;
    if (input.serviceableOnly && !orderable) return null;
    const snapshot: any = snapshotById.get(restaurantId);
    const override: any = overrideById.get(restaurantId);
    const effective = isOverrideEffective(override);
    const precomputed = resolvePrecomputedRestaurantRanking({
      snapshot,
      refreshState,
      configurationVersion: configReadFailed ? -1 : Number(config.version ?? 0),
      fallbackRating: Number(config.fallbackRating ?? 4.2),
      now: new Date(),
    });
    if (!precomputed.fresh) staleSnapshotDetected = true;
    const metric = { ...precomputed.metric, restaurantId };
    return {
      restaurantId, restaurant, allOutlets, selected, orderable, categories: allCategories, snapshot, override, searchRelevance,
      effectiveMode: effective ? override.mode : "AUTOMATIC", manualPriority: effective ? Number(override.manualPriority ?? 0) : 0,
      metric, score: precomputed.score,
    };
  }, input.signal);
  for (const row of rankedRows) if (row) rows.push(row);
  // The listing never recalculates percentiles from its filtered result set.
  // If any required snapshot is unavailable, this throttled global refresh is
  // queued while the customer receives a safe, neutral ordering fallback.
  if (staleSnapshotDetected) {
    void scheduleStaleRestaurantRankingRefresh().catch((error: unknown) => {
      console.error("[RESTAURANT RANKING] Unable to schedule stale snapshot refresh", error);
    });
  }
  const paged = paginateRankedRestaurants({
    rows,
    page: input.page,
    limit: input.limit,
    compare: (a: any, b: any) => (Number(b.searchRelevance ?? 0) - Number(a.searchRelevance ?? 0))
      || compareRestaurantRankings({ ...a, organicScore: a.score?.organicScore, adjustedRating: a.score?.adjustedRating, previousSevenDayAverage: a.metric.previousSevenDayAverage }, { ...b, organicScore: b.score?.organicScore, adjustedRating: b.score?.adjustedRating, previousSevenDayAverage: b.metric.previousSevenDayAverage }),
  });
  const data = paged.data.map((row) => {
    const outlet = row.selected.outlet; const range = row.selected.range;
    return {
      id: String(row.restaurant._id), restaurantId: String(row.restaurant._id), name: row.restaurant.name, cuisine: row.restaurant.cuisine ?? "",
      rating: row.metric.ratingCount > 0 ? Number(row.metric.averageRating.toFixed(2)) : null, ratingCount: row.metric.ratingCount,
      outletId: String(outlet._id), outletName: outlet.name, address: outlet.address,
      supportPhone: outlet.supportPhone ?? row.restaurant.supportPhone, whatsappNumber: outlet.whatsappNumber ?? row.restaurant.whatsappNumber,
      isPureVeg: Boolean(outlet.isPureVeg), categories: row.categories,
      distanceKm: range.distanceKm == null ? null : Number(range.distanceKm.toFixed(2)), maxDeliveryRadiusKm: range.normalMaxRadiusKm,
      extendedMaxDeliveryRadiusKm: range.extendedMaxRadiusKm, rangeUnlockFeePaise: range.feePaise, rangeUnlockEligible: range.eligibleForUnlock,
      serviceability: range.status, active: row.selected.accepting && row.selected.menuAvailable, orderable: row.orderable,
    };
  });
  return { count: paged.total, total: paged.total, page: paged.page, limit: paged.limit, totalPages: paged.totalPages, data };
}

export async function previewRestaurantRankingConfiguration(input: RankingConfig & { businessTimeZone: string }) {
  const { businessTimeZone, ...rankingConfig } = input;
  const errors = validateRankingConfiguration(rankingConfig);
  if (errors.length) throw new Error(errors.join("; "));
  try { new Intl.DateTimeFormat("en", { timeZone: businessTimeZone }); }
  catch { throw new Error("businessTimeZone must be a valid IANA timezone"); }
  const now = new Date();
  const { previousSevenStart, todayStart, tomorrowStart } = getRankingDayWindow(now, input.businessTimeZone);
  const outletRestaurantIds = await RestaurantOutlet.distinct("restaurantId", { active: true, deliveryEnabled: true });
  const restaurants = await Restaurant.find({ _id: { $in: outletRestaurantIds }, active: true }).select("_id name cuisine").lean();
  const ids = restaurants.map((row: any) => row._id);
  const current = await getActiveRestaurantRankingConfig();
  if (!ids.length) return { calculatedAt: now, currentConfigurationVersion: Number((current as any).version ?? 0), eligibleRestaurantCount: 0, data: [] };
  const [orderRows, reviewRows, platformRows, overrides] = await Promise.all([
    FoodOrder.aggregate([
      { $match: { restaurantId: { $in: ids }, orderStatus: { $in: ["DELIVERED", "COMPLETED"] }, paymentStatus: "PAID", completedAt: { $gte: previousSevenStart, $lt: tomorrowStart }, isTestOrder: { $ne: true }, rankingExcludedAt: null } },
      { $group: { _id: "$restaurantId", todayCount: { $sum: { $cond: [{ $gte: ["$completedAt", todayStart] }, 1, 0] } }, previousSevenTotal: { $sum: { $cond: [{ $lt: ["$completedAt", todayStart] }, 1, 0] } } } },
    ]),
    RestaurantReview.aggregate([
      { $match: { restaurantId: { $in: ids }, moderationStatus: "PUBLISHED", rating: { $gte: 1, $lte: 5 } } },
      { $lookup: { from: FoodOrder.collection.name, localField: "foodOrderId", foreignField: "_id", as: "rankingOrder" } },
      { $unwind: "$rankingOrder" },
      { $match: { "rankingOrder.orderStatus": { $in: ["DELIVERED", "COMPLETED"] }, "rankingOrder.paymentStatus": "PAID", "rankingOrder.isTestOrder": { $ne: true }, "rankingOrder.rankingExcludedAt": null, "rankingOrder.completedAt": { $ne: null }, $expr: { $and: [{ $eq: ["$rankingOrder.restaurantId", "$restaurantId"] }, { $eq: ["$rankingOrder.outletId", "$outletId"] }, { $eq: ["$rankingOrder.customerId", "$customerId"] }] } } },
      { $group: { _id: "$restaurantId", count: { $sum: 1 }, ratingTotal: { $sum: "$rating" } } },
    ]),
    RestaurantReview.aggregate([
      { $match: { restaurantId: { $in: ids }, moderationStatus: "PUBLISHED", rating: { $gte: 1, $lte: 5 } } },
      { $lookup: { from: FoodOrder.collection.name, localField: "foodOrderId", foreignField: "_id", as: "rankingOrder" } },
      { $unwind: "$rankingOrder" },
      { $match: { "rankingOrder.orderStatus": { $in: ["DELIVERED", "COMPLETED"] }, "rankingOrder.paymentStatus": "PAID", "rankingOrder.isTestOrder": { $ne: true }, "rankingOrder.rankingExcludedAt": null, "rankingOrder.completedAt": { $ne: null }, $expr: { $and: [{ $eq: ["$rankingOrder.restaurantId", "$restaurantId"] }, { $eq: ["$rankingOrder.outletId", "$outletId"] }, { $eq: ["$rankingOrder.customerId", "$customerId"] }] } } },
      { $group: { _id: null, count: { $sum: 1 }, ratingTotal: { $sum: "$rating" } } },
    ]),
    RestaurantRankingOverride.find({ restaurantId: { $in: ids }, scopeKey: "GLOBAL" }).lean(),
  ]);
  const ordersById = new Map(orderRows.map((row: any) => [String(row._id), row]));
  const reviewsById = new Map(reviewRows.map((row: any) => [String(row._id), row]));
  const platformCount = Number(platformRows[0]?.count ?? 0);
  const platformTotal = Number(platformRows[0]?.ratingTotal ?? 0);
  const platformAverage = platformRatingPrior({ count: platformCount, total: platformTotal, stabilityCount: input.platformRatingStabilityCount, fallbackRating: input.fallbackRating });
  const metrics = restaurants.map((restaurant: any) => {
    const order = ordersById.get(String(restaurant._id)); const review = reviewsById.get(String(restaurant._id));
    const ratingCount = Number(review?.count ?? 0);
    return { restaurantId: String(restaurant._id), todayOrders: Number(order?.todayCount ?? 0), previousSevenDayAverage: Number(order?.previousSevenTotal ?? 0) / 7, ratingCount, averageRating: ratingCount ? Number(review?.ratingTotal ?? 0) / ratingCount : null };
  });
  const scoreById = new Map(buildOrganicScores(metrics, input, platformAverage).map((row) => [row.restaurantId, row]));
  const restaurantById = new Map(restaurants.map((row: any) => [String(row._id), row]));
  const overrideById = new Map(overrides.map((row: any) => [String(row.restaurantId), row]));
  const rows = metrics.map((metric) => {
    const score: any = scoreById.get(metric.restaurantId); const override: any = overrideById.get(metric.restaurantId);
    const effective = isOverrideEffective(override, now);
    return { ...metric, ...score, restaurantName: (restaurantById.get(metric.restaurantId) as any)?.name ?? null, effectiveMode: effective ? override.mode : "AUTOMATIC", manualPriority: effective ? Number(override.manualPriority ?? 0) : 0 };
  }).sort(compareRestaurantRankings);
  return { calculatedAt: now, currentConfigurationVersion: Number((current as any).version ?? 0), eligibleRestaurantCount: rows.length, platformRatingCount: platformCount, platformAverageRating: platformAverage, data: rows.map((row, index) => ({ rank: index + 1, ...row })) };
}

export async function setRestaurantRankingOverride(input: {
  restaurantId: string; mode: "PINNED" | "BOOSTED" | "AUTOMATIC" | "DEMOTED"; manualPriority?: number; startsAt?: Date; endsAt?: Date; reason: string; adminId: string;
} & RankingAuditIdentity) {
  const startsAt = input.startsAt ?? new Date();
  const endsAt = input.endsAt ?? new Date(startsAt.getTime() + 30 * 24 * 60 * 60_000);
  if (!(endsAt > startsAt) || endsAt.getTime() - startsAt.getTime() > 366 * 24 * 60 * 60_000) throw new Error("Override expiry must be after start and no more than 366 days later");
  if (input.reason.trim().length < 3) throw new Error("A mandatory reason is required");
  const identityFields = rankingAuditIdentityFields(input);
  return inRankingTransaction(async (session) => {
    const duplicate: any = await findIdempotentRankingAudit(session, input, ["OVERRIDE_CREATED", "OVERRIDE_UPDATED"]);
    if (duplicate) return duplicate.newState;
    const restaurant: any = await Restaurant.findById(input.restaurantId).select("_id active").session(session).lean();
    if (!restaurant) throw new Error("Restaurant not found");
    const configurationVersion = await currentRankingConfigurationVersion(session);
    const previous: any = await RestaurantRankingOverride.findOne({ restaurantId: input.restaurantId, scopeKey: "GLOBAL" }).session(session).lean();
    const next = await RestaurantRankingOverride.findOneAndUpdate({ restaurantId: input.restaurantId, scopeKey: "GLOBAL" }, { $set: {
      restaurantId: input.restaurantId, scopeKey: "GLOBAL", mode: input.mode, manualPriority: Math.trunc(input.manualPriority ?? 0), startsAt, endsAt, adminId: input.adminId, reason: input.reason.trim(),
    } }, { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true, session });
    const action = previous ? "OVERRIDE_UPDATED" : "OVERRIDE_CREATED";
    // The audit identity is action-scoped. A retry that races with an initial
    // insert is retried by inRankingTransaction and will read this record.
    await RestaurantRankingAudit.create([{
      restaurantId: input.restaurantId, scopeKey: "GLOBAL", action, adminId: input.adminId,
      reason: input.reason.trim(), previousState: previous, newState: next!.toObject(), configurationVersion, ...identityFields,
    }], { session });
    return next!.toObject();
  });
}

export async function removeRestaurantRankingOverride(input: { restaurantId: string; adminId: string; reason: string } & RankingAuditIdentity) {
  if (input.reason.trim().length < 3) throw new Error("A mandatory reason is required");
  const identityFields = rankingAuditIdentityFields(input);
  return inRankingTransaction(async (session) => {
    const duplicate: any = await findIdempotentRankingAudit(session, input, "OVERRIDE_REMOVED");
    if (duplicate) return { removed: true };
    const previous: any = await RestaurantRankingOverride.findOne({ restaurantId: input.restaurantId, scopeKey: "GLOBAL" }).session(session).lean();
    if (!previous) return { removed: false };
    const configurationVersion = await currentRankingConfigurationVersion(session);
    const removed = await RestaurantRankingOverride.deleteOne({ _id: previous._id }, { session });
    if (removed.deletedCount !== 1) throw new Error("Ranking override changed before it could be removed");
    await RestaurantRankingAudit.create([{
      restaurantId: input.restaurantId, scopeKey: "GLOBAL", action: "OVERRIDE_REMOVED", adminId: input.adminId,
      reason: input.reason.trim(), previousState: previous, newState: null, configurationVersion, ...identityFields,
    }], { session });
    return { removed: true };
  });
}

export async function moderateRestaurantReview(input: {
  reviewId: string; status: "PUBLISHED" | "PENDING" | "HIDDEN" | "INVALIDATED"; note: string; adminId: string;
} & RankingAuditIdentity) {
  if (input.note.trim().length < 3) throw new Error("A mandatory moderation note is required");
  const identityFields = rankingAuditIdentityFields(input);
  const result = await inRankingTransaction(async (session) => {
    const duplicate: any = await findIdempotentRankingAudit(session, input, "REVIEW_MODERATED");
    if (duplicate) {
      const current = await RestaurantReview.findById(input.reviewId).session(session);
      if (!current) throw new Error("Restaurant review not found");
      return { review: current, restaurantId: String(current.restaurantId), reused: true };
    }
    const review: any = await RestaurantReview.findById(input.reviewId).session(session);
    if (!review) throw new Error("Restaurant review not found");
    const configurationVersion = await currentRankingConfigurationVersion(session);
    const previousState = { moderationStatus: review.moderationStatus, moderationNote: review.moderationNote, moderatedBy: review.moderatedBy, moderatedAt: review.moderatedAt ?? null, reviewId: review._id };
    review.moderationStatus = input.status;
    review.moderationNote = input.note.trim();
    review.moderatedBy = input.adminId as any;
    review.moderatedAt = new Date();
    await review.save({ session });
    await RestaurantRankingAudit.create([{
      restaurantId: review.restaurantId, scopeKey: "GLOBAL", action: "REVIEW_MODERATED", adminId: input.adminId,
      reason: input.note.trim(), previousState,
      newState: { moderationStatus: input.status, moderationNote: input.note.trim(), reviewId: review._id }, configurationVersion, ...identityFields,
    }], { session });
    return { review, restaurantId: String(review.restaurantId), reused: false };
  });
  await queueRestaurantRankingRefresh("REVIEW_MODERATED", result.restaurantId, String(input.reviewId));
  return result.review.toObject();
}

/** Atomically changes order eligibility and appends its immutable ranking audit. */
export async function setFoodOrderRankingEligibility(input: {
  orderId: string; eligible: boolean; reason: string; adminId: string;
} & RankingAuditIdentity) {
  if (input.reason.trim().length < 3) throw new Error("A mandatory reason is required");
  const identityFields = rankingAuditIdentityFields(input);
  const result = await inRankingTransaction(async (session) => {
    const duplicate: any = await findIdempotentRankingAudit(session, input, "ORDER_RANKING_ELIGIBILITY_CHANGED");
    if (duplicate) {
      const order = await FoodOrder.findById(input.orderId).session(session);
      if (!order) throw new Error("Food order not found");
      return { order, reused: true };
    }
    const order: any = await FoodOrder.findById(input.orderId).session(session);
    if (!order) throw new Error("Food order not found");
    const configurationVersion = await currentRankingConfigurationVersion(session);
    const previousState = {
      rankingExcludedAt: order.rankingExcludedAt ?? null,
      rankingExcludedBy: order.rankingExcludedBy ?? null,
      rankingExclusionReason: order.rankingExclusionReason ?? null,
    };
    if (input.eligible) {
      order.rankingExcludedAt = null;
      order.rankingExcludedBy = null;
      order.rankingExclusionReason = null;
    } else {
      order.rankingExcludedAt = new Date();
      order.rankingExcludedBy = input.adminId as any;
      order.rankingExclusionReason = input.reason.trim();
    }
    await order.save({ session });
    await RestaurantRankingAudit.create([{
      restaurantId: order.restaurantId, scopeKey: "GLOBAL", action: "ORDER_RANKING_ELIGIBILITY_CHANGED",
      adminId: input.adminId, reason: input.reason.trim(), previousState,
      newState: { eligible: input.eligible, rankingExcludedAt: order.rankingExcludedAt ?? null, orderId: order._id },
      configurationVersion, ...identityFields,
    }], { session });
    return { order, reused: false };
  });
  await queueRestaurantRankingRefresh("ORDER_RANKING_ELIGIBILITY_CHANGED", String(result.order.restaurantId), String(result.order._id));
  return { orderId: String(result.order._id), restaurantId: String(result.order.restaurantId), rankingEligible: result.order.rankingExcludedAt == null, reused: result.reused };
}
