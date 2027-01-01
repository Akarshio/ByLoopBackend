import mongoose, { Schema, type InferSchemaType } from "mongoose";
import { CAPTAIN_DISPATCH_ELIGIBILITY_PATHS, shouldIncrementCaptainDispatchEligibilityVersion, withCaptainDispatchEligibilityVersionIncrement } from "../lib/captainDispatchEligibilityVersion.js";

const { ObjectId, Mixed } = Schema.Types;
const pointSchema = new Schema({
  type: { type: String, enum: ["Point"], default: "Point", required: true },
  coordinates: { type: [Number], required: true, validate: (v: number[]) => v.length === 2 },
}, { _id: false });
const moneySchema = new Schema({ amountPaise: { type: Number, required: true, min: 0 } }, { _id: false });

const model = <S extends Schema>(name: string, schema: S): mongoose.Model<InferSchemaType<S>> => {
  const registeredModel = mongoose.models[name] as mongoose.Model<InferSchemaType<S>> | undefined;
  return registeredModel ?? mongoose.model<InferSchemaType<S>>(name, schema);
};

const customerSchema = new Schema({
  phone: { type: String, required: true, unique: true, index: true },
  name: { type: String, default: "", trim: true, maxlength: 100 },
  email: { type: String, lowercase: true, trim: true, default: null },
  active: { type: Boolean, default: true, index: true },
  defaultAddressId: { type: ObjectId, ref: "CustomerAddress", default: null },
}, { timestamps: true });

const captainSchema = new Schema({
  phone: { type: String, required: true, unique: true, index: true },
  name: { type: String, required: true, trim: true },
  photoUrl: { type: String, default: null },
  status: { type: String, enum: ["PENDING", "ACTIVE", "SUSPENDED", "INACTIVE"], default: "PENDING", index: true },
  isAvailable: { type: Boolean, default: false, index: true },
  location: { type: pointSchema, default: null },
  // Server receive time for the durable Mongo location checkpoint (not every live GPS ping).
  locationUpdatedAt: { type: Date, default: null },
  // Optional device fix ordering marker; never used as the server freshness timestamp.
  locationFixTimestampMs: { type: Number, default: null },
  // Captain-declared vehicle capability; legacy documents deliberately remain null.
  vehicleType: { type: String, enum: ["BIKE", "SCOOTY", null], default: null, index: true },
  vehicleTypeUpdatedAt: { type: Date, default: null },
  vehicleTypeSource: { type: String, enum: ["CAPTAIN_DECLARED"], default: null },
  // Dispatch-only movement metadata. Never copied into ride GPS evidence documents.
  headingDegrees: { type: Number, default: null, min: 0, max: 359.999999999 },
  headingSpeedMps: { type: Number, default: null, min: 0 },
  headingAccuracyM: { type: Number, default: null, min: 0 },
  headingUpdatedAt: { type: Date, default: null },
  lastIdleStartedAt: { type: Date, default: null },
  activeJobId: { type: ObjectId, default: null, index: true },
  // Monotonic authoritative lifecycle generation used to reject stale Redis GEO operations.
  dispatchEligibilityVersion: { type: Number, default: 0, min: 0 },
  // A single Captain document is the authoritative one-offer reservation lock.
  // It is never used as the active assignment; activeJobId remains authoritative for assignments.
  dispatchReservation: { offerId: { type: String, default: null }, jobId: { type: ObjectId, default: null }, jobType: { type: String, enum: ["FOOD_DELIVERY", "BIKE_RIDE"], default: null }, expiresAt: { type: Date, default: null }, generation: { type: Number, default: 0 } },
  upiId: { type: String, trim: true, default: null },
  upiQrUrl: { type: String, default: null },
  payoutUpiId: { type: String, trim: true, default: null },
  payoutBeneficiaryName: { type: String, trim: true, default: null },
  payoutUpiStatus: { type: String, enum: ["NOT_SUBMITTED", "PENDING_REVIEW", "APPROVED", "REJECTED"], default: "NOT_SUBMITTED", index: true },
  payoutUpiSubmittedAt: { type: Date, default: null }, payoutUpiReviewedAt: { type: Date, default: null },
  payoutUpiReviewedBy: { type: ObjectId, ref: "AdminUser", default: null }, payoutUpiReviewNote: { type: String, default: "", maxlength: 500 },
  rating: { type: Number, default: null, min: 0, max: 5 },
  verifiedAt: { type: Date, default: null },
}, { timestamps: true });
// Query-based lifecycle writes (availability, assignments, reservations,
// suspensions/reactivations) advance the generation in the same MongoDB write.
for (const operation of ["updateOne", "updateMany", "findOneAndUpdate"] as const) {
  captainSchema.pre(operation, function (this: mongoose.Query<any, any>) {
    const currentUpdate = this.getUpdate();
    const nextUpdate = withCaptainDispatchEligibilityVersionIncrement(currentUpdate);
    if (nextUpdate !== currentUpdate) this.setUpdate(nextUpdate as any);
  });
}
// Admin and other document-save lifecycle paths advance the same generation.
captainSchema.pre("save", function (this: any) {
  if (!this.isNew && shouldIncrementCaptainDispatchEligibilityVersion([
    ...CAPTAIN_DISPATCH_ELIGIBILITY_PATHS.filter((path) => this.isModified(path)),
    ...(this.isModified("dispatchReservation") ? ["dispatchReservation"] : []),
  ])) {
    this.$inc("dispatchEligibilityVersion", 1);
  }
});
captainSchema.index({ location: "2dsphere" });

const restaurantSchema = new Schema({
  name: { type: String, required: true, trim: true },
  cuisine: { type: String, default: "" },
  rating: { type: Number, min: 0, max: 5, default: null },
  supportPhone: { type: String, default: null },
  whatsappNumber: { type: String, default: null },
  payoutUpiId: { type: String, trim: true, default: null },
  payoutBeneficiaryName: { type: String, trim: true, default: null },
  payoutUpiStatus: { type: String, enum: ["NOT_SUBMITTED", "PENDING_REVIEW", "APPROVED", "REJECTED"], default: "NOT_SUBMITTED", index: true },
  payoutUpiSubmittedAt: { type: Date, default: null }, payoutUpiReviewedAt: { type: Date, default: null },
  payoutUpiReviewedBy: { type: ObjectId, ref: "AdminUser", default: null }, payoutUpiReviewNote: { type: String, default: "", maxlength: 500 },
  active: { type: Boolean, default: true, index: true },
}, { timestamps: true });

const outletSchema = new Schema({
  restaurantId: { type: ObjectId, ref: "Restaurant", required: true, index: true },
  name: { type: String, required: true, trim: true },
  code: { type: String, required: true, unique: true },
  address: { type: String, required: true },
  location: { type: pointSchema, required: true },
  latitude: { type: Number, required: true, min: -90, max: 90 },
  longitude: { type: Number, required: true, min: -180, max: 180 },
  active: { type: Boolean, default: true, index: true },
  deliveryEnabled: { type: Boolean, default: true, index: true },
  maxDeliveryRadiusKm: { type: Number, default: 7, min: 0.1, max: 7 },
  supportPhone: { type: String, default: null },
  whatsappNumber: { type: String, default: null },
  acceptingOrders: { type: Boolean, default: true },
  isPureVeg: { type: Boolean, default: false },
}, { timestamps: true });
outletSchema.index({ location: "2dsphere" });
outletSchema.index({ restaurantId: 1, active: 1, deliveryEnabled: 1 });

const managerPermissionsSchema = new Schema({
  viewOrders: { type: Boolean, default: true },
  manageOrders: { type: Boolean, default: false },
  viewDashboard: { type: Boolean, default: true },
  manageAvailability: { type: Boolean, default: false },
  viewReports: { type: Boolean, default: false },
  manageMenuAvailability: { type: Boolean, default: false },
}, { _id: false });

const restaurantStaffSchema = new Schema({
  phone: { type: String, required: true, index: true },
  name: { type: String, trim: true, default: "" },
  role: { type: String, enum: ["RESTAURANT_OWNER", "RESTAURANT_MANAGER"], required: true },
  restaurantId: { type: ObjectId, ref: "Restaurant", required: true, index: true },
  // For Manager memberships this is the canonical existing ByLoop account ID.
  // The RestaurantStaff _id remains the restaurant-membership ID used by legacy order records.
  userId: { type: ObjectId, default: null, index: true },
  userType: { type: String, enum: ["CUSTOMER", "CAPTAIN", "RESTAURANT_STAFF", "ADMIN"], default: null },
  membershipGeneration: { type: String, default: null, index: true },
  membershipVersion: { type: Number, default: 1, min: 1 },
  permissions: { type: managerPermissionsSchema, default: () => ({}) },
  createdByOwnerId: { type: ObjectId, ref: "RestaurantStaff", default: null },
  lastLoginAt: { type: Date, default: null },
  outletIds: [{ type: ObjectId, ref: "RestaurantOutlet" }],
  // This flag remains for compatibility with historical records. Runtime policy never grants Managers restaurant-wide access.
  restaurantWideAccess: { type: Boolean, default: false, index: true },
  active: { type: Boolean, default: true, index: true },
}, { timestamps: true });
restaurantStaffSchema.index({ phone: 1, restaurantId: 1 }, { unique: true });
restaurantStaffSchema.index({ userId: 1, restaurantId: 1, role: 1 }, { unique: true, partialFilterExpression: { userId: { $type: "objectId" }, role: "RESTAURANT_MANAGER" } });

// Identity alias for legacy restaurant-only manager accounts. Its _id is the
// pre-existing ByLoop principal ID, never a newly generated duplicate user ID.
const byLoopIdentitySchema = new Schema({
  phone: { type: String, default: undefined },
  name: { type: String, trim: true, default: "" },
  userType: { type: String, enum: ["RESTAURANT_STAFF"], required: true },
  sourceRole: { type: String, enum: ["MANAGER_IDENTITY"], default: "MANAGER_IDENTITY" },
  active: { type: Boolean, default: true, index: true },
  verifiedAt: { type: Date, required: true },
}, { timestamps: true });
byLoopIdentitySchema.index({ phone: 1 }, { unique: true, sparse: true });

const adminUserSchema = new Schema({ phone: { type: String, required: true, unique: true }, name: { type: String, default: "Admin" }, active: { type: Boolean, default: true } }, { timestamps: true });

const categorySchema = new Schema({ outletId: { type: ObjectId, ref: "RestaurantOutlet", required: true, index: true }, name: { type: String, required: true, trim: true }, sortOrder: { type: Number, default: 0 }, active: { type: Boolean, default: true } }, { timestamps: true });
categorySchema.index({ outletId: 1, name: 1 }, { unique: true });
const menuItemSchema = new Schema({
  restaurantId: { type: ObjectId, ref: "Restaurant", required: true, index: true },
  outletId: { type: ObjectId, ref: "RestaurantOutlet", required: true, index: true },
  categoryId: { type: ObjectId, ref: "MenuCategory", required: true },
  name: { type: String, required: true, trim: true },
  description: { type: String, default: "" },
  imageUrl: { type: String, default: null },
  pricePaise: { type: Number, required: true, min: 0 },
  veg: { type: Boolean, default: true },
  available: { type: Boolean, default: true, index: true },
  preparationTimeMinutes: { type: Number, default: null },
  options: [{ name: String, pricePaise: Number, active: Boolean }],
}, { timestamps: true });
menuItemSchema.index({ outletId: 1, available: 1, categoryId: 1 });

const addressSchema = new Schema({
  customerId: { type: ObjectId, ref: "Customer", required: true, index: true },
  label: { type: String, default: "Home" },
  addressLine: { type: String, required: true },
  landmark: { type: String, default: "" },
  contactName: { type: String, default: "" },
  contactPhone: { type: String, default: "" },
  location: { type: pointSchema, required: true },
  latitude: { type: Number, required: true },
  longitude: { type: Number, required: true },
  isDefault: { type: Boolean, default: false },
}, { timestamps: true });
addressSchema.index({ location: "2dsphere" });

const otpSessionSchema = new Schema({
  phone: { type: String, required: true }, role: { type: String, required: true },
  otpHash: { type: String, required: true }, requestId: { type: String, required: true },
  expiresAt: { type: Date, required: true }, lastSentAt: { type: Date, required: true },
  attempts: { type: Number, default: 0 }, consumedAt: { type: Date, default: null },
}, { timestamps: true });
// TTL is a cleanup mechanism; expiration is also checked in every verification query.
otpSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
otpSessionSchema.index({ phone: 1, role: 1 }, { unique: true });

const authSessionSchema = new Schema({
  principalId: { type: ObjectId, required: true }, role: { type: String, required: true, index: true },
  refreshTokenHash: { type: String, required: true, unique: true },
  previousRefreshTokenHash: { type: String, default: null }, previousRefreshUntil: { type: Date, default: null }, rotatedRefreshTokenCipher: { type: String, default: null }, deviceId: { type: String, default: null, index: true },
  appId: { type: String, required: true }, outletId: { type: ObjectId, default: null }, restaurantId: { type: ObjectId, default: null },
  membershipId: { type: ObjectId, ref: "RestaurantStaff", default: null, index: true }, membershipGeneration: { type: String, default: null },
  // Versioned Manager auth context prevents pre-membership tokens from
  // becoming valid if a removed Manager is later re-added.
  managerAuthVersion: { type: Number, default: null },
  expiresAt: { type: Date, required: true }, revokedAt: { type: Date, default: null }, lastUsedAt: { type: Date, default: Date.now },
}, { timestamps: true });
authSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
authSessionSchema.index({ principalId: 1, role: 1, revokedAt: 1 });
authSessionSchema.index({ previousRefreshTokenHash: 1, previousRefreshUntil: 1 });
// Restricted onboarding credentials deliberately live in a separate collection
// from AuthSession. They are phone-bound, role/app-bound and cannot satisfy the
// normal authenticate middleware's AuthSession lookup.
const onboardingAuthSessionSchema = new Schema({
  phone: { type: String, required: true, match: /^[6-9]\d{9}$/, index: true },
  role: { type: String, enum: ["CAPTAIN", "RESTAURANT"], required: true, index: true },
  appId: { type: String, enum: ["BYLOOP_CAPTAIN", "BYLOOP_RESTAURANT"], required: true },
  refreshTokenHash: { type: String, required: true, unique: true },
  previousRefreshTokenHash: { type: String, default: null },
  previousRefreshUntil: { type: Date, default: null },
  rotatedRefreshTokenCipher: { type: String, default: null },
  deviceId: { type: String, default: null, index: true },
  expiresAt: { type: Date, required: true },
  revokedAt: { type: Date, default: null },
  lastUsedAt: { type: Date, default: Date.now },
}, { timestamps: true });
onboardingAuthSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
onboardingAuthSessionSchema.index({ phone: 1, role: 1, revokedAt: 1 });
onboardingAuthSessionSchema.index({ previousRefreshTokenHash: 1, previousRefreshUntil: 1 });

const couponSchema = new Schema({
  code: { type: String, required: true, uppercase: true, unique: true }, active: { type: Boolean, default: true },
  discountType: { type: String, enum: ["FLAT", "PERCENT"], required: true }, value: { type: Number, required: true, min: 0 },
  maxDiscountPaise: { type: Number, default: null }, minCartPaise: { type: Number, default: 0 },
  discountFundingSource: { type: String, enum: ["PLATFORM", "RESTAURANT"], default: "PLATFORM" },
  startsAt: { type: Date, default: null }, endsAt: { type: Date, default: null }, usageLimit: { type: Number, default: null }, usedCount: { type: Number, default: 0 }, reservedCount: { type: Number, default: 0 },
}, { timestamps: true });

