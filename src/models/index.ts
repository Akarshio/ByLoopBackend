import mongoose, { Schema, type InferSchemaType } from "mongoose";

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
  locationUpdatedAt: { type: Date, default: null },
  activeJobId: { type: ObjectId, default: null, index: true },
  upiId: { type: String, trim: true, default: null },
  upiQrUrl: { type: String, default: null },
  rating: { type: Number, default: null, min: 0, max: 5 },
  verifiedAt: { type: Date, default: null },
}, { timestamps: true });
captainSchema.index({ location: "2dsphere" });

const restaurantSchema = new Schema({
  name: { type: String, required: true, trim: true },
  cuisine: { type: String, default: "" },
  rating: { type: Number, min: 0, max: 5, default: null },
  supportPhone: { type: String, default: null },
  whatsappNumber: { type: String, default: null },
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

const restaurantStaffSchema = new Schema({
  phone: { type: String, required: true, index: true },
  name: { type: String, trim: true, default: "" },
  role: { type: String, enum: ["RESTAURANT_OWNER", "RESTAURANT_MANAGER"], required: true },
  restaurantId: { type: ObjectId, ref: "Restaurant", required: true, index: true },
  outletIds: [{ type: ObjectId, ref: "RestaurantOutlet" }],
  active: { type: Boolean, default: true, index: true },
}, { timestamps: true });
restaurantStaffSchema.index({ phone: 1, restaurantId: 1 }, { unique: true });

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
  expiresAt: { type: Date, required: true }, revokedAt: { type: Date, default: null }, lastUsedAt: { type: Date, default: Date.now },
}, { timestamps: true });
authSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
authSessionSchema.index({ principalId: 1, role: 1, revokedAt: 1 });
authSessionSchema.index({ previousRefreshTokenHash: 1, previousRefreshUntil: 1 });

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

const foodOrderSchema = new Schema({
  orderNumber: { type: String, required: true, unique: true }, customerId: { type: ObjectId, ref: "Customer", required: true, index: true },
  restaurantId: { type: ObjectId, ref: "Restaurant", required: true, index: true }, outletId: { type: ObjectId, ref: "RestaurantOutlet", required: true, index: true },
  outletSnapshot: { restaurantName: String, outletName: String, address: String, latitude: Number, longitude: Number },
  customerAddressSnapshot: { label: String, addressLine: String, latitude: Number, longitude: Number, contactName: String, contactPhone: String },
  items: [{ menuItemId: ObjectId, name: String, quantity: Number, unitPricePaise: Number, totalPricePaise: Number, instructions: String, options: [{ menuOptionId: ObjectId, name: String, pricePaise: Number }] }],
  specialInstructions: { type: String, default: "" }, couponCode: { type: String, default: null },
  subtotalPaise: { type: Number, required: true, min: 0 }, discountPaise: { type: Number, default: 0, min: 0 },
  discountFundingSource: { type: String, enum: ["PLATFORM", "RESTAURANT", "NONE"], default: "NONE" },
  restaurantFundedDiscountPaise: { type: Number, default: 0, min: 0 },
  settlementResolutionStatus: { type: String, enum: ["NONE", "ON_HOLD", "SETTLE_TO_RESTAURANT", "EXCLUDE"], default: "NONE", index: true },
  settlementResolutionNote: { type: String, default: null }, settlementResolvedBy: { type: ObjectId, ref: "AdminUser", default: null }, settlementResolvedAt: Date,
  customerDeliveryChargePaise: { type: Number, required: true, min: 0 }, payablePaise: { type: Number, required: true, min: 0 },
  parcelFarePaise: { type: Number, required: true, min: 0 }, captainCollectionPaise: { type: Number, required: true, min: 0 },
  parcelDistanceKm: { type: Number, required: true }, pricingSnapshot: { version: Number, effectiveFrom: Date, maxDeliveryRadiusKm: Number, parcelFarePaise: Number, customerDeliveryChargePaise: Number, combinationMode: String },
  orderStatus: { type: String, enum: ["PAYMENT_PENDING", "PLACED", "ACCEPTED", "PREPARING", "READY", "DELIVERY_JOB_CREATED", "OUT_FOR_DELIVERY", "DELIVERED", "COMPLETED", "REJECTED", "CANCELLED", "FAILED"], default: "PAYMENT_PENDING", index: true },
  paymentStatus: { type: String, enum: ["PENDING", "PAID", "FAILED", "PARTIALLY_REFUNDED", "REFUNDED"], default: "PENDING", index: true }, paymentMethod: { type: String, enum: ["RAZORPAY"], default: "RAZORPAY" },
  paymentId: { type: ObjectId, ref: "Payment", default: null }, acceptedBy: { type: ObjectId, ref: "RestaurantStaff", default: null }, acceptedAt: { type: Date, default: null },
  readyAt: { type: Date, default: null }, readyBy: { type: ObjectId, ref: "RestaurantStaff", default: null }, dispatchAt: { type: Date, default: null }, alertEventVersion: { type: Number, default: 0 }, deliveredAt: { type: Date, default: null }, completedAt: { type: Date, default: null },
  rejection: { reason: String, note: String, rejectedBy: ObjectId, rejectedAt: Date }, cancellation: { reason: String, cancelledBy: ObjectId, cancelledAt: Date },
  pickupCodeHash: { type: String, required: true }, pickupCodeAttempts: { type: Number, default: 0 }, pickupCodeVerifiedAt: Date, pickupCodeRotatedAt: Date,
  idempotencyKey: { type: String, required: true },
}, { timestamps: true });
foodOrderSchema.index({ customerId: 1, idempotencyKey: 1 }, { unique: true });
foodOrderSchema.index({ outletId: 1, orderStatus: 1, createdAt: -1 });
foodOrderSchema.index({ orderStatus: 1, dispatchAt: 1 });

