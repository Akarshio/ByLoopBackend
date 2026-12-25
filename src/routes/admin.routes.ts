import { Router } from "express";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { authenticate, authorize } from "../middleware/auth.js";
import { requireAdmin } from "../middleware/principal.js";
import { asyncHandler, ok, routeParam } from "../lib/http.js";
import { HttpError } from "../lib/errors.js";
import { AdminUser, AuditLog, Captain, CaptainIncident, CaptainStrike, CaptainStrikePolicy, CaptainSuspension, Complaint, Coupon, CouponReservation, DeliveryJob, FoodOrder, MenuCategory, MenuItem, Payment, PricingConfiguration, Refund, Restaurant, RestaurantOutlet, RestaurantStaff, RideBooking, ServiceabilitySettings, OnboardingApplication, RestaurantLedgerEntry, RestaurantSettlement, RestaurantSettlementOrder, SettlementPayment, RestaurantSettlementAudit, RidePaymentDispute, RidePayment, CaptainRideEarning, CaptainRideEarningAdjustment, RideGpsSample } from "../models/index.js";
import { audit } from "../services/audit.service.js";
import { invalidateOutletCache, invalidateOutletActivationCache, invalidateRestaurantActivationCache, invalidateRestaurantCatalogueCache, invalidateMenuCategoryWriteCache, invalidateMenuItemWriteCache } from "../services/redis-cache-invalidation.service.js";
import { inTransaction } from "../lib/transaction.js";
import { calculateRestaurantSettlementLine, calculateSettlementTotals, deriveSettlementStatus } from "../services/settlement.service.js";
import { canCreateOnboardingApplication, onboardingTransition } from "../services/policies.js";
import { validateRideTimeWindows } from "../lib/ridePolicy.js";
import { calculateRideFare } from "../services/pricing.service.js";

const router = Router();
router.use(authenticate, authorize("ADMIN"));
const money = z.number().int().min(0).max(100_000_000);
const distanceSlabs = z.array(z.object({ minKm: z.number().min(0), maxKm: z.number().positive(), amountPaise: money })).min(1);
const cartSlabs = z.array(z.object({ minCartPaise: money, maxCartPaise: z.number().int().positive().nullable(), amountPaise: money })).min(1);
const locationInput = z.object({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180) });

// Google Forms are reviewed by the owner. This API stores workflow metadata only; never store document numbers here.
router.get("/admin/onboarding/applications", asyncHandler(async (req, res) => {
  await requireAdmin(req);
  const role = typeof req.query.role === "string" ? req.query.role : undefined;
  const status = typeof req.query.status === "string" ? req.query.status : undefined;
  const filter: Record<string, unknown> = {};
  if (role) filter.role = z.enum(["CAPTAIN", "RESTAURANT"]).parse(role);
  if (status) filter.status = z.enum(["APPLICATION", "PENDING_REVIEW", "APPROVED", "REJECTED", "ACTIVE"]).parse(status);
  const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? 100) || 100));
  const applications = await OnboardingApplication.find(filter).select("-__v").sort({ createdAt: -1 }).limit(limit).lean();
  ok(res, applications);
}));
router.get("/admin/onboarding/applications/:applicationId", asyncHandler(async (req, res) => {
  await requireAdmin(req);
  const application = await OnboardingApplication.findById(routeParam(req, "applicationId")).lean();
  if (!application) throw new HttpError(404, "Onboarding application not found", "ONBOARDING_APPLICATION_NOT_FOUND");
  ok(res, application);
}));
router.post("/admin/onboarding/applications", asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req);
  const body = z.object({
    role: z.enum(["CAPTAIN", "RESTAURANT"]),
    phone: z.string().regex(/^[6-9]\d{9}$/),
    applicantName: z.string().trim().min(2).max(120),
  }).strict().parse(req.body);
  const existing = await OnboardingApplication.findOne({ role: body.role, phone: body.phone, status: { $ne: "REJECTED" } }).select("status").lean();
  if (!canCreateOnboardingApplication(existing ? [existing.status as any] : [])) throw new HttpError(409, "An open or active onboarding application already exists for this role and mobile number", "ONBOARDING_APPLICATION_EXISTS");
  let application: any;
  try {
    application = await OnboardingApplication.create({
      ...body,
      applicationReference: `BL-${Date.now().toString(36).toUpperCase()}-${randomBytes(3).toString("hex").toUpperCase()}`,
      activeApplicationKey: `${body.role}:${body.phone}`,
      status: onboardingTransition("SUBMIT_REVIEW", "APPLICATION"),
      createdBy: admin._id,
    });
  } catch (error: any) {
    if (error?.code === 11000) throw new HttpError(409, "An open or active onboarding application already exists for this role and mobile number", "ONBOARDING_APPLICATION_EXISTS");
    throw error;
  }
  await audit(req, "ONBOARDING_APPLICATION_CREATED", "OnboardingApplication", String(application._id), { role: body.role, status: application.status });
  ok(res, application, 201);
}));
router.post("/admin/onboarding/applications/:applicationId/submit-review", asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req);
  const application = await OnboardingApplication.findOneAndUpdate(
    { _id: routeParam(req, "applicationId"), status: "APPLICATION" },
    { $set: { status: onboardingTransition("SUBMIT_REVIEW", "APPLICATION") } },
    { new: true, runValidators: true },
  );
  if (!application) throw new HttpError(409, "Only an APPLICATION can be moved to PENDING_REVIEW", "INVALID_ONBOARDING_TRANSITION");
  await audit(req, "ONBOARDING_SUBMITTED_FOR_REVIEW", "OnboardingApplication", String(application._id), { role: application.role });
  ok(res, application);
}));
router.post("/admin/onboarding/applications/:applicationId/approve", asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req);
  const snapshot = await OnboardingApplication.findById(routeParam(req, "applicationId")).lean();
  if (!snapshot) throw new HttpError(404, "Onboarding application not found", "ONBOARDING_APPLICATION_NOT_FOUND");

  let captainInput: { name: string } | null = null;
  let restaurantInput: {
    name: string; cuisine?: string; supportPhone?: string; whatsappNumber?: string;
    outlet: { name: string; code: string; address: string; latitude: number; longitude: number; supportPhone?: string; whatsappNumber?: string; isPureVeg: boolean };
  } | null = null;
  if (snapshot.role === "CAPTAIN") {
    captainInput = z.object({ name: z.string().trim().min(2).max(100) }).strict().parse(req.body);
  } else {
    restaurantInput = z.object({
      name: z.string().trim().min(2).max(120),
      cuisine: z.string().max(200).optional(),
      supportPhone: z.string().regex(/^[6-9]\d{9}$/).optional(),
      whatsappNumber: z.string().regex(/^[6-9]\d{9}$/).optional(),
      outlet: z.object({
        name: z.string().trim().min(2).max(100),
        code: z.string().trim().min(2).max(30),
        address: z.string().trim().min(5).max(300),
        latitude: z.number().min(-90).max(90),
        longitude: z.number().min(-180).max(180),
        supportPhone: z.string().regex(/^[6-9]\d{9}$/).optional(),
        whatsappNumber: z.string().regex(/^[6-9]\d{9}$/).optional(),
        isPureVeg: z.boolean().default(false),
      }).strict(),
    }).strict().parse(req.body);
  }

  const approved = await inTransaction(async (session) => {
    const application = await OnboardingApplication.findOne({ _id: routeParam(req, "applicationId"), status: "PENDING_REVIEW" }).session(session);
    if (!application) throw new HttpError(409, "Only a PENDING_REVIEW application can be approved", "INVALID_ONBOARDING_TRANSITION");
    if (application.role === "CAPTAIN") {
      if (await Captain.findOne({ phone: application.phone }).session(session)) throw new HttpError(409, "A Captain account already exists for this mobile number", "CAPTAIN_ACCOUNT_EXISTS");
      const [captain] = await Captain.create([{ phone: application.phone, name: captainInput!.name, status: "PENDING", isAvailable: false }], { session });
      if (!captain) throw new HttpError(500, "Captain provisioning did not return an account", "CAPTAIN_PROVISIONING_FAILED");
      application.provisionedPrincipalId = captain._id;
    } else {
      if (await RestaurantStaff.findOne({ phone: application.phone, role: "RESTAURANT_OWNER" }).session(session)) throw new HttpError(409, "A restaurant owner account already exists for this mobile number", "RESTAURANT_ACCOUNT_EXISTS");
      const input = restaurantInput!;
      const [restaurant] = await Restaurant.create([{ name: input.name, cuisine: input.cuisine ?? "", supportPhone: input.supportPhone ?? application.phone, whatsappNumber: input.whatsappNumber ?? null, active: false }], { session });
      if (!restaurant) throw new HttpError(500, "Restaurant provisioning did not return an account", "RESTAURANT_PROVISIONING_FAILED");
      const [outlet] = await RestaurantOutlet.create([{
        restaurantId: restaurant._id,
        name: input.outlet.name,
        code: input.outlet.code,
        address: input.outlet.address,
        latitude: input.outlet.latitude,
        longitude: input.outlet.longitude,
        location: { type: "Point", coordinates: [input.outlet.longitude, input.outlet.latitude] },
        active: false,
        deliveryEnabled: false,
        acceptingOrders: false,
        maxDeliveryRadiusKm: 7,
        supportPhone: input.outlet.supportPhone ?? application.phone,
        whatsappNumber: input.outlet.whatsappNumber ?? null,
        isPureVeg: input.outlet.isPureVeg,
      }], { session });
      if (!outlet) throw new HttpError(500, "Outlet provisioning did not return an account", "OUTLET_PROVISIONING_FAILED");
      const [staff] = await RestaurantStaff.create([{
        phone: application.phone,
        name: application.applicantName,
        role: "RESTAURANT_OWNER",
        restaurantId: restaurant._id,
        outletIds: [outlet._id],
        active: false,
      }], { session });
      if (!staff) throw new HttpError(500, "Restaurant staff provisioning did not return an account", "RESTAURANT_STAFF_PROVISIONING_FAILED");
      application.provisionedPrincipalId = staff._id;
      application.restaurantId = restaurant._id;
      application.outletId = outlet._id;
    }
    application.status = onboardingTransition("APPROVE", application.status as any);
    application.reviewedBy = admin._id;
    application.reviewedAt = new Date();
    application.rejectionReason = null;
    await application.save({ session });
    return application;
  });
  await audit(req, "ONBOARDING_APPLICATION_APPROVED", "OnboardingApplication", String(approved._id), { role: approved.role, provisioned: true });
  ok(res, approved);
}));
router.post("/admin/onboarding/applications/:applicationId/reject", asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req);
  const body = z.object({ reason: z.string().trim().min(3).max(1000) }).strict().parse(req.body);
  const application = await OnboardingApplication.findOneAndUpdate(
    { _id: routeParam(req, "applicationId"), status: "PENDING_REVIEW" },
    { $set: { status: onboardingTransition("REJECT", "PENDING_REVIEW"), rejectionReason: body.reason, reviewNote: body.reason, reviewedBy: admin._id, reviewedAt: new Date() }, $unset: { activeApplicationKey: 1 } },
    { new: true, runValidators: true },
  );
  if (!application) throw new HttpError(409, "Only a PENDING_REVIEW application can be rejected", "INVALID_ONBOARDING_TRANSITION");
  await audit(req, "ONBOARDING_APPLICATION_REJECTED", "OnboardingApplication", String(application._id), { role: application.role });
  ok(res, application);
}));
router.post("/admin/onboarding/applications/:applicationId/activate", asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req);
  const body = z.object({ note: z.string().trim().max(1000).optional() }).strict().parse(req.body ?? {});
  const activated = await inTransaction(async (session) => {
    const application = await OnboardingApplication.findOne({ _id: routeParam(req, "applicationId"), status: "APPROVED" }).session(session);
    if (!application || !application.provisionedPrincipalId) throw new HttpError(409, "Only an APPROVED and provisioned application can be activated", "INVALID_ONBOARDING_TRANSITION");
    if (application.role === "CAPTAIN") {
      const captain = await Captain.findOneAndUpdate(
        { _id: application.provisionedPrincipalId, status: "PENDING" },
        { $set: { status: "ACTIVE", isAvailable: false, verifiedAt: new Date() } },
        { new: true, session, runValidators: true },
      );
      if (!captain) throw new HttpError(409, "Provisioned Captain is not in the expected pending state", "CAPTAIN_ACTIVATION_CONFLICT");
    } else {
      const staff = await RestaurantStaff.findOneAndUpdate(
        { _id: application.provisionedPrincipalId, active: false },
        { $set: { active: true } },
        { new: true, session, runValidators: true },
      );
      if (!staff || !application.restaurantId || !application.outletId) throw new HttpError(409, "Provisioned restaurant account is not in the expected pending state", "RESTAURANT_ACTIVATION_CONFLICT");
      const restaurant = await Restaurant.findOneAndUpdate({ _id: application.restaurantId, active: false }, { $set: { active: true } }, { new: true, session, runValidators: true });
      const outlet = await RestaurantOutlet.findOneAndUpdate({ _id: application.outletId, restaurantId: application.restaurantId, active: false }, { $set: { active: true } }, { new: true, session, runValidators: true });
      if (!restaurant || !outlet) throw new HttpError(409, "Provisioned restaurant or outlet is not in the expected pending state", "RESTAURANT_ACTIVATION_CONFLICT");
    }
    application.status = onboardingTransition("ACTIVATE", application.status as any);
    application.activatedBy = admin._id;
    application.activatedAt = new Date();
    if (body.note) application.reviewNote = body.note;
    await application.save({ session });
    return application;
  });
  if (activated.role === "RESTAURANT" && activated.restaurantId && activated.outletId) {
    await invalidateOutletActivationCache(String(activated.outletId), String(activated.restaurantId));
  }
  await audit(req, "ONBOARDING_ACCOUNT_ACTIVATED", "OnboardingApplication", String(activated._id), { role: activated.role });
  ok(res, activated);
}));