const pricingSchema = new Schema({
  key: { type: String, required: true }, version: { type: Number, required: true }, active: { type: Boolean, default: true },
  effectiveFrom: { type: Date, required: true }, effectiveTo: { type: Date, default: null }, maxDeliveryRadiusKm: { type: Number, required: true, min: 0.1, max: 7 },
  parcelFareSlabs: [{ minKm: Number, maxKm: Number, amountPaise: Number }],
  customerDeliveryDistanceSlabs: [{ minKm: Number, maxKm: Number, amountPaise: Number }],
  customerDeliveryCartValueSlabs: [{ minCartPaise: Number, maxCartPaise: Number, amountPaise: Number }],
  customerDeliveryCombineMode: { type: String, enum: ["DISTANCE_ONLY", "CART_ONLY", "SUM", "MAX"], default: null },
  rideFareSlabs: [{ minKm: Number, maxKm: Number, baseFarePaise: Number, perKmPaise: Number }],
  rideBaseFarePaise: { type: Number, min: 0, default: null }, ridePerKmPaise: { type: Number, min: 0, default: null }, ridePerMinutePaise: { type: Number, min: 0, default: null }, rideMinimumFarePaise: { type: Number, min: 0, default: null }, rideCurrency: { type: String, default: "INR" }, rideRoundingRule: { type: String, enum: ["NEAREST_RUPEE", "NEAREST_PAISE", "CEIL_RUPEE"], default: "NEAREST_RUPEE" }, rideTimeWindows: [{ daysOfWeek: [Number], startMinute: Number, endMinute: Number, multiplier: Number, additionalPaise: Number }],
  ridePaymentCollectionTiming: { type: String, enum: ["BOOKING", "COMPLETION"], default: null },
  createdBy: { type: ObjectId, ref: "AdminUser" },
}, { timestamps: true });
pricingSchema.index({ active: 1, effectiveFrom: -1 });
pricingSchema.index({ key: 1, version: 1 }, { unique: true });

const serviceabilitySchema = new Schema({ key: { type: String, required: true }, maxDeliveryRadiusKm: { type: Number, required: true, min: 0.1, max: 7 }, version: { type: Number, required: true }, active: { type: Boolean, default: true }, updatedBy: { type: ObjectId, ref: "AdminUser" } }, { timestamps: true });

// Platform-wide append-only configuration. Extended delivery is disabled until an Admin
// explicitly enables it and publishes a finite extended radius.
const rangeUnlockConfigurationSchema = new Schema({
  key: { type: String, required: true, default: "ACTIVE" }, version: { type: Number, required: true },
  enabled: { type: Boolean, required: true, default: false }, feePaise: { type: Number, required: true, min: 0, default: 1000 },
  extendedMaxRadiusKm: { type: Number, default: null, min: 0 }, effectiveFrom: { type: Date, required: true },
  effectiveTo: { type: Date, default: null }, active: { type: Boolean, default: true }, createdBy: { type: ObjectId, ref: "AdminUser", required: true },
}, { timestamps: true });
rangeUnlockConfigurationSchema.index({ key: 1, version: 1 }, { unique: true });
rangeUnlockConfigurationSchema.index({ active: 1, effectiveFrom: -1 });

