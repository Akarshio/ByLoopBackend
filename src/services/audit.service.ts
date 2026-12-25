import { AuditLog } from "../models/index.js";
import type { AuthPrincipal } from "../models/index.js";
import type { Request } from "express";

export async function audit(req: Request, action: string, entityType?: string, entityId?: string, metadata?: unknown) {
  const auth = (req as Request & { auth?: AuthPrincipal }).auth;
  await AuditLog.create({
    actorId: auth?.principalId ?? null, actorRole: auth?.role ?? "SYSTEM", action,
    entityType, entityId: entityId || undefined,
    ip: req.ip, userAgent: String(req.headers["user-agent"] ?? "").slice(0, 300), metadata,
  });
}
