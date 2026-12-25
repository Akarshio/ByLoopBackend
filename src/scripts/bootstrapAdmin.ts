import { env } from "../config/env.js";
import { connectDatabase, disconnectDatabase } from "../db/connection.js";
import { AdminUser } from "../models/index.js";

const phone = String(process.env.BOOTSTRAP_ADMIN_PHONE ?? "").trim();
const name = String(process.env.BOOTSTRAP_ADMIN_NAME ?? "ByLoop Admin").trim();
if (!/^[6-9]\d{9}$/.test(phone)) throw new Error("Set BOOTSTRAP_ADMIN_PHONE to the approved 10-digit Indian admin number");
if (env.nodeEnv === "production" && process.env.ALLOW_ADMIN_BOOTSTRAP !== "true") throw new Error("Production bootstrap requires an explicit ALLOW_ADMIN_BOOTSTRAP=true one-time approval");
try {
  await connectDatabase();
  const admin = await AdminUser.findOneAndUpdate({ phone }, { $set: { phone, name, active: true } }, { upsert: true, new: true, setDefaultsOnInsert: true });
  console.info(`Admin account ready for phone ${phone}; ID ${admin._id}. OTP sign-in still requires configured SMS.`);
} finally { await disconnectDatabase(); }
