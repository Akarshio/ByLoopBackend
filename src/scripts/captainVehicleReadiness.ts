import mongoose from "mongoose";
import { env } from "../config/env.js";
import { Captain } from "../models/index.js";

async function main() {
  await mongoose.connect(env.mongoUri);
  const [totalActive, bike, scooty, missing, invalid] = await Promise.all([
    Captain.countDocuments({ status: "ACTIVE" }),
    Captain.countDocuments({ status: "ACTIVE", vehicleType: "BIKE" }),
    Captain.countDocuments({ status: "ACTIVE", vehicleType: "SCOOTY" }),
    Captain.countDocuments({ status: "ACTIVE", $or: [{ vehicleType: null }, { vehicleType: { $exists: false } }] }),
    Captain.countDocuments({ status: "ACTIVE", vehicleType: { $exists: true, $nin: [null, "BIKE", "SCOOTY"] } }),
  ]);
  console.log(JSON.stringify({ totalActive, BIKE: bike, SCOOTY: scooty, missingVehicleType: missing, invalidLegacyData: invalid, compatibilityMode: env.captainVehicleCompatibilityMode }, null, 2));
  await mongoose.disconnect();
}
main().catch(async (error) => { console.error(error instanceof Error ? error.message : "Vehicle readiness report failed"); await mongoose.disconnect().catch(() => undefined); process.exitCode = 1; });
