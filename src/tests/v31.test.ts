import test from "node:test";
import assert from "node:assert/strict";
import { calculateRestaurantSettlementLine, calculateSettlementTotals, deriveSettlementStatus, isManualResolutionEligible } from "../services/settlement.service.js";
import { canCreateOnboardingApplication, isCaptainIncidentEligible, mayReleaseCouponReservation, mayExpireUnpaidCouponReservation, onboardingTransition } from "../services/policies.js";
import { encodeRazorpayQrImage } from "../services/razorpay.service.js";
import { calculateRideFare } from "../services/pricing.service.js";
import { canonicalizeQuote, signRideQuote, verifyRideQuote } from "../lib/rideQuoteSignature.js";
import { findRideTimeWindowAt, isActiveRideStatus, isTerminalRideStatus, isValidCaptainUpiId, validateRideTimeWindows } from "../lib/ridePolicy.js";
import { calculateValidatedGpsSegment } from "../lib/rideGps.js";
import { planRideQuoteTtlIndexMigration } from "../lib/rideQuoteIndexMigration.js";
import { planRideAdjustmentIndexMigration } from "../lib/rideAdjustmentIndexMigration.js";
import { calculateRideSearchExpiryAt } from "../lib/rideExpiryPolicy.js";
import { assessFinalGpsSample, isSameGpsSamplePayload } from "../lib/rideCompletionPolicy.js";
import { configureRideRoutingProvider, estimateRideRoute } from "../services/rideRouting.service.js";

const exampleOrder = () => calculateRestaurantSettlementLine({
  subtotalPaise: 30_000, discountPaise: 2_000, discountFundingSource: "RESTAURANT",
  restaurantFundedDiscountPaise: 2_000, customerDeliveryChargePaise: 3_000,
  parcelFarePaise: 2_500, captainCollectionPaise: 5_500,
});

test("restaurant settlement includes restaurant discount and D, but never deducts P or P+D", () => {
  const line = exampleOrder();
  assert.equal(line.payablePaise, 31_000);
  assert.equal(line.parcelFarePaise, 2_500);
  assert.equal(line.captainCollectionPaise, 5_500);
  const totals = calculateSettlementTotals([line], []);
  assert.equal(totals.payablePaise, 31_000);
});

test("platform-funded discount leaves restaurant item revenue untouched", () => {
  const line = calculateRestaurantSettlementLine({ subtotalPaise: 30_000, discountPaise: 2_000,
    discountFundingSource: "PLATFORM", restaurantFundedDiscountPaise: 0,
    customerDeliveryChargePaise: 3_000, parcelFarePaise: 2_500, captainCollectionPaise: 5_500 });
  assert.equal(line.platformFundedDiscountPaise, 2_000);
  assert.equal(line.payablePaise, 33_000);
});

test("only explicit configured deductions reduce settlement and balance states are exact", () => {
  const line = exampleOrder();
  const totals = calculateSettlementTotals([line], [{ reason: "Admin approved adjustment", amountPaise: 1_000 }]);
  assert.equal(totals.payablePaise, 30_000);
  assert.equal(deriveSettlementStatus(0, 30_000), "PENDING_MANUAL_SETTLEMENT");
  assert.equal(deriveSettlementStatus(10_000, 30_000), "PARTIALLY_PAID");
  assert.equal(deriveSettlementStatus(30_000, 30_000), "PAID");
  assert.throws(() => deriveSettlementStatus(30_001, 30_000));
  assert.throws(() => calculateSettlementTotals([line], [{ reason: "", amountPaise: 1 }]));
});

test("paid cancelled/rejected orders remain on manual resolution hold", () => {
  assert.equal(isManualResolutionEligible({ orderStatus: "CANCELLED", paymentStatus: "PAID", settlementResolutionStatus: "ON_HOLD" }), true);
  assert.equal(isManualResolutionEligible({ orderStatus: "CANCELLED", paymentStatus: "PAID", settlementResolutionStatus: "EXCLUDE" }), false);
  assert.equal(isManualResolutionEligible({ orderStatus: "COMPLETED", paymentStatus: "PAID", settlementResolutionStatus: "NONE" }), false);
});

