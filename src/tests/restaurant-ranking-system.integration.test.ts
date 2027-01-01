import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import {
  DurableJob,
  FoodOrder,
  MenuItem,
  Restaurant,
  RestaurantOutlet,
  RestaurantReview,
  RestaurantRankingAudit,
  RestaurantRankingConfig,
  RestaurantRankingOverride,
  RestaurantRankingRefreshState,
  RestaurantRankingSnapshot,
} from "../models/index.js";
import {
  buildRestaurantRankedListing,
  moderateRestaurantReview,
  processCoalescedRestaurantRankingRefresh,
  queueRestaurantRankingRefresh,
  rebuildRestaurantRankingSnapshots,
  recoverRestaurantRankingRefreshJob,
  removeRestaurantRankingOverride,
  setFoodOrderRankingEligibility,
  setRestaurantRankingOverride,
  updateRestaurantRankingConfig,
} from "../services/restaurantRanking.service.js";

const mongoUri = process.env.BYLOOP_MONGODB_TEST_URI;
const mongoDbName = process.env.BYLOOP_MONGODB_TEST_DB;
const rankingModels = [
  DurableJob, FoodOrder, MenuItem, Restaurant, RestaurantOutlet, RestaurantReview,
  RestaurantRankingAudit, RestaurantRankingConfig, RestaurantRankingOverride,
  RestaurantRankingRefreshState, RestaurantRankingSnapshot,
];

async function clearRankingCollections() {
  for (const model of rankingModels) await model.collection.deleteMany({});
}

async function markRankingJobProcessing() {
  const job = await DurableJob.findOneAndUpdate(
    { key: "restaurant-ranking-refresh:global" },
    { $set: { status: "PROCESSING", leaseUntil: new Date(Date.now() + 60_000) } },
    { new: true },
  );
  assert.ok(job, "the coalesced durable ranking job should exist");
  return String(job._id);
}

async function markCurrentGenerationComplete(configurationVersion = 0) {
  const state: any = await RestaurantRankingRefreshState.findById("GLOBAL").lean();
  assert.ok(state);
  await RestaurantRankingRefreshState.updateOne(
    { _id: "GLOBAL", requestedGeneration: state.requestedGeneration },
    { $set: { completedGeneration: state.requestedGeneration, completedAt: new Date(), completedConfigurationVersion: configurationVersion } },
  );
}

const configInput = {
  businessTimeZone: "Asia/Kolkata",
  orderWeight: 0.6,
  ratingWeight: 0.4,
  todayOrderWeight: 0.6,
  previousSevenDayWeight: 0.4,
  bayesianPriorWeight: 20,
  fallbackRating: 4.2,
  platformRatingStabilityCount: 100,
  reason: "Initial ranking configuration",
};

async function createFoodOrder(input: {
  restaurantId: mongoose.Types.ObjectId;
  outletId: mongoose.Types.ObjectId;
  customerId?: mongoose.Types.ObjectId;
  suffix: string;
}) {
  const customerId = input.customerId ?? new mongoose.Types.ObjectId();
  return FoodOrder.create({
    orderNumber: `RANK-${input.suffix}`,
    customerId,
    restaurantId: input.restaurantId,
    outletId: input.outletId,
    subtotalPaise: 10000,
    customerDeliveryChargePaise: 0,
    payablePaise: 10000,
    parcelFarePaise: 0,
    captainCollectionPaise: 0,
    parcelDistanceKm: 1,
    pickupCodeHash: `hash-${input.suffix}`,
    idempotencyKey: `rank-order-${input.suffix}`,
    orderStatus: "DELIVERED",
    paymentStatus: "PAID",
    completedAt: new Date(Date.now() - 60 * 60_000),
    deliveredAt: new Date(Date.now() - 60 * 60_000),
    isTestOrder: false,
    rankingExcludedAt: null,
  });
}

function identity(key: string, hash = `request-${key}`) {
  return { idempotencyKey: key, requestHash: hash };
}

