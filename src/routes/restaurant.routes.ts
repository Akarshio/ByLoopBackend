import { Router } from "express";
import { RestaurantReview } from "../models/index.js";
import { z } from "zod";
import { authenticate, authorize } from "../middleware/auth.js";
import { requireRestaurantOutlet, requireRestaurantStaff, assertManagerPermission } from "../middleware/principal.js";
import { asyncHandler, ok, routeParam } from "../lib/http.js";
import { HttpError } from "../lib/errors.js";
import { FoodOrder, MenuCategory, MenuItem, CaptainCollection, Restaurant, RestaurantOutlet, RestaurantLedgerEntry } from "../models/index.js";
import { audit } from "../services/audit.service.js";
import { inTransaction } from "../lib/transaction.js";
import { invalidateOutletAvailabilityCache, invalidateRestaurantProfileWriteCache, invalidateMenuItemWriteCache } from "../services/redis-cache-invalidation.service.js";
import { getAuthorizedRestaurantOutletIds } from "../services/restaurantAccess.service.js";
import { validateCoordinate } from "../lib/distance.js";

const router = Router();
router.use(authenticate, authorize("RESTAURANT_OWNER", "RESTAURANT_MANAGER"));

router.get("/restaurant/outlets", asyncHandler(async (req, res) => {
  const staff = await requireRestaurantStaff(req);
  const allowedIds = await getAuthorizedRestaurantOutletIds(staff as any);
  const outlets = await RestaurantOutlet.find({ _id: { $in: allowedIds }, restaurantId: staff.restaurantId, active: true }).select("_id name code address acceptingOrders").sort({ name: 1 }).lean();
  ok(res, outlets);
}));

router.get("/restaurant/me", asyncHandler(async (req, res) => {
  const { staff, outlet } = await requireRestaurantOutlet(req);
  const restaurant = await Restaurant.findById(staff.restaurantId).select(staff.role === "RESTAURANT_OWNER" ? "name cuisine supportPhone whatsappNumber active payoutUpiId payoutBeneficiaryName payoutUpiStatus payoutUpiSubmittedAt payoutUpiReviewNote" : "name cuisine supportPhone whatsappNumber active").lean();
  ok(res, { staff: { id: String(staff._id), name: staff.name, role: staff.role, permissions: staff.permissions ?? {} }, restaurant, outlet });
}));

router.patch("/restaurant/availability", asyncHandler(async (req, res) => {
  const { staff, outlet } = await requireRestaurantOutlet(req, "manageAvailability");
  const body = z.object({ acceptingOrders: z.boolean() }).parse(req.body);
  const changed = await RestaurantOutlet.findOneAndUpdate(
    { _id: outlet._id, restaurantId: staff.restaurantId },
    { $set: { acceptingOrders: body.acceptingOrders } },
    { new: true },
  );
  if (!changed) throw new HttpError(404, "Outlet not found", "OUTLET_NOT_FOUND");
  await invalidateOutletAvailabilityCache(String(changed._id), String(staff.restaurantId));
  const { queueRestaurantRankingRefresh } = await import("../services/restaurantRanking.service.js");
  await queueRestaurantRankingRefresh("OUTLET_ORDER_AVAILABILITY_CHANGED", String(staff.restaurantId), String(changed._id));
  await audit(req, "RESTAURANT_ORDER_AVAILABILITY_CHANGED", "RestaurantOutlet", String(changed._id), { acceptingOrders: changed.acceptingOrders, staffId: String(staff._id) });
  ok(res, { acceptingOrders: changed.acceptingOrders, outlet: changed });
}));

