import type { ClientSession } from "mongoose";
import { AdminUser, ByLoopIdentity, Captain, Customer, RestaurantStaff } from "../models/index.js";
import { HttpError } from "../lib/errors.js";
import { inTransaction } from "../lib/transaction.js";
import { DEFAULT_MANAGER_PERMISSIONS } from "../lib/managerPermissions.js";
import crypto from "node:crypto";

export type ByLoopIdentityType = "CUSTOMER" | "CAPTAIN" | "RESTAURANT_STAFF" | "ADMIN";
export type ResolvedByLoopIdentity = { userId: string; userType: ByLoopIdentityType; phone: string; name: string };
type IdentityCandidate = ResolvedByLoopIdentity & { eligible: boolean; source: string };

export function normalizeIndianPhone(value: unknown): string {
  let digits = String(value ?? "").replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  if (!/^[6-9]\d{9}$/.test(digits)) throw new HttpError(400, "Enter a valid 10-digit Indian mobile number", "INVALID_PHONE");
  return digits;
}

function withSession<T>(query: T, session?: ClientSession): T {
  return session ? (query as any).session(session) as T : query;
}

type IdentityLookup = () => unknown;
type IdentityLookupResults<T extends readonly IdentityLookup[]> = {
  [K in keyof T]: T[K] extends IdentityLookup ? Awaited<ReturnType<T[K]>> : never;
};

/**
 * Execute independent identity lookups concurrently outside a transaction,
 * but serialize them when a MongoDB session is present. The MongoDB Node.js
 * driver does not support parallel operations within one transaction.
 */
export async function executeIdentityLookups<T extends readonly IdentityLookup[]>(
  lookups: T,
  session?: ClientSession,
): Promise<IdentityLookupResults<T>> {
  if (session) {
    const results: unknown[] = [];
    for (const lookup of lookups) results.push(await lookup());
    return results as IdentityLookupResults<T>;
  }
  return await Promise.all(lookups.map(lookup => lookup())) as IdentityLookupResults<T>;
}

async function sourcePhoneMatches(identity: any, session?: ClientSession): Promise<boolean> {
  if (!identity?.active || !identity.phone) return false;
  const id = String(identity._id);
  if (identity.userType === "CUSTOMER") {
    const account = await withSession(Customer.findOne({ _id: id, phone: identity.phone, active: true }).select("_id"), session);
    return Boolean(account);
  }
  if (identity.userType === "CAPTAIN") {
    const account = await withSession(Captain.findOne({ _id: id, phone: identity.phone, status: "ACTIVE", verifiedAt: { $ne: null } }).select("_id"), session);
    return Boolean(account);
  }
  if (identity.userType === "ADMIN") {
    const account = await withSession(AdminUser.findOne({ _id: id, phone: identity.phone, active: true }).select("_id"), session);
    return Boolean(account);
  }
  const owner = await withSession(RestaurantStaff.findOne({ _id: id, phone: identity.phone, role: "RESTAURANT_OWNER", active: true }).select("_id"), session);
  if (owner) return true;
  // A legacy manager-only ByLoop principal has no separate global role document.
  // The identity alias keeps that same existing principal ID alive after its
  // restaurant membership is hard-deleted.
  const legacy = await withSession(ByLoopIdentity.findOne({ _id: id, phone: identity.phone, userType: "RESTAURANT_STAFF", active: true }).select("_id"), session);
  return Boolean(legacy);
}

/**
 * Resolve a phone to one existing canonical principal ID. This backend predates
 * a unified Users collection, so Customer/Captain/Owner/Admin document IDs are
 * used directly. Existing manager-only IDs are preserved in ByLoopIdentity
 * using the same _id when their active membership is removed.
 */
