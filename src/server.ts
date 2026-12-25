import express from "express";
import cors from "cors";
import helmet from "helmet";
import { env, assertProductionSecrets, assertUpstashRedisConfiguration } from "./config/env.js";
import { connectDatabase } from "./db/connection.js";
import { errorHandler } from "./lib/http.js";
import authRoutes from "./routes/auth.routes.js";
import customerRoutes from "./routes/customer.routes.js";
import orderRoutes from "./routes/order.routes.js";
import paymentRoutes from "./routes/payment.routes.js";
import captainRoutes from "./routes/captain.routes.js";
import rideRoutes from "./routes/ride.routes.js";
import complaintRoutes from "./routes/complaint.routes.js";
import adminRoutes from "./routes/admin.routes.js";
import deviceRoutes from "./routes/device.routes.js";
import restaurantRoutes from "./routes/restaurant.routes.js";
import { runDurableWorker, stopDurableWorker } from "./workers/durable.worker.js";
import { globalApiRateLimit, otpRateLimit } from "./middleware/rate-limit.middleware.js";
import { redisService } from "./services/redis.service.js";

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
app.use(cors({
  origin(origin, callback) {
    if (!origin || env.corsOrigins.length === 0 || env.corsOrigins.includes(origin)) return callback(null, true);
    return callback(new Error("Origin is not allowed by CORS"));
  },
  credentials: true,
}));
app.use(express.json({ limit: "2mb", verify: (req, _res, buffer) => { (req as typeof req & { rawBody?: Buffer }).rawBody = Buffer.from(buffer); } }));
app.use(express.urlencoded({ extended: false, limit: "100kb" }));
app.use(globalApiRateLimit);
app.use(["/api/auth/send-otp", "/api/customer/auth/send-otp"], otpRateLimit);
app.get("/health", (_req, res) => res.json({
  success: true,
  service: "byloop-backend",
  timestamp: new Date().toISOString(),
  redis: redisService.getHealthStatus(),
}));
app.get("/ready", (_req, res) => res.json({
  // Preserve the existing MongoDB readiness contract. Redis is optional and
  // must never become a readiness gate for MongoDB-backed business operations.
  success: true,
  database: "connected",
  redis: redisService.getHealthStatus(),
}));
app.use("/api", authRoutes);
app.use("/api", customerRoutes);
app.use("/api", orderRoutes);
app.use("/api", paymentRoutes);
app.use("/api", captainRoutes);
app.use("/api", rideRoutes);
app.use("/api", complaintRoutes);
app.use("/api", adminRoutes);
app.use("/api", deviceRoutes);
app.use("/api", restaurantRoutes);
app.use(errorHandler);

let server: ReturnType<typeof app.listen> | undefined;
async function start() {
  assertProductionSecrets();
  assertUpstashRedisConfiguration();
  await redisService.initialize();
  await connectDatabase();
  server = app.listen(env.port, () => console.info(`[BYLOOP API] listening on ${env.port}`));
  if (env.runWorkerInApi) void runDurableWorker();
  else console.info("[BYLOOP API] durable worker disabled here; run the dedicated worker service.");
}
async function shutdown(signal: string) {
  console.info(`[BYLOOP API] ${signal} received; shutting down`);
  stopDurableWorker();
  if (server) server.close(() => process.exit(0));
  else process.exit(0);
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
start().catch((error) => { console.error("[BYLOOP API] startup failed", error); process.exit(1); });

export default app;
