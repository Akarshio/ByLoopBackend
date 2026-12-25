import crypto from "node:crypto";
import { env } from "../config/env.js";

export const randomOtp = (): string => crypto.randomInt(0, 10000).toString().padStart(4, "0");
export const secureCode = (): string => crypto.randomInt(0, 10000).toString().padStart(4, "0");
export const sha256 = (value: string): string => crypto.createHash("sha256").update(value).digest("hex");
export const hashOtp = (phone: string, role: string, otp: string): string => {
  if (!env.otpPepper) throw new Error("OTP_PEPPER is not configured");
  return crypto.createHmac("sha256", env.otpPepper).update(`${phone}:${role}:${otp}`).digest("hex");
};
export const safeEqualHex = (a: string, b: string): boolean => {
  if (!/^[a-f0-9]{64}$/i.test(a) || !/^[a-f0-9]{64}$/i.test(b)) return false;
  return crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
};
export const signatureHex = (secret: string, body: Buffer | string): string =>
  crypto.createHmac("sha256", secret).update(body).digest("hex");
export const verifyHmac = (secret: string, body: Buffer | string, supplied: string): boolean => {
  const expected = signatureHex(secret, body);
  if (!/^[a-f0-9]+$/i.test(supplied) || supplied.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(supplied, "hex"));
};
