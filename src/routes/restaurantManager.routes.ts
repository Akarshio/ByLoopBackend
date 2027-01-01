import { Router } from "express";
import { z } from "zod";
import { authenticate, authorize } from "../middleware/auth.js";
import { getAuth } from "../middleware/principal.js";
import { HttpError } from "../lib/errors.js";
import { asyncHandler, ok, routeParam } from "../lib/http.js";
import { Restaurant, RestaurantOutlet, RestaurantStaff } from "../models/index.js";
import { createRestaurantManager, listManagerHistory, listRestaurantManagers, revokeRestaurantManager, updateRestaurantManager } from "../services/managerManagement.service.js";

const router = Router();
router.use(authenticate, authorize("RESTAURANT_OWNER"));

async function requireOwner(req: Parameters<typeof getAuth>[0]) {
  const auth = getAuth(req);
  const owner = await RestaurantStaff.findOne({ _id: auth.principalId, role: "RESTAURANT_OWNER", active: true });
  if (!owner) throw new HttpError(403, "Only the Restaurant Owner can manage Managers", "OWNER_ACCESS_REQUIRED");
  const restaurant = await Restaurant.findOne({ _id: owner.restaurantId, active: true }).select("_id");
  if (!restaurant) throw new HttpError(403, "Restaurant is inactive", "RESTAURANT_INACTIVE");
  return owner;
}

const permissionSchema = z.object({
  viewOrders: z.boolean().optional(),
  manageOrders: z.boolean().optional(),
  viewDashboard: z.boolean().optional(),
  manageAvailability: z.boolean().optional(),
  viewReports: z.boolean().optional(),
  manageMenuAvailability: z.boolean().optional(),
}).strict();

router.get("/restaurant/managers", asyncHandler(async (req, res) => {
  const owner = await requireOwner(req);
  const [managers, outlets] = await Promise.all([
    listRestaurantManagers(owner as any),
    RestaurantOutlet.find({ restaurantId: owner.restaurantId }).select("_id name code active address").sort({ name: 1 }).lean(),
  ]);
  const outletMap = new Map(outlets.map((outlet: any) => [String(outlet._id), outlet]));
  ok(res, {
    managers: managers.map(manager => ({
      ...manager,
      assignedOutlets: manager.outletIds.map((outletId: string) => outletMap.get(outletId) ?? { _id: outletId, name: "Removed outlet", active: false }),
    })),
    outlets,
  });
}));

router.post("/restaurant/managers", asyncHandler(async (req, res) => {
  const owner = await requireOwner(req);
  const body = z.object({
    phone: z.string().min(1).max(24),
    outletIds: z.array(z.string().regex(/^[a-f\d]{24}$/i)).min(1).max(100),
    permissions: permissionSchema.optional(),
  }).strict().parse(req.body);
  const manager = await createRestaurantManager(owner as any, body);
  ok(res, {
    manager,
    message: "Manager created successfully. They can now log in using their registered ByLoop mobile number.",
  }, 201);
}));

router.patch("/restaurant/managers/:managerId", asyncHandler(async (req, res) => {
  const owner = await requireOwner(req);
  const body = z.object({
    outletIds: z.array(z.string().regex(/^[a-f\d]{24}$/i)).min(1).max(100).optional(),
    permissions: permissionSchema.optional(),
    reason: z.string().trim().max(1000).optional(),
  }).strict().refine(value => value.outletIds !== undefined || value.permissions !== undefined, "Choose at least one change").parse(req.body);
  const result = await updateRestaurantManager(owner as any, routeParam(req, "managerId"), body);
  ok(res, result);
}));

router.post("/restaurant/managers/:managerId/deactivate", asyncHandler(async (req, res) => {
  const owner = await requireOwner(req);
  const body = z.object({ reason: z.string().trim().max(1000).optional() }).default({}).parse(req.body ?? {});
  ok(res, await revokeRestaurantManager(owner as any, routeParam(req, "managerId"), "MANAGER_DEACTIVATED", body.reason));
}));

router.delete("/restaurant/managers/:managerId", asyncHandler(async (req, res) => {
  const owner = await requireOwner(req);
  const body = z.object({ reason: z.string().trim().max(1000).optional() }).default({}).parse(req.body ?? {});
  ok(res, await revokeRestaurantManager(owner as any, routeParam(req, "managerId"), "MANAGER_REMOVED", body.reason));
}));

router.get("/restaurant/managers/history", asyncHandler(async (req, res) => {
  const owner = await requireOwner(req);
  const managerId = typeof req.query.managerId === "string" ? req.query.managerId : undefined;
  ok(res, await listManagerHistory(owner as any, managerId));
}));

export default router;