export async function resolveVerifiedByLoopIdentity(phoneInput: unknown, session?: ClientSession): Promise<ResolvedByLoopIdentity> {
  const phone = normalizeIndianPhone(phoneInput);
  const candidates: IdentityCandidate[] = [];
  const push = (candidate: IdentityCandidate) => {
    if (!candidates.some(existing => existing.userId === candidate.userId)) candidates.push(candidate);
  };

  const [customer, captain, owners, managerMemberships, admin, alias] = await executeIdentityLookups([
    () => withSession(Customer.findOne({ phone }).select("_id phone name active"), session),
    () => withSession(Captain.findOne({ phone }).select("_id phone name status verifiedAt"), session),
    () => withSession(RestaurantStaff.find({ phone, role: "RESTAURANT_OWNER" }).select("_id phone name active"), session),
    () => withSession(RestaurantStaff.find({ phone, role: "RESTAURANT_MANAGER", active: true }).select("_id userId userType phone name"), session),
    () => withSession(AdminUser.findOne({ phone }).select("_id phone name active"), session),
    () => withSession(ByLoopIdentity.findOne({ phone }).select("_id phone name userType active verifiedAt"), session),
  ] as const, session);

  if (customer) push({ userId: String(customer._id), userType: "CUSTOMER", phone, name: customer.name ?? "", eligible: customer.active === true, source: "Customer" });
  if (captain) push({ userId: String(captain._id), userType: "CAPTAIN", phone, name: captain.name ?? "", eligible: captain.status === "ACTIVE" && Boolean(captain.verifiedAt), source: "Captain" });
  for (const owner of owners) {
    push({ userId: String(owner._id), userType: "RESTAURANT_STAFF", phone, name: owner.name ?? "", eligible: owner.active === true, source: "RestaurantOwner" });
  }
  for (const membership of managerMemberships) {
    const userId = membership.userId ? String(membership.userId) : String(membership._id);
    const userType = (membership.userType ?? "RESTAURANT_STAFF") as ByLoopIdentityType;
    // An old Manager-only row without userId is itself the canonical principal
    // in this legacy schema. Once userId is populated, always validate the
    // linked global/alias identity instead of trusting the membership record.
    const canonicalActive = membership.userId
      ? await isCanonicalIdentityActive(userId, userType, phone, session)
      : true;
    push({ userId, userType, phone, name: membership.name ?? "", eligible: canonicalActive, source: "RestaurantManager" });
  }
  if (admin) push({ userId: String(admin._id), userType: "ADMIN", phone, name: admin.name ?? "", eligible: admin.active === true, source: "AdminUser" });
  if (alias) push({ userId: String(alias._id), userType: "RESTAURANT_STAFF", phone, name: alias.name ?? "", eligible: alias.active === true && Boolean(alias.verifiedAt), source: "ByLoopIdentity" });

  if (candidates.length > 1) {
    throw new HttpError(409, "This phone number matches more than one ByLoop identity. Resolve the identity conflict before adding a Manager.", "AMBIGUOUS_IDENTITY");
  }
  const resolved = candidates[0];
  if (!resolved) {
    throw new HttpError(404, "This phone number is not registered with ByLoop. Please ask the person to register with ByLoop first.", "INVALID_PHONE_NUMBER");
  }
  if (!resolved.eligible) {
    throw new HttpError(403, "This ByLoop account is unverified, inactive or suspended and cannot be added as a Manager.", "IDENTITY_NOT_ELIGIBLE");
  }

  if (resolved.source === "ByLoopIdentity") {
    const identity = await withSession(ByLoopIdentity.findById(resolved.userId).lean(), session);
    if (!await sourcePhoneMatches(identity, session)) {
      throw new HttpError(403, "This ByLoop account is no longer active or verified for this phone number.", "IDENTITY_NOT_ELIGIBLE");
    }
  }
  return { userId: resolved.userId, userType: resolved.userType, phone, name: resolved.name };
}

