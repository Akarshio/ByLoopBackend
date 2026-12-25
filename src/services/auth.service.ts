import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import axios from "axios";
import { env } from "../config/env.js";
import { hashOtp, randomOtp, safeEqualHex, sha256 } from "../lib/crypto.js";
import { HttpError } from "../lib/errors.js";
import { AdminUser, AuthSession, Captain, Customer, OtpSession, RestaurantStaff, type Role } from "../models/index.js";

const PHONE = /^[6-9]\d{9}$/;
const APP_ROLE: Record<string, Role[]> = {
  BYLOOP_USER: ["CUSTOMER"], BYLOOP_CAPTAIN: ["CAPTAIN"], BYLOOP_RESTAURANT: ["RESTAURANT_OWNER", "RESTAURANT_MANAGER"], BYLOOP_WEB: ["CUSTOMER", "ADMIN"],
};
const normalizePhone = (value: unknown) => {
  const phone = String(value ?? "").replace(/^\+91/, "").replace(/[\s-]/g, "").trim();
  if (!PHONE.test(phone)) throw new HttpError(400, "Enter a valid 10-digit Indian mobile number", "INVALID_PHONE");
  return phone;
};
const normalizeRole = (value: unknown): Role => {
  const role = String(value ?? "CUSTOMER").toUpperCase() as Role;
  if (!["CUSTOMER", "CAPTAIN", "RESTAURANT_OWNER", "RESTAURANT_MANAGER", "ADMIN"].includes(role)) throw new HttpError(400, "Invalid application role", "INVALID_ROLE");
  return role;
};
const normalizeApp = (value: unknown) => {
  const appId = String(value ?? "BYLOOP_USER").toUpperCase();
  if (!APP_ROLE[appId]) throw new HttpError(400, "Invalid application identity", "INVALID_APP_ID");
  return appId;
};

async function sendFast2Sms(phone: string, otp: string): Promise<void> {
  if (!env.fast2SmsApiKey) throw new HttpError(503, "OTP delivery is not configured", "OTP_DELIVERY_UNAVAILABLE");
  const response = await axios.post("https://www.fast2sms.com/dev/otp/send", {
    mobile: phone,
    ...(env.fast2SmsOtpId ? { otp_id: env.fast2SmsOtpId } : {}),
    otp_expiry: Math.max(1, Math.ceil(env.otpTtlSeconds / 60)),
    otp_length: 4,
    otp,
  }, { headers: { Authorization: env.fast2SmsApiKey, "Content-Type": "application/json" }, timeout: 10000 });
  if (response.data?.return === false) throw new HttpError(502, "SMS provider rejected the OTP request", "OTP_PROVIDER_REJECTED");
}

export async function sendOtp(input: { phone: unknown; role?: unknown; appId?: unknown }) {
  const phone = normalizePhone(input.phone);
  const role = normalizeRole(input.role);
  const appId = normalizeApp(input.appId);
  if (!APP_ROLE[appId]?.includes(role)) throw new HttpError(403, "This role cannot sign in through this application", "APP_ROLE_MISMATCH");

  const now = new Date();
  const existing = await OtpSession.findOne({ phone, role });
  if (existing && existing.consumedAt == null && existing.expiresAt > now) {
    const waitMs = env.otpCooldownSeconds * 1000 - (now.getTime() - existing.lastSentAt.getTime());
    if (waitMs > 0) throw new HttpError(429, `Please wait ${Math.ceil(waitMs / 1000)} seconds before requesting another OTP`, "OTP_COOLDOWN", { retryAfterSeconds: Math.ceil(waitMs / 1000) });
  }

  const otp = randomOtp();
  const requestId = crypto.randomUUID();
  const expiresAt = new Date(now.getTime() + env.otpTtlSeconds * 1000);
  const otpHash = hashOtp(phone, role, otp);
  // Reserve the OTP record before calling the provider; unique phone+role prevents concurrent active sessions.
  await OtpSession.findOneAndUpdate({ phone, role }, { $set: { otpHash, requestId, expiresAt, lastSentAt: now, attempts: 0, consumedAt: null } }, { upsert: true, new: true, setDefaultsOnInsert: true });

  if (env.nodeEnv === "production") {
    try { await sendFast2Sms(phone, otp); }
    catch (error) {
      if (error instanceof HttpError) throw error;
      const status = (error as { response?: { status?: number } })?.response?.status;
      if (status && status >= 400 && status < 500 && status !== 408 && status !== 429) throw new HttpError(502, "SMS provider rejected the OTP request", "OTP_PROVIDER_REJECTED");
      // Ambiguous timeout/5xx does not expose the OTP or roll back the hash; user may retry after cooldown.
      throw new HttpError(503, "OTP delivery could not be confirmed. Please retry after the cooldown.", "OTP_DELIVERY_UNCONFIRMED");
    }
  }

  return {
    phone, role, expiresInSeconds: env.otpTtlSeconds, resendAfterSeconds: env.otpCooldownSeconds,
    ...(env.nodeEnv !== "production" ? { developmentOtp: otp } : {}),
  };
}

