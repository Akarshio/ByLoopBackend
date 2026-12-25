import { Router } from "express";
import { z } from "zod";
import { authenticate, authorize } from "../middleware/auth.js";
import { requireCustomer } from "../middleware/principal.js";
import { asyncHandler, ok, routeParam } from "../lib/http.js";
import { HttpError } from "../lib/errors.js";
import { validateCoordinate, haversineKm } from "../lib/distance.js";
import { CustomerAddress, Restaurant, RestaurantOutlet, MenuCategory, MenuItem } from "../models/index.js";
import { env } from "../config/env.js";
import { getActivePricing } from "../services/pricing.service.js";
import { redisService } from "../services/redis.service.js";

const router = Router();
router.use(authenticate);

router.get("/customer/addresses", authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  const addresses = await CustomerAddress.find({ customerId: customer._id }).sort({ isDefault: -1, createdAt: -1 });
  ok(res, addresses);
}));
router.post("/customer/addresses", authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  const body = z.object({ label: z.string().max(40).optional(), addressLine: z.string().min(4).max(300), landmark: z.string().max(160).optional(), contactName: z.string().max(100).optional(), contactPhone: z.string().max(15).optional(), latitude: z.number(), longitude: z.number(), isDefault: z.boolean().optional() }).parse(req.body);
  const location = validateCoordinate({ latitude: body.latitude, longitude: body.longitude });
  if (body.isDefault) await CustomerAddress.updateMany({ customerId: customer._id }, { $set: { isDefault: false } });
  const address = await CustomerAddress.create({ ...body, customerId: customer._id, location: { type: "Point", coordinates: [location.longitude, location.latitude] }, isDefault: body.isDefault ?? false });
  if (address.isDefault || !customer.defaultAddressId) await customer.updateOne({ $set: { defaultAddressId: address._id } });
  ok(res, address, 201);
}));
router.patch("/customer/addresses/:id", authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  const body = z.object({ label: z.string().max(40).optional(), addressLine: z.string().min(4).max(300).optional(), landmark: z.string().max(160).optional(), contactName: z.string().max(100).optional(), contactPhone: z.string().max(15).optional(), latitude: z.number().optional(), longitude: z.number().optional(), isDefault: z.boolean().optional() }).parse(req.body);
  const set: Record<string, unknown> = { ...body };
  if (body.latitude !== undefined || body.longitude !== undefined) {
    const old = await CustomerAddress.findOne({ _id: routeParam(req, "id"), customerId: customer._id });
    if (!old) throw new HttpError(404, "Address not found", "ADDRESS_NOT_FOUND");
    const location = validateCoordinate({ latitude: body.latitude ?? old.latitude, longitude: body.longitude ?? old.longitude });
    set.latitude = location.latitude; set.longitude = location.longitude; set.location = { type: "Point", coordinates: [location.longitude, location.latitude] };
  }
  if (body.isDefault) await CustomerAddress.updateMany({ customerId: customer._id }, { $set: { isDefault: false } });
  const address = await CustomerAddress.findOneAndUpdate({ _id: routeParam(req, "id"), customerId: customer._id }, { $set: set }, { new: true });
  if (!address) throw new HttpError(404, "Address not found", "ADDRESS_NOT_FOUND");
  if (address.isDefault) await customer.updateOne({ $set: { defaultAddressId: address._id } });
  ok(res, address);
}));
router.delete("/customer/addresses/:id", authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  const address = await CustomerAddress.findOneAndDelete({ _id: routeParam(req, "id"), customerId: customer._id });
  if (!address) throw new HttpError(404, "Address not found", "ADDRESS_NOT_FOUND");
  if (String(customer.defaultAddressId ?? "") === String(address._id)) {
    const replacement = await CustomerAddress.findOne({ customerId: customer._id }).sort({ createdAt: -1 });
    if (replacement) {
      replacement.isDefault = true; await replacement.save();
      await customer.updateOne({ $set: { defaultAddressId: replacement._id } });
    } else {
      await customer.updateOne({ $unset: { defaultAddressId: 1 } });
    }
  }
  ok(res, { deleted: true });
}));

async function getCachedRestaurantSource() {
  return redisService.cacheAside("restaurant-catalogue:source:v1", 60, async () => {
    const outlets = await RestaurantOutlet.find({ active: true, deliveryEnabled: true })
      .select("_id restaurantId name address latitude longitude maxDeliveryRadiusKm supportPhone whatsappNumber isPureVeg active acceptingOrders")
      .lean();
    const restaurantIds = [...new Set(outlets.map((outlet) => String(outlet.restaurantId)))];
    const restaurants = await Restaurant.find({ _id: { $in: restaurantIds }, active: true })
      .select("_id name cuisine rating supportPhone whatsappNumber active")
      .lean();
    return { outlets, restaurants };
  });
}

