import { Router } from "express";
import { z } from "zod";
import { authenticate, authorize } from "../middleware/auth.js";
import { requireRestaurantOutlet } from "../middleware/principal.js";
import { asyncHandler, ok } from "../lib/http.js";
import { DeviceRegistration } from "../models/index.js";
import { sha256 } from "../lib/crypto.js";

const router = Router();
router.use(authenticate, authorize("RESTAURANT_OWNER", "RESTAURANT_MANAGER"));
router.post("/devices/register", asyncHandler(async (req, res) => {
  const { staff, outlet } = await requireRestaurantOutlet(req, "viewOrders");
  const body = z.object({ token: z.string().min(30).max(4096), appVersion: z.string().max(40).optional(), platform: z.enum(["android", "ios"]).default("android"), alertProtocolVersion: z.number().int().min(1).default(1) }).parse(req.body);
  const tokenHash = sha256(body.token);
  const device = await DeviceRegistration.findOneAndUpdate({ tokenHash }, { $set: {
    restaurantId: staff.restaurantId, outletId: outlet._id, staffId: staff._id, token: body.token, tokenHash,
    appVersion: body.appVersion, platform: body.platform, alertProtocolVersion: body.alertProtocolVersion, active: true, lastSeenAt: new Date(),
  } }, { upsert: true, new: true, setDefaultsOnInsert: true });
  ok(res, { id: String(device._id), outletId: String(outlet._id), active: device.active }, 201);
}));
router.post("/devices/unregister", asyncHandler(async (req, res) => {
  const { staff, outlet } = await requireRestaurantOutlet(req, "viewOrders");
  const body = z.object({ token: z.string().min(30).max(4096) }).parse(req.body);
  const device = await DeviceRegistration.findOneAndUpdate({ tokenHash: sha256(body.token), staffId: staff._id, outletId: outlet._id }, { $set: { active: false } }, { new: true });
  ok(res, { unregistered: Boolean(device) });
}));
export default router;
