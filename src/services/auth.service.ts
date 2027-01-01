import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import axios from "axios";
import { env } from "../config/env.js";
import { hashOtp, randomOtp, safeEqualHex, sha256 } from "../lib/crypto.js";
import { HttpError } from "../lib/errors.js";
import { AdminUser, AuthSession, Captain, Customer, OtpSession, OnboardingApplication, OnboardingAuthSession, Restaurant, RestaurantStaff, RestaurantManagerAudit, type Role, type OnboardingRole } from "../models/index.js";
import { getAuthorizedRestaurantOutletIds } from "./restaurantAccess.service.js";
import { isCanonicalIdentityActive, listActiveManagerMembershipsByPhone, normalizeIndianPhone } from "./restaurantIdentity.service.js";
import { recordManagerLogin } from "./managerManagement.service.js";

const APP_ROLE: Record<string, Role[]> = {
  BYLOOP_USER: ["CUSTOMER"], BYLOOP_CAPTAIN: ["CAPTAIN"], BYLOOP_RESTAURANT: ["RESTAURANT_OWNER", "RESTAURANT_MANAGER"], BYLOOP_WEB: ["CUSTOMER", "ADMIN"],
};
const normalizePhone = normalizeIndianPhone;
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

async function findLatestOnboardingApplication(phone: string, role: OnboardingRole) {
  return OnboardingApplication.findOne({ phone, role }).sort({ createdAt: -1 }).lean();
}

async function assertRestaurantOwnerOtpEligibility(phone: string) {
  const owner = await RestaurantStaff.findOne({ phone, role: "RESTAURANT_OWNER" });
  if (owner?.active) {
    const restaurant = await Restaurant.findOne({ _id: owner.restaurantId, active: true }).select("_id");
    if (restaurant) return;
    throw new HttpError(403, "This Restaurant Owner account is not currently active", "RESTAURANT_INACTIVE");
  }

  // A phone number already represented by a Manager membership must never be
  // converted into the Owner onboarding path by switching the login selector.
  // This includes inactive/removed historical memberships; Admin must explicitly
  // resolve those memberships before a distinct Owner application can be made.
  const managerMembership = await RestaurantStaff.findOne({ phone, role: "RESTAURANT_MANAGER" }).select("_id");
  const managerAudit = managerMembership ? null : await RestaurantManagerAudit.findOne({ managerPhone: phone }).select("_id");
  if (managerMembership || managerAudit) {
    throw new HttpError(403, "This number is registered for Restaurant Manager access. Use the Manager login option or contact the Restaurant Owner.", "NO_ACTIVE_RESTAURANT_ACCESS");
  }

  const application = await findLatestOnboardingApplication(phone, "RESTAURANT");
  if (owner) {
    const matchesProvisionedOwner = application?.provisionedPrincipalId && String(application.provisionedPrincipalId) === String(owner._id);
    if (!matchesProvisionedOwner || application?.status !== "APPROVED") {
      throw new HttpError(403, "This Restaurant Owner account is not active", "RESTAURANT_STAFF_NOT_ACTIVE");
    }
  } else if (["APPROVED", "ACTIVE"].includes(String(application?.status))) {
    throw new HttpError(409, "The approved Restaurant Owner record is not available yet. Contact ByLoop support.", "ONBOARDING_ACCOUNT_STATE_MISMATCH");
  }
  // No Owner account and no already-approved application means this is a
  // prospective applicant. OTP verification may issue only restricted access.
}

async function assertRestaurantManagerOtpEligibility(phone: string) {
  // This lookup validates the linked canonical account AND the active membership
  // before any OTP record is created or any provider is called.
  const resolved = await listActiveManagerMembershipsByPhone(phone);
  const activeRestaurants = await Restaurant.find({ _id: { $in: resolved.memberships.map(item => item.restaurantId) }, active: true }).select("_id").lean();
  const activeIds = new Set(activeRestaurants.map(item => String(item._id)));
  const eligibleMemberships = await Promise.all(resolved.memberships.filter(item => activeIds.has(String(item.restaurantId))).map(async item => ({
    membership: item, activeOutlets: await getAuthorizedRestaurantOutletIds(item as any),
  })));
  if (!eligibleMemberships.some(item => item.activeOutlets.length > 0)) {
    throw new HttpError(403, "No active Restaurant Owner or Manager access exists for this phone number", "NO_ACTIVE_RESTAURANT_ACCESS");
  }
}