router.patch("/restaurant/profile", asyncHandler(async (req, res) => {
  const { staff, outlet } = await requireRestaurantOutlet(req);
  if (staff.role !== "RESTAURANT_OWNER") throw new HttpError(403, "Only the Restaurant Owner can update restaurant-wide profile settings", "OWNER_ACCESS_REQUIRED");
  const body = z.object({
    name: z.string().trim().min(2).max(120).optional(),
    cuisine: z.string().trim().max(300).optional(),
    address: z.string().trim().min(5).max(500).optional(),
    isPureVeg: z.boolean().optional(),
    latitude: z.number().finite().min(-90).max(90).optional(),
    longitude: z.number().finite().min(-180).max(180).optional(),
  }).refine(value => Object.keys(value).length > 0, "At least one profile field is required")
    .refine(value => (value.latitude === undefined) === (value.longitude === undefined), "Latitude and longitude must be supplied together").parse(req.body);
  const coordinates = body.latitude === undefined ? null : validateCoordinate({ latitude: body.latitude, longitude: body.longitude }, "outlet coordinates");
  const result = await inTransaction(async session => {
    if (body.name !== undefined || body.cuisine !== undefined) {
      await Restaurant.updateOne({ _id: staff.restaurantId }, { $set: {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.cuisine !== undefined ? { cuisine: body.cuisine } : {}),
      } }, { session });
    }
    if (body.address !== undefined || body.isPureVeg !== undefined || coordinates) {
      await RestaurantOutlet.updateOne({ _id: outlet._id, restaurantId: staff.restaurantId }, { $set: {
        ...(body.address !== undefined ? { address: body.address } : {}),
        ...(body.isPureVeg !== undefined ? { isPureVeg: body.isPureVeg } : {}),
        ...(coordinates ? { latitude: coordinates.latitude, longitude: coordinates.longitude, location: { type: "Point", coordinates: [coordinates.longitude, coordinates.latitude] } } : {}),
      } }, { session });
    }
    const [restaurant, updatedOutlet] = await Promise.all([
      Restaurant.findById(staff.restaurantId).session(session).lean(),
      RestaurantOutlet.findById(outlet._id).session(session).lean(),
    ]);
    return { restaurant, outlet: updatedOutlet };
  });
  // The MongoDB transaction has committed before any cache invalidation.
  await invalidateRestaurantProfileWriteCache(String(outlet._id), String(staff.restaurantId));
  const { queueRestaurantRankingRefresh } = await import("../services/restaurantRanking.service.js");
  await queueRestaurantRankingRefresh("RESTAURANT_PROFILE_OR_OUTLET_SERVICEABILITY_CHANGED", String(staff.restaurantId), String(outlet._id));
  await audit(req, "RESTAURANT_PROFILE_UPDATED", "Restaurant", String(staff.restaurantId), { fields: Object.keys(body), outletId: String(outlet._id), staffId: String(staff._id) });
  ok(res, result);
}));

router.get("/restaurant/menu", asyncHandler(async (req, res) => {
  const { staff, outlet } = await requireRestaurantOutlet(req);
  if (staff.role === "RESTAURANT_MANAGER" && !staff.permissions?.viewDashboard && !staff.permissions?.manageMenuAvailability) {
    throw new HttpError(403, "Your Manager account does not have permission to view this outlet menu", "MANAGER_PERMISSION_DENIED");
  }
  const [categories, items] = await Promise.all([
    MenuCategory.find({ outletId: outlet._id }).sort({ sortOrder: 1 }).lean(),
    MenuItem.find({ outletId: outlet._id }).sort({ createdAt: 1 }).lean(),
  ]);
  ok(res, { outletId: String(outlet._id), categories, items });
}));

router.patch("/restaurant/menu-items/:itemId/availability", asyncHandler(async (req, res) => {
  const { staff, outlet } = await requireRestaurantOutlet(req, "manageMenuAvailability");
  const body = z.object({ available: z.boolean() }).parse(req.body);
  const item = await MenuItem.findOneAndUpdate({ _id: routeParam(req, "itemId"), outletId: outlet._id }, { $set: { available: body.available } }, { new: true });
  if (!item) throw new HttpError(404, "Menu item not found for this outlet", "MENU_ITEM_NOT_FOUND");
  await invalidateMenuItemWriteCache(String(outlet._id));
  const { queueRestaurantRankingRefresh } = await import("../services/restaurantRanking.service.js");
  await queueRestaurantRankingRefresh("OUTLET_MENU_AVAILABILITY_CHANGED", String(staff.restaurantId), String(item._id));
  await audit(req, "RESTAURANT_MENU_AVAILABILITY_CHANGED", "MenuItem", String(item._id), { available: body.available, staffId: String(staff._id), outletId: String(outlet._id) });
  ok(res, item);
}));

router.post("/restaurant/menu-items", asyncHandler(async (req, res) => {
  const { staff, outlet } = await requireRestaurantOutlet(req);
  if (staff.role !== "RESTAURANT_OWNER") throw new HttpError(403, "Only the Restaurant Owner can create menu items", "OWNER_ACCESS_REQUIRED");
  const body = z.object({ name: z.string().trim().min(2).max(120), description: z.string().max(1000).optional(), categoryId: z.string(), pricePaise: z.number().int().positive().max(100_000_000), veg: z.boolean().default(true), imageUrl: z.string().url().optional(), available: z.boolean().default(true), options: z.array(z.object({ name: z.string().trim().min(1).max(80), pricePaise: z.number().int().nonnegative().max(100_000_000), active: z.boolean().default(true) })).max(50).optional() }).parse(req.body);
  const category = await MenuCategory.findOne({ _id: body.categoryId, outletId: outlet._id, active: true });
  if (!category) throw new HttpError(422, "Choose a category belonging to this outlet", "INVALID_MENU_CATEGORY");
  const item = await MenuItem.create({ ...body, restaurantId: staff.restaurantId, outletId: outlet._id, createdBy: staff._id });
  await invalidateMenuItemWriteCache(String(outlet._id));
  const { queueRestaurantRankingRefresh } = await import("../services/restaurantRanking.service.js");
  await queueRestaurantRankingRefresh("OUTLET_MENU_ITEM_CREATED", String(staff.restaurantId), String(item._id));
  await audit(req, "RESTAURANT_MENU_ITEM_CREATED", "MenuItem", String(item._id), { outletId: String(outlet._id) });
  ok(res, item, 201);
}));