test("onboarding follows manual review graph, rejects duplicate active applications, and allows reapplication after rejection", () => {
  assert.equal(onboardingTransition("SUBMIT_REVIEW", "APPLICATION"), "PENDING_REVIEW");
  assert.equal(onboardingTransition("APPROVE", "PENDING_REVIEW"), "APPROVED");
  assert.equal(onboardingTransition("ACTIVATE", "APPROVED"), "ACTIVE");
  assert.equal(onboardingTransition("REJECT", "PENDING_REVIEW"), "REJECTED");
  assert.throws(() => onboardingTransition("APPROVE", "APPROVED"));
  assert.equal(canCreateOnboardingApplication(["APPLICATION"]), false);
  assert.equal(canCreateOnboardingApplication(["PENDING_REVIEW"]), false);
  assert.equal(canCreateOnboardingApplication(["REJECTED"]), true);
  assert.equal(canCreateOnboardingApplication([]), true);
});

test("food complaints do not count as Captain incidents unless Admin verifies Captain responsibility", () => {
  for (const category of ["FOOD_QUALITY", "MISSING_ITEM", "INCORRECT_ITEM", "DAMAGED_PACKAGE", "PAYMENT_ISSUE", "OTHER"]) {
    assert.equal(isCaptainIncidentEligible(category, false), false);
    assert.equal(isCaptainIncidentEligible(category, true), true);
  }
  assert.equal(isCaptainIncidentEligible("CAPTAIN_BEHAVIOUR", false), true);
});

test("coupon quota releases only on terminal/confirmed failure, never on provider uncertainty", () => {
  assert.equal(mayReleaseCouponReservation({ orderStatus: "CANCELLED", paymentStatus: "PENDING", gatewayOrderState: "IDLE", hasGatewayOrder: false, hasQrCode: false }), true);
  assert.equal(mayReleaseCouponReservation({ orderStatus: "CANCELLED", paymentStatus: "PENDING", gatewayOrderState: "UNKNOWN", hasGatewayOrder: false, hasQrCode: false }), false);
  assert.equal(mayReleaseCouponReservation({ orderStatus: "CANCELLED", paymentStatus: "PENDING", gatewayOrderState: "CREATED", hasGatewayOrder: true, hasQrCode: false }), false);
  assert.equal(mayReleaseCouponReservation({ orderStatus: "PLACED", paymentStatus: "CAPTURED", gatewayOrderState: "CREATED", hasGatewayOrder: true, hasQrCode: false }), false);
  assert.equal(mayReleaseCouponReservation({ orderStatus: "FAILED", paymentStatus: "FAILED", gatewayOrderState: "CREATED", hasGatewayOrder: true, hasQrCode: false }), true);
});

test("QR output contains the actual provider image bytes, not a QR encoding of its URL", () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/W1kAAAAASUVORK5CYII=", "base64");
  const dataUri = encodeRazorpayQrImage(png, "image/png");
  assert.ok(dataUri.startsWith("data:image/png;base64,"));
  assert.equal(dataUri.split(",")[1], png.toString("base64"));
  assert.throws(() => encodeRazorpayQrImage(Buffer.from("https://example.com/qr-image"), "text/plain"));
});


test("coupon reservation expires only after a successful provider check confirms no capture", () => {
  const now = new Date("2026-12-24T12:00:00.000Z");
  const expiresAt = new Date("2026-12-24T11:30:00.000Z");
  assert.equal(mayExpireUnpaidCouponReservation({ orderStatus: "PAYMENT_PENDING", paymentStatus: "PENDING", providerState: "PENDING", expiresAt, now }), true);
  assert.equal(mayExpireUnpaidCouponReservation({ orderStatus: "CANCELLED", paymentStatus: "PENDING", providerState: "PENDING", expiresAt, now }), true);
  assert.equal(mayExpireUnpaidCouponReservation({ orderStatus: "PAYMENT_PENDING", paymentStatus: "PENDING", providerState: "UNKNOWN", expiresAt, now }), false);
  assert.equal(mayExpireUnpaidCouponReservation({ orderStatus: "PAYMENT_PENDING", paymentStatus: "CAPTURED", providerState: "PENDING", expiresAt, now }), false);
  assert.equal(mayExpireUnpaidCouponReservation({ orderStatus: "PAYMENT_PENDING", paymentStatus: "PENDING", providerState: "PENDING", expiresAt: new Date("2026-12-24T12:10:00.000Z"), now }), false);
});