export async function sendOtp(input: { phone: unknown; role?: unknown; appId?: unknown }) {
  const phone = normalizePhone(input.phone);
  const role = normalizeRole(input.role);
  const appId = normalizeApp(input.appId);
  if (!APP_ROLE[appId]?.includes(role)) throw new HttpError(403, "This role cannot sign in through this application", "APP_ROLE_MISMATCH");
  if (appId === "BYLOOP_RESTAURANT" && role === "RESTAURANT_OWNER") {
    await assertRestaurantOwnerOtpEligibility(phone);
  } else if (appId === "BYLOOP_RESTAURANT" && role === "RESTAURANT_MANAGER") {
    await assertRestaurantManagerOtpEligibility(phone);
  }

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
  // Reserve the OTP record only after restaurant membership preflight succeeds.
  await OtpSession.findOneAndUpdate({ phone, role }, { $set: { otpHash, requestId, expiresAt, lastSentAt: now, attempts: 0, consumedAt: null } }, { upsert: true, new: true, setDefaultsOnInsert: true });

  if (env.nodeEnv === "production") {
    try { await sendFast2Sms(phone, otp); }
    catch (error) {
      if (error instanceof HttpError) throw error;
      const status = (error as { response?: { status?: number } })?.response?.status;
      if (status && status >= 400 && status < 500 && status !== 408 && status !== 429) throw new HttpError(502, "SMS provider rejected the OTP request", "OTP_PROVIDER_REJECTED");
      throw new HttpError(503, "OTP delivery could not be confirmed. Please retry after the cooldown.", "OTP_DELIVERY_UNCONFIRMED");
    }
  }

  return {
    phone, role, expiresInSeconds: env.otpTtlSeconds, resendAfterSeconds: env.otpCooldownSeconds,
    ...(env.nodeEnv !== "production" ? { developmentOtp: otp } : {}),
  };
}

async function getManagerWorkspaces(userId: string) {
  const memberships = await RestaurantStaff.find({ userId, role: "RESTAURANT_MANAGER", active: true }).lean();
  if (!memberships.length) throw new HttpError(403, "No active Restaurant Owner or Manager access exists for this phone number", "NO_ACTIVE_RESTAURANT_ACCESS");
  const restaurants = await Restaurant.find({ _id: { $in: memberships.map(item => item.restaurantId) }, active: true }).select("_id name").lean();
  const restaurantMap = new Map(restaurants.map(item => [String(item._id), item]));
  const workspaces = [];
  for (const membership of memberships) {
    const restaurant = restaurantMap.get(String(membership.restaurantId));
    if (!restaurant) continue;
    const outletIds = await getAuthorizedRestaurantOutletIds(membership as any);
    // Workspaces without an active assigned outlet are not operable and must
    // not be offered as selectable login destinations.
    if (outletIds.length) workspaces.push({
      membershipId: String(membership._id), restaurantId: String(membership.restaurantId),
      restaurantName: restaurant.name, role: "RESTAURANT_MANAGER",
      outletIds, permissions: membership.permissions ?? {}, generation: membership.membershipGeneration,
    });
  }
  if (!workspaces.length) throw new HttpError(403, "No active Restaurant Owner or Manager access exists for this phone number", "NO_ACTIVE_RESTAURANT_ACCESS");
  return workspaces;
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
    if (!captain || captain.status !== "ACTIVE" || !captain.verifiedAt) throw new HttpError(403, "Captain account is not active", "CAPTAIN_NOT_ACTIVE");
    return { id: String(captain._id), restaurantId: undefined, outletIds: [] as string[] };
  }
  if (role === "RESTAURANT_OWNER") {
    const owner = await RestaurantStaff.findOne({ phone, role, active: true });
    if (!owner) throw new HttpError(403, "Restaurant staff account is not active", "NO_ACTIVE_RESTAURANT_ACCESS");
    const outletIds = await getAuthorizedRestaurantOutletIds(owner as any);
    if (owner.restaurantWideAccess !== true) await RestaurantStaff.updateOne({ _id: owner._id }, { $set: { restaurantWideAccess: true } });
    return { id: String(owner._id), restaurantId: String(owner.restaurantId), outletIds };
  }
  if (role === "RESTAURANT_MANAGER") {
    const resolved = await listActiveManagerMembershipsByPhone(phone);
    const workspaces = await getManagerWorkspaces(resolved.identity.userId);
    const selected = workspaces.length === 1 ? workspaces[0] : null;
    return {
      id: resolved.identity.userId,
      ...(selected ? { restaurantId: selected.restaurantId, outletIds: selected.outletIds, membershipId: selected.membershipId, membershipGeneration: selected.generation, permissions: selected.permissions } : {}),
      workspaces,
    };
  }
  const admin = await AdminUser.findOne({ phone, active: true });
  if (!admin) throw new HttpError(403, "Admin account is not active", "ADMIN_NOT_ACTIVE");
  return { id: String(admin._id), restaurantId: undefined, outletIds: [] as string[] };
}

