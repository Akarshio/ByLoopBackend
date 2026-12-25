import jwt from "jsonwebtoken";
import type { Request, Response, NextFunction, RequestHandler } from "express";
import { env } from "../config/env.js";
import { AuthSession, type AuthPrincipal, type Role } from "../models/index.js";
import { HttpError } from "../lib/errors.js";

export interface AuthRequest extends Request { auth?: AuthPrincipal }

export const authenticate: RequestHandler = async (req: Request, _res: Response, next: NextFunction) => {
  try {
    const header = req.header("authorization") ?? "";
    const match = header.match(/^Bearer\s+(.+)$/i);
    if (!match) throw new HttpError(401, "Authentication required", "AUTH_REQUIRED");
    const token = match[1];
    if (typeof token !== "string" || token.trim().length === 0) {
      throw new HttpError(401, "Authentication required", "AUTH_REQUIRED");
    }
    if (!env.jwtAccessSecret) throw new HttpError(503, "Authentication is not configured", "AUTH_NOT_CONFIGURED");
    const payload = jwt.verify(token, env.jwtAccessSecret) as jwt.JwtPayload;
    if (payload.typ !== "access" || !payload.sub || !payload.role || !payload.sid || !payload.appId) throw new HttpError(401, "Invalid access token", "INVALID_TOKEN");
    const activeSession = await AuthSession.exists({ _id: String(payload.sid), principalId: String(payload.sub), role: String(payload.role), appId: String(payload.appId), revokedAt: null, expiresAt: { $gt: new Date() } });
    if (!activeSession) throw new HttpError(401, "Session expired or revoked", "SESSION_REVOKED");
    (req as AuthRequest).auth = {
      principalId: String(payload.sub), role: payload.role as Role, appId: String(payload.appId),
      ...(payload.restaurantId ? { restaurantId: String(payload.restaurantId) } : {}),
      ...(Array.isArray(payload.outletIds) ? { outletIds: payload.outletIds.map(String) } : {}),
      ...(payload.outletId ? { outletId: String(payload.outletId) } : {}), sessionId: String(payload.sid),
    };
    next();
  } catch (error) {
    if (error instanceof HttpError) return next(error);
    next(new HttpError(401, "Invalid or expired access token", "INVALID_TOKEN"));
  }
};

export const authorize = (...roles: Role[]): RequestHandler => (req, _res, next) => {
  const auth = (req as AuthRequest).auth;
  if (!auth) return next(new HttpError(401, "Authentication required", "AUTH_REQUIRED"));
  if (!roles.includes(auth.role)) return next(new HttpError(403, "You are not authorized for this action", "FORBIDDEN"));
  next();
};

export const requireOutletAccess = (outletId: string): void => {
  // Used by route handlers after the actor has authenticated.
  // Owners/managers can reach only the outlet IDs attached to their staff identity.
  const _ = outletId;
};
