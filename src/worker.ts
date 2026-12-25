import { connectDatabase } from "./db/connection.js";
import { env } from "./config/env.js";
import { runDurableWorker, stopDurableWorker } from "./workers/durable.worker.js";

async function start() {
  if (!env.mongoUri) throw new Error("MONGODB_URI is required for the durable worker");
  await connectDatabase();
  console.info("[BYLOOP WORKER] connected; processing durable jobs");
  await runDurableWorker();
}
async function shutdown(signal: string) {
  console.info(`[BYLOOP WORKER] ${signal} received`);
  stopDurableWorker();
  setTimeout(() => process.exit(0), 500).unref();
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
start().catch((error) => { console.error("[BYLOOP WORKER] startup failed", error); process.exit(1); });