function issueAccessToken(input: {
  principalId: string; role: Role; appId: string; sessionId: string; restaurantId?: string;
  outletIds?: string[]; membershipId?: string; membershipGeneration?: string | null; managerAuthVersion?: number;
}) {
  if (!env.jwtAccessSecret || env.jwtAccessSecret.length < 32) throw new HttpError(503, "JWT access secret is not configured", "AUTH_NOT_CONFIGURED");
  return jwt.sign({
    typ: "access", role: input.role, appId: input.appId, sid: input.sessionId,
    restaurantId: input.restaurantId, outletIds: input.outletIds,
    ...(input.membershipId ? { membershipId: input.membershipId } : {}),
    ...(input.membershipGeneration ? { membershipGeneration: input.membershipGeneration } : {}),
    ...(input.managerAuthVersion ? { managerAuthVersion: input.managerAuthVersion } : {}),
  }, env.jwtAccessSecret, { subject: input.principalId, expiresIn: env.jwtAccessTtl as jwt.SignOptions["expiresIn"] });
}

type ManagerWorkspaces = Awaited<ReturnType<typeof getManagerWorkspaces>>;

async function createSession(
  principal: { id: string; restaurantId?: string; outletIds?: string[]; membershipId?: string; membershipGeneration?: string | null; permissions?: Record<string, boolean>; workspaces?: ManagerWorkspaces },
  role: Role,
  appId: string,
  deviceId?: string,
) {
  const refreshToken = crypto.randomBytes(48).toString("base64url");
  const createdAt = new Date();
  const absoluteDays = role === "CUSTOMER" && appId === "BYLOOP_USER" ? 365 : env.refreshTokenTtlDays;
  const expiresAt = new Date(createdAt.getTime() + absoluteDays * 24 * 60 * 60 * 1000);
  const session = await AuthSession.create({
    principalId: principal.id, role, appId, deviceId: deviceId || null,
    restaurantId: principal.restaurantId ?? null, membershipId: principal.membershipId ?? null,
    membershipGeneration: principal.membershipGeneration ?? null,
    managerAuthVersion: role === "RESTAURANT_MANAGER" ? 1 : null,
    refreshTokenHash: sha256(refreshToken), expiresAt, createdAt,
  });
  const accessToken = issueAccessToken({
    principalId: principal.id, role, appId, sessionId: String(session._id),
    restaurantId: principal.restaurantId, outletIds: principal.outletIds,
    membershipId: principal.membershipId, membershipGeneration: principal.membershipGeneration,
    managerAuthVersion: role === "RESTAURANT_MANAGER" ? 1 : undefined,
  });
  return {
    accessToken, refreshToken, expiresIn: env.jwtAccessTtl, refreshExpiresAt: expiresAt.toISOString(),
    sessionId: String(session._id), sessionCreatedAt: createdAt.toISOString(), role,
    principalId: principal.id, restaurantId: principal.restaurantId ?? null, outletIds: principal.outletIds ?? [],
    ...(principal.membershipId ? { membershipId: principal.membershipId, membershipGeneration: principal.membershipGeneration } : {}),
    ...(role === "RESTAURANT_MANAGER" ? { managerAuthVersion: 1, permissions: principal.permissions ?? {}, restaurantWorkspaces: principal.workspaces ?? [], workspaceSelectionRequired: !principal.membershipId } : {}),
  };
}