router.patch("/restaurant/menu-items/:itemId", asyncHandler(async (req, res) => {
  const { staff, outlet } = await requireRestaurantOutlet(req);
  const body = z.object({ name: z.string().trim().min(2).max(120).optional(), description: z.string().max(1000).optional(), categoryId: z.string().optional(), pricePaise: z.number().int().positive().max(100_000_000).optional(), veg: z.boolean().optional(), imageUrl: z.string().url().nullable().optional(), available: z.boolean().optional(), options: z.array(z.object({ name: z.string().trim().min(1).max(80), pricePaise: z.number().int().nonnegative().max(100_000_000), active: z.boolean() })).max(50).optional() }).parse(req.body);
  if (staff.role === "RESTAURANT_MANAGER") {
    assertManagerPermission(staff, "manageMenuAvailability");
    if (Object.keys(body).some(key => key !== "available")) throw new HttpError(403, "Managers may only update assigned outlet item availability", "MANAGER_PERMISSION_DENIED");
  }
  if (body.categoryId && !await MenuCategory.exists({ _id: body.categoryId, outletId: outlet._id, active: true })) throw new HttpError(422, "Choose a category belonging to this outlet", "INVALID_MENU_CATEGORY");
  const item = await MenuItem.findOneAndUpdate({ _id: routeParam(req, "itemId"), outletId: outlet._id }, { $set: body }, { new: true, runValidators: true });
  if (!item) throw new HttpError(404, "Menu item not found for this outlet", "MENU_ITEM_NOT_FOUND");
  await invalidateMenuItemWriteCache(String(outlet._id));
  await audit(req, "RESTAURANT_MENU_ITEM_UPDATED", "MenuItem", String(item._id), { changes: Object.keys(body), staffId: String(staff._id) });
  ok(res, item);
}));

function periodStart(period: string, now: Date) {
  const start = new Date(now);
  if (period === "TODAY") start.setHours(0, 0, 0, 0);
  else if (period === "WEEK") { start.setDate(start.getDate() - ((start.getDay() + 6) % 7)); start.setHours(0, 0, 0, 0); }
  else if (period === "MONTH") { start.setDate(1); start.setHours(0, 0, 0, 0); }
  else throw new HttpError(400, "Period must be TODAY, WEEK or MONTH", "INVALID_PERIOD");
  return start;
}

router.get("/restaurant/earnings", asyncHandler(async (req, res) => {
  const { staff, outlet } = await requireRestaurantOutlet(req);
  if (staff.role !== "RESTAURANT_OWNER") throw new HttpError(403, "Only the Restaurant Owner can view consolidated financials", "OWNER_ACCESS_REQUIRED");
  const now = new Date(); const period = String(req.query.period ?? "WEEK").toUpperCase(); const from = periodStart(period, now);
  const match = { outletId: outlet._id, paymentStatus: "PAID", createdAt: { $gte: from, $lte: now } };
  const [totals, daily, recentCollections, ledgerRows, ledgerTotals] = await Promise.all([
    FoodOrder.aggregate([{ $match: match }, { $group: { _id: null, orderCount: { $sum: 1 }, itemSubtotalPaise: { $sum: "$subtotalPaise" }, discountPaise: { $sum: "$discountPaise" }, customerDeliveryChargePaise: { $sum: "$customerDeliveryChargePaise" }, customerPaidPaise: { $sum: "$payablePaise" } } }]),
    FoodOrder.aggregate([{ $match: match }, { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } }, revenuePaise: { $sum: "$subtotalPaise" }, orderCount: { $sum: 1 } } }, { $sort: { _id: 1 } }]),
    CaptainCollection.find({ outletId: outlet._id, status: "SETTLED", settledAt: { $gte: from, $lte: now } }).sort({ settledAt: -1 }).limit(20).lean(),
    RestaurantLedgerEntry.find({ outletId: outlet._id, createdAt: { $gte: from, $lte: now } }).sort({ createdAt: -1 }).limit(100).lean(),
    RestaurantLedgerEntry.aggregate([
      { $match: { outletId: outlet._id, createdAt: { $gte: from, $lte: now } } },
      { $group: { _id: "$eventType", amountPaise: { $sum: "$amountPaise" }, count: { $sum: 1 } } },
    ]),
  ]);
  const totalsRow = totals[0] ?? { orderCount: 0, itemSubtotalPaise: 0, discountPaise: 0, customerDeliveryChargePaise: 0, customerPaidPaise: 0 };
  const byEvent = Object.fromEntries(ledgerTotals.map((row: any) => [row._id, { amountPaise: row.amountPaise, count: row.count }]));
  ok(res, {
    period, from, to: now, ...totalsRow,
    deliveryChargeLedgerPaise: byEvent.CUSTOMER_DELIVERY_CHARGE_CREDIT?.amountPaise ?? 0,
    settledCaptainCollectionPaise: byEvent.CAPTAIN_COLLECTION_SETTLED?.amountPaise ?? 0,
    parcelFareLiabilityPaise: byEvent.RESTAURANT_PARCEL_FARE_LIABILITY?.amountPaise ?? 0,
    restaurantWaitingChargeExpensePaise: byEvent.RESTAURANT_WAITING_CHARGE_DEBIT?.amountPaise ?? 0,
    ledgerEventCounts: byEvent, ledgerEntries: ledgerRows,
    // D is recorded as a receivable/credit only; no merchant settlement is claimed until a real route/reference is recorded.
    merchantCreditStatus: ledgerRows.some((row: any) => row.merchantCreditStatus === "CONFIRMED") ? "CONFIRMED" : ledgerRows.some((row: any) => row.merchantCreditStatus === "ROUTED") ? "ROUTED" : "NOT_ROUTED",
    daily, recentCollections,
  });
}));


