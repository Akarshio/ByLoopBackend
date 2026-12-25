import crypto from "node:crypto";
import { env } from "../config/env.js";

/** Stable JSON representation so MongoDB field ordering cannot change quote verification. */
export function canonicalizeQuote(value: unknown): string {
  const normalize = (item: any): any => {
    if (item instanceof Date) return item.toISOString();
    if (Array.isArray(item)) return item.map(normalize);
    if (item && typeof item === "object") {
      return Object.fromEntries(Object.keys(item).sort().map((key) => [key, normalize(item[key])]));
    }
    return item;
  };
  return JSON.stringify(normalize(value));
}

function quoteSigningKey(secret = env.jwtAccessSecret): Buffer {
  if (!secret || secret.length < 24) throw new Error("JWT_ACCESS_SECRET must be configured before signing Ride quotes");
  return crypto.createHmac("sha256", secret).update("BYLOOP:RIDE_QUOTE:V1").digest();
}

export function signRideQuote(snapshot: unknown, secret?: string): string {
  return crypto.createHmac("sha256", quoteSigningKey(secret)).update(canonicalizeQuote(snapshot)).digest("hex");
}

export function verifyRideQuote(snapshot: unknown, signature: string, secret?: string): boolean {
  if (!/^[a-f0-9]{64}$/i.test(signature)) return false;
  const expected = Buffer.from(signRideQuote(snapshot, secret), "hex");
  const supplied = Buffer.from(signature, "hex");
  return expected.length === supplied.length && crypto.timingSafeEqual(expected, supplied);
}
