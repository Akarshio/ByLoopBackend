import crypto from "node:crypto";
import type { ClientSession } from "mongoose";
import { AuthSession, Restaurant, RestaurantManagerAudit, RestaurantOutlet, RestaurantStaff } from "../models/index.js";
import { HttpError } from "../lib/errors.js";
import { inTransaction } from "../lib/transaction.js";
import { DEFAULT_MANAGER_PERMISSIONS, normalizeManagerPermissions, type ManagerPermissions } from "../lib/managerPermissions.js";
import { ensureLegacyManagerIdentityAlias, resolveVerifiedByLoopIdentity, type ByLoopIdentityType } from "./restaurantIdentity.service.js";

export type RestaurantOwnerActor = { _id: unknown; restaurantId: unknown; role: string; phone?: string; name?: string };
type ManagerPermissionInput = Partial<Record<keyof ManagerPermissions, boolean>>;

function id(value: unknown) { return String(value ?? ""); }
function asObjectIds(values: string[]) { return values.map(value => value as any); }

async function validateOutlets(restaurantId: string, outletIds: string[], session?: ClientSession): Promise<string[]> {
  const normalized = [...new Set(outletIds.map(String))];
  if (!normalized.length) throw new HttpError(422, "Assign at least one active outlet to this Manager", "OUTLET_ASSIGNMENT_REQUIRED");
  const query = RestaurantOutlet.find({ _id: { $in: normalized }, restaurantId, active: true }).select("_id");
  if (session) query.session(session);
  const outlets = await query.lean();
  if (outlets.length !== normalized.length) {
    throw new HttpError(422, "One or more selected outlets are inactive or do not belong to this restaurant", "INVALID_OUTLET_ASSIGNMENT");
  }
  return normalized;
}

async function appendAudit(input: {
  restaurantId: string;
  managerUserId: string;
  managerUserType: ByLoopIdentityType;
  managerPhone: string;
  managerName: string;
  membershipId?: string | null;
  membershipGeneration: string;
  actorOwnerId?: string;
  actorAdminId?: string;
  actorType?: "OWNER" | "ADMIN" | "SYSTEM";
  action: "MANAGER_CREATED" | "MANAGER_OUTLETS_UPDATED" | "MANAGER_PERMISSIONS_UPDATED" | "MANAGER_DEACTIVATED" | "MANAGER_REMOVED" | "MANAGER_RE_ADDED" | "MANAGER_LOGIN" | "MANAGER_ACCESS_REVOKED";
  previousOutletIds?: string[];
  outletIds?: string[];
  previousPermissions?: unknown;
  permissions?: unknown;
  reason?: string;
}, session: ClientSession) {
  await RestaurantManagerAudit.create([{
    eventId: crypto.randomUUID(), restaurantId: input.restaurantId,
    managerUserId: input.managerUserId, managerUserType: input.managerUserType,
    managerPhone: input.managerPhone, managerName: input.managerName,
    membershipId: input.membershipId ?? null, membershipGeneration: input.membershipGeneration,
    actorType: input.actorType ?? (input.actorAdminId ? "ADMIN" : input.actorOwnerId ? "OWNER" : "SYSTEM"),
    actorOwnerId: input.actorOwnerId ?? null, actorAdminId: input.actorAdminId ?? null, action: input.action,
    previousOutletIds: asObjectIds(input.previousOutletIds ?? []), outletIds: asObjectIds(input.outletIds ?? []),
    previousPermissions: input.previousPermissions ?? null, permissions: input.permissions ?? null,
    reason: String(input.reason ?? "").trim().slice(0, 1000), occurredAt: new Date(),
  }], { session });
}

function normalizePermissionInput(value: ManagerPermissionInput | undefined): ManagerPermissions {
  return normalizeManagerPermissions(value);
}

export async function listRestaurantManagers(owner: RestaurantOwnerActor) {
  const restaurantId = id(owner.restaurantId);
  const memberships = await RestaurantStaff.find({ restaurantId, role: "RESTAURANT_MANAGER", active: true })
    .select("_id userId userType phone name outletIds permissions membershipGeneration membershipVersion createdAt updatedAt lastLoginAt")
    .sort({ createdAt: -1 }).lean();
  const rows = await Promise.all(memberships.map(async (membership: any) => {
    const lastSession = await AuthSession.findOne({ membershipId: membership._id, role: "RESTAURANT_MANAGER", revokedAt: null })
      .sort({ lastUsedAt: -1 }).select("lastUsedAt").lean();
    return {
      id: String(membership._id), userId: String(membership.userId ?? membership._id), userType: membership.userType ?? "RESTAURANT_STAFF",
      phone: membership.phone, name: membership.name ?? "", outletIds: (membership.outletIds ?? []).map(String),
      permissions: normalizeManagerPermissions(membership.permissions), generation: membership.membershipGeneration,
      version: membership.membershipVersion ?? 1, createdAt: membership.createdAt,
      lastLoginAt: membership.lastLoginAt ?? lastSession?.lastUsedAt ?? null,
    };
  }));
  return rows;
}