router.post("/admin/restaurants", asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req);
  const body = z.object({ name: z.string().trim().min(2).max(120), cuisine: z.string().max(200).optional(), rating: z.number().min(0).max(5).nullable().optional(), supportPhone: z.string().optional(), whatsappNumber: z.string().optional(), active: z.boolean().default(true) }).parse(req.body);
  const restaurant = await Restaurant.create(body);
  await invalidateRestaurantCatalogueCache();
  await audit(req, "RESTAURANT_CREATED", "Restaurant", String(restaurant._id));
  ok(res, restaurant, 201);
}));
router.get("/admin/restaurants", asyncHandler(async (req, res) => { await requireAdmin(req); ok(res, await Restaurant.find().sort({ name: 1 }).lean()); }));
router.patch("/admin/restaurants/:restaurantId", asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req);
  const body = z.object({ name: z.string().trim().min(2).max(120).optional(), cuisine: z.string().max(200).optional(), rating: z.number().min(0).max(5).nullable().optional(), supportPhone: z.string().nullable().optional(), whatsappNumber: z.string().nullable().optional(), active: z.boolean().optional() }).parse(req.body);
  const restaurant = await Restaurant.findByIdAndUpdate(routeParam(req, "restaurantId"), { $set: body }, { new: true, runValidators: true });
  if (!restaurant) throw new HttpError(404, "Restaurant not found", "RESTAURANT_NOT_FOUND");
  if (body.active !== undefined) await invalidateRestaurantActivationCache();
  else await invalidateRestaurantCatalogueCache();
  await audit(req, "RESTAURANT_UPDATED", "Restaurant", String(restaurant._id)); ok(res, restaurant);
}));
router.post("/admin/restaurants/:restaurantId/outlets", asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req);
  const body = z.object({ name: z.string().min(2).max(100), code: z.string().trim().min(2).max(30), address: z.string().min(5).max(300), location: locationInput, active: z.boolean().default(true), deliveryEnabled: z.boolean().default(true), maxDeliveryRadiusKm: z.number().positive().max(7).default(7), supportPhone: z.string().optional(), whatsappNumber: z.string().optional(), isPureVeg: z.boolean().default(false) }).parse(req.body);
  const restaurant = await Restaurant.findById(routeParam(req, "restaurantId"));
  if (!restaurant) throw new HttpError(404, "Restaurant not found", "RESTAURANT_NOT_FOUND");
  const outlet = await RestaurantOutlet.create({ restaurantId: restaurant._id, ...body, latitude: body.location.latitude, longitude: body.location.longitude, location: { type: "Point", coordinates: [body.location.longitude, body.location.latitude] } });
  await invalidateOutletCache(String(outlet._id), String(restaurant._id));
  await audit(req, "OUTLET_CREATED", "RestaurantOutlet", String(outlet._id), { restaurantId: String(restaurant._id) }); ok(res, outlet, 201);
}));
router.patch("/admin/outlets/:outletId", asyncHandler(async (req, res) => {
  const body = z.object({ name: z.string().min(2).max(100).optional(), address: z.string().min(5).max(300).optional(), location: locationInput.optional(), active: z.boolean().optional(), deliveryEnabled: z.boolean().optional(), acceptingOrders: z.boolean().optional(), maxDeliveryRadiusKm: z.number().positive().max(7).optional(), supportPhone: z.string().nullable().optional(), whatsappNumber: z.string().nullable().optional(), isPureVeg: z.boolean().optional() }).parse(req.body);
  const set: Record<string, unknown> = { ...body };
  delete set.location;
  if (body.location) { set.latitude = body.location.latitude; set.longitude = body.location.longitude; set.location = { type: "Point", coordinates: [body.location.longitude, body.location.latitude] }; }
  const outlet = await RestaurantOutlet.findByIdAndUpdate(routeParam(req, "outletId"), { $set: set }, { new: true, runValidators: true });
  if (!outlet) throw new HttpError(404, "Outlet not found", "OUTLET_NOT_FOUND");
  if (body.active !== undefined) await invalidateOutletActivationCache(String(outlet._id), String(outlet.restaurantId));
  else await invalidateOutletCache(String(outlet._id), String(outlet.restaurantId));
  await audit(req, "OUTLET_UPDATED", "RestaurantOutlet", String(outlet._id), { changes: Object.keys(set) }); ok(res, outlet);
}));
router.get("/admin/outlets", asyncHandler(async (req, res) => {
  await requireAdmin(req);
  const filter = typeof req.query.restaurantId === "string" ? { restaurantId: req.query.restaurantId } : {};
  ok(res, await RestaurantOutlet.find(filter).populate("restaurantId", "name").sort({ createdAt: -1 }).lean());
}));
router.post("/admin/restaurant-staff", asyncHandler(async (req, res) => {
  const body = z.object({ phone: z.string().regex(/^[6-9]\d{9}$/), name: z.string().max(100).optional(), role: z.enum(["RESTAURANT_OWNER", "RESTAURANT_MANAGER"]), restaurantId: z.string(), outletIds: z.array(z.string()).min(1) }).parse(req.body);
  const outlets = await RestaurantOutlet.find({ _id: { $in: body.outletIds }, restaurantId: body.restaurantId, active: true });
  if (outlets.length !== new Set(body.outletIds).size) throw new HttpError(400, "Every selected outlet must belong to the specified restaurant and be active", "INVALID_OUTLET_ASSIGNMENT");
  const staff = await RestaurantStaff.findOneAndUpdate({ phone: body.phone, restaurantId: body.restaurantId }, { $set: { ...body, outletIds: body.outletIds, active: true } }, { upsert: true, new: true, setDefaultsOnInsert: true });
  ok(res, staff, 201);
}));
router.get("/admin/restaurant-staff", asyncHandler(async (req, res) => {
  await requireAdmin(req); const filter = typeof req.query.restaurantId === "string" ? { restaurantId: req.query.restaurantId } : {};
  ok(res, await RestaurantStaff.find(filter).populate("restaurantId", "name").populate("outletIds", "name code").lean());
}));