async function resolvePrincipal(phone: string, role: Role) {
  if (role === "CUSTOMER") {
    let customer = await Customer.findOne({ phone });
    if (!customer) customer = await Customer.create({ phone, name: "", active: true });
    if (!customer.active) throw new HttpError(403, "Customer account is inactive", "ACCOUNT_INACTIVE");
    return { id: String(customer._id), restaurantId: undefined, outletIds: [] as string[] };
  }
  if (role === "CAPTAIN") {
    const captain = await Captain.findOne({ phone });
    if (!captain || captain.status !== "ACTIVE") throw new HttpError(403, "Captain account is not active", "CAPTAIN_NOT_ACTIVE");
    return { id: String(captain._id), restaurantId: undefined, outletIds: [] as string[] };
  }
  if (role === "RESTAURANT_OWNER" || role === "RESTAURANT_MANAGER") {
    const staff = await RestaurantStaff.findOne({ phone, role, active: true });
    if (!staff) throw new HttpError(403, "Restaurant staff account is not active", "RESTAURANT_STAFF_NOT_ACTIVE");
    return { id: String(staff._id), restaurantId: String(staff.restaurantId), outletIds: staff.outletIds.map(String) };
  }
  const admin = await AdminUser.findOne({ phone, active: true });
  if (!admin) throw new HttpError(403, "Admin account is not active", "ADMIN_NOT_ACTIVE");
  return { id: String(admin._id), restaurantId: undefined, outletIds: [] as string[] };
}

function issueAccessToken(input: { principalId: string; role: Role; appId: string; sessionId: string; restaurantId?: string; outletIds?: string[] }) {
  if (!env.jwtAccessSecret || env.jwtAccessSecret.length < 32) throw new HttpError(503, "JWT access secret is not configured", "AUTH_NOT_CONFIGURED");
  return jwt.sign({ typ: "access", role: input.role, appId: input.appId, sid: input.sessionId, restaurantId: input.restaurantId, outletIds: input.outletIds }, env.jwtAccessSecret, { subject: input.principalId, expiresIn: env.jwtAccessTtl as jwt.SignOptions["expiresIn"] });
}

async function createSession(principal: { id: string; restaurantId?: string; outletIds?: string[] }, role: Role, appId: string, deviceId?: string) {
  const refreshToken = crypto.randomBytes(48).toString("base64url");
  const createdAt = new Date();
  const absoluteDays = role === "CUSTOMER" && appId === "BYLOOP_USER" ? 365 : env.refreshTokenTtlDays;
  const expiresAt = new Date(createdAt.getTime() + absoluteDays * 24 * 60 * 60 * 1000);
  const session = await AuthSession.create({ principalId: principal.id, role, appId, deviceId: deviceId || null, restaurantId: principal.restaurantId ?? null, refreshTokenHash: sha256(refreshToken), expiresAt, createdAt });
  const accessToken = issueAccessToken({ principalId: principal.id, role, appId, sessionId: String(session._id), restaurantId: principal.restaurantId, outletIds: principal.outletIds });
  return { accessToken, refreshToken, expiresIn: env.jwtAccessTtl, refreshExpiresAt: expiresAt.toISOString(), sessionId: String(session._id), sessionCreatedAt: createdAt.toISOString(), role, principalId: principal.id, restaurantId: principal.restaurantId ?? null, outletIds: principal.outletIds ?? [] };
}