export async function isCanonicalIdentityActive(userId: string, userType: ByLoopIdentityType, expectedPhone?: string, session?: ClientSession): Promise<boolean> {
  if (userType === "CUSTOMER") {
    const query: Record<string, unknown> = { _id: userId, active: true };
    if (expectedPhone) query.phone = expectedPhone;
    return Boolean(await withSession(Customer.findOne(query).select("_id"), session));
  }
  if (userType === "CAPTAIN") {
    const query: Record<string, unknown> = { _id: userId, status: "ACTIVE", verifiedAt: { $ne: null } };
    if (expectedPhone) query.phone = expectedPhone;
    return Boolean(await withSession(Captain.findOne(query).select("_id"), session));
  }
  if (userType === "ADMIN") {
    const query: Record<string, unknown> = { _id: userId, active: true };
    if (expectedPhone) query.phone = expectedPhone;
    return Boolean(await withSession(AdminUser.findOne(query).select("_id"), session));
  }
  const query: Record<string, unknown> = { _id: userId, role: "RESTAURANT_OWNER", active: true };
  if (expectedPhone) query.phone = expectedPhone;
  const owner = await withSession(RestaurantStaff.findOne(query).select("_id"), session);
  if (owner) return true;
  const aliasQuery: Record<string, unknown> = { _id: userId, userType: "RESTAURANT_STAFF", active: true };
  if (expectedPhone) aliasQuery.phone = expectedPhone;
  const alias = await withSession(ByLoopIdentity.findOne(aliasQuery).select("_id"), session);
  return Boolean(alias);
}

export async function ensureLegacyManagerIdentityAlias(input: { userId: string; phone: string; name: string }, session: ClientSession) {
  const existing = await ByLoopIdentity.findById(input.userId).session(session);
  if (existing) {
    if (existing.phone && existing.phone !== input.phone) throw new HttpError(409, "The existing ByLoop identity phone has changed. Resolve the account before re-adding this Manager.", "IDENTITY_PHONE_CONFLICT");
    existing.phone = input.phone;
    existing.name = input.name;
    existing.active = true;
    existing.verifiedAt = existing.verifiedAt ?? new Date();
    await existing.save({ session });
    return existing;
  }
  const [created] = await ByLoopIdentity.create([{
    _id: input.userId,
    phone: input.phone,
    name: input.name,
    userType: "RESTAURANT_STAFF",
    sourceRole: "MANAGER_IDENTITY",
    active: true,
    verifiedAt: new Date(),
  }], { session });
  return created;
}

export async function listActiveManagerMembershipsByPhone(phoneInput: unknown) {
  const identity = await resolveVerifiedByLoopIdentity(phoneInput);
  const legacyMemberships = await RestaurantStaff.find({ phone: identity.phone, role: "RESTAURANT_MANAGER", active: true, $or: [{ userId: null }, { userId: { $exists: false } }] }).select("_id phone name").lean();
  for (const legacy of legacyMemberships) {
    if (String(legacy._id) !== identity.userId) continue;
    await inTransaction(async session => {
      await ensureLegacyManagerIdentityAlias({ userId: identity.userId, phone: identity.phone, name: identity.name }, session);
      await RestaurantStaff.updateOne(
        { _id: legacy._id, role: "RESTAURANT_MANAGER", active: true, $or: [{ userId: null }, { userId: { $exists: false } }] },
        { $set: { userId: identity.userId, userType: identity.userType, membershipGeneration: crypto.randomUUID(), membershipVersion: 1, permissions: DEFAULT_MANAGER_PERMISSIONS, restaurantWideAccess: false } },
        { session },
      );
    });
  }
  const memberships = await RestaurantStaff.find({ userId: identity.userId, phone: identity.phone, role: "RESTAURANT_MANAGER", active: true }).lean();
  if (!memberships.length || !await isCanonicalIdentityActive(identity.userId, identity.userType, identity.phone)) {
    throw new HttpError(403, "No active Restaurant Owner or Manager access exists for this phone number", "NO_ACTIVE_RESTAURANT_ACCESS");
  }
  return { identity, memberships };
}