router.post("/admin/menu-categories", asyncHandler(async (req, res) => {
  await requireAdmin(req);
  const body = z.object({ outletId: z.string(), name: z.string().trim().min(1).max(80), sortOrder: z.number().int().default(0), active: z.boolean().default(true) }).parse(req.body);
  if (!await RestaurantOutlet.exists({ _id: body.outletId })) throw new HttpError(404, "Outlet not found", "OUTLET_NOT_FOUND");
  const category = await MenuCategory.create(body);
  await invalidateMenuCategoryWriteCache(String(category.outletId));
  ok(res, category, 201);
}));
router.patch("/admin/menu-categories/:categoryId", asyncHandler(async (req, res) => {
  await requireAdmin(req);
  const body = z.object({ name: z.string().trim().min(1).max(80).optional(), sortOrder: z.number().int().optional(), active: z.boolean().optional() }).parse(req.body);
  const category = await MenuCategory.findByIdAndUpdate(routeParam(req, "categoryId"), { $set: body }, { new: true, runValidators: true });
  if (!category) throw new HttpError(404, "Menu category not found", "CATEGORY_NOT_FOUND");
  await invalidateMenuCategoryWriteCache(String(category.outletId));
  ok(res, category);
}));
router.post("/admin/menu-items", asyncHandler(async (req, res) => {
  await requireAdmin(req);
  const body = z.object({ outletId: z.string(), categoryId: z.string(), name: z.string().trim().min(1).max(120), description: z.string().max(1000).optional(), imageUrl: z.string().url().nullable().optional(), pricePaise: money, veg: z.boolean().default(true), available: z.boolean().default(true), preparationTimeMinutes: z.number().int().positive().nullable().optional(), options: z.array(z.object({ name: z.string().min(1).max(80), pricePaise: money, active: z.boolean().default(true) })).optional() }).parse(req.body);
  const category = await MenuCategory.findOne({ _id: body.categoryId, outletId: body.outletId });
  const outlet = await RestaurantOutlet.findById(body.outletId);
  if (!category || !outlet) throw new HttpError(404, "Outlet or category not found", "MENU_PARENT_NOT_FOUND");
  const item = await MenuItem.create({ ...body, restaurantId: outlet.restaurantId });
  await invalidateMenuItemWriteCache(String(outlet._id));
  ok(res, item, 201);
}));
router.patch("/admin/menu-items/:itemId", asyncHandler(async (req, res) => {
  await requireAdmin(req);
  const body = z.object({ categoryId: z.string().optional(), name: z.string().trim().min(1).max(120).optional(), description: z.string().max(1000).optional(), imageUrl: z.string().url().nullable().optional(), pricePaise: money.optional(), veg: z.boolean().optional(), available: z.boolean().optional(), preparationTimeMinutes: z.number().int().positive().nullable().optional(), options: z.array(z.object({ name: z.string().min(1).max(80), pricePaise: money, active: z.boolean() })).optional() }).parse(req.body);
  const item = await MenuItem.findByIdAndUpdate(routeParam(req, "itemId"), { $set: body }, { new: true, runValidators: true });
  if (!item) throw new HttpError(404, "Menu item not found", "MENU_ITEM_NOT_FOUND");
  await invalidateMenuItemWriteCache(String(item.outletId));
  ok(res, item);
}));