test("Bike Ride fare applies base, distance, duration, minimum, time band and rounding rules", () => {
  const result = calculateRideFare({ distanceKm: 4, durationMinutes: 10, baseFarePaise: 3000, perKmPaise: 1200, perMinutePaise: 100, minimumFarePaise: 5000, timeMultiplier: 1.5, timeAdditionalPaise: 200, roundingRule: "NEAREST_RUPEE" });
  assert.equal(result.farePaise, 13_400);
  assert.equal(result.fareBreakdown.distanceChargePaise, 4_800);
  assert.equal(result.fareBreakdown.durationChargePaise, 1_000);
  assert.equal(calculateRideFare({ distanceKm: 1, durationMinutes: 0, baseFarePaise: 0, perKmPaise: 1, perMinutePaise: 0, minimumFarePaise: 10_000, roundingRule: "NEAREST_PAISE" }).farePaise, 10_000);
  assert.throws(() => calculateRideFare({ distanceKm: -1, durationMinutes: 0, baseFarePaise: 0, perKmPaise: 0, perMinutePaise: 0, minimumFarePaise: 0 }));
});


test("Ride quote signature is stable, verifies unchanged snapshots, and rejects tampering", () => {
  const secret = "test-only-signing-secret-with-sufficient-length";
  const first = { quoteId: "quote-123", fare: { amount: 12500, version: 7 }, coordinate: { latitude: 22.3, longitude: 73.1 } };
  const reordered = { coordinate: { longitude: 73.1, latitude: 22.3 }, fare: { version: 7, amount: 12500 }, quoteId: "quote-123" };
  assert.equal(canonicalizeQuote(first), canonicalizeQuote(reordered));
  const signature = signRideQuote(first, secret);
  assert.equal(verifyRideQuote(reordered, signature, secret), true);
  assert.equal(verifyRideQuote({ ...first, fare: { amount: 12501, version: 7 } }, signature, secret), false);
});

test("Bike Ride active and terminal statuses are classified independently from payment state", () => {
  for (const value of ["REQUESTED", "SEARCHING_CAPTAIN", "CAPTAIN_ACCEPTED", "CAPTAIN_ARRIVING", "CAPTAIN_ARRIVED", "RIDE_STARTED"]) assert.equal(isActiveRideStatus(value), true);
  for (const value of ["RIDE_COMPLETED", "CANCELLED", "NO_CAPTAIN", "EXPIRED"]) {
    assert.equal(isActiveRideStatus(value), false);
    assert.equal(isTerminalRideStatus(value), true);
  }
});

test("Captain UPI validation accepts common VPA forms and rejects malformed values", () => {
  assert.equal(isValidCaptainUpiId("captain.name@okaxis"), true);
  assert.equal(isValidCaptainUpiId("captain-1@upi"), true);
  assert.equal(isValidCaptainUpiId("@okaxis"), false);
  assert.equal(isValidCaptainUpiId("captain@"), false);
  assert.equal(isValidCaptainUpiId("captain..name@okaxis"), false);
});

test("Ride time windows use Asia/Kolkata local weekday and support overnight windows", () => {
  const sameDay = [{ daysOfWeek: [4], startMinute: 540, endMinute: 600, multiplier: 1.5 }];
  assert.equal(findRideTimeWindowAt(sameDay, new Date("2026-12-24T03:45:00.000Z"), "Asia/Kolkata"), sameDay[0]);
  const overnight = [{ daysOfWeek: [4], startMinute: 1320, endMinute: 120, multiplier: 2 }];
  assert.equal(findRideTimeWindowAt(overnight, new Date("2026-12-24T19:00:00.000Z"), "Asia/Kolkata"), overnight[0]);
  assert.equal(findRideTimeWindowAt(overnight, new Date("2026-12-24T11:00:00.000Z"), "Asia/Kolkata"), undefined);
});

