import jwt from "jsonwebtoken";
import type { Request, Response, NextFunction, RequestHandler } from "express";
import { env } from "../config/env.js";
import { AuthSession, OnboardingAuthSession, RestaurantStaff, RestaurantManagerAudit, type AuthPrincipal, type OnboardingAuthPrincipal, type OnboardingRole, type Role } from "../models/index.js";
import { HttpError } from "../lib/errors.js";
import { isCanonicalIdentityActive } from "../services/restaurantIdentity.service.js";

export interface AuthRequest extends Request { auth?: AuthPrincipal }
export interface OnboardingAuthRequest extends Request { onboardingAuth?: OnboardingAuthPrincipal }

export const authenticate: RequestHandler = async (req: Request, _res: Response, next: NextFunction) => {
  try {
    const header = req.header("authorization") ?? "";
    const match = header.match(/^Bearer\s+(.+)$/i);
    if (!match) throw new HttpError(401, "Authentication required", "AUTH_REQUIRED");
    const token = match[1];
    if (typeof token !== "string" || token.trim().length === 0) throw new HttpError(401, "Authentication required", "AUTH_REQUIRED");
    if (!env.jwtAccessSecret) throw new HttpError(503, "Authentication is not configured", "AUTH_NOT_CONFIGURED");
    const payload = jwt.verify(token, env.jwtAccessSecret) as jwt.JwtPayload;
    if (payload.typ !== "access" || !payload.sub || !payload.role || !payload.sid || !payload.appId) throw new HttpError(401, "Invalid access token", "INVALID_TOKEN");

    const activeSession = await AuthSession.findOne({
      _id: String(payload.sid), principalId: String(payload.sub), role: String(payload.role), appId: String(payload.appId),
      revokedAt: null, expiresAt: { $gt: new Date() },
    }).select("restaurantId membershipId membershipGeneration managerAuthVersion");
    if (!activeSession) throw new HttpError(401, "Session expired or revoked", "SESSION_REVOKED");

    if (payload.role === "RESTAURANT_MANAGER") {
      // Legacy Manager sessions have no versioned restaurant-membership
      // context. Reject and revoke them permanently, even if the same user is
      // later given a fresh Manager membership.
      if (Number(activeSession.managerAuthVersion ?? 0) !== 1 || Number(payload.managerAuthVersion ?? 0) !== 1) {
        await AuthSession.updateOne({ _id: activeSession._id, revokedAt: null }, { $set: { revokedAt: new Date() } });
        throw new HttpError(401, "Manager session must be refreshed after workspace access changed", "SESSION_REVOKED");
      }
      const sessionMembershipId = activeSession.membershipId ? String(activeSession.membershipId) : "";
      const tokenMembershipId = payload.membershipId ? String(payload.membershipId) : "";
      if (sessionMembershipId !== tokenMembershipId) throw new HttpError(401, "Restaurant workspace session changed", "SESSION_REVOKED");
      if (sessionMembershipId) {
        const membershipGeneration = String(activeSession.membershipGeneration ?? "");
        if (!membershipGeneration || String(payload.membershipGeneration ?? "") !== membershipGeneration || String(activeSession.restaurantId ?? "") !== String(payload.restaurantId ?? "")) {
          throw new HttpError(401, "Restaurant workspace session changed", "SESSION_REVOKED");
        }
        const membership = await RestaurantStaff.findOne({
          _id: sessionMembershipId, userId: String(payload.sub), restaurantId: String(activeSession.restaurantId),
          role: "RESTAURANT_MANAGER", membershipGeneration, active: true,
        }).select("_id userType phone");
        if (!membership) throw new HttpError(401, "Manager membership was removed or replaced", "MANAGER_ACCESS_REVOKED");
        const identityActive = await isCanonicalIdentityActive(String(payload.sub), membership.userType as any, membership.phone);
        if (!identityActive) throw new HttpError(403, "The linked ByLoop account is no longer active or verified", "IDENTITY_NOT_ELIGIBLE");
      } else {
        const available = await RestaurantStaff.findOne({ userId: String(payload.sub), role: "RESTAURANT_MANAGER", active: true }).select("_id userType phone");
        if (!available) throw new HttpError(401, "No active Restaurant Manager membership remains", "NO_ACTIVE_RESTAURANT_ACCESS");
        const identityActive = await isCanonicalIdentityActive(String(payload.sub), available.userType as any, available.phone);
        if (!identityActive) throw new HttpError(403, "The linked ByLoop account is no longer active or verified", "IDENTITY_NOT_ELIGIBLE");
      }
    }

    (req as AuthRequest).auth = {
      principalId: String(payload.sub), role: payload.role as Role, appId: String(payload.appId),
      ...(payload.restaurantId ? { restaurantId: String(payload.restaurantId) } : {}),
      ...(Array.isArray(payload.outletIds) ? { outletIds: payload.outletIds.map(String) } : {}),
      ...(payload.outletId ? { outletId: String(payload.outletId) } : {}),
      ...(payload.membershipId ? { membershipId: String(payload.membershipId) } : {}),
      ...(payload.membershipGeneration ? { membershipGeneration: String(payload.membershipGeneration) } : {}),
      ...(payload.role === "RESTAURANT_MANAGER" && !payload.membershipId ? { workspaceSelectionRequired: true } : {}),
      sessionId: String(payload.sid),
    };
    next();
  } catch (error) {
    if (error instanceof HttpError) return next(error);
    next(new HttpError(401, "Invalid or expired access token", "INVALID_TOKEN"));
  }
};