export async function createRestaurantManager(owner: RestaurantOwnerActor, input: {
  phone: unknown;
  outletIds: string[];
  permissions?: ManagerPermissionInput;
}) {
  const restaurantId = id(owner.restaurantId);
  const normalizedPermissions = normalizePermissionInput(input.permissions);
  let identity: Awaited<ReturnType<typeof resolveVerifiedByLoopIdentity>>;
  let result: any;
  try {
    result = await inTransaction(async session => {
      // Resolve the registered identity inside the same transaction as the
      // membership/audit writes so an account status or phone change cannot
      // race Manager creation.
      identity = await resolveVerifiedByLoopIdentity(input.phone, session);
      const outlets = await validateOutlets(restaurantId, input.outletIds, session);
      const existing = await RestaurantStaff.findOne({ restaurantId, role: "RESTAURANT_MANAGER", userId: identity.userId, active: true }).session(session);
      if (existing) throw new HttpError(409, "This person is already an active Manager for this restaurant", "MANAGER_ALREADY_EXISTS");

      // Preserve a legacy manager-only principal using its existing ID before
      // creating a fresh restaurant membership that can later be hard-deleted.
      if (identity.userType === "RESTAURANT_STAFF") {
        const ownerIdentity = await RestaurantStaff.findOne({ _id: identity.userId, role: "RESTAURANT_OWNER", active: true }).session(session);
        if (!ownerIdentity) await ensureLegacyManagerIdentityAlias({ userId: identity.userId, phone: identity.phone, name: identity.name }, session);
      }

      const generation = crypto.randomUUID();
      const [membership] = await RestaurantStaff.create([{
        phone: identity.phone, name: identity.name, role: "RESTAURANT_MANAGER", restaurantId,
        userId: identity.userId, userType: identity.userType, membershipGeneration: generation,
        membershipVersion: 1, outletIds: asObjectIds(outlets), permissions: normalizedPermissions,
        restaurantWideAccess: false, active: true, createdByOwnerId: owner._id,
      }], { session });
      if (!membership) throw new HttpError(500, "Manager membership could not be created", "MANAGER_MEMBERSHIP_CREATE_FAILED");
      const createdMembership = membership;

      const previous = await RestaurantManagerAudit.findOne({ restaurantId, managerUserId: identity.userId }).session(session).select("_id");
      const event = previous ? "MANAGER_RE_ADDED" : "MANAGER_CREATED";
      await appendAudit({
        restaurantId, managerUserId: identity.userId, managerUserType: identity.userType,
        managerPhone: identity.phone, managerName: identity.name, membershipId: id(createdMembership._id),
        membershipGeneration: generation, actorOwnerId: id(owner._id), action: event,
        outletIds: outlets, permissions: normalizedPermissions,
      }, session);
      if (previous) await appendAudit({
        restaurantId, managerUserId: identity.userId, managerUserType: identity.userType,
        managerPhone: identity.phone, managerName: identity.name, membershipId: id(createdMembership._id),
        membershipGeneration: generation, actorOwnerId: id(owner._id), action: "MANAGER_CREATED",
        outletIds: outlets, permissions: normalizedPermissions,
      }, session);
      return { membership, outlets };
    });
  } catch (error: any) {
    if (error?.code === 11000) throw new HttpError(409, "This person already has an active Manager membership for this restaurant", "MANAGER_ALREADY_EXISTS");
    throw error;
  }
  return {
    id: id(result.membership._id), userId: identity!.userId, phone: identity!.phone, name: identity!.name,
    outletIds: result.outlets, permissions: normalizedPermissions,
    createdAt: result.membership.createdAt,
  };
}