const rideSchema = new Schema({
  bookingNumber: { type: String, required: true, unique: true }, customerId: { type: ObjectId, ref: "Customer", required: true, index: true },
  pickup: { address: String, latitude: Number, longitude: Number, location: pointSchema },
  destination: { address: String, latitude: Number, longitude: Number, location: pointSchema },
  distanceKm: { type: Number, required: true }, estimatedFarePaise: { type: Number, required: true, min: 0 }, finalFarePaise: { type: Number, default: null },
  paymentMethod: { type: String, enum: ["CASH", "DIRECT_UPI"], required: true }, paymentStatus: { type: String, enum: ["PAYMENT_PENDING", "CUSTOMER_MARKED_PAID", "CAPTAIN_CONFIRMED", "PAID", "DISPUTED", "PENDING", "FAILED", "CASH_DUE", "SETTLED"], default: "PAYMENT_PENDING" },
  paymentCollectionTiming: { type: String, enum: ["BOOKING", "COMPLETION"], default: "COMPLETION" }, paymentId: { type: ObjectId, ref: "Payment", default: null }, paymentConfirmedAt: Date, paymentConfirmedBy: { type: ObjectId, ref: "Captain", default: null },
  pickupCodeHash: { type: String, required: true }, pickupCodeAttempts: { type: Number, default: 0 }, pickupCodeVerifiedAt: Date,
  pickupCodeRotatedAt: Date, pickupCodeRotationCount: { type: Number, default: 0 },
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
  fareSnapshot: { version: Number, effectiveFrom: Date, baseFarePaise: Number, distanceKm: Number, perKmPaise: Number, durationMinutes: Number, perMinutePaise: Number, minimumFarePaise: Number, timeMultiplier: Number, timeAdditionalPaise: Number, roundingRule: String, currency: String, businessTimeZone: String, estimatedFarePaise: Number, finalDistanceKm: Number, finalFarePaise: Number },
  status: { type: String, enum: ["REQUESTED", "SEARCHING_CAPTAIN", "CAPTAIN_ACCEPTED", "CAPTAIN_ARRIVING", "CAPTAIN_ARRIVED", "RIDE_STARTED", "RIDE_COMPLETED", "CANCELLED", "NO_CAPTAIN", "EXPIRED"], default: "REQUESTED", index: true },
  captainId: { type: ObjectId, ref: "Captain", default: null, index: true }, assignedAt: { type: Date, default: null }, startedAt: { type: Date, default: null }, completedAt: { type: Date, default: null },
  dispatchAttempt: { type: Number, default: 0 }, offeredCaptainIds: [{ type: ObjectId, ref: "Captain" }], declinedCaptainIds: [{ type: ObjectId, ref: "Captain" }], offerExpiresAt: { type: Date, default: null }, dispatchEscalatedAt: { type: Date, default: null }, lastDispatchAt: { type: Date, default: null },
  cancellation: { reason: String, cancelledBy: ObjectId, cancelledAt: Date }, idempotencyKey: { type: String, required: true }, pricingVersion: Number,
}, { timestamps: true });
rideSchema.index({ customerId: 1, idempotencyKey: 1 }, { unique: true });
rideSchema.index({ activeCustomerKey: 1 }, { unique: true, partialFilterExpression: { activeCustomerKey: { $type: "string" } } });
rideSchema.index({ customerId: 1, status: 1, createdAt: -1 });