router.put("/admin/pricing", asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req);
  const body = z.object({
    maxDeliveryRadiusKm: z.number().positive().max(7), parcelFareSlabs: distanceSlabs,
    customerDeliveryDistanceSlabs: distanceSlabs, customerDeliveryCartValueSlabs: cartSlabs,
    customerDeliveryCombineMode: z.enum(["DISTANCE_ONLY", "CART_ONLY", "SUM", "MAX"]),
    rideFareSlabs: z.array(z.object({ minKm: z.number().min(0), maxKm: z.number().positive(), baseFarePaise: money, perKmPaise: money })).min(1),
    ridePaymentCollectionTiming: z.enum(["BOOKING", "COMPLETION"]), effectiveFrom: z.string().datetime().optional(),
  }).parse(req.body);
  validateContiguous(body.parcelFareSlabs.map((s) => ({ minKm: s.minKm, maxKm: s.maxKm })));
  validateContiguous(body.customerDeliveryDistanceSlabs.map((s) => ({ minKm: s.minKm, maxKm: s.maxKm })));
  validateContiguous(body.rideFareSlabs.map((s) => ({ minKm: s.minKm, maxKm: s.maxKm })));
  validateCartSlabs(body.customerDeliveryCartValueSlabs);
  const latest = await PricingConfiguration.findOne().sort({ version: -1 });
  const version = Number(latest?.version ?? 0) + 1;
  const effectiveFrom = body.effectiveFrom ? new Date(body.effectiveFrom) : new Date();
  await PricingConfiguration.updateMany({ active: true }, { $set: { active: false, effectiveTo: effectiveFrom } });
  const config = await PricingConfiguration.create({ key: "ACTIVE", version, active: true, effectiveFrom, ...body, createdBy: admin._id });
  await ServiceabilitySettings.updateMany({ active: true }, { $set: { active: false } });
  await ServiceabilitySettings.create({ key: "ACTIVE", version, maxDeliveryRadiusKm: body.maxDeliveryRadiusKm, active: true, updatedBy: admin._id });
  await audit(req, "PRICING_CONFIGURATION_PUBLISHED", "PricingConfiguration", String(config._id), { version });
  ok(res, config, 201);
}));
router.get("/admin/pricing", asyncHandler(async (req, res) => { await requireAdmin(req); ok(res, await PricingConfiguration.find().sort({ version: -1 }).limit(50).lean()); }));
router.get("/admin/ride-fare-reviews", asyncHandler(async (req, res) => {
  await requireAdmin(req);
  const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? 100) || 100));
  const rides = await RideBooking.find({ status: "RIDE_COMPLETED", fareStatus: "REVIEW_REQUIRED" })
    .select("bookingNumber customerId captainId pickup destination estimatedFarePaise fareReviewReason gpsSampleCount gpsHasGap completionGpsStatus completionGpsCheckedAt completionGpsDestinationDistanceMeters completionGpsFinalSampleAcknowledged completionGpsReviewOverride completedAt createdAt")
    .populate("customerId", "name phone").populate("captainId", "name phone")
    .sort({ completedAt: -1 }).limit(limit).lean();
  ok(res, rides);
}));
router.get("/admin/rides/:rideId/gps-samples", asyncHandler(async (req, res) => {
  await requireAdmin(req);
  const ride = await RideBooking.findById(routeParam(req, "rideId")).select("_id bookingNumber status completionGpsStatus completionGpsFinalSampleAcknowledged").lean();
  if (!ride) throw new HttpError(404, "Ride not found", "RIDE_NOT_FOUND");
  const limit = Math.min(500, Math.max(1, Number(req.query.limit ?? 200) || 200));
  const after = typeof req.query.after === "string" ? new Date(req.query.after) : null;
  const afterId = typeof req.query.afterId === "string" ? req.query.afterId : null;
  if (after && !Number.isFinite(after.getTime())) throw new HttpError(400, "The after cursor must be a valid ISO timestamp", "INVALID_GPS_SAMPLE_CURSOR");
  if (afterId && !/^[a-fA-F0-9]{24}$/.test(afterId)) throw new HttpError(400, "The afterId cursor must be a MongoDB ObjectId", "INVALID_GPS_SAMPLE_CURSOR");
  if (Boolean(after) !== Boolean(afterId)) throw new HttpError(400, "Both after and afterId are required together", "INVALID_GPS_SAMPLE_CURSOR");
  const filter: Record<string, unknown> = { rideId: ride._id };
  if (after && afterId) filter.$or = [
    { serverReceivedAt: { $gt: after } },
    { serverReceivedAt: after, _id: { $gt: afterId } },
  ];
  const samples = await RideGpsSample.find(filter)
    .select("clientSampleId clientTimestamp serverReceivedAt latitude longitude accuracyM isFinalSample")
    .sort({ serverReceivedAt: 1, _id: 1 }).limit(limit + 1).lean();
  const hasMore = samples.length > limit;
  const page = hasMore ? samples.slice(0, limit) : samples;
  const lastSample: any = page[page.length - 1];
  const nextCursor = hasMore && lastSample ? {
    after: lastSample.serverReceivedAt.toISOString(), afterId: String(lastSample._id),
  } : null;
  await audit(req, "RIDE_GPS_EVIDENCE_VIEWED", "RideBooking", String(ride._id), { returnedSamples: page.length, hasMore });
  ok(res, {
    ride,
    samples: page,
    nextCursor,
    notice: "These are operational GPS evidence samples, not a verified road route or payable travelled-distance total.",
  });
}));

router.post("/admin/rides/:rideId/fare-review", asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req);
  const body = z.object({
    verifiedDistanceKm: z.number().positive().max(100),
    evidenceReference: z.string().trim().min(3).max(200),
    note: z.string().trim().min(3).max(1000),
  }).strict().parse(req.body);
  const result = await inTransaction(async (session) => {
    const ride = await RideBooking.findOne({ _id: routeParam(req, "rideId"), status: "RIDE_COMPLETED" }).session(session);
    if (!ride) throw new HttpError(404, "Completed Ride not found", "RIDE_NOT_FOUND");
    if (ride.fareStatus === "FINAL" && ride.fareReviewResolution?.resolvedAt) {
      return { ride, payment: await RidePayment.findOne({ rideId: ride._id }).session(session), reused: true };
    }
    if (ride.fareStatus !== "REVIEW_REQUIRED" || !ride.fareSnapshot) throw new HttpError(409, "This Ride does not require fare review or has no immutable tariff snapshot", "RIDE_FARE_REVIEW_NOT_AVAILABLE");
    if (!ride.captainId) throw new HttpError(409, "Ride has no assigned Captain for direct payment", "RIDE_CAPTAIN_NOT_ASSIGNED");
    if (!ride.startedAt || !ride.completedAt) throw new HttpError(409, "Server-recorded Ride start/completion timestamps are required before resolving fare", "RIDE_DURATION_UNAVAILABLE");
    const durationMinutes = Math.max(0, Math.ceil((ride.completedAt.getTime() - ride.startedAt.getTime()) / 60_000));
    const snapshot: any = ride.fareSnapshot;
    const fare = calculateRideFare({
      distanceKm: body.verifiedDistanceKm, durationMinutes,
      baseFarePaise: Number(snapshot.baseFarePaise ?? 0), perKmPaise: Number(snapshot.perKmPaise ?? 0),
      perMinutePaise: Number(snapshot.perMinutePaise ?? 0), minimumFarePaise: Number(snapshot.minimumFarePaise ?? 0),
      timeMultiplier: Number(snapshot.timeMultiplier ?? 1), timeAdditionalPaise: Number(snapshot.timeAdditionalPaise ?? 0),
      roundingRule: String(snapshot.roundingRule ?? "NEAREST_RUPEE"),
    });
    const resolvedAt = new Date();
    ride.actualDistanceKm = Number(body.verifiedDistanceKm.toFixed(3));
    ride.distanceSource = "ADMIN_VERIFIED";
    ride.fareStatus = "FINAL";
    ride.fareReviewReason = null;
    ride.finalFarePaise = fare.farePaise;
    ride.fareReviewResolution = {
      verifiedDistanceKm: body.verifiedDistanceKm, durationMinutes,
      evidenceReference: body.evidenceReference, note: body.note, resolvedBy: admin._id, resolvedAt,
    } as any;
    ride.fareSnapshot.durationMinutes = durationMinutes;
    ride.fareSnapshot.finalDistanceKm = Number(body.verifiedDistanceKm.toFixed(3));
    ride.fareSnapshot.finalFarePaise = fare.farePaise;
    await ride.save({ session });
    const payment = await RidePayment.findOneAndUpdate(
      { rideId: ride._id },
      { $setOnInsert: {
        rideId: ride._id, customerId: ride.customerId, captainId: ride.captainId,
        finalFarePaise: fare.farePaise, method: ride.paymentMethod, status: "PAYMENT_PENDING",
        audit: [{ actorId: admin._id, actorRole: "ADMIN", action: "ADMIN_FARE_REVIEW_FINALIZED", at: resolvedAt, metadata: { verifiedDistanceKm: body.verifiedDistanceKm, durationMinutes, farePaise: fare.farePaise } }],
      } }, { upsert: true, new: true, session, setDefaultsOnInsert: true },
    );
    return { ride, payment, reused: false, fareBreakdown: fare.fareBreakdown };
  });
  if (!result.reused) await audit(req, "RIDE_FARE_REVIEW_FINALIZED", "RideBooking", String(result.ride._id), { verifiedDistanceKm: body.verifiedDistanceKm, durationMinutes: result.ride.fareReviewResolution?.durationMinutes, evidenceReference: body.evidenceReference, note: body.note, finalFarePaise: result.ride.finalFarePaise });
  ok(res, result, result.reused ? 200 : 201);
}));