export async function updateRestaurantManager(owner: RestaurantOwnerActor, managerId: string, input: {
  outletIds?: string[];
  permissions?: ManagerPermissionInput;
  reason?: string;
}) {
  const restaurantId = id(owner.restaurantId);
  return inTransaction(async session => {
    const membership = await RestaurantStaff.findOne({ _id: managerId, restaurantId, role: "RESTAURANT_MANAGER", active: true }).session(session);
    if (!membership) throw new HttpError(404, "Active Manager membership not found", "MANAGER_NOT_FOUND");
    const previousOutletIds = (membership.outletIds ?? []).map(String);
    const previousPermissions = normalizeManagerPermissions(membership.permissions as any);
    const nextOutletIds = input.outletIds === undefined ? previousOutletIds : await validateOutlets(restaurantId, input.outletIds, session);
    const nextPermissions = input.permissions === undefined ? previousPermissions : normalizePermissionInput(input.permissions);
    const outletsChanged = previousOutletIds.slice().sort().join("|") !== nextOutletIds.slice().sort().join("|");
    const permissionsChanged = Object.keys(nextPermissions).some(key => nextPermissions[key as keyof ManagerPermissions] !== previousPermissions[key as keyof ManagerPermissions]);
    if (!outletsChanged && !permissionsChanged) return { changed: false, manager: membership };

    // Upgrade a pre-membership-model Manager in place before auditing edits.
    // Its _id remains the same canonical principal and is preserved on removal.
    if (!membership.userId) {
      await ensureLegacyManagerIdentityAlias({ userId: id(membership._id), phone: membership.phone, name: membership.name ?? "" }, session);
      membership.userId = membership._id as any;
      membership.userType = "RESTAURANT_STAFF";
      membership.membershipGeneration = membership.membershipGeneration ?? crypto.randomUUID();
      membership.membershipVersion = membership.membershipVersion ?? 1;
      membership.permissions = previousPermissions as any;
      await membership.save({ session });
    }

    const updated = await RestaurantStaff.findOneAndUpdate(
      { _id: membership._id, restaurantId, role: "RESTAURANT_MANAGER", active: true, membershipVersion: membership.membershipVersion ?? 1 },
      { $set: { outletIds: asObjectIds(nextOutletIds), permissions: nextPermissions, restaurantWideAccess: false }, $inc: { membershipVersion: 1 } },
      { new: true, session, runValidators: true },
    );
    if (!updated) throw new HttpError(409, "Manager membership changed concurrently. Refresh and try again.", "MANAGER_UPDATE_CONFLICT");

    const auditBase = {
      restaurantId, managerUserId: id(membership.userId ?? membership._id), managerUserType: (membership.userType ?? "RESTAURANT_STAFF") as ByLoopIdentityType,
      managerPhone: membership.phone, managerName: membership.name ?? "", membershipId: id(membership._id),
      membershipGeneration: membership.membershipGeneration ?? crypto.randomUUID(), actorOwnerId: id(owner._id),
      previousOutletIds, outletIds: nextOutletIds,
      previousPermissions, permissions: nextPermissions, reason: input.reason,
    };
    if (outletsChanged) await appendAudit({ ...auditBase, action: "MANAGER_OUTLETS_UPDATED" }, session);
    if (permissionsChanged) await appendAudit({ ...auditBase, action: "MANAGER_PERMISSIONS_UPDATED" }, session);
    return { changed: true, manager: updated };
  });
}