const rideQuoteSchema = new Schema({
  quoteId: { type: String, required: true, unique: true, index: true },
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
  rideId: { type: ObjectId, ref: "RideBooking", required: true, unique: true, index: true }, customerId: { type: ObjectId, ref: "Customer", required: true, index: true }, captainId: { type: ObjectId, ref: "Captain", required: true, index: true }, finalFarePaise: { type: Number, default: null, min: 0 }, method: { type: String, enum: ["CASH", "DIRECT_UPI"], required: true }, status: { type: String, enum: ["PAYMENT_PENDING", "CUSTOMER_MARKED_PAID", "CAPTAIN_CONFIRMED", "PAID", "DISPUTED"], default: "PAYMENT_PENDING", index: true }, confirmedAt: Date, confirmedBy: { type: ObjectId, ref: "Captain", default: null }, customerMarkedAt: Date, disputeNote: { type: String, default: null }, audit: [{ actorId: ObjectId, actorRole: String, action: String, at: Date, metadata: Mixed }],
}, { timestamps: true });
const captainRideEarningSchema = new Schema({
  operationKey: { type: String, required: true, unique: true, immutable: true },
  rideId: { type: ObjectId, ref: "RideBooking", required: true, unique: true, immutable: true },
  captainId: { type: ObjectId, ref: "Captain", required: true, index: true, immutable: true },
  amountPaise: { type: Number, required: true, min: 0, immutable: true },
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
  itemSummary: [{ name: String, quantity: Number }], status: { type: String, enum: ["SEARCHING_CAPTAIN", "CAPTAIN_ASSIGNED", "CAPTAIN_ARRIVING", "ARRIVED_AT_RESTAURANT", "PICKUP_PAYMENT_CONFIRMED", "PARCEL_PICKED_UP", "OUT_FOR_DELIVERY", "DELIVERED", "CANCELLED", "FAILED"], default: "SEARCHING_CAPTAIN", index: true },
  assignedAt: Date, arrivedAt: Date, pickupPaidAt: Date, pickedUpAt: Date, deliveredAt: Date, collectionId: { type: ObjectId, ref: "CaptainCollection", default: null },
  searchAttempts: { type: Number, default: 0 }, lastSearchAt: { type: Date, default: null }, dispatchAttempt: { type: Number, default: 0 }, offeredCaptainIds: [{ type: ObjectId, ref: "Captain" }], declinedCaptainIds: [{ type: ObjectId, ref: "Captain" }], offerExpiresAt: Date, dispatchEscalatedAt: Date,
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
  reviewNote: String, reviewedBy: ObjectId, reviewedAt: Date, gatewayRefundId: String, idempotencyKey: { type: String, required: true, unique: true },
}, { timestamps: true });