router.get("/admin/ride-fare", asyncHandler(async (req, res) => {
  await requireAdmin(req);
  ok(res, await PricingConfiguration.find({ $or: [{ rideBaseFarePaise: { $ne: null }, ridePerKmPaise: { $ne: null } }, { rideFareSlabs: { $exists: true, $ne: [] } }] }).sort({ version: -1 }).limit(100).lean());
}));
router.put("/admin/ride-fare", asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req);
  const body = z.object({
    baseFarePaise: money, perKmPaise: money, perMinutePaise: money, minimumFarePaise: money,
    roundingRule: z.enum(["NEAREST_RUPEE", "NEAREST_PAISE", "CEIL_RUPEE"]), currency: z.literal("INR"),
    timeWindows: z.array(z.object({ daysOfWeek: z.array(z.number().int().min(0).max(6)).min(1).max(7), startMinute: z.number().int().min(0).max(1439), endMinute: z.number().int().min(0).max(1439), multiplier: z.number().min(0.1).max(10), additionalPaise: money })).max(100),
    effectiveFrom: z.string().datetime(),
  }).strict().parse(req.body);
  validateRideTimeWindows(body.timeWindows);
  const effectiveFrom = new Date(body.effectiveFrom);
  if (effectiveFrom.getTime() < Date.now() - 60_000) throw new HttpError(400, "Effective date must be in the future or current time", "INVALID_EFFECTIVE_DATE");
  const latest = await PricingConfiguration.findOne().sort({ version: -1 });
  if (!latest) throw new HttpError(409, "Create the shared pricing configuration first; ride fares cannot create a parallel pricing record", "BASE_PRICING_NOT_CONFIGURED");
  const version = Number(latest.version) + 1;
  await PricingConfiguration.updateMany({ active: true, effectiveTo: null, effectiveFrom: { $lt: effectiveFrom } }, { $set: { effectiveTo: effectiveFrom } });
  const config = await PricingConfiguration.create({
    ...latest.toObject(), _id: undefined, createdAt: undefined, updatedAt: undefined,
    key: "ACTIVE", version, active: true, effectiveFrom, effectiveTo: null,
    rideBaseFarePaise: body.baseFarePaise, ridePerKmPaise: body.perKmPaise, ridePerMinutePaise: body.perMinutePaise,
    rideMinimumFarePaise: body.minimumFarePaise, rideRoundingRule: body.roundingRule, rideCurrency: body.currency,
    rideTimeWindows: body.timeWindows, createdBy: admin._id,
  });
  await audit(req, "RIDE_FARE_CONFIGURATION_PUBLISHED", "PricingConfiguration", String(config._id), { version, effectiveFrom: effectiveFrom.toISOString() });
  ok(res, config, 201);
}));

router.get("/admin/serviceability", asyncHandler(async (req, res) => { await requireAdmin(req); ok(res, await ServiceabilitySettings.find().sort({ version: -1 }).lean()); }));
function validateContiguous(slabs: Array<{ minKm: number; maxKm: number }>) {
  const sorted = [...slabs].sort((a, b) => a.minKm - b.minKm);
  for (let i = 0; i < sorted.length; i += 1) {
    const current = sorted[i]!;
    const previous = i > 0 ? sorted[i - 1]! : undefined;
    if (current.maxKm <= current.minKm || (previous && previous.maxKm !== current.minKm)) throw new HttpError(400, "Distance pricing slabs must be contiguous and non-overlapping", "INVALID_PRICING_RULE");
  }
}
function validateCartSlabs(slabs: Array<{ minCartPaise: number; maxCartPaise: number | null; amountPaise: number }>) {
  const sorted = [...slabs].sort((a, b) => a.minCartPaise - b.minCartPaise);
  for (let i = 0; i < sorted.length; i += 1) {
    const current = sorted[i]!;
    const previous = i > 0 ? sorted[i - 1]! : undefined;
    if (current.maxCartPaise !== null && current.maxCartPaise <= current.minCartPaise) throw new HttpError(400, "Cart-value slab upper bound must exceed its lower bound", "INVALID_PRICING_RULE");
    if (previous && (previous.maxCartPaise == null || previous.maxCartPaise !== current.minCartPaise)) throw new HttpError(400, "Cart-value slabs must be contiguous and non-overlapping", "INVALID_PRICING_RULE");
    if (i === sorted.length - 1 && current.maxCartPaise !== null) throw new HttpError(400, "Final cart-value slab must have an unlimited upper bound", "INVALID_PRICING_RULE");
  }
}

router.post("/admin/coupons", asyncHandler(async (req, res) => {
  await requireAdmin(req);
  const body = z.object({ code: z.string().trim().min(3).max(30), discountType: z.enum(["FLAT", "PERCENT"]), value: z.number().positive(), maxDiscountPaise: money.nullable().optional(), minCartPaise: money.default(0), startsAt: z.string().datetime().nullable().optional(), endsAt: z.string().datetime().nullable().optional(), usageLimit: z.number().int().positive().nullable().optional(), active: z.boolean().default(true), discountFundingSource: z.enum(["PLATFORM", "RESTAURANT"]).default("PLATFORM") }).parse(req.body);
  ok(res, await Coupon.create({ ...body, code: body.code.toUpperCase(), startsAt: body.startsAt ? new Date(body.startsAt) : null, endsAt: body.endsAt ? new Date(body.endsAt) : null }), 201);
}));
router.get("/admin/coupons", asyncHandler(async (req, res) => { await requireAdmin(req); ok(res, await Coupon.find().sort({ createdAt: -1 }).lean()); }));

router.get("/admin/captains", asyncHandler(async (req, res) => { await requireAdmin(req); ok(res, await Captain.find().select("-location").sort({ createdAt: -1 }).lean()); }));
router.get("/admin/captains/:captainId/incidents", asyncHandler(async (req, res) => { await requireAdmin(req); const captainId = routeParam(req, "captainId"); ok(res, { incidents: await CaptainIncident.find({ captainId }).populate("complaintId").sort({ createdAt: -1 }).lean(), strikes: await CaptainStrike.find({ captainId }).sort({ appliedAt: -1 }).lean(), suspensions: await CaptainSuspension.find({ captainId }).sort({ startedAt: -1 }).lean() }); }));
router.put("/admin/captain-strike-policy", asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req);
  const body = z.object({ active: z.boolean(), categories: z.array(z.enum(["FOOD_QUALITY", "MISSING_ITEM", "INCORRECT_ITEM", "DAMAGED_PACKAGE", "LATE_DELIVERY", "CAPTAIN_BEHAVIOUR", "PAYMENT_ISSUE", "OTHER"])).min(1), threshold: z.number().int().min(1).max(100), timeWindowDays: z.number().int().min(1).max(365), suspensionDurationHours: z.number().min(0).max(8760), reactivationPolicy: z.enum(["AUTO_AFTER_DURATION", "ADMIN_ONLY"]) }).parse(req.body);
  const policy = await CaptainStrikePolicy.findOneAndUpdate({ key: "ACTIVE" }, { $set: { ...body, key: "ACTIVE", updatedBy: admin._id } }, { upsert: true, new: true, setDefaultsOnInsert: true });
  await audit(req, "CAPTAIN_STRIKE_POLICY_UPDATED", "CaptainStrikePolicy", String(policy._id)); ok(res, policy);
}));
router.post("/admin/captains/:captainId/suspend", asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req);
  const body = z.object({ reason: z.string().min(3).max(500), durationHours: z.number().min(0).max(8760).optional() }).parse(req.body);
  const captain = await Captain.findById(routeParam(req, "captainId")); if (!captain) throw new HttpError(404, "Captain not found", "CAPTAIN_NOT_FOUND");
  await CaptainSuspension.updateMany({ captainId: captain._id, active: true }, { $set: { active: false, reactivatedAt: new Date(), reactivatedBy: admin._id } });
  const endsAt = body.durationHours && body.durationHours > 0 ? new Date(Date.now() + body.durationHours * 3_600_000) : null;
  const suspension = await CaptainSuspension.create({ captainId: captain._id, reason: body.reason, source: "MANUAL", active: true, startedAt: new Date(), endsAt, createdBy: admin._id });
  captain.status = "SUSPENDED"; captain.isAvailable = false; await captain.save();
  await audit(req, "CAPTAIN_MANUALLY_SUSPENDED", "Captain", String(captain._id), { reason: body.reason }); ok(res, { captain, suspension });
}));
router.post("/admin/captains/:captainId/reactivate", asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req); const body = z.object({ reason: z.string().min(2).max(500).optional() }).parse(req.body ?? {});
  const captain = await Captain.findById(routeParam(req, "captainId")); if (!captain) throw new HttpError(404, "Captain not found", "CAPTAIN_NOT_FOUND");
  await CaptainSuspension.updateMany({ captainId: captain._id, active: true }, { $set: { active: false, reactivatedAt: new Date(), reactivatedBy: admin._id } });
  captain.status = "ACTIVE"; captain.isAvailable = false; await captain.save();
  await audit(req, "CAPTAIN_REACTIVATED", "Captain", String(captain._id), { reason: body.reason }); ok(res, captain);
}));