function issueOnboardingAccessToken(input: { sessionId: string; role: OnboardingRole; appId: "BYLOOP_CAPTAIN" | "BYLOOP_RESTAURANT" }) {
  if (!env.jwtAccessSecret || env.jwtAccessSecret.length < 32) throw new HttpError(503, "JWT access secret is not configured", "AUTH_NOT_CONFIGURED");
  return jwt.sign({
    typ: "onboarding_access", scope: "BYLOOP_ONBOARDING", role: input.role,
    appId: input.appId, sid: input.sessionId,
  }, env.jwtAccessSecret, { subject: input.sessionId, expiresIn: env.jwtAccessTtl as jwt.SignOptions["expiresIn"] });
}

async function createOnboardingSession(phone: string, role: OnboardingRole, appId: "BYLOOP_CAPTAIN" | "BYLOOP_RESTAURANT", deviceId?: string) {
  const refreshToken = crypto.randomBytes(48).toString("base64url");
  const createdAt = new Date();
  const expiresAt = new Date(createdAt.getTime() + env.onboardingSessionTtlHours * 60 * 60 * 1000);
  const session = await OnboardingAuthSession.create({
    phone, role, appId, deviceId: deviceId || null,
    refreshTokenHash: sha256(refreshToken), expiresAt, createdAt,
  });
  return {
    sessionType: "ONBOARDING" as const,
    accessToken: issueOnboardingAccessToken({ sessionId: String(session._id), role, appId }),
    refreshToken,
    expiresIn: env.jwtAccessTtl,
    refreshExpiresAt: expiresAt.toISOString(),
    sessionId: String(session._id),
    sessionCreatedAt: createdAt.toISOString(),
    role, appId,
  };
}

