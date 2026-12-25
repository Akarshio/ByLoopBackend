import mongoose from "mongoose";
import { env } from "../config/env.js";

mongoose.set("strictQuery", true);

export async function connectDatabase(): Promise<void> {
  await mongoose.connect(env.mongoUri, {
    autoIndex: env.nodeEnv !== "production",
    maxPoolSize: 30,
    minPoolSize: 2,
    serverSelectionTimeoutMS: 10000,
  });
  console.info(`[DB] Connected to MongoDB database: ${mongoose.connection.name}`);
}

export async function disconnectDatabase(): Promise<void> {
  await mongoose.disconnect();
}