router.get("/admin/orders", asyncHandler(async (req, res) => { await requireAdmin(req); ok(res, await FoodOrder.find().sort({ createdAt: -1 }).limit(200).lean()); }));
router.get("/admin/rides", asyncHandler(async (req, res) => { await requireAdmin(req); ok(res, await RideBooking.find().sort({ createdAt: -1 }).limit(200).lean()); }));
router.get("/admin/delivery-jobs", asyncHandler(async (req, res) => { await requireAdmin(req); ok(res, await DeliveryJob.find().sort({ createdAt: -1 }).limit(200).lean()); }));
router.get("/admin/dispatch-escalations", asyncHandler(async (req, res) => {
  await requireAdmin(req);
  const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? 100) || 100));
  const [rides, deliveries, auditEvents] = await Promise.all([
    RideBooking.find({ status: "SEARCHING_CAPTAIN", captainId: null, dispatchEscalatedAt: { $ne: null } }).select("bookingNumber pickup destination distanceKm estimatedFarePaise paymentMethod paymentStatus dispatchAttempt lastDispatchAt dispatchEscalatedAt createdAt").sort({ dispatchEscalatedAt: 1 }).limit(limit).lean(),
    DeliveryJob.find({ status: "SEARCHING_CAPTAIN", captainId: null, dispatchEscalatedAt: { $ne: null } }).select("orderNumber foodOrderId restaurantId outletId pickup drop totalCollectionPaise dispatchAttempt lastDispatchAt dispatchEscalatedAt createdAt").sort({ dispatchEscalatedAt: 1 }).limit(limit).lean(),
    AuditLog.find({ action: "CAPTAIN_DISPATCH_ESCALATED" }).sort({ createdAt: -1 }).limit(limit).lean(),
  ]);
  ok(res, { rides, foodDeliveries: deliveries, auditEvents, total: rides.length + deliveries.length });
}));
router.get("/admin/payments", asyncHandler(async (req, res) => { await requireAdmin(req); ok(res, await Payment.find().sort({ createdAt: -1 }).limit(200).lean()); }));
router.get("/admin/refunds", asyncHandler(async (req, res) => { await requireAdmin(req); ok(res, await Refund.find().sort({ createdAt: -1 }).limit(200).lean()); }));
router.get("/admin/refunds/:refundId", asyncHandler(async (req, res) => { await requireAdmin(req); const refund = await Refund.findById(routeParam(req, "refundId")).lean(); if (!refund) throw new HttpError(404, "Refund not found", "REFUND_NOT_FOUND"); ok(res, refund); }));



// Manual weekly restaurant settlement. No bank/UPI transfer is initiated by ByLoop.
router.get("/admin/settlements/manual-resolution-holds", asyncHandler(async (req, res) => {
  await requireAdmin(req);
  const restaurantId = typeof req.query.restaurantId === "string" ? req.query.restaurantId : undefined;
  const filter: Record<string, unknown> = { orderStatus: { $in: ["CANCELLED", "REJECTED"] }, paymentStatus: "PAID", settlementResolutionStatus: "ON_HOLD" };
  if (restaurantId) filter.restaurantId = restaurantId;
  const orders = await FoodOrder.find(filter).select("orderNumber restaurantId outletId subtotalPaise discountPaise discountFundingSource restaurantFundedDiscountPaise customerDeliveryChargePaise parcelFarePaise captainCollectionPaise cancellation rejection settlementResolutionStatus updatedAt").populate("restaurantId", "name").populate("outletId", "name code").sort({ updatedAt: -1 }).limit(300).lean();
  ok(res, orders);
}));
router.patch("/admin/settlements/manual-resolution-holds/:orderId", asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req);
  const body = z.object({ decision: z.enum(["SETTLE_TO_RESTAURANT", "EXCLUDE"]), note: z.string().trim().min(3).max(1000) }).strict().parse(req.body);
  const exists = await RestaurantSettlementOrder.exists({ orderId: routeParam(req, "orderId") });
  if (exists) throw new HttpError(409, "This order is already included in a settlement", "ORDER_ALREADY_SETTLED");
  const order = await FoodOrder.findOneAndUpdate(
    { _id: routeParam(req, "orderId"), orderStatus: { $in: ["CANCELLED", "REJECTED"] }, paymentStatus: "PAID", settlementResolutionStatus: "ON_HOLD" },
    { $set: { settlementResolutionStatus: body.decision, settlementResolutionNote: body.note, settlementResolvedBy: admin._id, settlementResolvedAt: new Date() } },
    { new: true, runValidators: true },
  );
  if (!order) throw new HttpError(404, "Unresolved cancelled/rejected paid order not found", "SETTLEMENT_HOLD_NOT_FOUND");
  await audit(req, "SETTLEMENT_HOLD_RESOLVED", "FoodOrder", String(order._id), { decision: body.decision, note: body.note });
  ok(res, order);
}));

router.post("/admin/settlements", asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req);
  const body = z.object({
    restaurantId: z.string().min(1), fromDate: z.string().datetime(), toDate: z.string().datetime(),
    deductions: z.array(z.object({ reason: z.string().trim().min(3).max(200), amountPaise: z.number().int().positive().max(100_000_000) })).default([]),
  }).strict().parse(req.body);
  const fromDate = new Date(body.fromDate); const toDate = new Date(body.toDate);
  if (toDate <= fromDate) throw new HttpError(400, "toDate must be later than fromDate (exclusive)", "INVALID_SETTLEMENT_PERIOD");
  if (!await Restaurant.exists({ _id: body.restaurantId })) throw new HttpError(404, "Restaurant not found", "RESTAURANT_NOT_FOUND");
  const periodKey = `${body.restaurantId}:${fromDate.toISOString()}:${toDate.toISOString()}`;
  const existingPeriod = await RestaurantSettlement.findOne({ periodKey });
  if (existingPeriod) {
    const oldDeductions = (existingPeriod.deductions ?? []).map((item: any) => ({ reason: item.reason, amountPaise: item.amountPaise }));
    if (JSON.stringify(oldDeductions) !== JSON.stringify(body.deductions)) throw new HttpError(409, "This settlement period already exists with different deductions", "SETTLEMENT_PERIOD_CONFLICT");
    return ok(res, { settlement: existingPeriod, reused: true }, 200);
  }

  let settlement: any;
  try {
    settlement = await inTransaction(async session => {
      const periodExists = await RestaurantSettlement.findOne({ periodKey }).session(session);
      if (periodExists) return periodExists;
      const orders = await FoodOrder.find({ restaurantId: body.restaurantId, paymentStatus: "PAID", $or: [
        { orderStatus: { $in: ["DELIVERED", "COMPLETED"] }, completedAt: { $gte: fromDate, $lt: toDate } },
        { orderStatus: { $in: ["DELIVERED", "COMPLETED"] }, completedAt: null, deliveredAt: { $gte: fromDate, $lt: toDate } },
        { orderStatus: "CANCELLED", settlementResolutionStatus: "SETTLE_TO_RESTAURANT", "cancellation.cancelledAt": { $gte: fromDate, $lt: toDate } },
        { orderStatus: "REJECTED", settlementResolutionStatus: "SETTLE_TO_RESTAURANT", "rejection.rejectedAt": { $gte: fromDate, $lt: toDate } },
      ] }).sort({ completedAt: 1, deliveredAt: 1, createdAt: 1 }).session(session);
      if (!orders.length) throw new HttpError(409, "No eligible paid and completed orders exist in this period", "NO_SETTLEMENT_ORDERS");
      const orderIds = orders.map(order => order._id);
      const alreadySettled = await RestaurantSettlementOrder.find({ orderId: { $in: orderIds } }).select("orderId").session(session).lean();
      const settledIds = new Set(alreadySettled.map((line: any) => String(line.orderId)));
      const fresh = orders.filter(order => !settledIds.has(String(order._id)));
      if (!fresh.length) throw new HttpError(409, "All eligible orders have already been included in earlier settlements", "ORDERS_ALREADY_SETTLED");
      const paymentIds = fresh.map(order => order.paymentId).filter(Boolean);
      const payments = await Payment.find({ _id: { $in: paymentIds }, status: "CAPTURED" }).session(session).lean();
      const paymentById = new Map<string, any>(payments.map((payment: any) => [String(payment._id), payment]));
      const lineSnapshots = fresh.map(order => {
        const payment = paymentById.get(String(order.paymentId));
        if (!payment || !payment.gatewayPaymentId || payment.amountPaise !== order.payablePaise) throw new HttpError(409, `Order ${order.orderNumber} has no matching captured customer payment`, "ORDER_PAYMENT_NOT_CAPTURED");
        const completedAt = order.completedAt ?? order.deliveredAt ?? order.cancellation?.cancelledAt ?? order.rejection?.rejectedAt ?? order.createdAt;
        let accounting: ReturnType<typeof calculateRestaurantSettlementLine>;
        try {
          accounting = calculateRestaurantSettlementLine({
            subtotalPaise: Number(order.subtotalPaise ?? 0), discountPaise: Number(order.discountPaise ?? 0),
            discountFundingSource: order.discountFundingSource as any,
            restaurantFundedDiscountPaise: Number(order.restaurantFundedDiscountPaise ?? 0),
            customerDeliveryChargePaise: Number(order.customerDeliveryChargePaise ?? 0),
            parcelFarePaise: Number(order.parcelFarePaise ?? 0), captainCollectionPaise: Number(order.captainCollectionPaise ?? 0),
          });
        } catch { throw new HttpError(409, `Order ${order.orderNumber} has invalid accounting snapshots`, "INVALID_ORDER_ACCOUNTING"); }
        return {
          settlementId: undefined, orderId: order._id, orderNumber: order.orderNumber, outletId: order.outletId, paymentId: order.paymentId,
          completedAt, discountFundingSource: String(order.discountFundingSource ?? (Number(order.discountPaise ?? 0) ? "PLATFORM" : "NONE")),
          ...accounting,
        };
      });
      let totals: ReturnType<typeof calculateSettlementTotals>;
      try { totals = calculateSettlementTotals(lineSnapshots, body.deductions); }
      catch { throw new HttpError(422, "Configured settlement deductions/accounting are invalid", "INVALID_SETTLEMENT_TOTALS"); }
      const { itemSubtotalPaise: subtotalTotal, restaurantFundedDiscountPaise: restaurantDiscountTotal,
        platformFundedDiscountPaise: platformDiscountTotal, deliveryChargeCreditPaise: deliveryTotal,
        deductionsTotalPaise: deductionsTotal, payablePaise } = totals;
      if (payablePaise <= 0) throw new HttpError(422, "Settlement payable must be positive; resolve deductions manually", "ZERO_SETTLEMENT_PAYABLE");
      const created = await RestaurantSettlement.create([{
        settlementNumber: `BLS-${Date.now().toString(36).toUpperCase()}-${randomBytes(3).toString("hex").toUpperCase()}`,
        periodKey, restaurantId: body.restaurantId, fromDate, toDate, orderCount: lineSnapshots.length,
        itemSubtotalPaise: subtotalTotal, restaurantFundedDiscountPaise: restaurantDiscountTotal,
        platformFundedDiscountPaise: platformDiscountTotal, deliveryChargeCreditPaise: deliveryTotal,
        deductions: body.deductions, deductionsTotalPaise: deductionsTotal, payablePaise, paidAmountPaise: 0,
        status: "PENDING_MANUAL_SETTLEMENT", createdBy: admin._id,
      }], { session });
      const doc = created[0];
      if (!doc) throw new HttpError(500, "Settlement could not be created", "SETTLEMENT_CREATION_FAILED");
      await RestaurantSettlementOrder.insertMany(lineSnapshots.map(line => ({ ...line, settlementId: doc._id })), { session, ordered: true });
      await RestaurantSettlementAudit.create([{ settlementId: doc._id, eventType: "SETTLEMENT_CREATED", actorId: admin._id, details: { orderCount: lineSnapshots.length, payablePaise, fromDate, toDate, deductions: body.deductions } }], { session });
      return doc;
    });
  } catch (error: any) {
    if (error?.code === 11000) throw new HttpError(409, "One or more orders were already settled or this settlement period was created concurrently", "DUPLICATE_SETTLEMENT");
    throw error;
  }
  await audit(req, "RESTAURANT_SETTLEMENT_CREATED", "RestaurantSettlement", String(settlement._id), { restaurantId: body.restaurantId, payablePaise: settlement.payablePaise, fromDate, toDate });
  ok(res, { settlement, reused: false }, 201);
}));

