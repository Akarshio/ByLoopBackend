import mongoose from "mongoose";
import { connectDatabase, disconnectDatabase } from "../db/connection.js";
import { CaptainRideEarningAdjustment, IncentivePayout, RideBooking, RideQuote } from "../models/index.js";
import { planRideQuoteTtlIndexMigration } from "../lib/rideQuoteIndexMigration.js";
import { planRideAdjustmentIndexMigration } from "../lib/rideAdjustmentIndexMigration.js";
import { planIncentivePayoutIndexMigration } from "../lib/incentivePayoutIndexMigration.js";

const ACTIVE = ["REQUESTED", "SEARCHING_CAPTAIN", "CAPTAIN_ACCEPTED", "CAPTAIN_ARRIVING", "CAPTAIN_ARRIVED", "RIDE_STARTED"];
const TERMINAL = ["RIDE_COMPLETED", "CANCELLED", "NO_CAPTAIN", "EXPIRED"];
const RIDE_QUOTE_TTL_SECONDS = 2_592_000; // Preserve V3.1.1's existing 30-day cleanup policy.

async function migrateRideQuoteTtlIndex() {
  const collection = RideQuote.collection;
  let indexes: any[];
  try {
    indexes = await collection.indexes();
  } catch (error: any) {
    if (error?.code !== 26 && error?.codeName !== "NamespaceNotFound") throw error;
    indexes = [];
  }

  // The approved V3.1.1 retention policy is 30 days. The migration plan only
  // drops the exact plain expiresAt_1 field index; custom indexes are not touched.
  const plan = planRideQuoteTtlIndexMigration(indexes, RIDE_QUOTE_TTL_SECONDS);
  for (const indexName of plan.dropIndexNames) {
    await collection.dropIndex(indexName);
    console.info(`Dropped the conflicting legacy RideQuote index ${indexName}`);
  }
  if (plan.createTtlIndex) {
    await collection.createIndex({ expiresAt: 1 }, {
      name: "expiresAt_1", expireAfterSeconds: RIDE_QUOTE_TTL_SECONDS,
    });
  }

  const verified = await collection.indexes();
  const ttlRows = verified.filter((index) => {
    const entries = Object.entries(index.key ?? {});
    return entries.length === 1 && entries[0]?.[0] === "expiresAt" && entries[0]?.[1] === 1
      && Number(index.expireAfterSeconds) === RIDE_QUOTE_TTL_SECONDS;
  });
  if (ttlRows.length !== 1) {
    throw new Error(`RideQuote TTL migration verification failed: expected exactly one ${RIDE_QUOTE_TTL_SECONDS}-second expiresAt TTL index, found ${ttlRows.length}`);
  }
}

async function migrateIncentivePayoutIndexes() {
  const collection = IncentivePayout.collection;
  let indexes: any[];
  try {
    indexes = await collection.indexes();
  } catch (error: any) {
    if (error?.code !== 26 && error?.codeName !== "NamespaceNotFound") throw error;
    indexes = [];
  }
  const duplicateUnlockSources = await collection.aggregate([
    { $match: { rangeUnlockEarningId: { $type: "objectId" } } },
    { $group: { _id: "$rangeUnlockEarningId", ids: { $push: "$_id" }, count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
  ]).toArray();
  if (duplicateUnlockSources.length) {
    throw new Error(`Cannot enforce one payout per Range Unlock earning: ${duplicateUnlockSources.length} earning(s) already have multiple payout records. Resolve manually: ${duplicateUnlockSources.map((x: any) => `${x._id}=[${x.ids.join(",")}]`).join("; ")}`);
  }
  const plan = planIncentivePayoutIndexMigration(indexes);
  for (const indexName of plan.dropIndexNames) {
    await collection.dropIndex(indexName);
    console.info(`Dropped the exact legacy unique IncentivePayout ${indexName} index before replacing it with source-specific partial unique indexes`);
  }
}

async function migrateRideAdjustmentIndexes() {
  const collection = CaptainRideEarningAdjustment.collection;
  let indexes: any[];
  try {
    indexes = await collection.indexes();
  } catch (error: any) {
    if (error?.code !== 26 && error?.codeName !== "NamespaceNotFound") throw error;
    indexes = [];
  }

  const duplicatesByDispute = await collection.aggregate([
    { $group: { _id: "$disputeId", ids: { $push: "$_id" }, count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
  ]).toArray();
  if (duplicatesByDispute.length) {
    throw new Error(`Cannot enforce one financial adjustment per Ride dispute: ${duplicatesByDispute.length} dispute(s) already have multiple adjustments. Resolve manually before migration: ${duplicatesByDispute.map((x: any) => `${x._id}=[${x.ids.join(",")}]`).join("; ")}`);
  }

  const duplicateIdempotencyKeys = await collection.aggregate([
    { $match: { idempotencyKey: { $type: "string" } } },
    { $group: { _id: "$idempotencyKey", ids: { $push: "$_id" }, count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
  ]).toArray();
  if (duplicateIdempotencyKeys.length) {
    throw new Error(`Cannot enforce unique financial-adjustment idempotency keys: ${duplicateIdempotencyKeys.length} duplicate key(s) already exist. Resolve manually before migration: ${duplicateIdempotencyKeys.map((x: any) => `${x._id}=[${x.ids.join(",")}]`).join("; ")}`);
  }

  const plan = planRideAdjustmentIndexMigration(indexes);
  for (const indexName of plan.dropIndexNames) {
    await collection.dropIndex(indexName);
    console.info(`Dropped the exact standard legacy financial-adjustment index ${indexName}`);
  }
}

try {
  await connectDatabase();
  await migrateRideQuoteTtlIndex();
  await migrateRideAdjustmentIndexes();
  await migrateIncentivePayoutIndexes();

  // Preflight before building the unique partial index. Never choose a winner
  // automatically if legacy data already contains multiple active rides.
  const duplicates = await RideBooking.aggregate([
    { $match: { status: { $in: ACTIVE } } },
    { $group: { _id: "$customerId", rides: { $push: "$_id" }, count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
  ]);
  if (duplicates.length) {
    throw new Error(`Cannot enable one-active-Ride index: ${duplicates.length} Customer(s) have multiple active Bike Rides. Resolve these records manually first: ${duplicates.map((x: any) => `${x._id}=[${x.rides.join(",")}]`).join("; ")}`);
  }

  await RideBooking.updateMany({ status: { $in: TERMINAL } }, { $unset: { activeCustomerKey: "" } });
  await RideBooking.updateMany({ status: { $in: ACTIVE } }, [
    { $set: { activeCustomerKey: { $toString: "$customerId" } } },
  ]);

  const results = await Promise.all(mongoose.modelNames().map(async (name) => {
    await mongoose.model(name).createIndexes();
    return name;
  }));
  console.info(`Ensured indexes for ${results.length} models: ${results.join(", ")}`);
  const finalQuoteIndexes = await RideQuote.collection.indexes();
  console.info("Verified RideQuote indexes:", finalQuoteIndexes.filter((index: any) => Object.entries(index.key ?? {}).length === 1 && Object.entries(index.key ?? {})[0]?.[0] === "expiresAt"));
} finally {
  await disconnectDatabase();
}