async function createPostOtpSession(phone: string, role: Role, appId: string, deviceId?: string) {
  if (role === "CAPTAIN") {
    const captain = await Captain.findOne({ phone });
    if (captain?.status === "ACTIVE" && captain.verifiedAt) {
      const principal = { id: String(captain._id), restaurantId: undefined, outletIds: [] as string[] };
      return createSession(principal, role, appId, deviceId);
    }
    if (captain) {
      const application = await findLatestOnboardingApplication(phone, "CAPTAIN");
      const applicationOwnsCaptain = application?.provisionedPrincipalId && String(application.provisionedPrincipalId) === String(captain._id);
      if (captain.status === "PENDING" && applicationOwnsCaptain && ["APPROVED"].includes(String(application?.status))) {
        return createOnboardingSession(phone, "CAPTAIN", "BYLOOP_CAPTAIN", deviceId);
      }
      throw new HttpError(403, "Captain account is not active. Contact ByLoop support for account status.", captain.status === "SUSPENDED" ? "CAPTAIN_SUSPENDED" : "CAPTAIN_NOT_ACTIVE");
    }
    const application = await findLatestOnboardingApplication(phone, "CAPTAIN");
    if (["APPROVED", "ACTIVE"].includes(String(application?.status))) {
      throw new HttpError(409, "The approved Captain record is not available yet. Contact ByLoop support.", "ONBOARDING_ACCOUNT_STATE_MISMATCH");
    }
    return createOnboardingSession(phone, "CAPTAIN", "BYLOOP_CAPTAIN", deviceId);
  }

  if (role === "RESTAURANT_OWNER") {
    const owner = await RestaurantStaff.findOne({ phone, role: "RESTAURANT_OWNER" });
    if (owner?.active) {
      const restaurant = await Restaurant.findOne({ _id: owner.restaurantId, active: true }).select("_id");
      if (!restaurant) throw new HttpError(403, "This Restaurant is not active", "RESTAURANT_INACTIVE");
      const outletIds = await getAuthorizedRestaurantOutletIds(owner as any);
      if (owner.restaurantWideAccess !== true) await RestaurantStaff.updateOne({ _id: owner._id }, { $set: { restaurantWideAccess: true } });
      return createSession({ id: String(owner._id), restaurantId: String(owner.restaurantId), outletIds }, role, appId, deviceId);
    }

    const managerMembership = await RestaurantStaff.findOne({ phone, role: "RESTAURANT_MANAGER" }).select("_id");
    const managerAudit = managerMembership ? null : await RestaurantManagerAudit.findOne({ managerPhone: phone }).select("_id");
    if (managerMembership || managerAudit) {
      throw new HttpError(403, "This number is registered for Restaurant Manager access and cannot use Owner onboarding.", "NO_ACTIVE_RESTAURANT_ACCESS");
    }

    const application = await findLatestOnboardingApplication(phone, "RESTAURANT");
    if (owner) {
      const applicationOwnsOwner = application?.provisionedPrincipalId && String(application.provisionedPrincipalId) === String(owner._id);
      if (applicationOwnsOwner && application?.status === "APPROVED") {
        return createOnboardingSession(phone, "RESTAURANT", "BYLOOP_RESTAURANT", deviceId);
      }
      throw new HttpError(403, "Restaurant Owner account is not active", "RESTAURANT_STAFF_NOT_ACTIVE");
    }
    if (["APPROVED", "ACTIVE"].includes(String(application?.status))) {
      throw new HttpError(409, "The approved Restaurant Owner record is not available yet. Contact ByLoop support.", "ONBOARDING_ACCOUNT_STATE_MISMATCH");
    }
    return createOnboardingSession(phone, "RESTAURANT", "BYLOOP_RESTAURANT", deviceId);
  }

  const principal = await resolvePrincipal(phone, role);
  return createSession(principal, role, appId, deviceId);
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

  const result = await createPostOtpSession(phone, role, appId, String(input.deviceId ?? "").slice(0, 128));
  if (role === "RESTAURANT_MANAGER" && result.role === "RESTAURANT_MANAGER" && !("sessionType" in result) && result.membershipId && result.restaurantId) {
    await recordManagerLogin({ restaurantId: result.restaurantId, membershipId: result.membershipId, userId: result.principalId, sessionId: result.sessionId });
  }
  return result;
}