const captainCollectionSchema = new Schema({
  deliveryJobId: { type: ObjectId, ref: "DeliveryJob", required: true, unique: true }, foodOrderId: { type: ObjectId, ref: "FoodOrder", required: true }, captainId: { type: ObjectId, ref: "Captain", required: true }, restaurantId: { type: ObjectId, ref: "Restaurant", required: true }, outletId: { type: ObjectId, ref: "RestaurantOutlet", required: true },
  baseParcelFarePaise: { type: Number, required: true }, customerDeliveryChargePaise: { type: Number, required: true }, totalDuePaise: { type: Number, required: true }, method: { type: String, enum: ["CASH", "CAPTAIN_UPI"], required: true },
  utr: String, captainConfirmedAt: Date, restaurantConfirmedAt: Date, settledAt: Date, status: { type: String, enum: ["PENDING", "CAPTAIN_CONFIRMED", "RESTAURANT_CONFIRMED", "SETTLED"], default: "PENDING" },
}, { timestamps: true });

const restaurantLedgerSchema = new Schema({
  operationKey: { type: String, required: true, unique: true },
  eventType: { type: String, enum: ["CUSTOMER_DELIVERY_CHARGE_CREDIT", "CAPTAIN_COLLECTION_SETTLED", "RESTAURANT_PARCEL_FARE_LIABILITY"], required: true, index: true },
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
  deliveryChargeCreditPaise: { type: Number, required: true, min: 0 }, deductions: [{ reason: String, amountPaise: Number }], deductionsTotalPaise: { type: Number, required: true, min: 0 },
  payablePaise: { type: Number, required: true, min: 0 }, paidAmountPaise: { type: Number, default: 0, min: 0 },
  status: { type: String, enum: ["PENDING_MANUAL_SETTLEMENT", "PARTIALLY_PAID", "PAID"], default: "PENDING_MANUAL_SETTLEMENT", index: true },
  createdBy: { type: ObjectId, ref: "AdminUser", required: true }, lastPaidAt: Date,
}, { timestamps: true });
restaurantSettlementSchema.index({ restaurantId: 1, fromDate: 1, toDate: 1 }, { unique: true });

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

const durableJobSchema = new Schema({
  type: { type: String, enum: ["CREATE_FOOD_DELIVERY", "DISPATCH_ORDER_ALERT", "DISPATCH_CAPTAIN_SEARCH", "RELEASE_COUPON_RESERVATION", "EXPIRE_RIDE_SEARCH"], required: true },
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

const auditLogSchema = new Schema({ actorId: { type: ObjectId, default: null }, actorRole: { type: String, default: "SYSTEM" }, action: { type: String, required: true, index: true }, entityType: String, entityId: ObjectId, ip: String, userAgent: String, metadata: Mixed }, { timestamps: true });
auditLogSchema.index({ entityType: 1, entityId: 1, createdAt: -1 });

export const Customer = model("Customer", customerSchema);
export const Captain = model("Captain", captainSchema);
export const Restaurant = model("Restaurant", restaurantSchema);
export const RestaurantOutlet = model("RestaurantOutlet", outletSchema);
export const RestaurantStaff = model("RestaurantStaff", restaurantStaffSchema);
export const AdminUser = model("AdminUser", adminUserSchema);
export const MenuCategory = model("MenuCategory", categorySchema);
export const MenuItem = model("MenuItem", menuItemSchema);
export const CustomerAddress = model("CustomerAddress", addressSchema);
export const OtpSession = model("OtpSession", otpSessionSchema);
export const AuthSession = model("AuthSession", authSessionSchema);
export const Coupon = model("Coupon", couponSchema);
export const CouponReservation = model("CouponReservation", couponReservationSchema);
export const PricingConfiguration = model("PricingConfiguration", pricingSchema);
export const ServiceabilitySettings = model("ServiceabilitySettings", serviceabilitySchema);
export const FoodOrder = model("FoodOrder", foodOrderSchema);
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
export const RestaurantSettlement = model("RestaurantSettlement", restaurantSettlementSchema);
export const RestaurantSettlementOrder = model("RestaurantSettlementOrder", restaurantSettlementOrderSchema);
export const SettlementPayment = model("SettlementPayment", settlementPaymentSchema);
export const RestaurantSettlementAudit = model("RestaurantSettlementAudit", restaurantSettlementAuditSchema);
export const DurableJob = model("DurableJob", durableJobSchema);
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
  sessionId?: string;
};