// This suite intentionally requires an explicitly named test database and a
// MongoDB replica set/mongos. It never falls back to a standalone MongoDB write.
test("Restaurant Ranking MongoDB transaction and worker integration", {
  skip: !mongoUri || !mongoDbName
    ? "Set BYLOOP_MONGODB_TEST_URI and BYLOOP_MONGODB_TEST_DB to run replica-set integration tests"
    : false,
  timeout: 180_000,
}, async (t) => {
  assert.match(String(mongoDbName), /test/i, "BYLOOP_MONGODB_TEST_DB must name a test database");
  await mongoose.connect(String(mongoUri), { dbName: String(mongoDbName), serverSelectionTimeoutMS: 10_000 });
  try {
    const hello: any = await mongoose.connection.db!.admin().command({ hello: 1 });
    assert.ok(hello.setName || hello.msg === "isdbgrid", "MongoDB replica set or mongos is required for transactions");
    await mongoose.connection.db!.dropDatabase();
    for (const model of rankingModels) await model.init();

    await t.test("500 refresh events coalesce to one global job and one rebuild", async () => {
      await clearRankingCollections();
      for (let index = 0; index < 500; index += 1) {
        await queueRestaurantRankingRefresh("INTEGRATION_ORDER_COMPLETED", `restaurant-${index % 5}`, `order-${index}`);
      }
      const state: any = await RestaurantRankingRefreshState.findById("GLOBAL").lean();
      assert.equal(state.requestedGeneration, 500);
      assert.equal(state.completedGeneration, 0);
      assert.equal(await DurableJob.countDocuments({ key: "restaurant-ranking-refresh:global" }), 1);
      const jobId = await markRankingJobProcessing();
      let rebuilds = 0;
      await processCoalescedRestaurantRankingRefresh(jobId, async () => {
        rebuilds += 1;
        await markCurrentGenerationComplete();
      });
      assert.equal(rebuilds, 1);
      const completed: any = await RestaurantRankingRefreshState.findById("GLOBAL").lean();
      assert.equal(completed.completedGeneration, 500);
    });

    await t.test("an event arriving during a rebuild is processed in the next pass", async () => {
      await clearRankingCollections();
      await queueRestaurantRankingRefresh("FIRST_EVENT", "restaurant-a", "order-a");
      const jobId = await markRankingJobProcessing();
      let passes = 0;
      await processCoalescedRestaurantRankingRefresh(jobId, async () => {
        passes += 1;
        const before: any = await RestaurantRankingRefreshState.findById("GLOBAL").lean();
        if (passes === 1) await queueRestaurantRankingRefresh("EVENT_DURING_REBUILD", "restaurant-b", "order-b");
        await RestaurantRankingRefreshState.updateOne(
          { _id: "GLOBAL", requestedGeneration: before.requestedGeneration },
          { $set: { completedGeneration: before.requestedGeneration, completedAt: new Date(), completedConfigurationVersion: 0 } },
        );
      });
      const state: any = await RestaurantRankingRefreshState.findById("GLOBAL").lean();
      assert.equal(passes, 2);
      assert.equal(state.requestedGeneration, 2);
      assert.equal(state.completedGeneration, 2);
    });

    await t.test("two workers cannot run the same global rebuild concurrently", async () => {
      await clearRankingCollections();
      await queueRestaurantRankingRefresh("CONCURRENT_WORKER_TEST");
      const jobId = await markRankingJobProcessing();
      let started!: () => void;
      let release!: () => void;
      const startedPromise = new Promise<void>((resolve) => { started = resolve; });
      const hold = new Promise<void>((resolve) => { release = resolve; });
      let rebuilds = 0;
      const first = processCoalescedRestaurantRankingRefresh(jobId, async () => {
        rebuilds += 1;
        started();
        await hold;
        await markCurrentGenerationComplete();
      });
      await startedPromise;
      const second = await processCoalescedRestaurantRankingRefresh(jobId, async () => { rebuilds += 1; });
      assert.ok(second && typeof second === "object" && "deferUntil" in second && second.deferUntil instanceof Date);
      assert.equal(rebuilds, 1);
      release();
      await first;
      assert.equal(rebuilds, 1);
    });

    await t.test("worker failure leaves the generation dirty and retry completes it", async () => {
      await clearRankingCollections();
      await queueRestaurantRankingRefresh("CRASH_RETRY_TEST");
      const jobId = await markRankingJobProcessing();
      await assert.rejects(processCoalescedRestaurantRankingRefresh(jobId, async () => { throw new Error("simulated worker crash"); }), /simulated worker crash/);
      let state: any = await RestaurantRankingRefreshState.findById("GLOBAL").lean();
      assert.ok(state.requestedGeneration > state.completedGeneration);
      assert.equal(state.leaseToken, null);
      await DurableJob.updateOne({ _id: jobId }, { $set: { status: "PENDING", leaseUntil: null } });
      await markRankingJobProcessing();
      await processCoalescedRestaurantRankingRefresh(jobId, async () => markCurrentGenerationComplete());
      state = await RestaurantRankingRefreshState.findById("GLOBAL").lean();
      assert.equal(state.requestedGeneration, state.completedGeneration);
    });

    await t.test("periodic recovery requeues a completed job when dirty generations remain", async () => {
      await clearRankingCollections();
      await queueRestaurantRankingRefresh("MISSED_EVENT_RECOVERY");
      await DurableJob.updateOne({ key: "restaurant-ranking-refresh:global" }, { $set: { status: "COMPLETED", leaseUntil: null } });
      assert.equal(await recoverRestaurantRankingRefreshJob(), true);
      const job: any = await DurableJob.findOne({ key: "restaurant-ranking-refresh:global" }).lean();
      assert.equal(job.status, "PENDING");
    });

    await t.test("targeted refresh does not acknowledge another restaurant's dirty generation", async () => {
      await clearRankingCollections();
      const restaurants: any[] = await Restaurant.create([{ name: "Target A" }, { name: "Pending B" }]);
      const outletA: any = await RestaurantOutlet.create({ restaurantId: restaurants[0]._id, name: "Target outlet", code: "RANK-TARGET-A", address: "A", location: { type: "Point", coordinates: [72, 22] }, latitude: 22, longitude: 72 });
      await RestaurantOutlet.create({ restaurantId: restaurants[1]._id, name: "Pending outlet", code: "RANK-TARGET-B", address: "B", location: { type: "Point", coordinates: [72.1, 22.1] }, latitude: 22.1, longitude: 72.1 });
      await queueRestaurantRankingRefresh("UNRELATED_RESTAURANT_EVENT", String(restaurants[1]._id), "pending-order");
      const before: any = await RestaurantRankingRefreshState.findById("GLOBAL").lean();
      await rebuildRestaurantRankingSnapshots(String(restaurants[0]._id));
      const after: any = await RestaurantRankingRefreshState.findById("GLOBAL").lean();
      assert.equal(after.completedGeneration, before.completedGeneration);
      assert.ok(after.requestedGeneration > before.requestedGeneration);
      assert.equal(await DurableJob.countDocuments({ key: "restaurant-ranking-refresh:global" }), 1);
      assert.equal(await RestaurantRankingSnapshot.countDocuments({ restaurantId: restaurants[0]._id, active: true }), 1);
      assert.equal(String(outletA.restaurantId), String(restaurants[0]._id));
    });

    await t.test("multiple outlets aggregate orders and verified ratings once at restaurant level", async () => {
      await clearRankingCollections();
      const restaurant: any = await Restaurant.create({ name: "Multi Outlet Ranking Fixture", active: true });
      const [outletOne, outletTwo]: any[] = await RestaurantOutlet.create([
        { restaurantId: restaurant._id, name: "North outlet", code: "RANK-NORTH", address: "North", location: { type: "Point", coordinates: [72.9, 22.9] }, latitude: 22.9, longitude: 72.9, active: true, deliveryEnabled: true, acceptingOrders: true },
        { restaurantId: restaurant._id, name: "South outlet", code: "RANK-SOUTH", address: "South", location: { type: "Point", coordinates: [72.91, 22.91] }, latitude: 22.91, longitude: 72.91, active: true, deliveryEnabled: true, acceptingOrders: true },
      ]);
      const orderOne: any = await createFoodOrder({ restaurantId: restaurant._id, outletId: outletOne._id, suffix: "MULTI-1" });
      const orderTwo: any = await createFoodOrder({ restaurantId: restaurant._id, outletId: outletTwo._id, suffix: "MULTI-2" });
      await RestaurantReview.create([
        { foodOrderId: orderOne._id, customerId: orderOne.customerId, restaurantId: restaurant._id, outletId: outletOne._id, rating: 5, moderationStatus: "PUBLISHED" },
        { foodOrderId: orderTwo._id, customerId: orderTwo.customerId, restaurantId: restaurant._id, outletId: outletTwo._id, rating: 4, moderationStatus: "PUBLISHED" },
      ]);
      for (let index = 0; index < 8; index += 1) await queueRestaurantRankingRefresh("DUPLICATE_DELIVERY_EVENT", String(restaurant._id), String(orderOne._id));
      await queueRestaurantRankingRefresh("SECOND_OUTLET_DELIVERY_EVENT", String(restaurant._id), String(orderTwo._id));
      await rebuildRestaurantRankingSnapshots();
      let snapshot: any = await RestaurantRankingSnapshot.findOne({ restaurantId: restaurant._id }).lean();
      assert.ok(snapshot);
      assert.equal(await RestaurantRankingSnapshot.countDocuments({ restaurantId: restaurant._id }), 1);
      assert.equal(snapshot.todayCompletedOrderCount, 2);
      assert.equal(snapshot.validRatingCount, 2);
      assert.equal(snapshot.combinedAverageRating, 4.5);

      const reviewOne: any = await RestaurantReview.findById((await RestaurantReview.findOne({ foodOrderId: orderOne._id }))!._id);
      reviewOne.rating = 3;
      await reviewOne.save();
      await RestaurantReview.deleteOne({ foodOrderId: orderTwo._id });
      await queueRestaurantRankingRefresh("REVIEW_EDIT_AND_DELETE", String(restaurant._id));
      await rebuildRestaurantRankingSnapshots();
      snapshot = await RestaurantRankingSnapshot.findOne({ restaurantId: restaurant._id }).lean();
      assert.equal(snapshot.validRatingCount, 1);
      assert.equal(snapshot.combinedAverageRating, 3);
    });

    await t.test("Customer category, search, serviceability filters keep marketplace snapshot ordering and pagination", async () => {
      await clearRankingCollections();
      const restaurants: any[] = await Restaurant.create([
        { name: "Ranking Restaurant A", cuisine: "Pizza" },
        { name: "Ranking Restaurant B", cuisine: "Burger" },
        { name: "Ranking Restaurant C", cuisine: "Burger" },
      ]);
      const outlets: any[] = [];
      for (let index = 0; index < restaurants.length; index += 1) {
        const outlet: any = await RestaurantOutlet.create({
          restaurantId: restaurants[index]._id, name: `Outlet ${index}`, code: `RANK-LIST-${index}`,
          address: `Address ${index}`, location: { type: "Point", coordinates: [72.9 + index * 0.001, 22.9] },
          latitude: 22.9, longitude: 72.9 + index * 0.001, active: true, deliveryEnabled: true,
          acceptingOrders: true, isPureVeg: true,
        });
        outlets.push(outlet);
        await MenuItem.create({ restaurantId: restaurants[index]._id, outletId: outlet._id, categoryId: new mongoose.Types.ObjectId(), name: `Available item ${index}`, pricePaise: 10000, available: true });
      }
      await RestaurantRankingConfig.create({ ...configInput, key: "ACTIVE", version: 1, active: true, effectiveFrom: new Date() });
      await RestaurantRankingRefreshState.create({ _id: "GLOBAL", requestedGeneration: 7, completedGeneration: 7, completedAt: new Date(), completedConfigurationVersion: 1 });
      const scores = [97, 67, 37];
      await RestaurantRankingSnapshot.create(restaurants.map((restaurant, index) => ({
        restaurantId: restaurant._id, active: true, todayCompletedOrderCount: 10 - index,
        previousSevenDayAverageDailyOrders: 5 - index, validRatingCount: 20, platformValidRatingCount: 60,
        platformRatingTotal: 270, platformAverageRating: 4.5, combinedAverageRating: 4.6, adjustedRating: 4.55,
        todayOrderScore: scores[index], previousSevenDayAverageScore: scores[index], orderScore: scores[index],
        ratingScore: 88.75, organicScore: scores[index], calculationStartedAt: new Date(), calculatedAt: new Date(), configurationVersion: 1,
      })));
      const categories = [
        { outletId: outlets[0]._id, name: "Pizza" },
        { outletId: outlets[1]._id, name: "Burger" },
        { outletId: outlets[2]._id, name: "Burger" },
      ];
      const baseInput = {
        outlets, restaurants, categories,
        destination: { latitude: 22.9, longitude: 72.9 },
        pricing: { maxDeliveryRadiusKm: 7 }, serviceability: { maxDeliveryRadiusKm: 7 },
        rangeConfig: { enabled: false, feePaise: 0, extendedMaxRadiusKm: null }, page: 1, limit: 10,
      };
      const all = await buildRestaurantRankedListing(baseInput);
      const categoryFiltered = await buildRestaurantRankedListing({ ...baseInput, category: "Burger", limit: 1, page: 1 });
      const categoryPageTwo = await buildRestaurantRankedListing({ ...baseInput, category: "Burger", limit: 1, page: 2 });
      const searched = await buildRestaurantRankedListing({ ...baseInput, query: "Ranking Restaurant B" });
      const serviceable = await buildRestaurantRankedListing({ ...baseInput, serviceableOnly: true });
      assert.deepEqual(all.data.map((row: any) => row.restaurantId), restaurants.map((row) => String(row._id)));
      assert.deepEqual(categoryFiltered.data.map((row: any) => row.restaurantId), [String(restaurants[1]._id)]);
      assert.equal(categoryFiltered.total, 2);
      assert.equal(categoryFiltered.totalPages, 2);
      assert.deepEqual(categoryPageTwo.data.map((row: any) => row.restaurantId), [String(restaurants[2]._id)]);
      assert.deepEqual(searched.data.map((row: any) => row.restaurantId), [String(restaurants[1]._id)]);
      assert.deepEqual(serviceable.data.map((row: any) => row.restaurantId), restaurants.map((row) => String(row._id)));
      for (const row of [...all.data, ...categoryFiltered.data, ...searched.data, ...serviceable.data]) {
        assert.equal("organicScore" in row, false);
        assert.equal("ratingScore" in row, false);
        assert.equal("todayOrderScore" in row, false);
      }
      const persisted: any[] = await RestaurantRankingSnapshot.find({ active: true }).sort({ organicScore: -1 }).lean();
      assert.deepEqual(persisted.map((row) => row.organicScore), [97, 67, 37]);
    });

    await t.test("configuration version publication and retry create exactly one atomic audit", async () => {
      await clearRankingCollections();
      await assert.rejects(
        updateRestaurantRankingConfig({ ...configInput, reason: " " }, new mongoose.Types.ObjectId().toString(), identity("config-missing-reason")),
        /mandatory configuration-change reason/,
      );
      assert.equal(await RestaurantRankingConfig.countDocuments({}), 0);
      const firstIdentity = identity("config-request-0001");
      const adminId = new mongoose.Types.ObjectId().toString();
      const first: any = await updateRestaurantRankingConfig(configInput, adminId, firstIdentity);
      const retry: any = await updateRestaurantRankingConfig(configInput, adminId, firstIdentity);
      assert.equal(String(retry._id), String(first._id));
      assert.equal(await RestaurantRankingConfig.countDocuments({ key: "ACTIVE" }), 1);
      assert.equal(await RestaurantRankingAudit.countDocuments({ action: "CONFIGURATION_UPDATED" }), 1);
      const second: any = await updateRestaurantRankingConfig({ ...configInput, fallbackRating: 4.3, reason: "Tune rating fallback" }, new mongoose.Types.ObjectId().toString(), identity("config-request-0002"));
      assert.equal(second.version, first.version + 1);
      assert.equal(await RestaurantRankingAudit.countDocuments({ action: "CONFIGURATION_UPDATED" }), 2);
    });

    await t.test("published configuration version is carried into refreshed snapshots", async () => {
      await clearRankingCollections();
      const restaurant: any = await Restaurant.create({ name: "Config Snapshot Fixture", active: true });
      await RestaurantOutlet.create({ restaurantId: restaurant._id, name: "Config outlet", code: "RANK-CONFIG-SNAPSHOT", address: "Address", location: { type: "Point", coordinates: [72, 22] }, latitude: 22, longitude: 72, active: true, deliveryEnabled: true });
      const published: any = await updateRestaurantRankingConfig(configInput, new mongoose.Types.ObjectId().toString(), identity("config-snapshot-0001"));
      await queueRestaurantRankingRefresh("CONFIGURATION_UPDATED");
      await rebuildRestaurantRankingSnapshots();
      const snapshot: any = await RestaurantRankingSnapshot.findOne({ restaurantId: restaurant._id }).lean();
      const state: any = await RestaurantRankingRefreshState.findById("GLOBAL").lean();
      assert.equal(snapshot.configurationVersion, published.version);
      assert.equal(state.completedConfigurationVersion, published.version);
      assert.equal(state.requestedGeneration, state.completedGeneration);
    });

    await t.test("failed configuration audit rolls back the new configuration version", async () => {
      await clearRankingCollections();
      const originalCreate = RestaurantRankingAudit.create;
      (RestaurantRankingAudit as any).create = async () => { throw new Error("audit insert failed"); };
      try {
        await assert.rejects(updateRestaurantRankingConfig(configInput, new mongoose.Types.ObjectId().toString(), identity("config-rollback-01")), /audit insert failed/);
      } finally {
        (RestaurantRankingAudit as any).create = originalCreate;
      }
      assert.equal(await RestaurantRankingConfig.countDocuments({}), 0);
      assert.equal(await RestaurantRankingAudit.countDocuments({}), 0);
    });

    await t.test("override create, update, removal and idempotent retries have one audit per request", async () => {
      await clearRankingCollections();
      const restaurant: any = await Restaurant.create({ name: "Override Fixture" });
      const adminId = new mongoose.Types.ObjectId().toString();
      const firstIdentity = identity("override-request-001");
      const first: any = await setRestaurantRankingOverride({ restaurantId: String(restaurant._id), mode: "PINNED", manualPriority: 8, reason: "Featured partner", adminId, ...firstIdentity });
      const retry: any = await setRestaurantRankingOverride({ restaurantId: String(restaurant._id), mode: "PINNED", manualPriority: 8, reason: "Featured partner", adminId, ...firstIdentity });
      assert.equal(String(retry._id), String(first._id));
      assert.equal(await RestaurantRankingAudit.countDocuments({ action: "OVERRIDE_CREATED" }), 1);
      await setRestaurantRankingOverride({ restaurantId: String(restaurant._id), mode: "BOOSTED", manualPriority: 4, reason: "Updated promotion", adminId, ...identity("override-request-002") });
      assert.equal(await RestaurantRankingAudit.countDocuments({ action: "OVERRIDE_UPDATED" }), 1);
      const removal = await removeRestaurantRankingOverride({ restaurantId: String(restaurant._id), reason: "Promotion ended", adminId, ...identity("override-request-003") });
      assert.equal(removal.removed, true);
      const removalRetry = await removeRestaurantRankingOverride({ restaurantId: String(restaurant._id), reason: "Promotion ended", adminId, ...identity("override-request-003") });
      assert.equal(removalRetry.removed, true);
      assert.equal(await RestaurantRankingOverride.countDocuments({ restaurantId: restaurant._id }), 0);
      assert.equal(await RestaurantRankingAudit.countDocuments({ action: "OVERRIDE_REMOVED" }), 1);
    });

    await t.test("failed override audit rolls back creation, update and removal", async () => {
      await clearRankingCollections();
      const restaurant: any = await Restaurant.create({ name: "Override Rollback Fixture" });
      const adminId = new mongoose.Types.ObjectId().toString();
      const originalCreate = RestaurantRankingAudit.create;
      (RestaurantRankingAudit as any).create = async () => { throw new Error("audit insert failed"); };
      try {
        await assert.rejects(setRestaurantRankingOverride({ restaurantId: String(restaurant._id), mode: "PINNED", reason: "Create rollback", adminId, ...identity("override-rollback-01") }), /audit insert failed/);
      } finally {
        (RestaurantRankingAudit as any).create = originalCreate;
      }
      assert.equal(await RestaurantRankingOverride.countDocuments({ restaurantId: restaurant._id }), 0);

      const original: any = await setRestaurantRankingOverride({ restaurantId: String(restaurant._id), mode: "PINNED", reason: "Initial state", adminId, ...identity("override-rollback-02") });
      (RestaurantRankingAudit as any).create = async () => { throw new Error("audit insert failed"); };
      try {
        await assert.rejects(setRestaurantRankingOverride({ restaurantId: String(restaurant._id), mode: "DEMOTED", reason: "Update rollback", adminId, ...identity("override-rollback-03") }), /audit insert failed/);
        await assert.rejects(removeRestaurantRankingOverride({ restaurantId: String(restaurant._id), reason: "Removal rollback", adminId, ...identity("override-rollback-04") }), /audit insert failed/);
      } finally {
        (RestaurantRankingAudit as any).create = originalCreate;
      }
      const stillThere: any = await RestaurantRankingOverride.findById(original._id).lean();
      assert.ok(stillThere);
      assert.equal(stillThere.mode, "PINNED");
    });

    await t.test("review moderation and its audit commit or roll back together", async () => {
      await clearRankingCollections();
      const review: any = await RestaurantReview.create({
        foodOrderId: new mongoose.Types.ObjectId(), customerId: new mongoose.Types.ObjectId(),
        restaurantId: new mongoose.Types.ObjectId(), outletId: new mongoose.Types.ObjectId(), rating: 5,
        moderationStatus: "PUBLISHED",
      });
      const adminId = new mongoose.Types.ObjectId().toString();
      const originalCreate = RestaurantRankingAudit.create;
      (RestaurantRankingAudit as any).create = async () => { throw new Error("audit insert failed"); };
      try {
        await assert.rejects(moderateRestaurantReview({ reviewId: String(review._id), status: "HIDDEN", note: "Policy violation", adminId, ...identity("review-rollback-01") }), /audit insert failed/);
      } finally {
        (RestaurantRankingAudit as any).create = originalCreate;
      }
      let current: any = await RestaurantReview.findById(review._id).lean();
      assert.equal(current.moderationStatus, "PUBLISHED");
      assert.equal(await RestaurantRankingAudit.countDocuments({ action: "REVIEW_MODERATED" }), 0);

      await moderateRestaurantReview({ reviewId: String(review._id), status: "HIDDEN", note: "Policy violation", adminId, ...identity("review-success-01") });
      await moderateRestaurantReview({ reviewId: String(review._id), status: "HIDDEN", note: "Policy violation", adminId, ...identity("review-success-01") });
      current = await RestaurantReview.findById(review._id).lean();
      assert.equal(current.moderationStatus, "HIDDEN");
      assert.equal(await RestaurantRankingAudit.countDocuments({ action: "REVIEW_MODERATED" }), 1);
    });

    await t.test("order ranking eligibility state and audit are atomic and idempotent", async () => {
      await clearRankingCollections();
      const restaurant: any = await Restaurant.create({ name: "Eligibility Fixture" });
      const outlet: any = await RestaurantOutlet.create({ restaurantId: restaurant._id, name: "Only outlet", code: "RANK-ELIGIBLE", address: "Address", location: { type: "Point", coordinates: [72, 22] }, latitude: 22, longitude: 72 });
      const order: any = await createFoodOrder({ restaurantId: restaurant._id, outletId: outlet._id, suffix: "ELIGIBILITY" });
      const adminId = new mongoose.Types.ObjectId().toString();
      const originalCreate = RestaurantRankingAudit.create;
      (RestaurantRankingAudit as any).create = async () => { throw new Error("audit insert failed"); };
      try {
        await assert.rejects(setFoodOrderRankingEligibility({ orderId: String(order._id), eligible: false, reason: "Exclude test", adminId, ...identity("eligibility-rollback-01") }), /audit insert failed/);
      } finally {
        (RestaurantRankingAudit as any).create = originalCreate;
      }
      let current: any = await FoodOrder.findById(order._id).lean();
      assert.equal(current.rankingExcludedAt, null);
      const first = await setFoodOrderRankingEligibility({ orderId: String(order._id), eligible: false, reason: "Exclude test", adminId, ...identity("eligibility-success-01") });
      const retry = await setFoodOrderRankingEligibility({ orderId: String(order._id), eligible: false, reason: "Exclude test", adminId, ...identity("eligibility-success-01") });
      assert.equal(first.rankingEligible, false);
      assert.equal(retry.reused, true);
      assert.equal(await RestaurantRankingAudit.countDocuments({ action: "ORDER_RANKING_ELIGIBILITY_CHANGED" }), 1);
    });

    await t.test("concurrent Admin changes preserve an append-only history", async () => {
      await clearRankingCollections();
      const restaurant: any = await Restaurant.create({ name: "Concurrent Admin Fixture" });
      const adminId = new mongoose.Types.ObjectId().toString();
      await Promise.all([
        setRestaurantRankingOverride({ restaurantId: String(restaurant._id), mode: "PINNED", manualPriority: 1, reason: "Admin A change", adminId, ...identity("concurrent-admin-001") }),
        setRestaurantRankingOverride({ restaurantId: String(restaurant._id), mode: "BOOSTED", manualPriority: 2, reason: "Admin B change", adminId, ...identity("concurrent-admin-002") }),
      ]);
      assert.equal(await RestaurantRankingOverride.countDocuments({ restaurantId: restaurant._id }), 1);
      assert.equal(await RestaurantRankingAudit.countDocuments({ restaurantId: restaurant._id, action: { $in: ["OVERRIDE_CREATED", "OVERRIDE_UPDATED"] } }), 2);
    });
  } finally {
    await mongoose.disconnect();
  }
});