/**
 * Validates the separate, short-lived onboarding credential. It deliberately
 * does not populate `req.auth`, so normal application authorization guards
 * cannot mistake an onboarding session for a Captain/Restaurant session.
 */
export const authenticateOnboarding: RequestHandler = async (req: Request, _res: Response, next: NextFunction) => {
  try {
    const header = req.header("authorization") ?? "";
    const match = header.match(/^Bearer\s+(.+)$/i);
    if (!match || !match[1]?.trim()) throw new HttpError(401, "Onboarding authentication required", "ONBOARDING_AUTH_REQUIRED");
    if (!env.jwtAccessSecret || env.jwtAccessSecret.length < 32) throw new HttpError(503, "Authentication is not configured", "AUTH_NOT_CONFIGURED");

    const payload = jwt.verify(match[1], env.jwtAccessSecret) as jwt.JwtPayload;
    const role = String(payload.role ?? "") as OnboardingRole;
    const expectedApp = role === "CAPTAIN" ? "BYLOOP_CAPTAIN" : role === "RESTAURANT" ? "BYLOOP_RESTAURANT" : "";
    const sessionId = String(payload.sid ?? "");
    if (payload.typ !== "onboarding_access" || payload.scope !== "BYLOOP_ONBOARDING"
      || !payload.sub || !sessionId || String(payload.sub) !== sessionId
      || !expectedApp || payload.appId !== expectedApp) {
      throw new HttpError(401, "Invalid onboarding credential", "INVALID_ONBOARDING_TOKEN");
    }

    const session = await OnboardingAuthSession.findOne({
      _id: sessionId, role, appId: expectedApp, revokedAt: null, expiresAt: { $gt: new Date() },
    }).select("phone role appId");
    if (!session) throw new HttpError(401, "Onboarding session expired or revoked", "ONBOARDING_SESSION_REVOKED");

    if (role === "RESTAURANT") {
      // A number with a Manager membership must never use the Owner verification
      // route, even if the membership was later deactivated or removed.
      const managerMembership = await RestaurantStaff.findOne({ phone: session.phone, role: "RESTAURANT_MANAGER" }).select("_id");
      const managerAudit = managerMembership ? null : await RestaurantManagerAudit.findOne({ managerPhone: session.phone }).select("_id");
      if (managerMembership || managerAudit) {
        await OnboardingAuthSession.updateOne({ _id: session._id, revokedAt: null }, { $set: { revokedAt: new Date() } });
        throw new HttpError(403, "Restaurant Manager accounts cannot use Owner onboarding", "OWNER_ONBOARDING_NOT_ALLOWED");
      }
    }

    await OnboardingAuthSession.updateOne({ _id: session._id, revokedAt: null }, { $set: { lastUsedAt: new Date() } });
    (req as OnboardingAuthRequest).onboardingAuth = {
      phone: String(session.phone), role, appId: expectedApp, sessionId,
    };
    next();
  } catch (error) {
    if (error instanceof HttpError) return next(error);
    next(new HttpError(401, "Invalid or expired onboarding credential", "INVALID_ONBOARDING_TOKEN"));
  }
};

export const authorize = (...roles: Role[]): RequestHandler => (req, _res, next) => {
  const auth = (req as AuthRequest).auth;
  if (!auth) return next(new HttpError(401, "Authentication required", "AUTH_REQUIRED"));
  if (!roles.includes(auth.role)) return next(new HttpError(403, "You are not authorized for this action", "FORBIDDEN"));
  next();
};

export const requireOutletAccess = (outletId: string): void => {
  // Outlet authorization is enforced against the live RestaurantStaff membership
  // by requireRestaurantOutlet/requireOutletByAuth, never by this token hint.
  void outletId;
};