router.get("/customer/location/serviceability", asyncHandler(async (req, res) => {
  const latitude = Number(req.query.latitude); const longitude = Number(req.query.longitude);
  const customerLocation = validateCoordinate({ latitude, longitude }, "customer coordinates");
  // Only reusable restaurant/outlet source documents are cached. Location,
  // distance, pricing and radius checks are recalculated for every request.
  const [{ outlets, restaurants }, pricing] = await Promise.all([
    getCachedRestaurantSource(),
    getActivePricing().catch(() => null),
  ]);
  const radiusCap = Math.min(env.maxFoodDeliveryRadiusKm, Number(pricing?.maxDeliveryRadiusKm ?? 7));
  const nameById = new Map(restaurants.map((restaurant: any) => [String(restaurant._id), restaurant.name]));
  const data = outlets.map((outlet: any) => {
    const distanceKm = haversineKm(customerLocation, { latitude: outlet.latitude, longitude: outlet.longitude });
    const maxRadius = Math.min(radiusCap, Number(outlet.maxDeliveryRadiusKm ?? 7), 7);
    return { restaurantId: String(outlet.restaurantId), outletId: String(outlet._id), restaurantName: nameById.get(String(outlet.restaurantId)) ?? "Restaurant", outletName: outlet.name, address: outlet.address, latitude: outlet.latitude, longitude: outlet.longitude, distanceKm: Number(distanceKm.toFixed(3)), maxDeliveryRadiusKm: maxRadius, status: distanceKm <= maxRadius ? "SERVICEABLE" : "OUT_OF_RANGE", serviceable: distanceKm <= maxRadius, supportPhone: outlet.supportPhone, whatsappNumber: outlet.whatsappNumber };
  }).sort((a: any, b: any) => a.distanceKm - b.distanceKm);
  ok(res, { maxDeliveryRadiusKm: radiusCap, count: data.length, data });
}));

router.get("/restaurants", asyncHandler(async (req, res) => {
  const lat = Number(req.query.latitude); const lng = Number(req.query.longitude);
  const hasLocation = Number.isFinite(lat) && Number.isFinite(lng);
  const [{ outlets, restaurants }, categoryRows, pricing] = await Promise.all([
    getCachedRestaurantSource(),
    redisService.cacheAside("restaurant-catalogue:categories:v1", 60, async () => {
      const source = await getCachedRestaurantSource();
      return MenuCategory.find({ outletId: { $in: source.outlets.map((outlet: any) => outlet._id) }, active: true }).select("outletId name sortOrder").sort({ sortOrder: 1 }).lean();
    }),
    getActivePricing().catch(() => null),
  ]);
  const byId = new Map(restaurants.map((restaurant: any) => [String(restaurant._id), restaurant]));
  const categoriesByOutlet = new Map<string, string[]>();
  for (const category of categoryRows as any[]) { const key = String(category.outletId); categoriesByOutlet.set(key, [...(categoriesByOutlet.get(key) ?? []), category.name]); }
  const maxRadius = Math.min(7, env.maxFoodDeliveryRadiusKm, Number(pricing?.maxDeliveryRadiusKm ?? 7));
  const data = outlets.map((outlet: any) => {
    const restaurant: any = byId.get(String(outlet.restaurantId));
    // Customer-specific coordinates are never cached.
    const distanceKm = hasLocation ? haversineKm({ latitude: lat, longitude: lng }, { latitude: outlet.latitude, longitude: outlet.longitude }) : null;
    const radius = Math.min(maxRadius, Number(outlet.maxDeliveryRadiusKm ?? 7));
    return { id: String(restaurant?._id), restaurantId: String(restaurant?._id), outletId: String(outlet._id), name: restaurant?.name, cuisine: restaurant?.cuisine ?? "", rating: restaurant?.rating ?? null, outletName: outlet.name, address: outlet.address, supportPhone: outlet.supportPhone ?? restaurant?.supportPhone, whatsappNumber: outlet.whatsappNumber ?? restaurant?.whatsappNumber, isPureVeg: Boolean(outlet.isPureVeg), categories: categoriesByOutlet.get(String(outlet._id)) ?? [], distanceKm: distanceKm == null ? null : Number(distanceKm.toFixed(2)), maxDeliveryRadiusKm: radius, serviceability: distanceKm == null ? "CHECK_REQUIRED" : distanceKm <= radius ? "SERVICEABLE" : "OUT_OF_RANGE", active: Boolean(outlet.active && outlet.acceptingOrders) };
  }).sort((a: any, b: any) => (a.distanceKm ?? Number.MAX_SAFE_INTEGER) - (b.distanceKm ?? Number.MAX_SAFE_INTEGER));
  ok(res, { count: data.length, data });
}));
router.get("/menu/categories", asyncHandler(async (_req, res) => {
  const categories = await redisService.cacheAside("menu:categories:global:v1", 300, async () => MenuCategory.aggregate([
    { $match: { active: true } },
    { $group: { _id: "$name", sortOrder: { $min: "$sortOrder" }, outletCount: { $addToSet: "$outletId" } } },
    { $project: { _id: 0, name: "$_id", sortOrder: 1, outletCount: { $size: "$outletCount" } } },
    { $sort: { sortOrder: 1, name: 1 } },
  ]));
  ok(res, categories);
}));
router.get("/restaurants/:restaurantId/outlets", asyncHandler(async (req, res) => {
  const restaurantId = routeParam(req, "restaurantId");
  const outlets = await redisService.cacheAside(`restaurant:${restaurantId}:outlets:v1`, 60, async () =>
    RestaurantOutlet.find({ restaurantId, active: true, deliveryEnabled: true }).lean());
  ok(res, outlets);
}));
router.get("/outlets/:outletId/menu", asyncHandler(async (req, res) => {
  const outletId = routeParam(req, "outletId");
  const menu = await redisService.cacheAside(`outlet:${outletId}:menu:v1`, 60, async () => {
    const outlet = await RestaurantOutlet.findOne({ _id: outletId, active: true }).select("_id").lean();
    if (!outlet) return null;
    const [categories, items] = await Promise.all([
      MenuCategory.find({ outletId: outlet._id, active: true }).sort({ sortOrder: 1 }).lean(),
      MenuItem.find({ outletId: outlet._id, available: true }).sort({ createdAt: 1 }).lean(),
    ]);
    return { outletId: String(outlet._id), categories, items };
  });
  if (!menu) throw new HttpError(404, "Outlet not found", "OUTLET_NOT_FOUND");
  ok(res, menu);
}));
export default router;