const rangeUnlockFeeCollectionSchema = new Schema({
  operationKey: { type: String, required: true, unique: true }, foodOrderId: { type: ObjectId, ref: "FoodOrder", required: true, unique: true },
  paymentId: { type: ObjectId, ref: "Payment", default: null }, customerId: { type: ObjectId, ref: "Customer", required: true },
  restaurantId: { type: ObjectId, ref: "Restaurant", required: true, index: true }, outletId: { type: ObjectId, ref: "RestaurantOutlet", required: true, index: true },
  amountPaise: { type: Number, required: true, min: 1 }, configId: { type: ObjectId, ref: "RangeUnlockConfiguration", default: null },
  configVersion: { type: Number, required: true, min: 0 }, collectionMethod: { type: String, enum: ["RAZORPAY"], required: true },
  capturedAt: { type: Date, required: true },
}, { timestamps: true });
rangeUnlockFeeCollectionSchema.pre("save", function () { if (!this.isNew) throw new Error("Range unlock fee collections are immutable."); });
rangeUnlockFeeCollectionSchema.pre(["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "deleteOne", "deleteMany", "findOneAndDelete"], function () { throw new Error("Range unlock fee collections are immutable."); });
rangeUnlockFeeCollectionSchema.index({ restaurantId: 1, outletId: 1, capturedAt: -1 });

const rangeUnlockEarningSchema = new Schema({
  operationKey: { type: String, required: true, unique: true }, foodOrderId: { type: ObjectId, ref: "FoodOrder", required: true, index: true },
  deliveryJobId: { type: ObjectId, ref: "DeliveryJob", required: true, unique: true },
  feeCollectionId: { type: ObjectId, ref: "RangeUnlockFeeCollection", required: true },
  restaurantId: { type: ObjectId, ref: "Restaurant", required: true, index: true }, outletId: { type: ObjectId, ref: "RestaurantOutlet", required: true, index: true },
  captainId: { type: ObjectId, ref: "Captain", required: true, index: true }, amountPaise: { type: Number, required: true, min: 1 },
  paymentMethod: { type: String, enum: ["RAZORPAY"], required: true },
  eventType: { type: String, enum: ["DELIVERED", "PREPAID_CANCELLED_AFTER_DEPARTURE"], required: true },
  earnedAt: { type: Date, required: true },
}, { timestamps: true });
rangeUnlockEarningSchema.pre("save", function () { if (!this.isNew) throw new Error("Range unlock earning entries are immutable."); });
rangeUnlockEarningSchema.pre(["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "deleteOne", "deleteMany", "findOneAndDelete"], function () { throw new Error("Range unlock earning entries are immutable."); });
rangeUnlockEarningSchema.index({ captainId: 1, earnedAt: -1 });
rangeUnlockEarningSchema.index({ captainId: 1, earnedAt: -1, _id: -1 });
rangeUnlockEarningSchema.index({ restaurantId: 1, outletId: 1, earnedAt: -1 });
rangeUnlockEarningSchema.index({ restaurantId: 1, earnedAt: -1, _id: -1 });
rangeUnlockEarningSchema.index({ outletId: 1, earnedAt: -1, _id: -1 });
rangeUnlockEarningSchema.index({ earnedAt: -1, _id: -1 });

const activeFoodCartItemSchema = new Schema({
  menuItemId: { type: ObjectId, ref: "MenuItem", required: true },
  quantity: { type: Number, required: true, min: 1, max: 50 },
  instructions: { type: String, default: "", maxlength: 300 },
  options: [{ type: String }],
}, { _id: false });
const activeFoodCartSchema = new Schema({
  customerId: { type: ObjectId, ref: "Customer", required: true },
  cartId: { type: String, required: true, unique: true },
  restaurantId: { type: ObjectId, ref: "Restaurant", default: null, index: true },
  outletId: { type: ObjectId, ref: "RestaurantOutlet", default: null, index: true },
  items: { type: [activeFoodCartItemSchema], default: [] },
  version: { type: Number, required: true, default: 0, min: 0 },
  state: { type: String, enum: ["ACTIVE", "CHECKOUT_PENDING"], default: "ACTIVE", index: true },
  checkoutOrderId: { type: ObjectId, ref: "FoodOrder", default: null },
  checkoutQuoteId: { type: String, default: null },
  checkoutIdempotencyKey: { type: String, default: null },
  // Set only after a successfully captured checkout rotates this active cart.
  // Persists across cartId rotation so older device-local carts cannot re-import.
  legacyCartMigrationConsumedAt: { type: Date, default: null },
}, { timestamps: true });
activeFoodCartSchema.index({ customerId: 1 }, { unique: true, name: "uniq_active_food_cart_customer" });
const foodCartMutationSchema = new Schema({
  customerId: { type: ObjectId, ref: "Customer", required: true },
  idempotencyKey: { type: String, required: true, maxlength: 120 },
  cartId: { type: String, required: true },
  requestFingerprint: { type: String, required: true, maxlength: 64 },
  appliedVersion: { type: Number, required: true },
  operation: { type: String, required: true },
}, { timestamps: true });
foodCartMutationSchema.index({ customerId: 1, idempotencyKey: 1 }, { unique: true, name: "uniq_food_cart_mutation_key" });
foodCartMutationSchema.index({ createdAt: 1 }, { expireAfterSeconds: 604800, name: "food_cart_mutation_retention_ttl" });
const checkoutQuoteSchema = new Schema({
  quoteId: { type: String, required: true, unique: true },
  customerId: { type: ObjectId, ref: "Customer", required: true, index: true },
  cartId: { type: String, required: true },
  cartVersion: { type: Number, required: true },
  outletId: { type: ObjectId, ref: "RestaurantOutlet", required: true },
  addressId: { type: ObjectId, ref: "CustomerAddress", required: true },
  couponCode: { type: String, default: null },
  pricingFingerprint: { type: String, required: true },
  breakdown: { type: Mixed, required: true },
  expiresAt: { type: Date, required: true, index: true },
  consumedAt: { type: Date, default: null },
}, { timestamps: true });
checkoutQuoteSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, name: "checkout_quote_expiry_ttl" });

const foodOrderSchema = new Schema({
  orderNumber: { type: String, required: true, unique: true }, cartId: { type: String, default: null }, cartVersion: { type: Number, default: null }, checkoutQuoteId: { type: String, default: null }, checkoutAddressId: { type: ObjectId, ref: "CustomerAddress", default: null }, customerId: { type: ObjectId, ref: "Customer", required: true, index: true },
  restaurantId: { type: ObjectId, ref: "Restaurant", required: true, index: true }, outletId: { type: ObjectId, ref: "RestaurantOutlet", required: true, index: true },
  outletSnapshot: { restaurantName: String, outletName: String, address: String, latitude: Number, longitude: Number },
  customerAddressSnapshot: { label: String, addressLine: String, latitude: Number, longitude: Number, contactName: String, contactPhone: String },
  items: [{ menuItemId: ObjectId, name: String, quantity: Number, unitPricePaise: Number, totalPricePaise: Number, instructions: String, options: [{ menuOptionId: ObjectId, name: String, pricePaise: Number }] }],
  specialInstructions: { type: String, default: "" }, couponCode: { type: String, default: null },
  subtotalPaise: { type: Number, required: true, min: 0 }, discountPaise: { type: Number, default: 0, min: 0 },
  discountFundingSource: { type: String, enum: ["PLATFORM", "RESTAURANT", "NONE"], default: "NONE" },
  restaurantFundedDiscountPaise: { type: Number, default: 0, min: 0 },
  rangeUnlockFeePaise: { type: Number, default: 0, min: 0 }, rangeUnlockConfigurationId: { type: ObjectId, ref: "RangeUnlockConfiguration", default: null }, rangeUnlockConfigurationVersion: { type: Number, default: 0, min: 0 }, rangeUnlockExtendedMaxRadiusKm: { type: Number, default: null }, rangeUnlockDistanceKm: { type: Number, default: null }, rangeUnlockAcceptedAt: { type: Date, default: null }, rangeUnlockAcceptedFeePaise: { type: Number, default: 0, min: 0 }, rangeUnlockAcceptedConfigurationVersion: { type: Number, default: 0, min: 0 }, rangeUnlockQuoteKey: { type: String, default: null, maxlength: 64 }, rangeUnlockNormalMaxRadiusKm: { type: Number, default: null, min: 0 }, rangeUnlockPricingVersion: { type: Number, default: null, min: 0 }, rangeUnlockServiceabilityVersion: { type: Number, default: null, min: 0 },
  settlementResolutionStatus: { type: String, enum: ["NONE", "ON_HOLD", "SETTLE_TO_RESTAURANT", "EXCLUDE"], default: "NONE", index: true },
  settlementResolutionNote: { type: String, default: null }, settlementResolvedBy: { type: ObjectId, ref: "AdminUser", default: null }, settlementResolvedAt: Date,
  customerDeliveryChargePaise: { type: Number, required: true, min: 0 }, payablePaise: { type: Number, required: true, min: 0 },
  parcelFarePaise: { type: Number, required: true, min: 0 }, captainCollectionPaise: { type: Number, required: true, min: 0 },
  parcelDistanceKm: { type: Number, required: true }, pricingSnapshot: { version: Number, effectiveFrom: Date, maxDeliveryRadiusKm: Number, parcelFarePaise: Number, customerDeliveryChargePaise: Number, combinationMode: String },
  orderStatus: { type: String, enum: ["PAYMENT_PENDING", "PLACED", "ACCEPTED", "PREPARING", "READY", "DELIVERY_JOB_CREATED", "OUT_FOR_DELIVERY", "DELIVERED", "COMPLETED", "REJECTED", "CANCELLED", "FAILED"], default: "PAYMENT_PENDING", index: true },
  deliveryAssignmentStatus: { type: String, enum: ["SEARCHING_CAPTAIN", "CAPTAIN_ASSIGNED", "NO_CAPTAIN", null], default: null }, deliveryDispatchGeneration: { type: Number, default: 1, min: 1 },
  paymentStatus: { type: String, enum: ["PENDING", "PAID", "FAILED", "PARTIALLY_REFUNDED", "REFUNDED"], default: "PENDING", index: true }, paymentMethod: { type: String, enum: ["RAZORPAY"], default: "RAZORPAY" },
  paymentId: { type: ObjectId, ref: "Payment", default: null }, acceptedBy: { type: ObjectId, ref: "RestaurantStaff", default: null }, acceptedAt: { type: Date, default: null },
  preparationTimeMinutes: { type: Number, min: 1, max: 240, default: null }, preparationAcceptanceKey: { type: String, default: null, maxlength: 120 }, preparationConfirmedAt: { type: Date, default: null }, foodRouteDistanceMeters: { type: Number, min: 1, default: null }, foodRouteDurationSeconds: { type: Number, min: 1, default: null }, foodEtaRouteDistanceMeters: { type: Number, min: 1, default: null }, foodEtaRouteDurationSeconds: { type: Number, min: 1, default: null }, foodEtaRevision: { type: Number, min: 0, default: 0 }, foodEtaSeconds: { type: Number, min: 1, default: null }, foodEtaUpdatedAt: { type: Date, default: null }, foodEtaUnavailable: { type: Boolean, default: false },
  readyAt: { type: Date, default: null }, readyBy: { type: ObjectId, ref: "RestaurantStaff", default: null }, dispatchAt: { type: Date, default: null }, alertEventVersion: { type: Number, default: 0 }, deliveredAt: { type: Date, default: null }, completedAt: { type: Date, default: null },
  rejection: { reason: String, note: String, rejectedBy: ObjectId, rejectedAt: Date }, cancellation: { reason: String, cancelledBy: ObjectId, cancelledAt: Date, deliveryStageAtCancellation: String, captainHadCustody: Boolean },
  pickupCodeHash: { type: String, required: true }, pickupCodeEncrypted: { type: String, default: null, select: false }, pickupCodeAttempts: { type: Number, default: 0 }, pickupCodeVerifiedAt: Date, pickupCodeRotatedAt: Date,
  // Admin-controlled ranking eligibility flags; missing legacy fields remain eligible by default.
  isTestOrder: { type: Boolean, default: false, index: true }, rankingExcludedAt: { type: Date, default: null }, rankingExcludedBy: { type: ObjectId, ref: "AdminUser", default: null }, rankingExclusionReason: { type: String, default: null, maxlength: 1000 },
  idempotencyKey: { type: String, required: true },
  // SHA-256 of the normalized, validated request bound to this idempotency key.
  requestFingerprint: { type: String, default: null, select: false, maxlength: 64 },
}, { timestamps: true });
foodOrderSchema.index({ customerId: 1, idempotencyKey: 1 }, { unique: true });
foodOrderSchema.index({ outletId: 1, orderStatus: 1, createdAt: -1 });
foodOrderSchema.index({ orderStatus: 1, dispatchAt: 1 });
foodOrderSchema.index({ restaurantId: 1, paymentStatus: 1, orderStatus: 1, completedAt: 1, rankingExcludedAt: 1 });

const restaurantReviewSchema = new Schema({
  foodOrderId: { type: ObjectId, ref: "FoodOrder", required: true, unique: true },
  customerId: { type: ObjectId, ref: "Customer", required: true, index: true },
  restaurantId: { type: ObjectId, ref: "Restaurant", required: true, index: true },
  outletId: { type: ObjectId, ref: "RestaurantOutlet", required: true, index: true },
  rating: { type: Number, required: true, min: 1, max: 5, validate: Number.isInteger },
  comment: { type: String, default: "", trim: true, maxlength: 1000 },
  moderationStatus: { type: String, enum: ["PUBLISHED", "PENDING", "HIDDEN", "INVALIDATED"], default: "PUBLISHED", index: true },
  moderationNote: { type: String, default: "", maxlength: 1000 }, moderatedBy: { type: ObjectId, ref: "AdminUser", default: null }, moderatedAt: Date,
  editedAt: Date,
}, { timestamps: true });
restaurantReviewSchema.index({ restaurantId: 1, moderationStatus: 1, createdAt: -1, _id: -1 });
restaurantReviewSchema.index({ outletId: 1, moderationStatus: 1, createdAt: -1, _id: -1 });
restaurantReviewSchema.index({ customerId: 1, createdAt: -1 });
restaurantReviewSchema.pre("save", function () { if (!this.isNew && this.isModified(["foodOrderId", "customerId", "restaurantId", "outletId"])) throw new Error("Restaurant review order attribution is immutable."); });

const restaurantRankingConfigSchema = new Schema({
  key: { type: String, required: true, default: "ACTIVE" }, version: { type: Number, required: true, min: 1 }, active: { type: Boolean, default: true, index: true },
  businessTimeZone: { type: String, required: true, default: "Asia/Kolkata" }, orderWeight: { type: Number, required: true, default: 0.6, min: 0, max: 1 }, ratingWeight: { type: Number, required: true, default: 0.4, min: 0, max: 1 },
  todayOrderWeight: { type: Number, required: true, default: 0.6, min: 0, max: 1 }, previousSevenDayWeight: { type: Number, required: true, default: 0.4, min: 0, max: 1 },
  bayesianPriorWeight: { type: Number, required: true, default: 20, min: 0, max: 10000 }, fallbackRating: { type: Number, required: true, default: 4.2, min: 1, max: 5 }, platformRatingStabilityCount: { type: Number, required: true, default: 100, min: 1, max: 1000000 },
  createdBy: { type: ObjectId, ref: "AdminUser", default: null }, effectiveFrom: { type: Date, required: true },
}, { timestamps: true });
restaurantRankingConfigSchema.index({ key: 1, version: 1 }, { unique: true });
restaurantRankingConfigSchema.index({ active: 1, effectiveFrom: -1 });
restaurantRankingConfigSchema.pre(["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "deleteOne", "deleteMany", "findOneAndDelete"], function () { throw new Error("Restaurant ranking configuration versions are immutable."); });

const restaurantRankingSnapshotSchema = new Schema({
  restaurantId: { type: ObjectId, ref: "Restaurant", required: true, unique: true }, active: { type: Boolean, default: true, index: true },
  todayCompletedOrderCount: { type: Number, required: true, default: 0, min: 0 }, previousSevenDayAverageDailyOrders: { type: Number, required: true, default: 0, min: 0 },
  validRatingCount: { type: Number, required: true, default: 0, min: 0 }, platformValidRatingCount: { type: Number, required: true, default: 0, min: 0 }, platformRatingTotal: { type: Number, required: true, default: 0, min: 0 }, platformAverageRating: { type: Number, required: true, default: 4.2, min: 1, max: 5 }, combinedAverageRating: { type: Number, default: null, min: 1, max: 5 }, adjustedRating: { type: Number, required: true, default: 4.2, min: 1, max: 5 },
  todayOrderScore: { type: Number, required: true, default: 50, min: 0, max: 100 }, previousSevenDayAverageScore: { type: Number, required: true, default: 50, min: 0, max: 100 }, orderScore: { type: Number, required: true, default: 50, min: 0, max: 100 }, ratingScore: { type: Number, required: true, default: 80, min: 0, max: 100 }, organicScore: { type: Number, required: true, default: 62, min: 0, max: 100 },
  calculationStartedAt: { type: Date, required: true }, calculatedAt: { type: Date, required: true }, configurationVersion: { type: Number, required: true, min: 0 },
}, { timestamps: true });
restaurantRankingSnapshotSchema.index({ active: 1, organicScore: -1, adjustedRating: -1, previousSevenDayAverageDailyOrders: -1, restaurantId: 1 });

// One durable generation counter coalesces all ranking-affecting events into
// a single global rebuild job. Generation comparisons prevent an event that
// arrives during a rebuild from being marked processed by that rebuild.
const restaurantRankingRefreshStateSchema = new Schema({
  _id: { type: String, default: "GLOBAL" }, requestedGeneration: { type: Number, default: 0, min: 0 },
  completedGeneration: { type: Number, default: 0, min: 0 }, completedAt: Date, completedConfigurationVersion: { type: Number, default: null },
  lastRequestedAt: Date, lastReason: String, lastRestaurantId: String, lastReferenceId: String,
  lastFallbackRefreshQueuedAt: Date, leaseToken: String, leaseUntil: Date,
}, { timestamps: true, versionKey: false });
restaurantRankingRefreshStateSchema.index({ leaseUntil: 1 });

const restaurantRankingOverrideSchema = new Schema({
  restaurantId: { type: ObjectId, ref: "Restaurant", required: true, index: true }, scopeKey: { type: String, required: true, default: "GLOBAL" },
  mode: { type: String, enum: ["PINNED", "BOOSTED", "AUTOMATIC", "DEMOTED"], required: true, default: "AUTOMATIC" }, manualPriority: { type: Number, required: true, default: 0 },
  startsAt: { type: Date, required: true }, endsAt: { type: Date, required: true }, adminId: { type: ObjectId, ref: "AdminUser", required: true }, reason: { type: String, required: true, trim: true, minlength: 3, maxlength: 1000 },
}, { timestamps: true });
restaurantRankingOverrideSchema.index({ restaurantId: 1, scopeKey: 1 }, { unique: true });
restaurantRankingOverrideSchema.index({ scopeKey: 1, startsAt: 1, endsAt: 1, mode: 1 });

const restaurantRankingAuditSchema = new Schema({
  restaurantId: { type: ObjectId, ref: "Restaurant", default: null, index: true }, scopeKey: { type: String, required: true, default: "GLOBAL" }, action: { type: String, required: true, enum: ["OVERRIDE_CREATED", "OVERRIDE_UPDATED", "OVERRIDE_REMOVED", "CONFIGURATION_UPDATED", "ORDER_RANKING_ELIGIBILITY_CHANGED", "REVIEW_MODERATED"] },
  adminId: { type: ObjectId, ref: "AdminUser", required: true }, reason: { type: String, required: true, maxlength: 1000 }, previousState: { type: Mixed, default: null }, newState: { type: Mixed, default: null }, configurationVersion: { type: Number, default: null },
  idempotencyKey: { type: String, default: undefined }, requestHash: { type: String, default: undefined },
}, { timestamps: true });
restaurantRankingAuditSchema.index({ idempotencyKey: 1 }, { unique: true, partialFilterExpression: { idempotencyKey: { $type: "string" } } });
restaurantRankingAuditSchema.pre("save", function () { if (!this.isNew) throw new Error("Restaurant ranking audit records are immutable."); });
restaurantRankingAuditSchema.pre(["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "deleteOne", "deleteMany", "findOneAndDelete"], function () { throw new Error("Restaurant ranking audit records are immutable."); });

const rideSchema = new Schema({
  bookingNumber: { type: String, required: true, unique: true }, customerId: { type: ObjectId, ref: "Customer", required: true, index: true },
  pickup: { address: String, latitude: Number, longitude: Number, location: pointSchema },
  destination: { address: String, latitude: Number, longitude: Number, location: pointSchema },
  distanceKm: { type: Number, required: true }, estimatedFarePaise: { type: Number, required: true, min: 0 }, finalFarePaise: { type: Number, default: null },
  paymentMethod: { type: String, enum: ["CASH", "DIRECT_UPI"], required: true }, paymentStatus: { type: String, enum: ["PAYMENT_PENDING", "CUSTOMER_MARKED_PAID", "CAPTAIN_CONFIRMED", "PAID", "DISPUTED", "PENDING", "FAILED", "CASH_DUE", "SETTLED"], default: "PAYMENT_PENDING" },
  paymentCollectionTiming: { type: String, enum: ["BOOKING", "COMPLETION"], default: "COMPLETION" }, paymentId: { type: ObjectId, ref: "Payment", default: null }, paymentConfirmedAt: Date, paymentConfirmedBy: { type: ObjectId, ref: "Captain", default: null },
  pickupCodeHash: { type: String, required: true }, pickupCodeEncrypted: { type: String, default: null, select: false }, pickupCodeAttempts: { type: Number, default: 0 }, pickupCodeVerifiedAt: Date,
  pickupCodeRotatedAt: Date, pickupCodeRotationCount: { type: Number, default: 0 },
  pickupArrivalPinHash: { type: String, default: null, select: false }, pickupArrivalPinEncrypted: { type: String, default: null, select: false },
  pickupArrivalPinAttempts: { type: Number, default: 0, min: 0 }, pickupArrivalPinVerifiedAt: { type: Date, default: null },
  pickupArrivalPinRotatedAt: { type: Date, default: null }, pickupArrivalPinRotationCount: { type: Number, default: 0, min: 0 },
  pickupWaitingStartedAt: { type: Date, default: null, index: true }, pickupWaitingStoppedAt: { type: Date, default: null },
  pickupWaitingElapsedSeconds: { type: Number, default: 0, min: 0 }, pickupWaitingChargeableMinutes: { type: Number, default: 0, min: 0 },
  pickupWaitingChargePaise: { type: Number, default: 0, min: 0 },
  pickupWaitingStatus: { type: String, enum: ["NOT_STARTED", "ACTIVE", "STOPPED", "CANCELLED"], default: "NOT_STARTED", index: true },
  pickupWaitingChargePostedAt: { type: Date, default: null },
  // Active key is present only while this Bike Ride is non-terminal. The partial unique index
  // guarantees one active Bike Ride per Customer across concurrent API instances.
  activeCustomerKey: { type: String, default: undefined },
  assignedCaptainPaymentDestination: { upiId: { type: String, default: null }, upiQrUrl: { type: String, default: null }, capturedAt: { type: Date, default: null } },
  fareStatus: { type: String, enum: ["ESTIMATED", "FINAL", "REVIEW_REQUIRED"], default: "ESTIMATED", index: true },
  fareReviewReason: { type: String, default: null },
  actualDistanceKm: { type: Number, default: null, min: 0 },
  distanceSource: { type: String, enum: ["STRAIGHT_LINE_ESTIMATE", "CAPTAIN_GPS_TRACK", "ADMIN_VERIFIED", "UNAVAILABLE"], default: "STRAIGHT_LINE_ESTIMATE" },
  fareReviewResolution: { verifiedDistanceKm: Number, durationMinutes: Number, note: String, evidenceReference: String, resolvedBy: { type: ObjectId, ref: "AdminUser", default: null }, resolvedAt: Date },
  gpsDistanceMeters: { type: Number, default: 0, min: 0 }, gpsSampleCount: { type: Number, default: 0, min: 0 },
  gpsLastSampleAt: { type: Date, default: null }, gpsLastServerReceivedAt: { type: Date, default: null }, gpsLastLatitude: { type: Number, default: null }, gpsLastLongitude: { type: Number, default: null },
  gpsLastAccuracyM: { type: Number, default: null }, gpsHasGap: { type: Boolean, default: false },
  completionGpsStatus: { type: String, enum: ["NOT_AVAILABLE", "FRESH_SAMPLE_NEAR_DESTINATION", "FRESH_SAMPLE_AWAY_FROM_DESTINATION", "STALE_SAMPLE", "LOW_ACCURACY_SAMPLE", "TRACK_HAS_GAPS"], default: "NOT_AVAILABLE" },
  completionGpsCheckedAt: Date, completionGpsDestinationDistanceMeters: { type: Number, default: null },
  completionGpsFinalSampleAcknowledged: { type: Boolean, default: false }, completionGpsFinalSampleId: { type: String, default: null }, completionGpsReviewOverride: { type: Boolean, default: false },
  fareSnapshot: { version: Number, effectiveFrom: Date, baseFarePaise: Number, distanceKm: Number, perKmPaise: Number, durationMinutes: Number, perMinutePaise: Number, minimumFarePaise: Number, timeMultiplier: Number, timeAdditionalPaise: Number, pickupWaitingChargePaise: Number, roundingRule: String, currency: String, businessTimeZone: String, estimatedFarePaise: Number, finalDistanceKm: Number, finalFarePaise: Number },
  status: { type: String, enum: ["REQUESTED", "SEARCHING_CAPTAIN", "CAPTAIN_ACCEPTED", "CAPTAIN_ARRIVING", "CAPTAIN_ARRIVED", "RIDE_STARTED", "RIDE_COMPLETED", "CANCELLED", "NO_CAPTAIN", "EXPIRED"], default: "REQUESTED", index: true },
  captainId: { type: ObjectId, ref: "Captain", default: null, index: true }, assignedAt: { type: Date, default: null }, startedAt: { type: Date, default: null }, completedAt: { type: Date, default: null },
  dispatchAttempt: { type: Number, default: 0 }, offeredCaptainIds: [{ type: ObjectId, ref: "Captain" }], declinedCaptainIds: [{ type: ObjectId, ref: "Captain" }], offerExpiresAt: { type: Date, default: null }, dispatchEscalatedAt: { type: Date, default: null }, lastDispatchAt: { type: Date, default: null },
  cancellation: { reason: String, cancelledBy: ObjectId, cancelledAt: Date }, idempotencyKey: { type: String, required: true }, pricingVersion: Number,
}, { timestamps: true });
rideSchema.index({ customerId: 1, idempotencyKey: 1 }, { unique: true });
rideSchema.index({ activeCustomerKey: 1 }, { unique: true, partialFilterExpression: { activeCustomerKey: { $type: "string" } } });
rideSchema.index({ customerId: 1, status: 1, createdAt: -1 });

const rideQuoteSchema = new Schema({
  quoteId: { type: String, required: true, unique: true },
  customerId: { type: ObjectId, ref: "Customer", required: true, index: true },
  pickup: { latitude: Number, longitude: Number }, destination: { latitude: Number, longitude: Number },
  distanceKm: { type: Number, required: true, min: 0 }, estimatedDurationMinutes: { type: Number, default: null, min: 0 },
  distanceSource: { type: String, enum: ["STRAIGHT_LINE_ESTIMATE", "ROUTING_PROVIDER"], required: true },
  estimatedFarePaise: { type: Number, required: true, min: 0 }, currency: { type: String, required: true, default: "INR" },
  pricingVersion: { type: Number, required: true }, fareBreakdown: { type: Mixed, required: true }, pricingSnapshot: { type: Mixed, required: true }, snapshot: { type: Mixed, required: true, immutable: true },
  snapshotSignature: { type: String, required: true, immutable: true }, issuedAt: { type: Date, required: true, immutable: true }, expiresAt: { type: Date, required: true, immutable: true },
  consumedAt: { type: Date, default: null }, consumedByRideId: { type: ObjectId, ref: "RideBooking", default: null },
}, { timestamps: true });
rideQuoteSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 2592000 });
rideQuoteSchema.index({ customerId: 1, consumedAt: 1, expiresAt: 1 });

const rideGpsSampleSchema = new Schema({
  rideId: { type: ObjectId, ref: "RideBooking", required: true, index: true }, captainId: { type: ObjectId, ref: "Captain", required: true, index: true },
  clientSampleId: { type: String, required: true }, clientTimestamp: { type: Date, required: true }, serverReceivedAt: { type: Date, required: true }, isFinalSample: { type: Boolean, default: false },
  latitude: { type: Number, required: true }, longitude: { type: Number, required: true }, accuracyM: { type: Number, required: true, min: 0 }, segmentMeters: { type: Number, required: true, min: 0 },
}, { timestamps: true });
rideGpsSampleSchema.index({ rideId: 1, clientSampleId: 1 }, { unique: true });
rideGpsSampleSchema.index({ rideId: 1, clientTimestamp: 1 });
rideGpsSampleSchema.index({ rideId: 1, serverReceivedAt: 1 });
rideGpsSampleSchema.index({ rideId: 1, serverReceivedAt: 1, _id: 1 });
rideGpsSampleSchema.index({ captainId: 1, serverReceivedAt: -1 });
rideGpsSampleSchema.index({ serverReceivedAt: 1 });

const ridePaymentSchema = new Schema({
  rideId: { type: ObjectId, ref: "RideBooking", required: true, unique: true, index: true }, customerId: { type: ObjectId, ref: "Customer", required: true, index: true }, captainId: { type: ObjectId, ref: "Captain", required: true, index: true }, finalFarePaise: { type: Number, default: null, min: 0 }, pickupWaitingChargePaise: { type: Number, default: 0, min: 0 }, method: { type: String, enum: ["CASH", "DIRECT_UPI"], required: true }, status: { type: String, enum: ["PAYMENT_PENDING", "CUSTOMER_MARKED_PAID", "CAPTAIN_CONFIRMED", "PAID", "DISPUTED"], default: "PAYMENT_PENDING", index: true }, confirmedAt: Date, confirmedBy: { type: ObjectId, ref: "Captain", default: null }, customerMarkedAt: Date, disputeNote: { type: String, default: null }, audit: [{ actorId: ObjectId, actorRole: String, action: String, at: Date, metadata: Mixed }],
}, { timestamps: true });
const captainRideEarningSchema = new Schema({
  operationKey: { type: String, required: true, unique: true, immutable: true },
  rideId: { type: ObjectId, ref: "RideBooking", required: true, unique: true, immutable: true },
  captainId: { type: ObjectId, ref: "Captain", required: true, index: true, immutable: true },
  amountPaise: { type: Number, required: true, min: 0, immutable: true }, pickupWaitingChargePaise: { type: Number, default: 0, min: 0, immutable: true },
  method: { type: String, enum: ["CASH", "DIRECT_UPI"], required: true, immutable: true },
  paymentConfirmedAt: { type: Date, required: true, immutable: true },
}, { timestamps: true });
captainRideEarningSchema.pre(["save"], function () { if (!this.isNew) throw new Error("Captain Ride earning entries are immutable."); });
captainRideEarningSchema.pre(["deleteOne", "deleteMany", "findOneAndDelete"], function () { throw new Error("Captain Ride earning entries are immutable."); });


const ridePaymentDisputeSchema = new Schema({
  disputeNumber: { type: String, required: true, unique: true, index: true },
  rideId: { type: ObjectId, ref: "RideBooking", required: true, unique: true, index: true },
  paymentId: { type: ObjectId, ref: "RidePayment", required: true, index: true },
  customerId: { type: ObjectId, ref: "Customer", required: true, index: true },
  captainId: { type: ObjectId, ref: "Captain", required: true, index: true },
  originalPaymentAmountPaise: { type: Number, required: true, min: 0 },
  originalPaymentStatus: { type: String, enum: ["PAYMENT_PENDING", "CUSTOMER_MARKED_PAID", "CAPTAIN_CONFIRMED", "PAID", "DISPUTED"], required: true },
  originalPaymentConfirmedAt: { type: Date, default: null },
  paymentMethod: { type: String, enum: ["CASH", "DIRECT_UPI"], required: true },
  category: { type: String, enum: ["PAYMENT_NOT_RECEIVED", "AMOUNT_DISAGREEMENT", "WRONG_CONFIRMATION", "DUPLICATE_PAYMENT", "OTHER"], required: true },
  description: { type: String, required: true, maxlength: 2000 },
  status: { type: String, enum: ["OPEN", "UNDER_REVIEW", "RESOLVED_CUSTOMER", "RESOLVED_CAPTAIN", "CLOSED_NO_CHANGE"], default: "OPEN", index: true },
  resolutionNotes: { type: String, default: "", maxlength: 2000 }, resolutionHistory: [{ status: String, notes: String, actorId: ObjectId, actorRole: String, at: Date }],
  resolvedBy: { type: ObjectId, ref: "AdminUser", default: null }, resolvedAt: { type: Date, default: null },
}, { timestamps: true });
ridePaymentDisputeSchema.index({ status: 1, createdAt: -1 });

const captainRideEarningAdjustmentSchema = new Schema({
  adjustmentNumber: { type: String, required: true, unique: true, immutable: true },
  disputeId: { type: ObjectId, ref: "RidePaymentDispute", required: true, immutable: true },
  idempotencyKey: { type: String, default: null, trim: true, maxlength: 160, immutable: true },
  rideId: { type: ObjectId, ref: "RideBooking", required: true, index: true, immutable: true },
  earningId: { type: ObjectId, ref: "CaptainRideEarning", required: true, index: true, immutable: true },
  captainId: { type: ObjectId, ref: "Captain", required: true, index: true, immutable: true },
  amountPaise: { type: Number, required: true, min: -100000000, max: 100000000, validate: (v: number) => Number.isInteger(v) && v !== 0, immutable: true },
  reason: { type: String, required: true, trim: true, minlength: 3, maxlength: 1000, immutable: true },
  createdBy: { type: ObjectId, ref: "AdminUser", required: true, immutable: true },
}, { timestamps: true });
captainRideEarningAdjustmentSchema.pre(["save"], function () { if (!this.isNew) throw new Error("Captain Ride earning adjustments are append-only."); });
captainRideEarningAdjustmentSchema.pre(["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "deleteOne", "deleteMany", "findOneAndDelete"], function () { throw new Error("Captain Ride earning adjustments are append-only."); });
captainRideEarningAdjustmentSchema.index({ disputeId: 1 }, { unique: true });
captainRideEarningAdjustmentSchema.index({ idempotencyKey: 1 }, { unique: true, partialFilterExpression: { idempotencyKey: { $type: "string" } } });

const deliveryJobSchema = new Schema({
  foodOrderId: { type: ObjectId, ref: "FoodOrder", required: true, unique: true, index: true }, orderNumber: { type: String, required: true }, customerId: { type: ObjectId, ref: "Customer", required: true, index: true },
  restaurantId: { type: ObjectId, ref: "Restaurant", required: true }, outletId: { type: ObjectId, ref: "RestaurantOutlet", required: true, index: true }, captainId: { type: ObjectId, ref: "Captain", default: null, index: true },
  pickup: { address: String, latitude: Number, longitude: Number, location: pointSchema }, drop: { address: String, latitude: Number, longitude: Number, location: pointSchema },
  parcelFarePaise: { type: Number, required: true }, customerDeliveryChargePaise: { type: Number, required: true }, totalCollectionPaise: { type: Number, required: true },
  baseCaptainEarningPaise: { type: Number, default: 0, min: 0 }, rangeUnlockFeePaise: { type: Number, default: 0, min: 0 }, rangeUnlockEarningPaise: { type: Number, default: 0, min: 0 }, totalCaptainEarningPaise: { type: Number, default: 0, min: 0 }, cashToCollectFromCustomerPaise: { type: Number, default: 0, min: 0 },
  itemSummary: [{ name: String, quantity: Number }], status: { type: String, enum: ["SEARCHING_CAPTAIN", "CAPTAIN_ASSIGNED", "CAPTAIN_ARRIVING", "ARRIVED_AT_RESTAURANT", "PICKUP_PAYMENT_CONFIRMED", "PARCEL_PICKED_UP", "OUT_FOR_DELIVERY", "DELIVERED", "CANCELLED", "FAILED", "NO_CAPTAIN"], default: "SEARCHING_CAPTAIN", index: true },
  assignedAt: Date, arrivedAt: Date, pickupPaidAt: Date, pickedUpAt: Date, deliveredAt: Date, cancelledAt: Date, cancellationReason: String, collectionId: { type: ObjectId, ref: "CaptainCollection", default: null },
  restaurantArrivalPinHash: { type: String, default: null, select: false }, restaurantArrivalPinEncrypted: { type: String, default: null, select: false }, restaurantArrivalPinAttempts: { type: Number, default: 0, min: 0 }, restaurantArrivalPinVerifiedAt: { type: Date, default: null },
  customerArrivalPinHash: { type: String, default: null, select: false }, customerArrivalPinEncrypted: { type: String, default: null, select: false },
  customerArrivalPinAttempts: { type: Number, default: 0, min: 0 }, customerArrivalPinVerifiedAt: { type: Date, default: null },
  waitingStartedAt: { type: Date, default: null, index: true }, waitingStoppedAt: { type: Date, default: null }, waitingElapsedSeconds: { type: Number, default: 0, min: 0 },
  waitingChargeableMinutes: { type: Number, default: 0, min: 0 }, waitingChargePaise: { type: Number, default: 0, min: 0 },
  waitingStatus: { type: String, enum: ["NOT_STARTED", "ACTIVE", "STOPPED", "CANCELLED"], default: "NOT_STARTED", index: true }, waitingChargePostedAt: { type: Date, default: null },
  searchAttempts: { type: Number, default: 0 }, dispatchEligibleAttemptCount: { type: Number, default: null, min: 0 }, lastSearchAt: { type: Date, default: null }, dispatchAttempt: { type: Number, default: 0 }, dispatchGeneration: { type: Number, default: 1, min: 1 }, offeredCaptainIds: [{ type: ObjectId, ref: "Captain" }], declinedCaptainIds: [{ type: ObjectId, ref: "Captain" }], offerExpiresAt: Date, dispatchEscalatedAt: Date, dispatchTerminalReason: { type: String, enum: ["NO_ELIGIBLE_CAPTAIN", "OFFER_WAVE_EXHAUSTED"], default: null }, dispatchTerminalAttemptCount: { type: Number, default: null }, dispatchTerminalAt: { type: Date, default: null }, dispatchTerminalGeneration: { type: Number, default: null }, dispatchRetrySkippedInfrastructure: { type: Boolean, default: false },
}, { timestamps: true });
deliveryJobSchema.index({ status: 1, createdAt: 1 });

const paymentSchema = new Schema({
  ownerType: { type: String, enum: ["FOOD_ORDER", "RIDE"], required: true }, ownerId: { type: ObjectId, required: true, index: true }, customerId: { type: ObjectId, ref: "Customer", required: true },
  amountPaise: { type: Number, required: true, min: 1 }, currency: { type: String, default: "INR" }, provider: { type: String, default: "RAZORPAY" },
  gatewayOrderId: { type: String, default: null, index: true }, gatewayPaymentId: { type: String, default: null, index: true },
  gatewayOrderReceipt: { type: String, default: null, index: true }, gatewayOrderCreateState: { type: String, enum: ["IDLE", "CREATING", "UNKNOWN", "CREATED"], default: "IDLE" }, gatewayOrderCreateLeaseUntil: { type: Date, default: null },
  qrCodeId: { type: String, default: null, index: true }, qrImage: { type: String, default: null }, refundReservedPaise: { type: Number, default: 0, min: 0 },
  status: { type: String, enum: ["CREATED", "PENDING", "CAPTURED", "FAILED", "REFUND_PENDING", "PARTIALLY_REFUNDED", "REFUNDED"], default: "CREATED", index: true },
  idempotencyKey: { type: String, required: true }, capturedAt: Date, failureReason: String,
}, { timestamps: true });
paymentSchema.index({ ownerType: 1, ownerId: 1, idempotencyKey: 1 }, { unique: true });
paymentSchema.index({ gatewayOrderReceipt: 1 }, { unique: true, partialFilterExpression: { gatewayOrderReceipt: { $type: "string" } } });

const paymentWebhookSchema = new Schema({ provider: String, eventId: String, eventType: String, payloadHash: String, processedAt: Date }, { timestamps: true });
paymentWebhookSchema.index({ provider: 1, eventId: 1 }, { unique: true });

const refundSchema = new Schema({
  orderId: { type: ObjectId, ref: "FoodOrder", required: true, index: true }, paymentId: { type: ObjectId, ref: "Payment", required: true }, customerId: { type: ObjectId, ref: "Customer", required: true },
  amountPaise: { type: Number, required: true, min: 1 }, reason: { type: String, required: true }, status: { type: String, enum: ["REQUESTED", "UNDER_REVIEW", "APPROVED", "REJECTED", "REFUND_PROCESSING", "REFUNDED", "REFUND_FAILED"], default: "REQUESTED", index: true },
  reviewNote: String, reviewedBy: ObjectId, reviewedAt: Date, gatewayRefundId: String,
  // Existing records with no method remain compatible with the legacy Dashboard-webhook flow.
  refundMethod: { type: String, enum: ["MANUAL_RESTAURANT", "GATEWAY"], default: null, index: true },
  manualRefundAmountPaise: { type: Number, default: null, min: 1 },
  manualRefundConfirmedBy: { type: ObjectId, ref: "RestaurantStaff", default: null },
  manualRefundConfirmedAt: { type: Date, default: null },
  manualRefundExternalReference: { type: String, default: null, maxlength: 120 },
  manualRefundConfirmationKey: { type: String, default: undefined },
  manualRefundConfirmationFingerprint: { type: String, default: null },
  idempotencyKey: { type: String, required: true, unique: true },
  requestType: { type: String, enum: ['FULL', 'PARTIAL'], default: null },
  requestFingerprint: { type: String, default: null },
}, { timestamps: true });
refundSchema.index({ manualRefundConfirmationKey: 1 }, { unique: true, partialFilterExpression: { manualRefundConfirmationKey: { $type: "string" } } });

const captainCollectionSchema = new Schema({
  deliveryJobId: { type: ObjectId, ref: "DeliveryJob", required: true, unique: true }, foodOrderId: { type: ObjectId, ref: "FoodOrder", required: true }, captainId: { type: ObjectId, ref: "Captain", required: true }, restaurantId: { type: ObjectId, ref: "Restaurant", required: true }, outletId: { type: ObjectId, ref: "RestaurantOutlet", required: true },
  baseParcelFarePaise: { type: Number, required: true }, customerDeliveryChargePaise: { type: Number, required: true }, totalDuePaise: { type: Number, required: true }, method: { type: String, enum: ["CASH", "CAPTAIN_UPI"], required: true },
  utr: String, captainConfirmedAt: Date, restaurantConfirmedAt: Date, settledAt: Date, status: { type: String, enum: ["PENDING", "CAPTAIN_CONFIRMED", "RESTAURANT_CONFIRMED", "SETTLED"], default: "PENDING" },
}, { timestamps: true });

const captainFoodDeliveryEarningSchema = new Schema({
  operationKey: { type: String, required: true, unique: true },
  deliveryJobId: { type: ObjectId, ref: "DeliveryJob", required: true, unique: true, index: true },
  foodOrderId: { type: ObjectId, ref: "FoodOrder", required: true, index: true },
  captainId: { type: ObjectId, ref: "Captain", required: true, index: true },
  restaurantId: { type: ObjectId, ref: "Restaurant", required: true, index: true },
  outletId: { type: ObjectId, ref: "RestaurantOutlet", required: true, index: true },
  eventType: { type: String, enum: ["RESTAURANT_WAITING_CHARGE"], required: true, default: "RESTAURANT_WAITING_CHARGE" },
  amountPaise: { type: Number, required: true, min: 0 }, waitingStartedAt: { type: Date, required: true }, waitingStoppedAt: { type: Date, required: true },
  elapsedSeconds: { type: Number, required: true, min: 0 }, chargeableMinutes: { type: Number, required: true, min: 0 }, earnedAt: { type: Date, required: true },
}, { timestamps: true });
captainFoodDeliveryEarningSchema.pre(["save"], function () { if (!this.isNew) throw new Error("Captain food delivery earning entries are immutable."); });
captainFoodDeliveryEarningSchema.pre(["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "deleteOne", "deleteMany", "findOneAndDelete"], function () { throw new Error("Captain food delivery earning entries are immutable."); });
captainFoodDeliveryEarningSchema.index({ captainId: 1, earnedAt: -1 });

const restaurantWaitingChargeSettlementAllocationSchema = new Schema({
  ledgerEntryId: { type: ObjectId, ref: "RestaurantLedgerEntry", required: true, unique: true, index: true },
  deliveryJobId: { type: ObjectId, ref: "DeliveryJob", required: true, index: true },
  restaurantId: { type: ObjectId, ref: "Restaurant", required: true, index: true },
  settlementId: { type: ObjectId, ref: "RestaurantSettlement", required: true, index: true },
  amountPaise: { type: Number, required: true, min: 1 },
}, { timestamps: true });
restaurantWaitingChargeSettlementAllocationSchema.pre(["save"], function () { if (!this.isNew) throw new Error("Waiting-charge settlement allocations are immutable."); });
restaurantWaitingChargeSettlementAllocationSchema.pre(["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "deleteOne", "deleteMany", "findOneAndDelete"], function () { throw new Error("Waiting-charge settlement allocations are immutable."); });

const restaurantLedgerSchema = new Schema({
  operationKey: { type: String, required: true, unique: true },
  eventType: { type: String, enum: ["CUSTOMER_DELIVERY_CHARGE_CREDIT", "CAPTAIN_COLLECTION_SETTLED", "RESTAURANT_PARCEL_FARE_LIABILITY", "RESTAURANT_WAITING_CHARGE_DEBIT"], required: true, index: true },
  restaurantId: { type: ObjectId, ref: "Restaurant", required: true, index: true },
  outletId: { type: ObjectId, ref: "RestaurantOutlet", required: true, index: true },
  foodOrderId: { type: ObjectId, ref: "FoodOrder", required: true, index: true },
  paymentId: { type: ObjectId, ref: "Payment", default: null },
  deliveryJobId: { type: ObjectId, ref: "DeliveryJob", default: null },
  captainCollectionId: { type: ObjectId, ref: "CaptainCollection", default: null },
  captainId: { type: ObjectId, ref: "Captain", default: null },
  amountPaise: { type: Number, required: true, min: 0 },
  parcelFarePaise: { type: Number, required: true, min: 0 },
  customerDeliveryChargePaise: { type: Number, required: true, min: 0 },
  captainCollectionPaise: { type: Number, required: true, min: 0 },
  collectionMethod: { type: String, enum: ["CASH", "CAPTAIN_UPI", null], default: null },
  customerPaymentConfirmedAt: Date,
  waitingChargePaise: { type: Number, default: 0, min: 0 }, waitingStartedAt: Date, waitingStoppedAt: Date, waitingElapsedSeconds: { type: Number, default: 0, min: 0 }, waitingChargeableMinutes: { type: Number, default: 0, min: 0 },
  merchantCreditStatus: { type: String, enum: ["NOT_ROUTED", "ROUTED", "CONFIRMED"], default: "NOT_ROUTED" },
  merchantCreditReference: { type: String, default: null },
  captainConfirmedAt: Date,
  restaurantConfirmedAt: Date,
  settledAt: Date,
}, { timestamps: true });
restaurantLedgerSchema.index({ outletId: 1, createdAt: -1 });
restaurantLedgerSchema.pre("save", function () {
  if (!this.isNew) throw new Error("RestaurantLedgerEntry is append-only; create a compensating entry instead of modifying or deleting it.");
});
restaurantLedgerSchema.pre(["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "deleteOne", "deleteMany", "findOneAndDelete"], function () {
  throw new Error("RestaurantLedgerEntry is append-only; create a compensating entry instead of modifying or deleting it.");
});

const couponReservationSchema = new Schema({
  couponId: { type: ObjectId, ref: "Coupon", required: true, index: true }, orderId: { type: ObjectId, ref: "FoodOrder", required: true, unique: true },
  paymentId: { type: ObjectId, ref: "Payment", required: true }, status: { type: String, enum: ["RESERVED", "CONSUMED", "RELEASED"], default: "RESERVED", index: true },
  expiresAt: { type: Date, default: null, index: true }, consumedAt: Date, releasedAt: Date,
}, { timestamps: true });
couponReservationSchema.index({ status: 1, updatedAt: 1 });

const restaurantSettlementSchema = new Schema({
  settlementNumber: { type: String, required: true, unique: true }, periodKey: { type: String, required: true, unique: true },
  restaurantId: { type: ObjectId, ref: "Restaurant", required: true, index: true }, fromDate: { type: Date, required: true }, toDate: { type: Date, required: true },
  currency: { type: String, default: "INR" }, orderCount: { type: Number, required: true, min: 0 }, itemSubtotalPaise: { type: Number, required: true, min: 0 },
  restaurantFundedDiscountPaise: { type: Number, required: true, min: 0 }, platformFundedDiscountPaise: { type: Number, required: true, min: 0 },
  deliveryChargeCreditPaise: { type: Number, required: true, min: 0 }, waitingChargeTotalPaise: { type: Number, default: 0, min: 0 }, negativeBalancePaise: { type: Number, default: 0, min: 0 }, approvedAdjustmentPaise: { type: Number, default: 0 }, deductions: [{ reason: String, amountPaise: Number }], deductionsTotalPaise: { type: Number, required: true, min: 0 },
  payablePaise: { type: Number, required: true, min: 0 }, paidAmountPaise: { type: Number, default: 0, min: 0 },
  status: { type: String, enum: ["PENDING_MANUAL_SETTLEMENT", "PARTIALLY_PAID", "PAID"], default: "PENDING_MANUAL_SETTLEMENT", index: true },
  createdBy: { type: ObjectId, ref: "AdminUser", required: true }, lastPaidAt: Date,
}, { timestamps: true });
restaurantSettlementSchema.index({ restaurantId: 1, fromDate: 1, toDate: 1 }, { unique: true });
// Supports deterministic bounded-memory settlement reconciliation scans.
restaurantSettlementSchema.index({ restaurantId: 1, _id: 1 });

const restaurantSettlementOrderSchema = new Schema({
  settlementId: { type: ObjectId, ref: "RestaurantSettlement", required: true, index: true }, orderId: { type: ObjectId, ref: "FoodOrder", required: true, unique: true },
  orderNumber: { type: String, required: true }, outletId: { type: ObjectId, ref: "RestaurantOutlet", required: true }, paymentId: { type: ObjectId, ref: "Payment", required: true },
  completedAt: { type: Date, required: true }, itemSubtotalPaise: { type: Number, required: true }, discountPaise: { type: Number, required: true }, discountFundingSource: { type: String, required: true },
  restaurantFundedDiscountPaise: { type: Number, required: true }, platformFundedDiscountPaise: { type: Number, required: true }, deliveryChargePaise: { type: Number, required: true },
  parcelFarePaise: { type: Number, required: true }, captainCollectionPaise: { type: Number, required: true }, payablePaise: { type: Number, required: true },
}, { timestamps: true });
restaurantSettlementOrderSchema.index({ settlementId: 1, completedAt: 1 });
restaurantSettlementOrderSchema.pre(["save"], function () { if (!this.isNew) throw new Error("Settlement order snapshots are append-only."); });
restaurantSettlementOrderSchema.pre(["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "deleteOne", "deleteMany", "findOneAndDelete"], function () { throw new Error("Settlement order snapshots are append-only."); });



const restaurantSettlementReconciliationItemSchema = new Schema({
  restaurantId: { type: ObjectId, ref: "Restaurant", required: true, index: true },
  settlementId: { type: ObjectId, ref: "RestaurantSettlement", required: true, index: true },
  weeklyPayoutId: { type: ObjectId, ref: "WeeklyPayout", default: null, index: true },
  orderId: { type: ObjectId, ref: "FoodOrder", required: true, index: true },
  refundId: { type: ObjectId, ref: "Refund", required: true, unique: true, index: true },
  refundAmountPaise: { type: Number, required: true, min: 1 },
  sourceEventAt: { type: Date, required: true }, sourceRecordedAt: { type: Date, required: true }, reconciledAt: { type: Date, required: true, default: Date.now },
  status: { type: String, enum: ["PENDING_REVIEW", "RESTAURANT_LIABLE", "NOT_RESTAURANT_LIABLE"], default: "PENDING_REVIEW", index: true },
  liabilityAmountPaise: { type: Number, default: 0, min: 0 }, decisionReason: { type: String, default: "", maxlength: 1000 }, decidedBy: { type: ObjectId, ref: "AdminUser", default: null }, decidedAt: Date,
}, { timestamps: true });
restaurantSettlementReconciliationItemSchema.index({ settlementId: 1, status: 1 });
restaurantSettlementReconciliationItemSchema.pre(["save"], function () { if (!this.isNew && !this.isModified("status") && !this.isModified("liabilityAmountPaise") && !this.isModified("weeklyPayoutId")) throw new Error("Settlement reconciliation items require an explicit audited decision."); });

const settlementPaymentSchema = new Schema({
  settlementId: { type: ObjectId, ref: "RestaurantSettlement", required: true, index: true }, amountPaise: { type: Number, required: true, min: 1 },
  transferDate: { type: Date, required: true }, method: { type: String, enum: ["BANK_TRANSFER", "UPI"], required: true },
  reference: { type: String, required: true, trim: true, maxlength: 120 }, normalizedReference: { type: String, required: true, trim: true, uppercase: true },
  idempotencyKey: { type: String, required: true, unique: true }, recordedBy: { type: ObjectId, ref: "AdminUser", required: true }, note: { type: String, default: "", maxlength: 500 },
}, { timestamps: true });
settlementPaymentSchema.index({ normalizedReference: 1 }, { unique: true });
settlementPaymentSchema.pre(["save"], function () { if (!this.isNew) throw new Error("SettlementPayment is append-only."); });
settlementPaymentSchema.pre(["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "deleteOne", "deleteMany", "findOneAndDelete"], function () { throw new Error("SettlementPayment is append-only."); });

const restaurantSettlementAuditSchema = new Schema({
  settlementId: { type: ObjectId, ref: "RestaurantSettlement", required: true, index: true }, eventType: { type: String, required: true },
  actorId: { type: ObjectId, ref: "AdminUser", required: true }, details: { type: Mixed, default: {} },
}, { timestamps: true });
restaurantSettlementAuditSchema.pre(["save"], function () { if (!this.isNew) throw new Error("Settlement audit history is append-only."); });
restaurantSettlementAuditSchema.pre(["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "deleteOne", "deleteMany", "findOneAndDelete"], function () { throw new Error("Settlement audit history is append-only."); });

const incentiveOfferSchema = new Schema({
  restaurantId: { type: ObjectId, ref: "Restaurant", required: true, index: true },
  // null outletId means a restaurant-wide offer across all its outlets.
  outletId: { type: ObjectId, ref: "RestaurantOutlet", default: null, index: true },
  scope: { type: String, enum: ["OUTLET", "RESTAURANT"], required: true, default: "RESTAURANT" },
  title: { type: String, required: true, trim: true, minlength: 2, maxlength: 120 },
  description: { type: String, default: "", trim: true, maxlength: 600 },
  frequency: { type: String, enum: ["DAILY", "WEEKLY", "MONTHLY", "ONE_TIME"], required: true, index: true },
  rewardPaise: { type: Number, required: true, min: 1 },
  deliveryTarget: { type: Number, required: true, min: 1, max: 100000 },
  totalBudgetPaise: { type: Number, required: true, min: 1 },
  maxRewardPerCaptainPaise: { type: Number, required: true, min: 1 },
  budgetAllocatedPaise: { type: Number, default: 0, min: 0 },
  budgetReservedPaise: { type: Number, default: 0, min: 0 },
  budgetPaidPaise: { type: Number, default: 0, min: 0 },
  startsAt: { type: Date, required: true, index: true },
  endsAt: { type: Date, required: true, index: true },
  timeZone: { type: String, default: "Asia/Kolkata", required: true },
  status: { type: String, enum: ["ACTIVE", "PAUSED", "EXPIRED", "EXHAUSTED"], default: "ACTIVE", index: true },
  version: { type: Number, default: 1, min: 1 },
  createdBy: { type: ObjectId, ref: "RestaurantStaff", required: true },
  updatedBy: { type: ObjectId, ref: "RestaurantStaff", default: null },
  activatedAt: { type: Date, default: Date.now },
  pausedAt: { type: Date, default: null },
}, { timestamps: true });
incentiveOfferSchema.index({ restaurantId:  1, status: 1, startsAt: 1, endsAt: 1 });
incentiveOfferSchema.index({ outletId: 1, status: 1, startsAt: 1, endsAt: 1 });

const incentiveOfferVersionSchema = new Schema({
  offerId: { type: ObjectId, ref: "IncentiveOffer", required: true, index: true },
  version: { type: Number, required: true },
  snapshot: { type: Mixed, required: true },
  changedBy: { type: ObjectId, ref: "RestaurantStaff", required: true },
  effectiveAt: { type: Date, required: true },
}, { timestamps: true });
incentiveOfferVersionSchema.index({ offerId: 1, version: 1 }, { unique: true });
incentiveOfferVersionSchema.pre(["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "deleteOne", "deleteMany", "findOneAndDelete"], function () { throw new Error("Incentive offer versions are append-only."); });

const incentiveProgressSchema = new Schema({
  offerId: { type: ObjectId, ref: "IncentiveOffer", required: true, index: true },
  captainId: { type: ObjectId, ref: "Captain", required: true, index: true },
  periodKey: { type: String, required: true },
  periodStartsAt: { type: Date, required: true },
  periodEndsAt: { type: Date, required: true },
  offerVersion: { type: Number, required: true },
  deliveryTarget: { type: Number, required: true },
  rewardPaise: { type: Number, required: true },
  maxRewardPerCaptainPaise: { type: Number, required: true },
  eligibleDeliveryCount: { type: Number, default: 0, min: 0 },
  foodOrderIds: [{ type: ObjectId, ref: "FoodOrder" }],
  lastDeliveryJobId: { type: ObjectId, ref: "DeliveryJob", default: null },
  rewardId: { type: ObjectId, ref: "IncentiveReward", default: null },
  status: { type: String, enum: ["TRACKING", "QUALIFIED", "REWARDED", "BUDGET_EXHAUSTED", "CAP_REACHED"], default: "TRACKING", index: true },
}, { timestamps: true });
incentiveProgressSchema.index({ offerId: 1, captainId: 1, periodKey: 1 }, { unique: true });
incentiveProgressSchema.index({ captainId: 1, updatedAt: -1 });

const incentiveCaptainCapSchema = new Schema({
  offerId: { type: ObjectId, ref: "IncentiveOffer", required: true },
  captainId: { type: ObjectId, ref: "Captain", required: true },
  allocatedPaise: { type: Number, default: 0, min: 0 },
  paidPaise: { type: Number, default: 0, min: 0 },
}, { timestamps: true });
incentiveCaptainCapSchema.index({ offerId: 1, captainId: 1 }, { unique: true });

const incentiveDeliveryCreditSchema = new Schema({
  deliveryJobId: { type: ObjectId, ref: "DeliveryJob", required: true },
  foodOrderId: { type: ObjectId, ref: "FoodOrder", required: true, index: true },
  offerId: { type: ObjectId, ref: "IncentiveOffer", required: true, index: true },
  periodKey: { type: String, required: true },
  restaurantId: { type: ObjectId, ref: "Restaurant", required: true, index: true },
  outletId: { type: ObjectId, ref: "RestaurantOutlet", required: true, index: true },
  captainId: { type: ObjectId, ref: "Captain", required: true, index: true },
  deliveredAt: { type: Date, required: true, index: true },
  status: { type: String, enum: ["ELIGIBLE", "REFUND_PENDING", "REFUNDED"], default: "ELIGIBLE", index: true },
  refundId: { type: ObjectId, ref: "Refund", default: null },
  refundIds: [{ type: ObjectId, ref: "Refund" }],
}, { timestamps: true });
incentiveDeliveryCreditSchema.index({ deliveryJobId: 1, offerId: 1 }, { unique: true });
incentiveDeliveryCreditSchema.index({ offerId: 1, captainId: 1, periodKey: 1, status: 1 });
incentiveDeliveryCreditSchema.index({ restaurantId: 1, deliveredAt: 1 });

const incentiveRewardSchema = new Schema({
  offerId: { type: ObjectId, ref: "IncentiveOffer", required: true, index: true },
  offerVersion: { type: Number, required: true },
  captainId: { type: ObjectId, ref: "Captain", required: true, index: true },
  restaurantId: { type: ObjectId, ref: "Restaurant", required: true, index: true },
  outletId: { type: ObjectId, ref: "RestaurantOutlet", required: true, index: true },
  deliveryJobId: { type: ObjectId, ref: "DeliveryJob", required: true },
  foodOrderId: { type: ObjectId, ref: "FoodOrder", required: true },
  offerTitle: { type: String, required: true, trim: true, maxlength: 120 },
  frequency: { type: String, enum: ["DAILY", "WEEKLY", "MONTHLY", "ONE_TIME"], required: true },
  periodKey: { type: String, required: true },
  periodStartsAt: { type: Date, required: true },
  periodEndsAt: { type: Date, required: true },
  deliveryTarget: { type: Number, required: true },
  eligibleDeliveryCount: { type: Number, required: true },
  amountPaise: { type: Number, required: true, min: 1 },
  allocatedPaise: { type: Number, default: 0, min: 0 },
  fundedPaise: { type: Number, default: 0, min: 0 },
  status: { type: String, enum: ["EARNED", "PENDING_RESTAURANT_SETTLEMENT", "RESTAURANT_SETTLEMENT_COMPLETED", "UNDER_REVIEW", "READY_FOR_CAPTAIN_PAYOUT", "PAID", "REVERSED"], default: "EARNED", index: true },
  statusBeforeDispute: { type: String, enum: ["EARNED", "PENDING_RESTAURANT_SETTLEMENT", "RESTAURANT_SETTLEMENT_COMPLETED", "READY_FOR_CAPTAIN_PAYOUT", null], default: null },
  earnedAt: { type: Date, required: true, index: true },
  restaurantSettlementCompletedAt: { type: Date, default: null },
  readyAt: { type: Date, default: null },
  paidAt: { type: Date, default: null },
  payoutReference: { type: String, default: null },
  weeklyPayoutId: { type: ObjectId, ref: "WeeklyPayout", default: null, index: true },
  paidByAdminId: { type: ObjectId, ref: "AdminUser", default: null },
}, { timestamps: true });
incentiveRewardSchema.index({ offerId: 1, captainId: 1, periodKey: 1 }, { unique: true });
incentiveRewardSchema.index({ restaurantId: 1, status: 1, earnedAt: 1 });
incentiveRewardSchema.index({ captainId: 1, earnedAt: -1 });

const incentiveSettlementAllocationSchema = new Schema({
  settlementId: { type: ObjectId, ref: "RestaurantSettlement", required: true, index: true },
  rewardId: { type: ObjectId, ref: "IncentiveReward", required: true, index: true },
  offerId: { type: ObjectId, ref: "IncentiveOffer", required: true, index: true },
  restaurantId: { type: ObjectId, ref: "Restaurant", required: true, index: true },
  outletId: { type: ObjectId, ref: "RestaurantOutlet", required: true, index: true },
  captainId: { type: ObjectId, ref: "Captain", required: true, index: true },
  amountPaise: { type: Number, required: true, min: 1 },
  status: { type: String, enum: ["ALLOCATED", "SETTLED"], default: "ALLOCATED", index: true },
  settledAt: { type: Date, default: null },
}, { timestamps: true });
incentiveSettlementAllocationSchema.index({ settlementId: 1, rewardId: 1 }, { unique: true });
incentiveSettlementAllocationSchema.index({ rewardId: 1, status: 1 });
incentiveSettlementAllocationSchema.pre(["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "deleteOne", "deleteMany", "findOneAndDelete"], function (this: any) {
  // State transitions are intentionally performed through findOneAndUpdate in
  // the settlement service; direct document save/delete is not exposed.
  if (["deleteOne", "deleteMany", "findOneAndDelete", "replaceOne"].includes(this.op)) throw new Error("Incentive settlement allocations cannot be deleted or replaced.");
});

const incentiveFinancialLedgerSchema = new Schema({
  operationKey: { type: String, required: true, unique: true },
  entryType: { type: String, enum: ["REWARD_EARNED", "RESTAURANT_SETTLEMENT_ALLOCATED", "RESTAURANT_SETTLEMENT_RELEASED", "CAPTAIN_PAYOUT_CONFIRMED", "MANUAL_ADJUSTMENT", "CAPTAIN_PAYOUT_REVERSED", "DISPUTE_OPENED", "DISPUTE_REVIEW_STARTED", "DISPUTE_RESOLVED"], required: true, index: true },
  restaurantId: { type: ObjectId, ref: "Restaurant", required: true, index: true },
  outletId: { type: ObjectId, ref: "RestaurantOutlet", default: null, index: true },
  offerId: { type: ObjectId, ref: "IncentiveOffer", default: null, index: true },
  rewardId: { type: ObjectId, ref: "IncentiveReward", default: null, index: true },
  captainId: { type: ObjectId, ref: "Captain", default: null, index: true },
  deliveryJobId: { type: ObjectId, ref: "DeliveryJob", default: null },
  foodOrderId: { type: ObjectId, ref: "FoodOrder", default: null },
  settlementId: { type: ObjectId, ref: "RestaurantSettlement", default: null },
  amountPaise: { type: Number, required: true, min: 0 },
  restaurantDebitPaise: { type: Number, default: 0, min: 0 },
  captainCreditPaise: { type: Number, default: 0, min: 0 },
  settlementFundingPaise: { type: Number, default: 0, min: 0 },
  captainPayoutPaise: { type: Number, default: 0, min: 0 },
  adjustmentSign: { type: String, enum: ["CREDIT", "DEBIT", null], default: null },
  actorId: { type: ObjectId, default: null },
  actorRole: { type: String, default: "SYSTEM" },
  reference: { type: String, default: null },
  note: { type: String, default: "", maxlength: 1000 },
}, { timestamps: true });
incentiveFinancialLedgerSchema.pre(["save"], function () { if (!this.isNew) throw new Error("Incentive financial ledger is append-only."); });
incentiveFinancialLedgerSchema.pre(["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "deleteOne", "deleteMany", "findOneAndDelete"], function () { throw new Error("Incentive financial ledger is append-only."); });
incentiveFinancialLedgerSchema.index({ restaurantId: 1, createdAt: -1 });
incentiveFinancialLedgerSchema.index({ captainId: 1, createdAt: -1 });
// Supports reverse REWARD_EARNED integrity scans for one restaurant or globally.
incentiveFinancialLedgerSchema.index({ entryType: 1, restaurantId: 1, _id: 1 });

const incentivePayoutSchema = new Schema({
  // This is the shared immutable Captain payout ledger. Exactly one source is
  // populated: an incentive reward or a Range Unlock earning.
  sourceType: { type: String, enum: ["INCENTIVE_REWARD", "RANGE_UNLOCK_EARNING"], default: "INCENTIVE_REWARD", required: true, index: true },
  rewardId: { type: ObjectId, ref: "IncentiveReward", default: null },
  rangeUnlockEarningId: { type: ObjectId, ref: "RangeUnlockEarning", default: null },
  captainId: { type: ObjectId, ref: "Captain", required: true, index: true },
  restaurantId: { type: ObjectId, ref: "Restaurant", required: true, index: true },
  outletId: { type: ObjectId, ref: "RestaurantOutlet", default: null, index: true },
  amountPaise: { type: Number, required: true, min: 1 },
  method: { type: String, enum: ["BANK_TRANSFER", "UPI", "CASH"], required: true },
  reference: { type: String, required: true, trim: true, maxlength: 120 },
  normalizedReference: { type: String, required: true, trim: true, uppercase: true },
  confirmationEvidenceReference: { type: String, default: null, trim: true, maxlength: 240 },
  weeklyPayoutId: { type: ObjectId, ref: "WeeklyPayout", default: null, index: true },
  idempotencyKey: { type: String, required: true, unique: true },
  recordedBy: { type: ObjectId, ref: "AdminUser", required: true },
  paidAt: { type: Date, required: true },
  note: { type: String, default: "", maxlength: 500 },
}, { timestamps: true });
incentivePayoutSchema.index({ rewardId: 1 }, { unique: true, partialFilterExpression: { rewardId: { $type: "objectId" } } });
incentivePayoutSchema.index({ rangeUnlockEarningId: 1 }, { unique: true, partialFilterExpression: { rangeUnlockEarningId: { $type: "objectId" } } });
incentivePayoutSchema.index({ normalizedReference: 1 }, { unique: true });
incentivePayoutSchema.pre("validate", function () {
  const hasReward = Boolean(this.rewardId);
  const hasRangeUnlock = Boolean(this.rangeUnlockEarningId);
  if (this.sourceType === "INCENTIVE_REWARD" && (!hasReward || hasRangeUnlock)) this.invalidate("rewardId", "Incentive payouts require exactly one rewardId.");
  if (this.sourceType === "RANGE_UNLOCK_EARNING" && (!hasRangeUnlock || hasReward)) this.invalidate("rangeUnlockEarningId", "Range Unlock payouts require exactly one rangeUnlockEarningId.");
});
incentivePayoutSchema.pre(["save"], function () { if (!this.isNew) throw new Error("Incentive payout confirmations are append-only."); });
incentivePayoutSchema.pre(["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "deleteOne", "deleteMany", "findOneAndDelete"], function () { throw new Error("Incentive payout confirmations are append-only."); });

const incentiveAdjustmentSchema = new Schema({
  rewardId: { type: ObjectId, ref: "IncentiveReward", required: true, index: true },
  offerId: { type: ObjectId, ref: "IncentiveOffer", required: true, index: true },
  restaurantId: { type: ObjectId, ref: "Restaurant", required: true, index: true },
  captainId: { type: ObjectId, ref: "Captain", required: true, index: true },
  amountPaise: { type: Number, required: true, validate: (v: number) => Number.isSafeInteger(v) && v !== 0 },
  reason: { type: String, required: true, trim: true, minlength: 3, maxlength: 1000 },
  idempotencyKey: { type: String, required: true, unique: true },
  createdBy: { type: ObjectId, ref: "AdminUser", required: true },
}, { timestamps: true });
incentiveAdjustmentSchema.pre(["save"], function () { if (!this.isNew) throw new Error("Incentive adjustments are append-only."); });
incentiveAdjustmentSchema.pre(["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "deleteOne", "deleteMany", "findOneAndDelete"], function () { throw new Error("Incentive adjustments are append-only."); });

const incentiveDisputeSchema = new Schema({
  rewardId: { type: ObjectId, ref: "IncentiveReward", required: true, index: true },
  // Unique sparse key guarantees one active dispute per reward while allowing
  // a later dispute to be reopened after a previous case is closed.
  activeKey: { type: ObjectId, default: undefined },
  offerId: { type: ObjectId, ref: "IncentiveOffer", required: true, index: true },
  restaurantId: { type: ObjectId, ref: "Restaurant", required: true, index: true },
  outletId: { type: ObjectId, ref: "RestaurantOutlet", required: true, index: true },
  captainId: { type: ObjectId, ref: "Captain", required: true, index: true },
  openedById: { type: ObjectId, default: null },
  openedByRole: { type: String, enum: ["CAPTAIN", "RESTAURANT_OWNER", "RESTAURANT_MANAGER", "ADMIN", "SYSTEM"], required: true },
  // Refund holds are tracked independently from the actor who opened a dispute.
  // A failed refund must never auto-close a Captain/Restaurant-initiated case.
  refundHoldIds: [{ type: ObjectId, ref: "Refund" }],
  reason: { type: String, required: true, trim: true, minlength: 3, maxlength: 1000 },
  status: { type: String, enum: ["OPEN", "UNDER_REVIEW", "RESOLVED", "REJECTED"], default: "OPEN", index: true },
  resolutionNote: { type: String, default: "", maxlength: 1000 },
  reviewedBy: { type: ObjectId, ref: "AdminUser", default: null },
  reviewedAt: { type: Date, default: null },
}, { timestamps: true });
incentiveDisputeSchema.index({ rewardId: 1, status: 1 });
incentiveDisputeSchema.index({ activeKey: 1 }, { unique: true, sparse: true });

const captainDispatchOfferSchema = new Schema({
  offerId: { type: String, required: true, unique: true, maxlength: 80 },
  jobId: { type: ObjectId, required: true },
  jobType: { type: String, enum: ["FOOD_DELIVERY", "BIKE_RIDE"], required: true },
  captainId: { type: ObjectId, ref: "Captain", required: true },
  dispatchAttempt: { type: Number, required: true, min: 1 },
  status: { type: String, enum: ["OFFERED", "VIEWED", "ACCEPTED", "DECLINED", "EXPIRED", "CANCELLED"], default: "OFFERED", index: true },
  expiresAt: { type: Date, required: true, index: true },
  acceptedAt: Date,
  declinedAt: Date,
  viewedAt: Date,
}, { timestamps: true });
captainDispatchOfferSchema.index({ jobId: 1, captainId: 1, dispatchAttempt: 1 }, { unique: true, name: "uniq_captain_dispatch_offer_attempt" });
captainDispatchOfferSchema.index({ captainId: 1, status: 1, expiresAt: 1 });

const captainDeviceRegistrationSchema = new Schema({
  captainId: { type: ObjectId, ref: "Captain", required: true, index: true },
  token: { type: String, required: true, select: false },
  tokenHash: { type: String, required: true },
  platform: { type: String, enum: ["android", "ios"], required: true },
  appInstanceId: { type: String, default: null, maxlength: 120 },
  active: { type: Boolean, default: true, index: true },
  lastSeenAt: { type: Date, default: Date.now },
}, { timestamps: true });
captainDeviceRegistrationSchema.index({ tokenHash: 1 }, { unique: true, name: "uniq_captain_fcm_token_hash" });
captainDeviceRegistrationSchema.index({ captainId: 1, active: 1 });

const captainDispatchEventSchema = new Schema({
  eventId: { type: String, required: true, unique: true },
  eventType: { type: String, enum: ["OFFER_CREATED", "OFFER_RECEIVED", "ACCEPTED", "EXPLICITLY_DECLINED", "OFFER_EXPIRED_UNVIEWED", "IDLE_STARTED", "CANCELLED_BY_CAPTAIN", "CANCELLED_BY_CUSTOMER", "CANCELLED_BY_SYSTEM", "FCM_SEND_FAILED", "FCM_SEND_ACCEPTED_BY_PROVIDER"], required: true },
  offerId: { type: String, default: null },
  jobId: { type: ObjectId, required: true },
  jobType: { type: String, enum: ["FOOD_DELIVERY", "BIKE_RIDE"], required: true },
  captainId: { type: ObjectId, ref: "Captain", required: true, index: true },
  actor: { type: String, enum: ["CAPTAIN", "CUSTOMER", "SYSTEM", "FCM_PROVIDER"], default: "SYSTEM" },
  reasonCategory: { type: String, enum: ["AVOIDABLE_CAPTAIN", "SAFETY", "CUSTOMER", "RESTAURANT", "SYSTEM", "NETWORK", "UNVIEWED", "UNKNOWN", null], default: null },
  metadata: { type: Mixed, default: {} },
}, { timestamps: true });
captainDispatchEventSchema.index({ captainId: 1, createdAt: -1 });
captainDispatchEventSchema.index({ jobId: 1, createdAt: -1 });

const durableJobSchema = new Schema({
  type: { type: String, enum: ["CREATE_FOOD_DELIVERY", "DISPATCH_ORDER_ALERT", "DISPATCH_CAPTAIN_SEARCH", "DISPATCH_CAPTAIN_OFFER_NOTIFICATION", "RELEASE_COUPON_RESERVATION", "EXPIRE_RIDE_SEARCH", "REBUILD_RESTAURANT_RANKINGS"], required: true },
  key: { type: String, required: true, unique: true }, payload: { type: Mixed, required: true }, dueAt: { type: Date, required: true, index: true },
  status: { type: String, enum: ["PENDING", "PROCESSING", "COMPLETED", "FAILED"], default: "PENDING", index: true }, attempts: { type: Number, default: 0 }, maxAttempts: { type: Number, default: 20 }, leaseUntil: Date, nextAttemptAt: Date, lastError: String,
}, { timestamps: true });
durableJobSchema.index({ status: 1, dueAt: 1, nextAttemptAt: 1 });

const deviceRegistrationSchema = new Schema({
  restaurantId: { type: ObjectId, ref: "Restaurant", required: true, index: true }, outletId: { type: ObjectId, ref: "RestaurantOutlet", required: true, index: true }, staffId: { type: ObjectId, ref: "RestaurantStaff", required: true, index: true },
  token: { type: String, required: true }, tokenHash: { type: String, required: true }, appVersion: String, alertProtocolVersion: { type: Number, default: 1 }, platform: { type: String, default: "android" }, active: { type: Boolean, default: true, index: true }, lastSeenAt: { type: Date, default: Date.now },
}, { timestamps: true });
deviceRegistrationSchema.index({ tokenHash: 1 }, { unique: true });
deviceRegistrationSchema.index({ outletId: 1, active: 1, staffId: 1 });

const alertOutboxSchema = new Schema({
  eventId: { type: String, required: true, unique: true }, eventType: { type: String, enum: ["NEW_ORDER", "ORDER_ACCEPTED", "ORDER_REJECTED", "ORDER_CANCELLED"], required: true }, orderId: { type: ObjectId, ref: "FoodOrder", required: true }, orderNumber: { type: String, required: true }, restaurantId: { type: ObjectId, ref: "Restaurant", required: true }, outletId: { type: ObjectId, ref: "RestaurantOutlet", required: true },
  version: { type: Number, required: true }, dueAt: { type: Date, default: Date.now, index: true }, status: { type: String, enum: ["PENDING", "LEASED", "SENT", "PARTIAL", "FAILED", "SKIPPED"], default: "PENDING", index: true }, attempts: { type: Number, default: 0 }, leaseUntil: Date, sentDeviceCount: { type: Number, default: 0 }, lastError: String,
}, { timestamps: true });
alertOutboxSchema.index({ orderId: 1, version: 1 }, { unique: true });
alertOutboxSchema.index({ status: 1, dueAt: 1 });

const complaintSchema = new Schema({
  complaintNumber: { type: String, unique: true, required: true }, customerId: { type: ObjectId, ref: "Customer", required: true, index: true }, orderId: { type: ObjectId, ref: "FoodOrder", default: null, index: true }, rideId: { type: ObjectId, ref: "RideBooking", default: null }, deliveryJobId: { type: ObjectId, ref: "DeliveryJob", default: null }, restaurantId: { type: ObjectId, ref: "Restaurant", default: null }, outletId: { type: ObjectId, ref: "RestaurantOutlet", default: null }, captainId: { type: ObjectId, ref: "Captain", default: null, index: true },
  category: { type: String, enum: ["FOOD_QUALITY", "MISSING_ITEM", "INCORRECT_ITEM", "DAMAGED_PACKAGE", "LATE_DELIVERY", "CAPTAIN_BEHAVIOUR", "PAYMENT_ISSUE", "OTHER"], required: true }, description: { type: String, required: true }, attachments: [String], status: { type: String, enum: ["OPEN", "UNDER_REVIEW", "RESPONDED", "RESOLVED", "CLOSED"], default: "OPEN", index: true }, resolution: String, refundRequested: { type: Boolean, default: false }, refundId: { type: ObjectId, ref: "Refund", default: null },
  response: { type: String, default: null }, respondedBy: ObjectId, respondedAt: Date,
}, { timestamps: true });
complaintSchema.index({ customerId: 1, orderId: 1, category: 1 });

const captainIncidentSchema = new Schema({
  complaintId: { type: ObjectId, ref: "Complaint", required: true, unique: true }, captainId: { type: ObjectId, ref: "Captain", required: true, index: true }, category: { type: String, required: true, index: true },
  incidentKey: { type: String, required: true, unique: true }, verified: { type: Boolean, default: false, index: true }, verifiedAt: Date, reviewedBy: ObjectId, adminDecision: String, strikeCounted: { type: Boolean, default: false },
}, { timestamps: true });
const captainStrikeSchema = new Schema({ captainId: { type: ObjectId, ref: "Captain", required: true, index: true }, incidentId: { type: ObjectId, ref: "CaptainIncident", required: true, unique: true }, category: { type: String, required: true, index: true }, appliedAt: { type: Date, default: Date.now } }, { timestamps: true });
const captainSuspensionSchema = new Schema({ captainId: { type: ObjectId, ref: "Captain", required: true, index: true }, reason: String, category: String, source: { type: String, enum: ["AUTOMATIC", "MANUAL"], required: true }, active: { type: Boolean, default: true, index: true }, startedAt: { type: Date, default: Date.now }, endsAt: Date, reactivatedAt: Date, reactivatedBy: ObjectId, createdBy: ObjectId }, { timestamps: true });


// Manual onboarding metadata only. Actual document/PAN/DL numbers remain in the external Google Form response system.
const onboardingApplicationSchema = new Schema({
  role: { type: String, enum: ["CAPTAIN", "RESTAURANT"], required: true, index: true },
  phone: { type: String, required: true, match: /^[6-9]\d{9}$/, index: true },
  applicantName: { type: String, required: true, trim: true, maxlength: 120 },
  applicationReference: { type: String, required: true, unique: true, index: true },
  activeApplicationKey: { type: String, default: undefined },
  source: { type: String, enum: ["GOOGLE_FORM_MANUAL"], default: "GOOGLE_FORM_MANUAL" },
  status: { type: String, enum: ["APPLICATION", "PENDING_REVIEW", "APPROVED", "REJECTED", "ACTIVE"], default: "APPLICATION", index: true },
  reviewNote: { type: String, default: "", maxlength: 1000 },
  rejectionReason: { type: String, default: null, maxlength: 1000 },
  createdBy: { type: ObjectId, ref: "AdminUser", required: true },
  reviewedBy: { type: ObjectId, ref: "AdminUser", default: null },
  reviewedAt: Date,
  activatedBy: { type: ObjectId, ref: "AdminUser", default: null },
  activatedAt: Date,
  provisionedPrincipalId: { type: ObjectId, default: null },
  restaurantId: { type: ObjectId, ref: "Restaurant", default: null },
  outletId: { type: ObjectId, ref: "RestaurantOutlet", default: null },
}, { timestamps: true });
onboardingApplicationSchema.index({ role: 1, status: 1, createdAt: -1 });
onboardingApplicationSchema.index({ phone: 1, role: 1, status: 1 });
onboardingApplicationSchema.index({ activeApplicationKey: 1 }, { unique: true, partialFilterExpression: { activeApplicationKey: { $type: "string" } } });

const captainStrikePolicySchema = new Schema({
  key: { type: String, default: "ACTIVE", unique: true }, active: { type: Boolean, default: true }, categories: [String], threshold: { type: Number, required: true, min: 1 }, timeWindowDays: { type: Number, required: true, min: 1 }, suspensionDurationHours: { type: Number, required: true, min: 0 }, reactivationPolicy: { type: String, enum: ["AUTO_AFTER_DURATION", "ADMIN_ONLY"], default: "ADMIN_ONLY" }, updatedBy: { type: ObjectId, ref: "AdminUser" },
}, { timestamps: true });

const managerAuditSchema = new Schema({
  eventId: { type: String, required: true, unique: true },
  restaurantId: { type: ObjectId, ref: "Restaurant", required: true, index: true },
  managerUserId: { type: ObjectId, required: true, index: true },
  managerUserType: { type: String, enum: ["CUSTOMER", "CAPTAIN", "RESTAURANT_STAFF", "ADMIN"], required: true },
  managerPhone: { type: String, required: true },
  managerName: { type: String, default: "" },
  membershipId: { type: ObjectId, default: null },
  membershipGeneration: { type: String, required: true },
  actorType: { type: String, enum: ["OWNER", "ADMIN", "SYSTEM"], default: "OWNER", required: true },
  actorOwnerId: { type: ObjectId, ref: "RestaurantStaff", default: null, index: true },
  actorAdminId: { type: ObjectId, ref: "AdminUser", default: null, index: true },
  action: { type: String, enum: ["MANAGER_CREATED", "MANAGER_OUTLETS_UPDATED", "MANAGER_PERMISSIONS_UPDATED", "MANAGER_DEACTIVATED", "MANAGER_REMOVED", "MANAGER_RE_ADDED", "MANAGER_LOGIN", "MANAGER_ACCESS_REVOKED"], required: true, index: true },
  previousOutletIds: [{ type: ObjectId, ref: "RestaurantOutlet" }],
  outletIds: [{ type: ObjectId, ref: "RestaurantOutlet" }],
  previousPermissions: { type: Mixed, default: null },
  permissions: { type: Mixed, default: null },
  reason: { type: String, default: "", maxlength: 1000 },
  occurredAt: { type: Date, required: true, default: Date.now, immutable: true },
}, { timestamps: true });
managerAuditSchema.index({ restaurantId: 1, managerUserId: 1, createdAt: -1 });
managerAuditSchema.index({ managerPhone: 1, createdAt: -1 });
managerAuditSchema.pre(["save"], function () { if (!this.isNew) throw new Error("Manager audit history is append-only."); });
managerAuditSchema.pre(["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "deleteOne", "deleteMany", "findOneAndDelete"], function () { throw new Error("Manager audit history is append-only."); });


const weeklyPayoutSchema = new Schema({
  payoutNumber: { type: String, required: true, unique: true, index: true },
  periodKey: { type: String, required: true, unique: true },
  beneficiaryType: { type: String, enum: ["RESTAURANT", "CAPTAIN"], required: true, index: true },
  restaurantId: { type: ObjectId, ref: "Restaurant", default: null, index: true },
  captainId: { type: ObjectId, ref: "Captain", default: null, index: true },
  restaurantSettlementId: { type: ObjectId, ref: "RestaurantSettlement", default: null, index: true },
  weekStartsAt: { type: Date, required: true, index: true }, weekEndsAt: { type: Date, required: true },
  timeZone: { type: String, default: "Asia/Kolkata", required: true },
  lineItems: [{ category: { type: String, required: true }, direction: { type: String, enum: ["CREDIT", "DEBIT"], required: true }, amountPaise: { type: Number, required: true, min: 0 }, sourceType: { type: String, default: "" }, sourceId: { type: String, default: "" }, description: { type: String, default: "" } }],
  creditTotalPaise: { type: Number, required: true, min: 0 }, deductionTotalPaise: { type: Number, required: true, min: 0 },
  payoutAmountPaise: { type: Number, required: true, min: 0 }, basePaidAmountPaise: { type: Number, default: 0, min: 0 },
  paidAmountPaise: { type: Number, default: 0, min: 0 }, outstandingPaise: { type: Number, required: true, min: 0 },
  beneficiarySnapshot: { upiId: { type: String, required: true }, beneficiaryName: { type: String, required: true }, upiStatus: { type: String, required: true } },
  status: { type: String, enum: ["CALCULATED", "APPROVED", "QR_GENERATED", "PAYMENT_PENDING", "PARTIALLY_PAID", "PAID", "ON_HOLD", "CANCELLED", "RECONCILIATION_REQUIRED", "FAILED", "EXPIRED", "DISPUTED"], default: "CALCULATED", index: true },
  activeQr: { reference: String, payload: String, imageDataUrl: String, amountPaise: Number, currency: { type: String, default: "INR" }, upiIdSnapshot: String, beneficiaryNameSnapshot: String, version: Number, status: { type: String, enum: ["ACTIVE", "EXPIRED", "CANCELLED", "USED", "SUPERSEDED"] }, generatedAt: Date, expiresAt: Date, generatedBy: { type: ObjectId, ref: "AdminUser" }, closedAt: Date, closedReason: String },
  qrHistory: [{ reference: String, payload: String, amountPaise: Number, currency: { type: String, default: "INR" }, upiIdSnapshot: String, beneficiaryNameSnapshot: String, version: Number, status: { type: String, enum: ["ACTIVE", "EXPIRED", "CANCELLED", "USED", "SUPERSEDED"] }, generatedAt: Date, expiresAt: Date, closedAt: Date, closedReason: String, generatedBy: { type: ObjectId, ref: "AdminUser" } }],
  approvedBy: { type: ObjectId, ref: "AdminUser", default: null }, approvedAt: Date,
  generatedBy: { type: ObjectId, ref: "AdminUser", required: true },
  adjustmentsTotalPaise: { type: Number, default: 0 }, carryForwardDebitPaise: { type: Number, default: 0, min: 0 },
  cancelledAt: Date, cancelledBy: { type: ObjectId, ref: "AdminUser", default: null }, cancellationReason: { type: String, default: "" },
  holdType: { type: String, enum: ["ADMIN", "BENEFICIARY_UPI_REVIEW", null], default: null }, holdReason: { type: String, default: "", maxlength: 1000 },
  lastPaymentAt: Date, paidAt: Date, version: { type: Number, default: 1, min: 1 },
}, { timestamps: true });
weeklyPayoutSchema.index({ beneficiaryType: 1, restaurantId: 1, captainId: 1, weekStartsAt: 1 }, { unique: true });
weeklyPayoutSchema.index({ status: 1, weekStartsAt: -1 });
weeklyPayoutSchema.index({ "activeQr.reference": 1 }, { unique: true, sparse: true });

const weeklyPayoutPaymentSchema = new Schema({
  weeklyPayoutId: { type: ObjectId, ref: "WeeklyPayout", required: true, index: true },
  amountPaise: { type: Number, required: true, min: 1 }, eventType: { type: String, enum: ["PAYMENT_CONFIRMED", "PAYMENT_FAILED", "PAYMENT_REVERSED"], required: true },
  method: { type: String, enum: ["UPI"], default: "UPI", required: true },
  utr: { type: String, default: null, trim: true }, normalizedUtr: { type: String, default: null, trim: true, uppercase: true },
  // Required for every successful manual payment; failed attempts do not consume a QR.
  qrReference: { type: String, default: null, trim: true, maxlength: 80 },
  paymentAt: { type: Date, default: null }, recordedBy: { type: ObjectId, ref: "AdminUser", required: true },
  idempotencyKey: { type: String, required: true, unique: true }, originalPaymentId: { type: ObjectId, ref: "WeeklyPayoutPayment", default: null },
  note: { type: String, default: "", maxlength: 1000 },
}, { timestamps: true });
weeklyPayoutPaymentSchema.index({ normalizedUtr: 1 }, { unique: true, partialFilterExpression: { normalizedUtr: { $type: "string" } } });
// One QR reference may be consumed by at most one successful payment, including across payouts.
weeklyPayoutPaymentSchema.index({ qrReference: 1 }, { unique: true, partialFilterExpression: { eventType: "PAYMENT_CONFIRMED", qrReference: { $type: "string" } } });
weeklyPayoutPaymentSchema.index({ originalPaymentId: 1 }, { unique: true, partialFilterExpression: { originalPaymentId: { $type: "objectId" } } });
weeklyPayoutPaymentSchema.pre("validate", function () {
  if (this.eventType === "PAYMENT_CONFIRMED" && (!this.qrReference || !/^BLW[A-Z0-9]{8,40}$/.test(this.qrReference))) this.invalidate("qrReference", "Successful weekly payout payments require a valid QR reference.");
});
weeklyPayoutPaymentSchema.pre(["save"], function () { if (!this.isNew) throw new Error("Weekly payout payment history is append-only."); });
weeklyPayoutPaymentSchema.pre(["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "deleteOne", "deleteMany", "findOneAndDelete"], function () { throw new Error("Weekly payout payment history is append-only."); });

const weeklyPayoutRewardAllocationSchema = new Schema({
  weeklyPayoutId: { type: ObjectId, ref: "WeeklyPayout", required: true, index: true },
  rewardId: { type: ObjectId, ref: "IncentiveReward", required: true, unique: true, index: true },
  captainId: { type: ObjectId, ref: "Captain", required: true, index: true },
  amountPaise: { type: Number, required: true, min: 1 }, paidAmountPaise: { type: Number, default: 0, min: 0 }, status: { type: String, enum: ["RESERVED", "PARTIALLY_PAID", "PAID", "RELEASED"], default: "RESERVED", index: true },
  paidAt: Date, releasedAt: Date,
}, { timestamps: true });
weeklyPayoutRewardAllocationSchema.index({ weeklyPayoutId: 1, rewardId: 1 }, { unique: true });



const weeklyPayoutPaymentReversalSchema = new Schema({
  weeklyPayoutId: { type: ObjectId, ref: "WeeklyPayout", required: true, index: true },
  originalPaymentId: { type: ObjectId, ref: "WeeklyPayoutPayment", required: true, index: true },
  amountPaise: { type: Number, required: true, min: 1 }, reference: { type: String, required: true, trim: true, maxlength: 120 },
  normalizedReference: { type: String, required: true, trim: true, uppercase: true },
  idempotencyKey: { type: String, required: true, unique: true }, recordedBy: { type: ObjectId, ref: "AdminUser", required: true },
  reason: { type: String, required: true, trim: true, maxlength: 1000 },
}, { timestamps: true });
weeklyPayoutPaymentReversalSchema.index({ originalPaymentId: 1, createdAt: 1 });
weeklyPayoutPaymentReversalSchema.index({ normalizedReference: 1 }, { unique: true });
weeklyPayoutPaymentReversalSchema.pre(["save"], function () { if (!this.isNew) throw new Error("Weekly payout payment reversals are append-only."); });
weeklyPayoutPaymentReversalSchema.pre(["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "deleteOne", "deleteMany", "findOneAndDelete"], function () { throw new Error("Weekly payout payment reversals are append-only."); });

const weeklyPayoutPaymentRewardAllocationSchema = new Schema({
  weeklyPayoutId: { type: ObjectId, ref: "WeeklyPayout", required: true, index: true },
  paymentId: { type: ObjectId, ref: "WeeklyPayoutPayment", default: null, index: true },
  reversalId: { type: ObjectId, ref: "WeeklyPayoutPaymentReversal", default: null, index: true },
  originalPaymentId: { type: ObjectId, ref: "WeeklyPayoutPayment", required: true, index: true },
  originalAllocationId: { type: ObjectId, ref: "WeeklyPayoutPaymentRewardAllocation", default: null, index: true },
  rewardAllocationId: { type: ObjectId, ref: "WeeklyPayoutRewardAllocation", required: true, index: true },
  rewardId: { type: ObjectId, ref: "IncentiveReward", required: true, index: true },
  amountPaise: { type: Number, required: true, min: 1 }, eventType: { type: String, enum: ["PAID", "REVERSED"], required: true, index: true },
}, { timestamps: true });
weeklyPayoutPaymentRewardAllocationSchema.pre(["save"], function () { if (!this.isNew) throw new Error("Payment-wise reward allocation history is append-only."); });
weeklyPayoutPaymentRewardAllocationSchema.pre(["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "deleteOne", "deleteMany", "findOneAndDelete"], function () { throw new Error("Payment-wise reward allocation history is append-only."); });
weeklyPayoutPaymentRewardAllocationSchema.index({ paymentId: 1, rewardAllocationId: 1, eventType: 1 });
weeklyPayoutPaymentRewardAllocationSchema.index({ reversalId: 1, rewardAllocationId: 1, eventType: 1 });

const weeklyPayoutAdjustmentSchema = new Schema({
  weeklyPayoutId: { type: ObjectId, ref: "WeeklyPayout", required: true, index: true },
  amountPaise: { type: Number, required: true, validate: (value: number) => Number.isSafeInteger(value) && value !== 0 },
  category: { type: String, required: true, trim: true, maxlength: 100 }, reason: { type: String, required: true, trim: true, minlength: 3, maxlength: 1000 },
  createdBy: { type: ObjectId, ref: "AdminUser", required: true }, idempotencyKey: { type: String, required: true, unique: true },
}, { timestamps: true });
weeklyPayoutAdjustmentSchema.pre(["save"], function () { if (!this.isNew) throw new Error("Weekly payout adjustments are append-only."); });
weeklyPayoutAdjustmentSchema.pre(["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "deleteOne", "deleteMany", "findOneAndDelete"], function () { throw new Error("Weekly payout adjustments are append-only."); });

const incentivePayoutReversalSchema = new Schema({
  operationKey: { type: String, required: true, unique: true }, operationType: { type: String, enum: ["REVERSAL", "REINSTATEMENT"], default: "REVERSAL", required: true }, payoutId: { type: ObjectId, ref: "IncentivePayout", required: true, index: true },
  rewardId: { type: ObjectId, ref: "IncentiveReward", required: true, index: true }, amountPaise: { type: Number, required: true, min: 1 },
  reference: { type: String, required: true, trim: true, maxlength: 120 }, recordedBy: { type: ObjectId, ref: "AdminUser", required: true }, note: { type: String, default: "", maxlength: 500 },
}, { timestamps: true });
incentivePayoutReversalSchema.pre(["save"], function () { if (!this.isNew) throw new Error("Incentive payout reversals are append-only."); });
incentivePayoutReversalSchema.pre(["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "deleteOne", "deleteMany", "findOneAndDelete"], function () { throw new Error("Incentive payout reversals are append-only."); });

const auditLogSchema = new Schema({ actorId: { type: ObjectId, default: null }, actorRole: { type: String, default: "SYSTEM" }, action: { type: String, required: true, index: true }, entityType: String, entityId: ObjectId, ip: String, userAgent: String, metadata: Mixed }, { timestamps: true });

// Bounded operational heartbeat for the durable worker. Contains no customer data,
// tokens, job payloads, or host-specific secrets. One stable row is maintained.
const durableWorkerHeartbeatSchema = new Schema({
  workerId: { type: String, required: true, unique: true },
  status: { type: String, enum: ["RUNNING", "STOPPING", "STOPPED"], required: true, index: true },
  startedAt: { type: Date, default: null },
  heartbeatAt: { type: Date, required: true, index: true },
  lastSuccessfulCycleAt: { type: Date, default: null },
  activeOperationStartedAt: { type: Date, default: null },
  lastErrorAt: { type: Date, default: null },
  failedJobCount: { type: Number, default: 0, min: 0 },
  expiresAt: { type: Date, required: true },
}, { timestamps: true, versionKey: false });
durableWorkerHeartbeatSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

auditLogSchema.index({ entityType: 1, entityId: 1, createdAt: -1 });

export const Customer = model("Customer", customerSchema);
export const Captain = model("Captain", captainSchema);
export const Restaurant = model("Restaurant", restaurantSchema);
export const RestaurantOutlet = model("RestaurantOutlet", outletSchema);
export const RestaurantStaff = model("RestaurantStaff", restaurantStaffSchema);
export const ByLoopIdentity = model("ByLoopIdentity", byLoopIdentitySchema);
export const RestaurantManagerAudit = model("RestaurantManagerAudit", managerAuditSchema);
export const AdminUser = model("AdminUser", adminUserSchema);
export const MenuCategory = model("MenuCategory", categorySchema);
export const MenuItem = model("MenuItem", menuItemSchema);
export const CustomerAddress = model("CustomerAddress", addressSchema);
export const OtpSession = model("OtpSession", otpSessionSchema);
export const AuthSession = model("AuthSession", authSessionSchema);
export const OnboardingAuthSession = model("OnboardingAuthSession", onboardingAuthSessionSchema);
export const Coupon = model("Coupon", couponSchema);
export const CouponReservation = model("CouponReservation", couponReservationSchema);
export const PricingConfiguration = model("PricingConfiguration", pricingSchema);
export const ServiceabilitySettings = model("ServiceabilitySettings", serviceabilitySchema);
export const RangeUnlockConfiguration = model("RangeUnlockConfiguration", rangeUnlockConfigurationSchema);
export const RangeUnlockFeeCollection = model("RangeUnlockFeeCollection", rangeUnlockFeeCollectionSchema);
export const RangeUnlockEarning = model("RangeUnlockEarning", rangeUnlockEarningSchema);
export const ActiveFoodCart = model("ActiveFoodCart", activeFoodCartSchema);
export const FoodCartMutation = model("FoodCartMutation", foodCartMutationSchema);
export const CheckoutQuote = model("CheckoutQuote", checkoutQuoteSchema);
export const FoodOrder = model("FoodOrder", foodOrderSchema);
export const RestaurantReview = model("RestaurantReview", restaurantReviewSchema);
export const RestaurantRankingConfig = model("RestaurantRankingConfig", restaurantRankingConfigSchema);
export const RestaurantRankingSnapshot = model("RestaurantRankingSnapshot", restaurantRankingSnapshotSchema);
export const RestaurantRankingRefreshState = model("RestaurantRankingRefreshState", restaurantRankingRefreshStateSchema);
export const RestaurantRankingOverride = model("RestaurantRankingOverride", restaurantRankingOverrideSchema);
export const RestaurantRankingAudit = model("RestaurantRankingAudit", restaurantRankingAuditSchema);
export const RideBooking = model("RideBooking", rideSchema);
export const RideQuote = model("RideQuote", rideQuoteSchema);
export const RideGpsSample = model("RideGpsSample", rideGpsSampleSchema);
export const RidePayment = model("RidePayment", ridePaymentSchema);
export const RidePaymentDispute = model("RidePaymentDispute", ridePaymentDisputeSchema);
export const CaptainRideEarningAdjustment = model("CaptainRideEarningAdjustment", captainRideEarningAdjustmentSchema);
export const CaptainRideEarning = model("CaptainRideEarning", captainRideEarningSchema);
export const DeliveryJob = model("DeliveryJob", deliveryJobSchema);
export const Payment = model("Payment", paymentSchema);
export const PaymentWebhookEvent = model("PaymentWebhookEvent", paymentWebhookSchema);
export const Refund = model("Refund", refundSchema);
export const CaptainCollection = model("CaptainCollection", captainCollectionSchema);
export const RestaurantLedgerEntry = model("RestaurantLedgerEntry", restaurantLedgerSchema);
export const CaptainFoodDeliveryEarning = model("CaptainFoodDeliveryEarning", captainFoodDeliveryEarningSchema);
export const RestaurantWaitingChargeSettlementAllocation = model("RestaurantWaitingChargeSettlementAllocation", restaurantWaitingChargeSettlementAllocationSchema);
export const RestaurantSettlement = model("RestaurantSettlement", restaurantSettlementSchema);
export const RestaurantSettlementOrder = model("RestaurantSettlementOrder", restaurantSettlementOrderSchema);
export const RestaurantSettlementReconciliationItem = model("RestaurantSettlementReconciliationItem", restaurantSettlementReconciliationItemSchema);
export const SettlementPayment = model("SettlementPayment", settlementPaymentSchema);
export const RestaurantSettlementAudit = model("RestaurantSettlementAudit", restaurantSettlementAuditSchema);
export const IncentiveOffer = model("IncentiveOffer", incentiveOfferSchema);
export const IncentiveOfferVersion = model("IncentiveOfferVersion", incentiveOfferVersionSchema);
export const IncentiveProgress = model("IncentiveProgress", incentiveProgressSchema);
export const IncentiveCaptainCap = model("IncentiveCaptainCap", incentiveCaptainCapSchema);
export const IncentiveDeliveryCredit = model("IncentiveDeliveryCredit", incentiveDeliveryCreditSchema);
export const IncentiveReward = model("IncentiveReward", incentiveRewardSchema);
export const IncentiveSettlementAllocation = model("IncentiveSettlementAllocation", incentiveSettlementAllocationSchema);
export const IncentiveFinancialLedger = model("IncentiveFinancialLedger", incentiveFinancialLedgerSchema);
export const IncentivePayout = model("IncentivePayout", incentivePayoutSchema);
export const WeeklyPayout = model("WeeklyPayout", weeklyPayoutSchema);
export const WeeklyPayoutPayment = model("WeeklyPayoutPayment", weeklyPayoutPaymentSchema);
export const WeeklyPayoutRewardAllocation = model("WeeklyPayoutRewardAllocation", weeklyPayoutRewardAllocationSchema);
export const WeeklyPayoutPaymentReversal = model("WeeklyPayoutPaymentReversal", weeklyPayoutPaymentReversalSchema);
export const WeeklyPayoutPaymentRewardAllocation = model("WeeklyPayoutPaymentRewardAllocation", weeklyPayoutPaymentRewardAllocationSchema);
export const WeeklyPayoutAdjustment = model("WeeklyPayoutAdjustment", weeklyPayoutAdjustmentSchema);
export const IncentivePayoutReversal = model("IncentivePayoutReversal", incentivePayoutReversalSchema);
export const IncentiveAdjustment = model("IncentiveAdjustment", incentiveAdjustmentSchema);
export const IncentiveDispute = model("IncentiveDispute", incentiveDisputeSchema);
export const DurableJob = model("DurableJob", durableJobSchema);
export const DurableWorkerHeartbeat = model("DurableWorkerHeartbeat", durableWorkerHeartbeatSchema);
export const CaptainDispatchOffer = model("CaptainDispatchOffer", captainDispatchOfferSchema);
export const CaptainDeviceRegistration = model("CaptainDeviceRegistration", captainDeviceRegistrationSchema);
export const CaptainDispatchEvent = model("CaptainDispatchEvent", captainDispatchEventSchema);
export const DeviceRegistration = model("DeviceRegistration", deviceRegistrationSchema);
export const OrderAlertOutbox = model("OrderAlertOutbox", alertOutboxSchema);
export const Complaint = model("Complaint", complaintSchema);
export const CaptainIncident = model("CaptainIncident", captainIncidentSchema);
export const CaptainStrike = model("CaptainStrike", captainStrikeSchema);
export const CaptainSuspension = model("CaptainSuspension", captainSuspensionSchema);
export const CaptainStrikePolicy = model("CaptainStrikePolicy", captainStrikePolicySchema);
export const OnboardingApplication = model("OnboardingApplication", onboardingApplicationSchema);
export const AuditLog = model("AuditLog", auditLogSchema);

export type Role = "CUSTOMER" | "CAPTAIN" | "RESTAURANT_OWNER" | "RESTAURANT_MANAGER" | "ADMIN";
export type AuthPrincipal = {
  principalId: string;
  role: Role;
  appId: string;
  restaurantId?: string;
  outletIds?: string[];
  outletId?: string;
  membershipId?: string;
  membershipGeneration?: string;
  workspaceSelectionRequired?: boolean;
  sessionId?: string;
};
export type OnboardingRole = "CAPTAIN" | "RESTAURANT";
export type OnboardingAuthPrincipal = { phone: string; role: OnboardingRole; appId: "BYLOOP_CAPTAIN" | "BYLOOP_RESTAURANT"; sessionId: string };