export async function verifyOtp(input: { phone: unknown; otp: unknown; role?: unknown; appId?: unknown; deviceId?: unknown }) {
  const phone = normalizePhone(input.phone);
  const role = normalizeRole(input.role);
  const appId = normalizeApp(input.appId);
  if (!APP_ROLE[appId]?.includes(role)) throw new HttpError(403, "This role cannot sign in through this application", "APP_ROLE_MISMATCH");
  const otp = String(input.otp ?? "").trim();
  if (!/^\d{4}$/.test(otp)) throw new HttpError(400, "OTP must be exactly four numeric digits", "INVALID_OTP_FORMAT");

  const session = await OtpSession.findOne({ phone, role, expiresAt: { $gt: new Date() }, consumedAt: null, attempts: { $lt: env.otpMaxAttempts } });
  if (!session) throw new HttpError(400, "OTP is invalid or expired. Request a new OTP.", "OTP_INVALID_OR_EXPIRED");
  const suppliedHash = hashOtp(phone, role, otp);
  if (!safeEqualHex(session.otpHash, suppliedHash)) {
    await OtpSession.updateOne({ _id: session._id, consumedAt: null }, { $inc: { attempts: 1 } });
    throw new HttpError(400, "Incorrect OTP", "OTP_INCORRECT");
  }
  const consumed = await OtpSession.updateOne({ _id: session._id, otpHash: suppliedHash, consumedAt: null, expiresAt: { $gt: new Date() }, attempts: { $lt: env.otpMaxAttempts } }, { $set: { consumedAt: new Date() } });
  if (consumed.modifiedCount !== 1) throw new HttpError(409, "OTP was already used. Request a new OTP.", "OTP_ALREADY_USED");

  const principal = await resolvePrincipal(phone, role);
  return createSession(principal, role, appId, String(input.deviceId ?? "").slice(0, 128));
}

function encryptRefreshToken(value: string): string {
  const key = crypto.createHash("sha256").update(env.jwtAccessSecret).digest();
  const iv = crypto.randomBytes(12); const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64url");
}
function decryptRefreshToken(value: string): string {
  const raw = Buffer.from(value, "base64url"); const key = crypto.createHash("sha256").update(env.jwtAccessSecret).digest();
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
}

export async function refreshSession(refreshToken: string) {
  const normalized = String(refreshToken ?? "").trim();
  if (normalized.length < 30) throw new HttpError(401, "Invalid refresh token", "INVALID_REFRESH_TOKEN");
  const tokenHash = sha256(normalized); const now = new Date();
  let session = await AuthSession.findOne({ refreshTokenHash: tokenHash, revokedAt: null, expiresAt: { $gt: now } });
  let nextRefresh: string;
  if (session) {
    nextRefresh = crypto.randomBytes(48).toString("base64url");
    const graceUntil = new Date(now.getTime() + 60_000);
    const updated = await AuthSession.updateOne(
      { _id: session._id, refreshTokenHash: tokenHash, revokedAt: null, expiresAt: { $gt: now } },
      { $set: { previousRefreshTokenHash: tokenHash, previousRefreshUntil: graceUntil, rotatedRefreshTokenCipher: encryptRefreshToken(nextRefresh), refreshTokenHash: sha256(nextRefresh), lastUsedAt: now } },
    );
    if (updated.modifiedCount !== 1) {
      session = await AuthSession.findOne({ previousRefreshTokenHash: tokenHash, previousRefreshUntil: { $gt: new Date() }, revokedAt: null, expiresAt: { $gt: new Date() } });
      if (!session?.rotatedRefreshTokenCipher) throw new HttpError(409, "Refresh token rotation conflicted; retry with the current session token", "REFRESH_TOKEN_ROTATION_CONFLICT");
      nextRefresh = decryptRefreshToken(session.rotatedRefreshTokenCipher);
    }
  } else {
    session = await AuthSession.findOne({ previousRefreshTokenHash: tokenHash, previousRefreshUntil: { $gt: now }, revokedAt: null, expiresAt: { $gt: now } });
    if (!session?.rotatedRefreshTokenCipher) throw new HttpError(401, "Refresh token is invalid or expired", "INVALID_REFRESH_TOKEN");
    nextRefresh = decryptRefreshToken(session.rotatedRefreshTokenCipher);
  }
  const role = session.role as Role;
  let outletIds: string[] = [];
  if (role === "RESTAURANT_OWNER" || role === "RESTAURANT_MANAGER") {
    const staff = await RestaurantStaff.findById(session.principalId);
    if (!staff || !staff.active) throw new HttpError(403, "Restaurant staff account is inactive", "ACCOUNT_INACTIVE");
    outletIds = staff.outletIds.map(String);
  }
  const accessToken = issueAccessToken({ principalId: String(session.principalId), role, appId: session.appId, sessionId: String(session._id), restaurantId: session.restaurantId ? String(session.restaurantId) : undefined, outletIds });
  return { accessToken, refreshToken: nextRefresh, expiresIn: env.jwtAccessTtl, refreshExpiresAt: session.expiresAt.toISOString(), sessionId: String(session._id), sessionCreatedAt: session.createdAt.toISOString(), role, principalId: String(session.principalId), restaurantId: session.restaurantId ? String(session.restaurantId) : null, outletIds };
}

export async function logoutSession(refreshToken: string) {
  if (!refreshToken) return;
  await AuthSession.updateOne({ $or: [{ refreshTokenHash: sha256(String(refreshToken)) }, { previousRefreshTokenHash: sha256(String(refreshToken)) }] }, { $set: { revokedAt: new Date() } });
}