test("Admin Ride time window validation rejects overlaps, including overnight collisions", () => {
  assert.throws(() => validateRideTimeWindows([
    { daysOfWeek: [1], startMinute: 600, endMinute: 720 },
    { daysOfWeek: [1], startMinute: 700, endMinute: 800 },
  ]));
  assert.throws(() => validateRideTimeWindows([
    { daysOfWeek: [1], startMinute: 1320, endMinute: 120 },
    { daysOfWeek: [2], startMinute: 60, endMinute: 180 },
  ]));
  assert.doesNotThrow(() => validateRideTimeWindows([{ daysOfWeek: [1], startMinute: 600, endMinute: 720 }]));
});


test("GPS distance uses server receive timestamps and subtracts recorded accuracy noise", () => {
  const segment = calculateValidatedGpsSegment({
    previous: { latitude: 22.3000, longitude: 73.1800 },
    current: { latitude: 22.3002, longitude: 73.1800 },
    previousServerReceivedAt: new Date("2026-12-24T10:00:00.000Z"),
    serverReceivedAt: new Date("2026-12-24T10:00:15.000Z"),
    previousAccuracyM: 5, currentAccuracyM: 7,
  });
  assert.equal(segment.gapDetected, false);
  assert.ok(segment.segmentMeters > 0);
  assert.ok(segment.segmentMeters < segment.rawSegmentMeters);
  const gap = calculateValidatedGpsSegment({
    previous: { latitude: 22.3, longitude: 73.18 }, current: { latitude: 22.301, longitude: 73.18 },
    previousServerReceivedAt: new Date("2026-12-24T10:00:00.000Z"),
    serverReceivedAt: new Date("2026-12-24T10:03:00.000Z"), previousAccuracyM: 5, currentAccuracyM: 5,
  });
  assert.equal(gap.gapDetected, true);
  assert.equal(gap.segmentMeters, 0);
});

test("GPS movement beyond the server-time speed limit is rejected", () => {
  assert.throws(() => calculateValidatedGpsSegment({
    previous: { latitude: 22.3, longitude: 73.18 }, current: { latitude: 22.31, longitude: 73.18 },
    previousServerReceivedAt: new Date("2026-12-24T10:00:00.000Z"),
    serverReceivedAt: new Date("2026-12-24T10:00:01.000Z"), previousAccuracyM: 3, currentAccuracyM: 3,
  }));
});

test("Ride route provider abstraction never claims road-route accuracy without a configured provider", async () => {
  configureRideRoutingProvider(null);
  const estimate = await estimateRideRoute({
    pickup: { latitude: 22.3, longitude: 73.18 },
    destination: { latitude: 22.31, longitude: 73.19 },
  });
  assert.equal(estimate.distanceSource, "STRAIGHT_LINE_ESTIMATE");
  assert.equal(estimate.roadRouteVerified, false);
  assert.equal(estimate.durationMinutes, null);
});


test("RideQuote TTL migration removes only the known plain index and preserves other indexes", () => {
  const plan = planRideQuoteTtlIndexMigration([
    { name: "_id_", key: { _id: 1 } },
    { name: "expiresAt_1", key: { expiresAt: 1 } },
    { name: "customerId_1_consumedAt_1_expiresAt_1", key: { customerId: 1, consumedAt: 1, expiresAt: 1 } },
  ]);
  assert.deepEqual(plan.dropIndexNames, ["expiresAt_1"]);
  assert.equal(plan.createTtlIndex, true);
  const rerun = planRideQuoteTtlIndexMigration([
    { name: "_id_", key: { _id: 1 } },
    { name: "expiresAt_1", key: { expiresAt: 1 }, expireAfterSeconds: 2_592_000 },
  ]);
  assert.deepEqual(rerun.dropIndexNames, []);
  assert.equal(rerun.createTtlIndex, false);
  assert.throws(() => planRideQuoteTtlIndexMigration([{ name: "expiresAt_custom", key: { expiresAt: 1 }, unique: true }]));
  assert.throws(() => planRideQuoteTtlIndexMigration([{ name: "expiresAt_1", key: { expiresAt: 1 }, expireAfterSeconds: 0 }]));
  assert.throws(() => planRideQuoteTtlIndexMigration([{ name: "expiresAt_1", key: { expiresAt: 1 }, expireAfterSeconds: 2_592_000, hidden: true }]));
});

