import { AuthRequest } from "./auth.js";
import { HttpError } from "../lib/errors.js";
import { AdminUser, Captain, Customer, RestaurantOutlet, RestaurantStaff } from "../models/index.js";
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
  if (!actor || actor.status !== "ACTIVE") throw new HttpError(403, "Captain account is not active", "CAPTAIN_NOT_ACTIVE");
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
  if (auth.role !== "RESTAURANT_OWNER" && auth.role !== "RESTAURANT_MANAGER") throw new HttpError(403, "Restaurant staff access required", "FORBIDDEN");
  const staff = await RestaurantStaff.findById(auth.principalId);
  if (!staff?.active) throw new HttpError(403, "Restaurant staff account is inactive", "ACCOUNT_INACTIVE");
  return staff;
}
export async function requireRestaurantOutlet(req: Request) {
  const staff = await requireRestaurantStaff(req);
  const auth = getAuth(req);
  const routeOutletId = req.params.outletId;
  const header = (req.header("x-byloop-outlet-id") ?? (typeof routeOutletId === "string" ? routeOutletId : "")).trim();
  const allowed = staff.outletIds.map(String);
  const outletId = header || (allowed.length === 1 ? allowed[0] : "");
  if (!outletId) throw new HttpError(400, "Select an outlet using x-byloop-outlet-id", "OUTLET_REQUIRED");
  if (auth.role !== "ADMIN" && !allowed.includes(outletId)) throw new HttpError(403, "This staff account cannot access the selected outlet", "OUTLET_FORBIDDEN");
  const outlet = await RestaurantOutlet.findOne({ _id: outletId, restaurantId: staff.restaurantId });
  if (!outlet) throw new HttpError(404, "Outlet not found", "OUTLET_NOT_FOUND");
  return { staff, outlet };
}
export async function requireOutletByAuth(req: Request, outletId: string) {
  const auth = getAuth(req);
  if (auth.role === "ADMIN") return RestaurantOutlet.findById(outletId);
  const staff = await requireRestaurantStaff(req);
  if (!staff.outletIds.map(String).includes(String(outletId))) throw new HttpError(403, "Outlet access denied", "OUTLET_FORBIDDEN");
  return RestaurantOutlet.findOne({ _id: outletId, restaurantId: staff.restaurantId });
}