export async function revokeRestaurantManager(owner: RestaurantOwnerActor, managerId: string, action: "MANAGER_DEACTIVATED" | "MANAGER_REMOVED", reason?: string, actorType: "OWNER" | "ADMIN" = "OWNER") {
  const restaurantId = id(owner.restaurantId);
  return inTransaction(async session => {
    const membership = await RestaurantStaff.findOne({ _id: managerId, restaurantId, role: "RESTAURANT_MANAGER", active: true }).session(session);
    if (!membership) throw new HttpError(404, "Active Manager membership not found", "MANAGER_NOT_FOUND");
    const identityType = (membership.userType ?? "RESTAURANT_STAFF") as ByLoopIdentityType;
    const generation = membership.membershipGeneration ?? crypto.randomUUID();
    const outletIds = (membership.outletIds ?? []).map(String);
    const permissions = normalizeManagerPermissions(membership.permissions as any);
    const base = {
      restaurantId, managerUserId: id(membership.userId ?? membership._id), managerUserType: identityType,
      managerPhone: membership.phone, managerName: membership.name ?? "", membershipId: id(membership._id),
      membershipGeneration: generation,
      ...(actorType === "ADMIN" ? { actorAdminId: id(owner._id), actorType: "ADMIN" as const } : { actorOwnerId: id(owner._id), actorType: "OWNER" as const }),
      previousOutletIds: outletIds, previousPermissions: permissions, reason,
    };
    // Pre-membership-model accounts used the membership _id as their principal.
    // Preserve that same canonical ID in the identity registry before the hard
    // delete, so the same person can be resolved and re-added later.
    if (!membership.userId && identityType === "RESTAURANT_STAFF") {
      const ownerIdentity = await RestaurantStaff.findOne({ _id: membership._id, role: "RESTAURANT_OWNER", active: true }).session(session).select("_id");
      if (!ownerIdentity) await ensureLegacyManagerIdentityAlias({ userId: id(membership._id), phone: membership.phone, name: membership.name ?? "" }, session);
    }
    await appendAudit({ ...base, action }, session);
    await appendAudit({ ...base, action: "MANAGER_ACCESS_REVOKED" }, session);

    // Revoke old refresh/access-token sessions transactionally. The request
    // authentication middleware also checks the live membership/generation,
    // so already-issued JWTs fail even before their normal expiry.
    await AuthSession.updateMany(
      {
        role: "RESTAURANT_MANAGER", appId: "BYLOOP_RESTAURANT", revokedAt: null,
        $or: [
          { membershipId: membership._id },
          // Sessions waiting for a workspace choice are user-scoped rather
          // than membership-scoped. Revoke them too, otherwise they could
          // select a removed workspace after it is later re-added.
          { principalId: base.managerUserId, $or: [{ membershipId: null }, { membershipId: { $exists: false } }] },
        ],
      },
      { $set: { revokedAt: new Date() } }, { session },
    );
    const { DeviceRegistration } = await import("../models/index.js");
    await DeviceRegistration.updateMany({ staffId: membership._id, restaurantId }, { $set: { active: false } }, { session });
    const deleted = await RestaurantStaff.deleteOne({ _id: membership._id, restaurantId, role: "RESTAURANT_MANAGER", active: true }, { session });
    if (deleted.deletedCount !== 1) throw new HttpError(409, "Manager membership changed while it was being revoked", "MANAGER_REVOKE_CONFLICT");
    return { revoked: true, managerUserId: base.managerUserId, phone: membership.phone, action };
  });
}

export async function recordManagerLogin(input: { restaurantId: string; membershipId: string; userId: string; sessionId: string }) {
  return inTransaction(async session => {
    const membership = await RestaurantStaff.findOne({ _id: input.membershipId, userId: input.userId, restaurantId: input.restaurantId, role: "RESTAURANT_MANAGER", active: true }).session(session);
    if (!membership) throw new HttpError(403, "Manager membership is no longer active", "NO_ACTIVE_RESTAURANT_ACCESS");
    membership.lastLoginAt = new Date();
    await membership.save({ session });
    await appendAudit({
      restaurantId: input.restaurantId, managerUserId: input.userId,
      managerUserType: (membership.userType ?? "RESTAURANT_STAFF") as ByLoopIdentityType,
      managerPhone: membership.phone, managerName: membership.name ?? "", membershipId: input.membershipId,
      membershipGeneration: membership.membershipGeneration ?? "legacy",
      // The Manager is the actor for a login event; the audit actor category
      // records this as a system-authenticated event rather than attributing
      // the login to the Owner who originally created the membership.
      actorType: "SYSTEM" as const,
      action: "MANAGER_LOGIN", outletIds: (membership.outletIds ?? []).map(String),
      permissions: normalizeManagerPermissions(membership.permissions as any),
    }, session);
    return membership;
  });
}

export async function listManagerHistory(owner: RestaurantOwnerActor, managerId?: string) {
  const restaurantId = id(owner.restaurantId);
  const query: Record<string, unknown> = { restaurantId };
  if (managerId) {
    const membership = await RestaurantStaff.findOne({ _id: managerId, restaurantId, role: "RESTAURANT_MANAGER" }).select("userId");
    const auditByMembership = await RestaurantManagerAudit.find({ restaurantId, membershipId: managerId }).sort({ createdAt: -1 }).lean();
    if (membership?.userId) {
      const byUser = await RestaurantManagerAudit.find({ restaurantId, managerUserId: membership.userId }).sort({ createdAt: -1 }).lean();
      return byUser;
    }
    return auditByMembership;
  }
  return RestaurantManagerAudit.find(query).sort({ createdAt: -1 }).limit(500).lean();
}

export { DEFAULT_MANAGER_PERMISSIONS };