test("Ride search expiry is derived from max dispatch attempts and existing offer/retry windows", () => {
  const created = new Date("2026-12-24T10:00:00.000Z");
  const expiry = calculateRideSearchExpiryAt(created, { maxAttempts: 16, offerTtlSeconds: 35, normalRetrySeconds: 20, escalatedRetrySeconds: 60 });
  assert.equal(expiry.toISOString(), new Date(created.getTime() + 17 * 60_000).toISOString());
  assert.throws(() => calculateRideSearchExpiryAt(created, { maxAttempts: 0, offerTtlSeconds: 35, normalRetrySeconds: 20, escalatedRetrySeconds: 60 }));
});

test("Ride completion requires the latest final sample to be fresh and accurate", () => {
  const now = new Date("2026-12-24T10:01:00.000Z");
  const final = { clientSampleId: "sample-final-01", serverReceivedAt: new Date("2026-12-24T10:00:45.000Z"), accuracyM: 8 };
  assert.deepEqual(assessFinalGpsSample({ latestSample: final, latestFinalSample: final, now, maxAgeSeconds: 120, maxAccuracyMeters: 50 }), { acknowledged: true, reason: "ACKNOWLEDGED" });
  assert.equal(assessFinalGpsSample({ latestSample: null, latestFinalSample: null, now, maxAgeSeconds: 120, maxAccuracyMeters: 50 }).reason, "NO_FINAL_SAMPLE");
  assert.equal(assessFinalGpsSample({ latestSample: { ...final, clientSampleId: "newer-sample" }, latestFinalSample: final, now, maxAgeSeconds: 120, maxAccuracyMeters: 50 }).reason, "FINAL_SAMPLE_NOT_LATEST");
  assert.equal(assessFinalGpsSample({ latestSample: { ...final, serverReceivedAt: new Date("2026-12-24T09:50:00.000Z") }, latestFinalSample: { ...final, serverReceivedAt: new Date("2026-12-24T09:50:00.000Z") }, now, maxAgeSeconds: 120, maxAccuracyMeters: 50 }).reason, "STALE_FINAL_SAMPLE");
  assert.equal(assessFinalGpsSample({ latestSample: { ...final, accuracyM: 90 }, latestFinalSample: { ...final, accuracyM: 90 }, now, maxAgeSeconds: 120, maxAccuracyMeters: 50 }).reason, "LOW_FINAL_SAMPLE_ACCURACY");
});


test("financial adjustment index migration replaces only standard legacy indexes", () => {
  const plan = planRideAdjustmentIndexMigration([
    { name: "_id_", key: { _id: 1 } },
    { name: "disputeId_1", key: { disputeId: 1 } },
    { name: "idempotencyKey_1", key: { idempotencyKey: 1 } },
  ]);
  assert.deepEqual(plan.dropIndexNames, ["disputeId_1", "idempotencyKey_1"]);
  const alreadyMigrated = planRideAdjustmentIndexMigration([
    { name: "disputeId_1", key: { disputeId: 1 }, unique: true },
    { name: "idempotencyKey_1", key: { idempotencyKey: 1 }, unique: true, partialFilterExpression: { idempotencyKey: { $type: "string" } } },
  ]);
  assert.deepEqual(alreadyMigrated.dropIndexNames, []);
  assert.throws(() => planRideAdjustmentIndexMigration([{ name: "disputeId_custom", key: { disputeId: 1 }, sparse: true }]));
  assert.throws(() => planRideAdjustmentIndexMigration([{ name: "idempotencyKey_custom", key: { idempotencyKey: 1 }, unique: true }]));
  assert.throws(() => planRideAdjustmentIndexMigration([{ name: "disputeId_1", key: { disputeId: 1 }, unique: true, hidden: true }]));
});


test("GPS sample retries require the same ID to carry the identical original payload", () => {
  const original = { clientTimestamp: new Date("2026-12-24T10:00:00.000Z"), latitude: 22.3, longitude: 73.18, accuracyM: 8 };
  assert.equal(isSameGpsSamplePayload(original, { ...original }), true);
  assert.equal(isSameGpsSamplePayload(original, { ...original, latitude: 22.31 }), false);
  assert.equal(isSameGpsSamplePayload(original, { ...original, accuracyM: 9 }), false);
  assert.equal(isSameGpsSamplePayload(original, { ...original, clientTimestamp: new Date("2026-12-24T10:00:01.000Z") }), false);
});