router.get("/admin/settlements", asyncHandler(async (req, res) => {
  await requireAdmin(req);
  const filter: Record<string, unknown> = {};
  if (typeof req.query.restaurantId === "string") filter.restaurantId = req.query.restaurantId;
  if (typeof req.query.status === "string") filter.status = z.enum(["PENDING_MANUAL_SETTLEMENT", "PARTIALLY_PAID", "PAID"]).parse(req.query.status);
  const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? 100) || 100));
  const rows = await RestaurantSettlement.find(filter).populate("restaurantId", "name").sort({ createdAt: -1 }).limit(limit).lean();
  ok(res, rows);
}));
router.get("/admin/settlements/:settlementId", asyncHandler(async (req, res) => {
  await requireAdmin(req);
  const settlement = await RestaurantSettlement.findById(routeParam(req, "settlementId")).populate("restaurantId", "name").lean();
  if (!settlement) throw new HttpError(404, "Settlement not found", "SETTLEMENT_NOT_FOUND");
  const orders = await RestaurantSettlementOrder.find({ settlementId: settlement._id })
    .populate("outletId", "name code")
    .populate("paymentId", "gatewayPaymentId amountPaise status capturedAt")
    .sort({ completedAt: 1 }).lean();
  const orderIds = orders.map((line: any) => line.orderId);
  const [payments, history, ledgerEntries] = await Promise.all([
    SettlementPayment.find({ settlementId: settlement._id }).populate("recordedBy", "name phone").sort({ transferDate: 1, createdAt: 1 }).lean(),
    RestaurantSettlementAudit.find({ settlementId: settlement._id }).populate("actorId", "name phone").sort({ createdAt: 1 }).lean(),
    RestaurantLedgerEntry.find({ foodOrderId: { $in: orderIds } }).sort({ createdAt: 1 }).lean(),
  ]);
  ok(res, { settlement, orders, payments, history, ledgerEntries });
}));
router.post("/admin/settlements/:settlementId/payments", asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req);
  const body = z.object({
    amountPaise: z.number().int().positive().max(100_000_000), transferDate: z.string().datetime(),
    method: z.enum(["BANK_TRANSFER", "UPI"]), reference: z.string().trim().min(4).max(120),
    idempotencyKey: z.string().trim().min(8).max(120), note: z.string().max(500).optional(),
  }).strict().parse(req.body);
  const transferDate = new Date(body.transferDate);
  if (transferDate.getTime() > Date.now() + 24 * 60 * 60_000) throw new HttpError(400, "Transfer date cannot be in the future", "INVALID_TRANSFER_DATE");
  const normalizedReference = body.reference.replace(/\s+/g, "").toUpperCase();
  let result: any;
  try {
    result = await inTransaction(async session => {
      const prior = await SettlementPayment.findOne({ idempotencyKey: body.idempotencyKey }).session(session);
      if (prior) {
        if (String(prior.settlementId) !== routeParam(req, "settlementId") || prior.amountPaise !== body.amountPaise || prior.normalizedReference !== normalizedReference || prior.method !== body.method || new Date(prior.transferDate).getTime() !== transferDate.getTime()) throw new HttpError(409, "Idempotency key is already bound to a different transfer", "SETTLEMENT_PAYMENT_IDEMPOTENCY_CONFLICT");
        return { payment: prior, settlement: await RestaurantSettlement.findById(prior.settlementId).session(session), reused: true };
      }
      const settlement = await RestaurantSettlement.findOneAndUpdate({
        _id: routeParam(req, "settlementId"), status: { $in: ["PENDING_MANUAL_SETTLEMENT", "PARTIALLY_PAID"] },
        $expr: { $lte: [{ $add: [{ $ifNull: ["$paidAmountPaise", 0] }, body.amountPaise] }, "$payablePaise"] },
      }, { $inc: { paidAmountPaise: body.amountPaise }, $set: { lastPaidAt: transferDate } }, { new: true, session });
      if (!settlement) throw new HttpError(409, "Settlement not found, already paid, or transfer exceeds the outstanding payable", "SETTLEMENT_PAYMENT_AMOUNT_INVALID");
      const [payment] = await SettlementPayment.create([{
        settlementId: settlement._id, amountPaise: body.amountPaise, transferDate, method: body.method,
        reference: body.reference, normalizedReference, idempotencyKey: body.idempotencyKey,
        recordedBy: admin._id, note: body.note ?? "",
      }], { session });
      if (!payment) throw new HttpError(500, "Settlement transfer could not be recorded", "SETTLEMENT_PAYMENT_CREATION_FAILED");
      const nextStatus = deriveSettlementStatus(settlement.paidAmountPaise, settlement.payablePaise);
      settlement.status = nextStatus; await settlement.save({ session });
      await RestaurantSettlementAudit.create([{ settlementId: settlement._id, eventType: "MANUAL_TRANSFER_RECORDED", actorId: admin._id, details: { paymentId: payment._id, amountPaise: body.amountPaise, transferDate, method: body.method, status: nextStatus } }], { session });
      return { payment, settlement, reused: false };
    });
  } catch (error: any) {
    if (error?.code === 11000) throw new HttpError(409, "This UTR/reference or idempotency key has already been recorded", "DUPLICATE_SETTLEMENT_TRANSFER");
    throw error;
  }
  if (!result.reused) await audit(req, "RESTAURANT_SETTLEMENT_PAYMENT_RECORDED", "RestaurantSettlement", String(result.settlement._id), { paymentId: String(result.payment._id), amountPaise: body.amountPaise, method: body.method });
  ok(res, result, result.reused ? 200 : 201);
}));


