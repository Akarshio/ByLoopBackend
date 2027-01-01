import { AuthRequest } from "./auth.js";
import { HttpError } from "../lib/errors.js";
import { AdminUser, Captain, Customer, Restaurant, RestaurantOutlet, RestaurantStaff } from "../models/index.js";
import { getAuthorizedRestaurantOutletIds } from "../services/restaurantAccess.service.js";
import { hasManagerPermission, type ManagerPermission } from "../lib/managerPermissions.js";
import type { Request } from "express";

export const getAuth = (req: Request) => {
  const auth = (req as AuthRequest).auth;
  if (!auth) throw new HttpError(401, "Authentication required", "AUTH_REQUIRED");
  return auth;
};
export async function requireCustomer(req: Request) {
  const auth = getAuth(req);
  if (auth.role !== "CUSTOMER") throw new HttpError(403, "Customer access required", "FORBIDDEN");
  const actor = await Customer.findById(auth.principalId);
  if (!actor?.active) throw new HttpError(403, "Customer account is inactive", "ACCOUNT_INACTIVE");
  return actor;
}
export async function requireCaptain(req: Request) {
  const auth = getAuth(req);
  if (auth.role !== "CAPTAIN") throw new HttpError(403, "Captain access required", "FORBIDDEN");
  const actor = await Captain.findById(auth.principalId);
  if (!actor || actor.status !== "ACTIVE" || !actor.verifiedAt) throw new HttpError(403, "Captain account is not active", "CAPTAIN_NOT_ACTIVE");
  return actor;
}
export async function requireAdmin(req: Request) {
  const auth = getAuth(req);
  if (auth.role !== "ADMIN") throw new HttpError(403, "Admin access required", "FORBIDDEN");
  const actor = await AdminUser.findById(auth.principalId);
  if (!actor?.active) throw new HttpError(403, "Admin account is inactive", "ACCOUNT_INACTIVE");
  return actor;
}
export async function requireRestaurantStaff(req: Request) {
  const auth = getAuth(req);
  if (auth.role === "RESTAURANT_OWNER") {
    const owner = await RestaurantStaff.findOne({ _id: auth.principalId, role: "RESTAURANT_OWNER", active: true });
    if (!owner) throw new HttpError(403, "Restaurant Owner account is inactive", "ACCOUNT_INACTIVE");
    if (!await Restaurant.exists({ _id: owner.restaurantId, active: true })) throw new HttpError(403, "Restaurant is inactive", "RESTAURANT_INACTIVE");
    return owner;
  }
  if (auth.role !== "RESTAURANT_MANAGER") throw new HttpError(403, "Restaurant staff access required", "FORBIDDEN");
  if (!auth.restaurantId || !auth.membershipId || !auth.membershipGeneration) {
    throw new HttpError(409, "Select a restaurant workspace before continuing", "RESTAURANT_WORKSPACE_REQUIRED");
  }
  const manager = await RestaurantStaff.findOne({
    _id: auth.membershipId, userId: auth.principalId, userType: { $in: ["CUSTOMER", "CAPTAIN", "RESTAURANT_STAFF", "ADMIN"] },
    restaurantId: auth.restaurantId, role: "RESTAURANT_MANAGER", membershipGeneration: auth.membershipGeneration, active: true,
  });
  if (!manager) throw new HttpError(401, "Manager membership was removed or replaced", "MANAGER_ACCESS_REVOKED");
  if (!await Restaurant.exists({ _id: manager.restaurantId, active: true })) throw new HttpError(403, "Restaurant is inactive", "RESTAURANT_INACTIVE");
  return manager;
}

export function assertManagerPermission(staff: any, permission: ManagerPermission) {
  if (staff?.role === "RESTAURANT_OWNER") return;
  if (!hasManagerPermission(staff?.permissions, permission)) {
    throw new HttpError(403, "Your Manager account does not have permission for this operation", "MANAGER_PERMISSION_DENIED", { permission });
  }
}

export async function requireRestaurantOutlet(req: Request, permission?: ManagerPermission) {
  const staff = await requireRestaurantStaff(req);
  const auth = getAuth(req);
  if (permission) assertManagerPermission(staff, permission);
  const routeOutletId = req.params.outletId;
  const header = (req.header("x-byloop-outlet-id") ?? (typeof routeOutletId === "string" ? routeOutletId : "")).trim();
  const allowed = await getAuthorizedRestaurantOutletIds(staff as any);
  const outletId = header || (allowed.length === 1 ? allowed[0] : "");
  if (!outletId) throw new HttpError(400, "Select an outlet using x-byloop-outlet-id", "OUTLET_REQUIRED");
  if (auth.role !== "ADMIN" && !allowed.includes(outletId)) throw new HttpError(403, "This staff account cannot access the selected outlet", "OUTLET_FORBIDDEN");
  const outlet = await RestaurantOutlet.findOne({ _id: outletId, restaurantId: staff.restaurantId, active: true });
  if (!outlet) throw new HttpError(404, "Active outlet not found", "OUTLET_NOT_FOUND");
  return { staff, outlet };
}
export async function requireOutletByAuth(req: Request, outletId: string) {
  const auth = getAuth(req);
  if (auth.role === "ADMIN") return RestaurantOutlet.findById(outletId);
  const staff = await requireRestaurantStaff(req);
  const allowedOutletIds = await getAuthorizedRestaurantOutletIds(staff as any);
  if (!allowedOutletIds.includes(String(outletId))) throw new HttpError(403, "Outlet access denied", "OUTLET_FORBIDDEN");
  return RestaurantOutlet.findOne({ _id: outletId, restaurantId: staff.restaurantId, active: true });
}