export async function selectRestaurantWorkspace(sessionId: string, userId: string, membershipId: string) {
  const session = await AuthSession.findOne({ _id: sessionId, principalId: userId, role: "RESTAURANT_MANAGER", appId: "BYLOOP_RESTAURANT", revokedAt: null, expiresAt: { $gt: new Date() } });
  if (!session) throw new HttpError(401, "Restaurant login session is no longer active", "SESSION_REVOKED");
  const membership = await RestaurantStaff.findOne({ _id: membershipId, userId, role: "RESTAURANT_MANAGER", active: true });
  if (!membership || !membership.membershipGeneration) throw new HttpError(403, "This Manager workspace is no longer active", "NO_ACTIVE_RESTAURANT_ACCESS");
  if (!await isCanonicalIdentityActive(userId, membership.userType as any, membership.phone)) throw new HttpError(403, "The linked ByLoop account is no longer active or verified", "IDENTITY_NOT_ELIGIBLE");
  const restaurant = await Restaurant.findOne({ _id: membership.restaurantId, active: true }).select("_id");
  if (!restaurant) throw new HttpError(403, "This restaurant is inactive", "RESTAURANT_INACTIVE");
  const outletIds = await getAuthorizedRestaurantOutletIds(membership as any);
  if (!outletIds.length) throw new HttpError(403, "This Manager has no active assigned outlet", "NO_ACTIVE_RESTAURANT_ACCESS");

  session.restaurantId = membership.restaurantId as any;
  session.membershipId = membership._id as any;
  session.membershipGeneration = membership.membershipGeneration;
  session.lastUsedAt = new Date();
  await session.save();
  const accessToken = issueAccessToken({
    principalId: userId, role: "RESTAURANT_MANAGER", appId: session.appId,
    sessionId: String(session._id), restaurantId: String(membership.restaurantId),
    outletIds, membershipId: String(membership._id), membershipGeneration: membership.membershipGeneration,
    managerAuthVersion: session.managerAuthVersion ?? 1,
  });
  await recordManagerLogin({ restaurantId: String(membership.restaurantId), membershipId: String(membership._id), userId, sessionId: String(session._id) });
  return {
    accessToken, expiresIn: env.jwtAccessTtl, refreshExpiresAt: session.expiresAt.toISOString(),
    sessionId: String(session._id), sessionCreatedAt: session.createdAt.toISOString(), role: "RESTAURANT_MANAGER",
    principalId: userId, restaurantId: String(membership.restaurantId), outletIds,
    membershipId: String(membership._id), membershipGeneration: membership.membershipGeneration,
    managerAuthVersion: 1, permissions: membership.permissions ?? {}, workspaceSelectionRequired: false,
  };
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

export async function refreshOnboardingSession(refreshToken: string) {
  const normalized = String(refreshToken ?? "").trim();
  if (normalized.length < 30) throw new HttpError(401, "Invalid onboarding refresh token", "INVALID_ONBOARDING_REFRESH_TOKEN");
  const tokenHash = sha256(normalized); const now = new Date();
  let session = await OnboardingAuthSession.findOne({ refreshTokenHash: tokenHash, revokedAt: null, expiresAt: { $gt: now } });
  let nextRefresh: string;
  if (session) {
    nextRefresh = crypto.randomBytes(48).toString("base64url");
    const graceUntil = new Date(now.getTime() + 60_000);
    const updated = await OnboardingAuthSession.updateOne(
      { _id: session._id, refreshTokenHash: tokenHash, revokedAt: null, expiresAt: { $gt: now } },
      { $set: { previousRefreshTokenHash: tokenHash, previousRefreshUntil: graceUntil, rotatedRefreshTokenCipher: encryptRefreshToken(nextRefresh), refreshTokenHash: sha256(nextRefresh), lastUsedAt: now } },
    );
    if (updated.modifiedCount !== 1) {
      session = await OnboardingAuthSession.findOne({ previousRefreshTokenHash: tokenHash, previousRefreshUntil: { $gt: new Date() }, revokedAt: null, expiresAt: { $gt: new Date() } });
      if (!session?.rotatedRefreshTokenCipher) throw new HttpError(409, "Onboarding refresh token rotation conflicted; retry with the current session token", "ONBOARDING_REFRESH_ROTATION_CONFLICT");
      nextRefresh = decryptRefreshToken(session.rotatedRefreshTokenCipher);
    }
  } else {
    session = await OnboardingAuthSession.findOne({ previousRefreshTokenHash: tokenHash, previousRefreshUntil: { $gt: now }, revokedAt: null, expiresAt: { $gt: now } });
    if (!session?.rotatedRefreshTokenCipher) throw new HttpError(401, "Onboarding refresh token is invalid or expired", "INVALID_ONBOARDING_REFRESH_TOKEN");
    nextRefresh = decryptRefreshToken(session.rotatedRefreshTokenCipher);
  }
  const role = session.role as OnboardingRole;
  return {
    sessionType: "ONBOARDING" as const,
    accessToken: issueOnboardingAccessToken({ sessionId: String(session._id), role, appId: session.appId as "BYLOOP_CAPTAIN" | "BYLOOP_RESTAURANT" }),
    refreshToken: nextRefresh,
    expiresIn: env.jwtAccessTtl,
    refreshExpiresAt: session.expiresAt.toISOString(),
    sessionId: String(session._id),
    sessionCreatedAt: session.createdAt.toISOString(),
    role, appId: session.appId,
  };
}

export async function logoutOnboardingSession(refreshToken: string) {
  if (!refreshToken) return;
  const tokenHash = sha256(String(refreshToken));
  await OnboardingAuthSession.updateOne(
    { $or: [{ refreshTokenHash: tokenHash }, { previousRefreshTokenHash: tokenHash }] },
    { $set: { revokedAt: new Date() } },
  );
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
  if (role === "RESTAURANT_MANAGER" && Number(session.managerAuthVersion ?? 0) !== 1) {
    await AuthSession.updateOne({ _id: session._id, revokedAt: null }, { $set: { revokedAt: new Date() } });
    throw new HttpError(401, "Manager session must be refreshed after workspace access changed", "SESSION_REVOKED");
  }
  let outletIds: string[] = [];
  let restaurantId: string | undefined = session.restaurantId ? String(session.restaurantId) : undefined;
  let membershipId: string | undefined = session.membershipId ? String(session.membershipId) : undefined;
  let membershipGeneration: string | undefined = session.membershipGeneration ?? undefined;
  let managerPermissions: Record<string, boolean> | undefined;
  let restaurantWorkspaces: any[] | undefined;
  let workspaceSelectionRequired = false;

  if (role === "RESTAURANT_OWNER") {
    const staff = await RestaurantStaff.findById(session.principalId);
    if (!staff || !staff.active || staff.role !== "RESTAURANT_OWNER") throw new HttpError(403, "Restaurant staff account is inactive", "ACCOUNT_INACTIVE");
    outletIds = await getAuthorizedRestaurantOutletIds(staff as any);
    if (!staff.restaurantWideAccess) await RestaurantStaff.updateOne({ _id: staff._id }, { $set: { restaurantWideAccess: true } });
  } else if (role === "RESTAURANT_MANAGER") {
    if (membershipId && restaurantId && membershipGeneration) {
      const membership = await RestaurantStaff.findOne({
        _id: membershipId, userId: String(session.principalId), restaurantId, membershipGeneration,
        role: "RESTAURANT_MANAGER", active: true,
      });
      if (!membership || !await isCanonicalIdentityActive(String(session.principalId), membership.userType as any, membership.phone)) {
        await AuthSession.updateOne({ _id: session._id }, { $set: { revokedAt: new Date() } });
        throw new HttpError(401, "Manager membership was removed or replaced", "MANAGER_ACCESS_REVOKED");
      }
      outletIds = await getAuthorizedRestaurantOutletIds(membership as any);
      if (!outletIds.length) throw new HttpError(403, "This Manager has no active assigned outlet", "NO_ACTIVE_RESTAURANT_ACCESS");
      managerPermissions = membership.permissions ?? {};
    } else {
      const membership = await RestaurantStaff.findOne({ userId: String(session.principalId), role: "RESTAURANT_MANAGER", active: true });
      if (!membership || !await isCanonicalIdentityActive(String(session.principalId), membership.userType as any, membership.phone)) {
        await AuthSession.updateOne({ _id: session._id }, { $set: { revokedAt: new Date() } });
        throw new HttpError(401, "No active Restaurant Manager membership remains", "NO_ACTIVE_RESTAURANT_ACCESS");
      }
      restaurantWorkspaces = await getManagerWorkspaces(String(session.principalId));
      workspaceSelectionRequired = true;
      restaurantId = undefined; membershipId = undefined; membershipGeneration = undefined; outletIds = [];
    }
  }

  const accessToken = issueAccessToken({
    principalId: String(session.principalId), role, appId: session.appId, sessionId: String(session._id),
    restaurantId, outletIds, membershipId, membershipGeneration,
    managerAuthVersion: role === "RESTAURANT_MANAGER" ? 1 : undefined,
  });
  return {
    accessToken, refreshToken: nextRefresh, expiresIn: env.jwtAccessTtl,
    refreshExpiresAt: session.expiresAt.toISOString(), sessionId: String(session._id),
    sessionCreatedAt: session.createdAt.toISOString(), role, principalId: String(session.principalId),
    restaurantId: restaurantId ?? null, outletIds,
    ...(membershipId ? { membershipId, membershipGeneration } : {}),
    ...(role === "RESTAURANT_MANAGER" ? { managerAuthVersion: 1, permissions: managerPermissions ?? {}, restaurantWorkspaces: restaurantWorkspaces ?? [], workspaceSelectionRequired } : {}),
  };
}

export async function logoutSession(refreshToken: string) {
  if (!refreshToken) return;
  await AuthSession.updateOne({ $or: [{ refreshTokenHash: sha256(String(refreshToken)) }, { previousRefreshTokenHash: sha256(String(refreshToken)) }] }, { $set: { revokedAt: new Date() } });
}