router.get("/admin/ride-payment-disputes", asyncHandler(async (req, res) => {
  await requireAdmin(req);
  const status = typeof req.query.status === "string" ? z.enum(["OPEN", "UNDER_REVIEW", "RESOLVED_CUSTOMER", "RESOLVED_CAPTAIN", "CLOSED_NO_CHANGE"]).parse(req.query.status) : undefined;
  const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? 100) || 100));
  const filter = status ? { status } : {};
  ok(res, await RidePaymentDispute.find(filter).populate("customerId", "name phone").populate("captainId", "name phone").sort({ createdAt: -1 }).limit(limit).lean());
}));
router.get("/admin/ride-payment-disputes/:disputeId", asyncHandler(async (req, res) => {
  await requireAdmin(req);
  const dispute = await RidePaymentDispute.findById(routeParam(req, "disputeId"))
    .populate("customerId", "name phone").populate("captainId", "name phone")
    .populate("paymentId").populate("rideId").lean();
  if (!dispute) throw new HttpError(404, "Ride payment dispute not found", "RIDE_PAYMENT_DISPUTE_NOT_FOUND");
  ok(res, dispute);
}));
router.patch("/admin/ride-payment-disputes/:disputeId", asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req);
  const body = z.object({
    status: z.enum(["OPEN", "UNDER_REVIEW", "RESOLVED_CUSTOMER", "RESOLVED_CAPTAIN", "CLOSED_NO_CHANGE"]),
    notes: z.string().trim().max(2000).optional(),
  }).strict().superRefine((value, context) => {
    if (["RESOLVED_CUSTOMER", "RESOLVED_CAPTAIN", "CLOSED_NO_CHANGE"].includes(value.status) && !value.notes) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["notes"], message: "Resolution notes are required when closing a payment dispute" });
    }
  }).parse(req.body);
  const dispute = await RidePaymentDispute.findById(routeParam(req, "disputeId"));
  if (!dispute) throw new HttpError(404, "Ride payment dispute not found", "RIDE_PAYMENT_DISPUTE_NOT_FOUND");
  const terminal = ["RESOLVED_CUSTOMER", "RESOLVED_CAPTAIN", "CLOSED_NO_CHANGE"].includes(body.status);
  if (["RESOLVED_CUSTOMER", "RESOLVED_CAPTAIN", "CLOSED_NO_CHANGE"].includes(dispute.status) && body.status !== dispute.status) {
    throw new HttpError(409, "A resolved Ride payment dispute cannot be silently reopened or overwritten", "RIDE_DISPUTE_ALREADY_RESOLVED");
  }
  dispute.status = body.status;
  dispute.resolutionNotes = body.notes ?? dispute.resolutionNotes;
  dispute.resolutionHistory.push({ status: body.status, notes: body.notes ?? "", actorId: admin._id, actorRole: "ADMIN", at: new Date() } as any);
  if (terminal) { dispute.resolvedBy = admin._id as any; dispute.resolvedAt = new Date(); }
  await dispute.save();
  await audit(req, "RIDE_PAYMENT_DISPUTE_UPDATED", "RidePaymentDispute", String(dispute._id), { status: body.status, hasNotes: Boolean(body.notes) });
  ok(res, dispute);
}));
router.post("/admin/ride-payment-disputes/:disputeId/financial-adjustments", asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req);
  const body = z.object({
    amountPaise: z.number().int().min(-100_000_000).max(100_000_000).refine((value) => value !== 0),
    reason: z.string().trim().min(3).max(1000),
  }).strict().parse(req.body);
  const idempotencyKey = String(req.get("Idempotency-Key") ?? "").trim();
  if (idempotencyKey.length < 8 || idempotencyKey.length > 160 || !/^[A-Za-z0-9._:-]+$/.test(idempotencyKey)) {
    throw new HttpError(400, "A valid Idempotency-Key header (8-160 safe characters) is required", "IDEMPOTENCY_KEY_REQUIRED");
  }

  const matchesRequest = (item: any) =>
    String(item.disputeId) === routeParam(req, "disputeId") &&
    Number(item.amountPaise) === body.amountPaise &&
    String(item.reason) === body.reason &&
    String(item.createdBy) === String(admin._id);

  try {
    const result = await inTransaction(async (session) => {
      const byKey = await CaptainRideEarningAdjustment.findOne({ idempotencyKey }).session(session);
      if (byKey) {
        if (!matchesRequest(byKey)) throw new HttpError(409, "Idempotency-Key was already used for a different financial adjustment", "IDEMPOTENCY_KEY_REUSED");
        return { adjustment: byKey, reused: true };
      }

      const dispute = await RidePaymentDispute.findById(routeParam(req, "disputeId")).session(session);
      if (!dispute) throw new HttpError(404, "Ride payment dispute not found", "RIDE_PAYMENT_DISPUTE_NOT_FOUND");
      if (!["RESOLVED_CUSTOMER", "RESOLVED_CAPTAIN"].includes(dispute.status)) {
        throw new HttpError(409, "The dispute must be resolved in favour of an explicit financial change before recording an adjustment", "RIDE_DISPUTE_NOT_RESOLVED");
      }
      const earning = await CaptainRideEarning.findOne({ rideId: dispute.rideId, captainId: dispute.captainId }).session(session);
      if (!earning) throw new HttpError(409, "No confirmed Captain earning exists for this Ride", "CAPTAIN_RIDE_EARNING_NOT_FOUND");
      if (body.amountPaise < 0 && Math.abs(body.amountPaise) > Number(earning.amountPaise)) {
        throw new HttpError(422, "A deduction cannot exceed the original confirmed Ride earning", "ADJUSTMENT_EXCEEDS_EARNING");
      }

      // A different idempotency key must not create a second business adjustment
      // for the same resolved dispute. Identical retries return the first record.
      const byDispute = await CaptainRideEarningAdjustment.findOne({ disputeId: dispute._id }).session(session);
      if (byDispute) {
        if (!matchesRequest(byDispute)) throw new HttpError(409, "A financial adjustment has already been recorded for this dispute", "RIDE_ADJUSTMENT_ALREADY_EXISTS");
        return { adjustment: byDispute, reused: true };
      }

      const adjustmentNumber = `RPA-${Date.now().toString(36).toUpperCase()}-${randomBytes(3).toString("hex").toUpperCase()}`;
      const [created] = await CaptainRideEarningAdjustment.create([{
        adjustmentNumber, idempotencyKey,
        disputeId: dispute._id, rideId: dispute.rideId, earningId: earning._id, captainId: dispute.captainId,
        amountPaise: body.amountPaise, reason: body.reason, createdBy: admin._id,
      }], { session });
      await AuditLog.create([{
        actorId: admin._id, actorRole: "ADMIN", action: "CAPTAIN_RIDE_EARNING_ADJUSTMENT_RECORDED",
        entityType: "CaptainRideEarningAdjustment", entityId: String(created!._id), ip: req.ip,
        userAgent: String(req.headers["user-agent"] ?? "").slice(0, 300),
        metadata: { disputeId: String(dispute._id), rideId: String(dispute.rideId), amountPaise: body.amountPaise, reason: body.reason, idempotencyKey },
      }], { session });
      return { adjustment: created, reused: false };
    });
    ok(res, {
      adjustment: result.adjustment,
      reused: result.reused,
      note: "This is a separate auditable adjustment record. The original payment and Captain earning entry remain unchanged; no external money transfer was made.",
    }, result.reused ? 200 : 201);
  } catch (error: any) {
    if (error instanceof HttpError) throw error;
    if (error?.code === 11000) {
      const existing = await CaptainRideEarningAdjustment.findOne({ $or: [{ idempotencyKey }, { disputeId: routeParam(req, "disputeId") }] }).lean();
      if (existing && matchesRequest(existing)) {
        ok(res, { adjustment: existing, reused: true, note: "The existing adjustment was returned; no duplicate entry was created." }, 200);
        return;
      }
      if (existing) throw new HttpError(409, "A financial adjustment already exists for this dispute or idempotency key", "RIDE_ADJUSTMENT_ALREADY_EXISTS");
    }
    throw error;
  }
}));

export default router;