router.get("/restaurant/reviews", asyncHandler(async (req, res) => {
  const { staff, outlet } = await requireRestaurantOutlet(req, "viewReports");
  const page = Math.max(1, Math.trunc(Number(req.query.page ?? 1) || 1));
  const limit = Math.max(1, Math.min(100, Math.trunc(Number(req.query.limit ?? 30) || 30)));
  // Review visibility remains outlet-scoped. A rating is shown only while its
  // linked FoodOrder remains a genuine paid delivery and has not been excluded.
  const verifiedStages = [
    { $match: { restaurantId: staff.restaurantId, outletId: outlet._id, moderationStatus: "PUBLISHED", rating: { $gte: 1, $lte: 5 } } },
    { $lookup: { from: FoodOrder.collection.name, localField: "foodOrderId", foreignField: "_id", as: "rankingOrder" } },
    { $unwind: "$rankingOrder" },
    { $match: {
      "rankingOrder.orderStatus": { $in: ["DELIVERED", "COMPLETED"] }, "rankingOrder.paymentStatus": "PAID",
      "rankingOrder.isTestOrder": { $ne: true }, "rankingOrder.rankingExcludedAt": null, "rankingOrder.completedAt": { $ne: null },
      $expr: { $and: [{ $eq: ["$rankingOrder.restaurantId", "$restaurantId"] }, { $eq: ["$rankingOrder.outletId", "$outletId"] }, { $eq: ["$rankingOrder.customerId", "$customerId"] }] },
    } },
  ];
  const [idRows, summary] = await Promise.all([
    RestaurantReview.aggregate([...verifiedStages, { $sort: { createdAt: -1, _id: -1 } }, { $skip: (page - 1) * limit }, { $limit: limit }, { $project: { _id: 1 } }]),
    RestaurantReview.aggregate([...verifiedStages, { $group: { _id: null, count: { $sum: 1 }, total: { $sum: "$rating" }, rating1: { $sum: { $cond: [{ $eq: ["$rating", 1] }, 1, 0] } }, rating2: { $sum: { $cond: [{ $eq: ["$rating", 2] }, 1, 0] } }, rating3: { $sum: { $cond: [{ $eq: ["$rating", 3] }, 1, 0] } }, rating4: { $sum: { $cond: [{ $eq: ["$rating", 4] }, 1, 0] } }, rating5: { $sum: { $cond: [{ $eq: ["$rating", 5] }, 1, 0] } } } }]),
  ]);
  const ids = idRows.map((row: any) => row._id);
  const fetched = ids.length ? await RestaurantReview.find({ _id: { $in: ids } }).populate("customerId", "name").lean() : [];
  const byId = new Map(fetched.map((row: any) => [String(row._id), row]));
  const rows = ids.map((id: any) => byId.get(String(id))).filter(Boolean);
  const count = Number(summary[0]?.count ?? 0);
  ok(res, { page, limit, count, totalPages: Math.ceil(count / limit), summary: { count, averageRating: count ? Number((summary[0].total / count).toFixed(2)) : null, distribution: [1,2,3,4,5].map((rating) => Number(summary[0]?.[`rating${rating}`] ?? 0)) }, data: rows });
}));
export default router;
