import { Router } from "express";
import { z } from "zod";
import { authenticate, authorize } from "../middleware/auth.js";
import { requireCustomer, requireRestaurantOutlet } from "../middleware/principal.js";
import { asyncHandler, ok, routeParam } from "../lib/http.js";
import { HttpError } from "../lib/errors.js";
import { CustomerAddress, FoodOrder, Payment, Refund, DurableJob, DeliveryJob, Captain, CaptainCollection, RestaurantReview, ActiveFoodCart, CheckoutQuote, RestaurantOutlet, AuditLog } from "../models/index.js";
import { releaseCouponReservationForOrder, createFoodOrder, quoteFoodOrder, transitionFoodOrder, markFoodOrderReady, rotateFoodHandoverCode, recoverCustomerFoodCheckout } from "../services/foodOrder.service.js";
import { enqueueOrderAlert } from "../services/orderAlert.service.js";
import { getFoodPinDisclosureStage, canDiscloseRestaurantArrivalPin } from "../lib/arrivalPinDisclosurePolicy.js";
import { restaurantArrivalPinForStaff, getDeliveryWaitingSnapshot, cancelWaitingSessionBeforePickup, ensureCustomerArrivalPin, customerArrivalPinForCustomer } from "../services/delivery.service.js";
import { inTransaction } from "../lib/transaction.js";
import { requireOutletByAuth } from "../middleware/principal.js";
import { getRestaurantWaitingChargeState } from "../lib/restaurantWaitingChargePolicy.js";
import { getActiveFoodCartForQuote, buildFoodPricingFingerprint } from "../services/cart.service.js";
import crypto from "node:crypto";
import { getFoodDriveRoute } from "../services/foodRouting.service.js";
import { calculateFoodEtaSeconds } from "../lib/foodEtaPolicy.js";
import { resolveIncentivesForRefund } from "../services/incentive.service.js";
import { isManualRestaurantRefundEligible, validateManualRefundAmount, manualRefundFingerprint, getGatewayPaymentStatusAfterRefund, isSameManualRefundIdempotentReplay } from "../lib/manualRestaurantRefundPolicy.js";
import { getFoodOrderSnapshotRouteCoordinates, refreshFoodOrderEta, FOOD_ETA_REFRESHABLE_ORDER_STATUSES } from "../services/foodEtaRefresh.service.js";
import { mongooseFoodEtaRefreshRepository } from "../services/foodEtaRefresh.repository.js";
import { syncCaptainGeoMembership } from "../services/captain-geo-membership.service.js";
import { cancelCaptainDispatchOffersForJob, recordCaptainDispatchCancellation } from "../services/captain-dispatch-v2.service.js";
import { getCustomerCaptainLocationStatus, sanitizeCustomerCaptainProfile } from "../services/customer-captain-location-status-policy.js";

const router = Router();
router.post("/orders/quote", authenticate, authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  const body = z.object({ cartId: z.string().uuid(), cartVersion: z.number().int().nonnegative().safe(), addressId: z.string().regex(/^[a-fA-F0-9]{24}$/), couponCode: z.string().max(80).optional() }).parse(req.body);
  const cartSnapshot = await getActiveFoodCartForQuote({ customerId: String(customer._id), cartId: body.cartId, cartVersion: body.cartVersion });
  const quote = await quoteFoodOrder({ ...body, outletId: cartSnapshot.outletId, items: cartSnapshot.items, customerId: String(customer._id) });
  if (quote.outletSwitch) {
    ok(res, { outletSwitchRequired: true, outletSwitch: quote.outletSwitch, cartId: body.cartId, cartVersion: body.cartVersion });
    return;
  }
  if (String(quote.outlet?._id ?? "") !== cartSnapshot.outletId) {
    throw new HttpError(409, "The restaurant outlet changed while pricing was calculated. Refresh your cart and try again.", "CART_VERSION_CONFLICT");
  }
  const stillCurrent = await ActiveFoodCart.findOne({
    customerId: customer._id, cartId: body.cartId, version: body.cartVersion, state: "ACTIVE", outletId: cartSnapshot.outletId,
  }).select("_id").lean();
  if (!stillCurrent) throw new HttpError(409, "Your cart changed while the latest price was being calculated. Refresh it and recalculate.", "CART_VERSION_CONFLICT");
  const quoteId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + 5 * 60_000);
  const pricingFingerprint = buildFoodPricingFingerprint(quote, { cartId: body.cartId, version: body.cartVersion, outletId: cartSnapshot.outletId, addressId: body.addressId, couponCode: body.couponCode });
  const breakdown = {
    outlet: { restaurantId: String(quote.restaurant._id), restaurantName: quote.restaurant.name, outletId: String(quote.outlet._id), outletName: quote.outlet.name, address: quote.outlet.address },
    items: quote.items, subtotalPaise: quote.subtotalPaise, discountPaise: quote.discountPaise,
    customerDeliveryChargePaise: quote.pricing.customerDeliveryChargePaise, rangeUnlockFeePaise: quote.rangeUnlockFeePaise,
    rangeUnlockRequired: quote.rangeUnlockRequired, rangeUnlockConfigVersion: Number(quote.rangeConfig.version ?? 0),
    rangeUnlockQuoteKey: quote.rangeUnlockQuoteKey, distanceKm: Number(quote.distanceKm.toFixed(3)), payablePaise: quote.payablePaise,
    pricingSnapshot: quote.pricing,
  };
  await CheckoutQuote.create({ quoteId, customerId: customer._id, cartId: body.cartId, cartVersion: body.cartVersion,
    outletId: quote.outlet._id, addressId: body.addressId, couponCode: body.couponCode ?? null,
    pricingFingerprint, breakdown, expiresAt, consumedAt: null });
  ok(res, { ...breakdown, cartId: body.cartId, cartVersion: body.cartVersion, outletId: cartSnapshot.outletId, addressId: body.addressId, couponCode: body.couponCode ?? "", quoteId, expiresAt });
}));
router.post("/orders/customer", authenticate, authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  const body = z.object({ cartId: z.string().uuid(), cartVersion: z.number().int().nonnegative().safe(), quoteId: z.string().uuid(), addressId: z.string().regex(/^[a-fA-F0-9]{24}$/), paymentMethod: z.string().trim().min(1).max(32).optional(), couponCode: z.string().max(80).optional(), specialInstructions: z.string().max(500).optional(), rangeUnlockAccepted: z.boolean().optional(), rangeUnlockAcceptedFeePaise: z.number().int().nonnegative().optional(), rangeUnlockAcceptedConfigVersion: z.number().int().nonnegative().optional(), rangeUnlockAcceptedQuoteKey: z.string().length(64).optional(), deliveryRangeQuoteKey: z.string().length(64).optional() }).parse(req.body);
  const idempotencyKey = String(req.header("Idempotency-Key") ?? "");
  const result = await createFoodOrder({ ...body, customerId: String(customer._id), idempotencyKey });
  ok(res, { order: result.order, payment: result.payment, gateway: result.gateway, reused: result.reused }, result.reused ? 200 : 201);
}));
router.get("/orders/customer/checkout/recovery", authenticate, authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  const query = z.object({ orderId: z.string().regex(/^[a-fA-F0-9]{24}$/).optional() }).parse(req.query);
  const idempotencyKey = req.header("Idempotency-Key");
  const validatedKey = idempotencyKey === undefined
    ? undefined
    : z.string().min(8).max(120).parse(idempotencyKey);
  ok(res, await recoverCustomerFoodCheckout(String(customer._id), query.orderId, validatedKey));
}));
router.post("/orders/customer/:orderId/eta/refresh", authenticate, authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  const order = await FoodOrder.findOne({
    _id: routeParam(req, "orderId"), customerId: customer._id, paymentStatus: "PAID",
    orderStatus: { $in: [...FOOD_ETA_REFRESHABLE_ORDER_STATUSES] }, preparationConfirmedAt: { $ne: null },
  });
  if (!order) throw new HttpError(409, "Food ETA cannot be refreshed in the current order state", "FOOD_ETA_NOT_REFRESHABLE");
  let origin: { latitude: number; longitude: number };
  let destination: { latitude: number; longitude: number };
  const savedCoordinates = getFoodOrderSnapshotRouteCoordinates(order as any);
  destination = savedCoordinates.destination;
  if (order.orderStatus === "OUT_FOR_DELIVERY") {
    const job = await DeliveryJob.findOne({ foodOrderId: order._id }).populate("captainId", "location locationUpdatedAt").lean() as any;
    const captain = job?.captainId; const coordinates = captain?.location?.coordinates;
    if (!Array.isArray(coordinates) || coordinates.length !== 2 || !captain.locationUpdatedAt || Date.now() - new Date(captain.locationUpdatedAt).getTime() > 120_000) throw new HttpError(503, "The delivery partner's latest location is unavailable. Please retry shortly.", "FOOD_ROUTE_UNAVAILABLE");
    origin = { latitude: Number(coordinates[1]), longitude: Number(coordinates[0]) };
    destination = savedCoordinates.destination;
  } else {
    origin = savedCoordinates.origin;
  }
  const eta = await refreshFoodOrderEta({ orderId: String(order._id), origin, destination, acceptanceKey: order.preparationAcceptanceKey ?? undefined, repository: mongooseFoodEtaRefreshRepository, routeProvider: getFoodDriveRoute });
  if (!eta.available) throw new HttpError(503, eta.stale ? "A newer route estimate is already being calculated. Please refresh the order shortly." : "The route estimate is temporarily unavailable. Please retry shortly.", eta.stale ? "FOOD_ETA_REFRESH_SUPERSEDED" : "FOOD_ROUTE_UNAVAILABLE");
  ok(res, { distanceMeters: eta.distanceMeters, durationSeconds: eta.durationSeconds, foodEtaRouteDistanceMeters: eta.distanceMeters, foodEtaRouteDurationSeconds: eta.durationSeconds, pricingDistanceMeters: Number(order.foodRouteDistanceMeters ?? 0) || null, remainingPreparationSeconds: eta.remainingPreparationSeconds, foodEtaSeconds: eta.totalSeconds, foodEtaUpdatedAt: eta.updatedAt });
}));

router.get("/orders/customer", authenticate, authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  const orders = await FoodOrder.find({ customerId: customer._id }).select("-pickupCodeHash -pickupCodeEncrypted -pickupCodeAttempts").sort({ createdAt: -1 }).limit(50).lean();
  ok(res, orders);
}));
router.post("/orders/customer/:orderId/handover-code", authenticate, authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  ok(res, await rotateFoodHandoverCode(routeParam(req, "orderId"), String(customer._id)));
}));
router.get("/orders/customer/:orderId", authenticate, authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  const orderDoc = await FoodOrder.findOne({ _id: routeParam(req, "orderId"), customerId: customer._id })
    .select("+pickupCodeEncrypted -pickupCodeHash -pickupCodeAttempts");
  if (!orderDoc) throw new HttpError(404, "Order not found", "ORDER_NOT_FOUND");
  const [payment, deliveryDoc, outlet] = await Promise.all([
    Payment.findById(orderDoc.paymentId).lean(),
    DeliveryJob.findOne({ foodOrderId: orderDoc._id })
      .select("-restaurantArrivalPinHash -restaurantArrivalPinEncrypted -customerArrivalPinHash +customerArrivalPinEncrypted -waitingStartedAt -waitingStoppedAt -waitingElapsedSeconds -waitingChargeableMinutes -waitingChargePaise -waitingStatus -waitingChargePostedAt -totalCaptainEarningPaise")
      .populate("captainId", "name photoUrl rating phone upiId location locationUpdatedAt").lean(),
    (await import("../models/index.js")).RestaurantOutlet.findById(orderDoc.outletId).select("name address supportPhone whatsappNumber latitude longitude").lean(),
  ]);
  let customerArrivalPin: string | null = null;
  let deliveryCompletionPin: string | null = null;
  let delivery: any = deliveryDoc;
  const foodPinStage = delivery ? getFoodPinDisclosureStage({
    status: String(delivery.status ?? ""),
    customerArrivalPinVerifiedAt: delivery.customerArrivalPinVerifiedAt,
    deliveryCompletionPinVerifiedAt: orderDoc.pickupCodeVerifiedAt,
  }) : null;
  if (delivery && foodPinStage === "CUSTOMER_ARRIVAL") {
    if (!delivery.customerArrivalPinEncrypted) {
      const ensured = await ensureCustomerArrivalPin(String(delivery._id), String(customer._id));
      const ensuredJob = ensured.job.toObject ? ensured.job.toObject() : ensured.job;
      // Keep the already populated Captain display profile while merging the newly persisted PIN fields.
      delivery = { ...delivery, ...ensuredJob, captainId: delivery.captainId };
      customerArrivalPin = ensured.customerArrivalPin;
    } else {
      customerArrivalPin = customerArrivalPinForCustomer(delivery.customerArrivalPinEncrypted);
    }
  } else if (delivery && foodPinStage === "DELIVERY_COMPLETION" && orderDoc.paymentStatus === "PAID" && orderDoc.pickupCodeEncrypted) {
    // This is a distinct Delivery Completion PIN and is exposed only after arrival verification.
    const { decryptSensitive } = await import("../lib/crypto.js");
    deliveryCompletionPin = decryptSensitive(orderDoc.pickupCodeEncrypted);
  }
  const order: any = orderDoc.toObject();
  delete order.pickupCodeHash; delete order.pickupCodeEncrypted; delete order.pickupCodeAttempts;
  if (delivery) { delete delivery.customerArrivalPinEncrypted; delete delivery.customerArrivalPinHash; delete delivery.restaurantArrivalPinEncrypted; delete delivery.restaurantArrivalPinHash; }
  const orderResponse: any = orderDoc.toObject();
  const terminal = ["DELIVERED", "COMPLETED", "CANCELLED", "REJECTED", "FAILED"].includes(String(order.orderStatus)) || String(delivery?.status ?? "") === "NO_CAPTAIN";
  let remainingPreparationSeconds = 0;
  if (["ACCEPTED", "PREPARING"].includes(String(order.orderStatus)) && order.preparationConfirmedAt && order.preparationTimeMinutes != null) {
    const elapsed = Math.max(0, Math.floor((Date.now() - new Date(order.preparationConfirmedAt).getTime()) / 1000));
    remainingPreparationSeconds = Math.max(0, Number(order.preparationTimeMinutes) * 60 - elapsed);
  }
  if (["READY", "DELIVERY_JOB_CREATED", "OUT_FOR_DELIVERY"].includes(String(order.orderStatus))) remainingPreparationSeconds = 0;
  orderResponse.remainingPreparationSeconds = order.preparationConfirmedAt ? remainingPreparationSeconds : null;
  let routeDurationForEta = Number(order.foodEtaRouteDurationSeconds);
  let etaRouteDistanceMeters = Number(order.foodEtaRouteDistanceMeters);
  let routeUnavailable = Boolean(order.foodEtaUnavailable || !Number.isFinite(routeDurationForEta) || routeDurationForEta <= 0);
  if (delivery && String(delivery.status ?? "") === "OUT_FOR_DELIVERY") {
    const captainLocation = delivery?.captainId?.location;
    const coordinates = captainLocation?.coordinates;
    const locationStatus = getCustomerCaptainLocationStatus({ coordinates, locationUpdatedAt: delivery?.captainId?.locationUpdatedAt });
    delivery.captainLocationStatus = locationStatus;
    if (!terminal && locationStatus === "AVAILABLE") {
      try {
        const liveRoute = await getFoodDriveRoute({ latitude: Number(coordinates[1]), longitude: Number(coordinates[0]) }, { latitude: Number(order.customerAddressSnapshot?.latitude), longitude: Number(order.customerAddressSnapshot?.longitude) });
        routeDurationForEta = liveRoute.durationSeconds; etaRouteDistanceMeters = liveRoute.distanceMeters; routeUnavailable = false;
      } catch { routeUnavailable = true; }
    } else if (!terminal) routeUnavailable = true;
    if (!terminal) orderResponse.remainingPreparationSeconds = 0;
  }
  // Never expose exact Captain GPS coordinates or location timestamps to Customer clients.
  if (delivery?.captainId && typeof delivery.captainId === "object" && typeof delivery.captainId.name === "string") {
    delivery.captainId = sanitizeCustomerCaptainProfile(delivery.captainId as Record<string, unknown>);
  }
  // foodRouteDistanceMeters/DurationSeconds are immutable checkout/pricing evidence.
  // foodEtaRoute* are the separately refreshed traffic-aware delivery-estimate route.
  orderResponse.foodRouteDistanceMeters = Number(order.foodRouteDistanceMeters) > 0 ? order.foodRouteDistanceMeters : null;
  orderResponse.foodEtaRouteDistanceMeters = routeUnavailable ? null : etaRouteDistanceMeters;
  orderResponse.foodEtaRouteDurationSeconds = routeUnavailable ? null : routeDurationForEta;
  const readyOrBeyond = ["READY", "DELIVERY_JOB_CREATED", "OUT_FOR_DELIVERY"].includes(String(order.orderStatus));
  const elapsedPreparationSeconds = order.preparationTimeMinutes == null ? 0 : Math.max(0, Number(order.preparationTimeMinutes) * 60 - remainingPreparationSeconds);
  orderResponse.foodEtaSeconds = terminal || routeUnavailable ? null : calculateFoodEtaSeconds({ preparationMinutes: Math.max(1, Number(order.preparationTimeMinutes ?? 1)), elapsedPreparationSeconds, routeDurationSeconds: routeDurationForEta, ready: readyOrBeyond });
  orderResponse.foodEtaUnavailable = Boolean(!terminal && routeUnavailable);
  ok(res, { ...orderResponse, payment, delivery, customerArrivalPin, deliveryCompletionPin, restaurantContact: outlet ? { outletName: outlet.name, address: outlet.address, phone: outlet.supportPhone, whatsapp: outlet.whatsappNumber } : null });
}));
router.post("/orders/customer/:orderId/cancel", authenticate, authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  const body = z.object({ reason: z.string().min(2).max(300) }).parse(req.body);
  const cancelled = await inTransaction(async session => {
    const order = await FoodOrder.findOne({ _id: routeParam(req, "orderId"), customerId: customer._id }).session(session);
    if (!order) throw new HttpError(404, "Order not found", "ORDER_NOT_FOUND");
    if (!["PAYMENT_PENDING", "PLACED", "ACCEPTED"].includes(order.orderStatus)) throw new HttpError(409, "This order can no longer be cancelled from the customer app", "ORDER_NOT_CANCELLABLE");
    const wasPaid = order.paymentStatus === "PAID";
    order.orderStatus = "CANCELLED";
    order.cancellation = { reason: body.reason, cancelledBy: customer._id, cancelledAt: new Date() } as any;
    if (wasPaid) {
      order.settlementResolutionStatus = "ON_HOLD";
      order.settlementResolutionNote = "Customer cancellation requires manual restaurant/payment resolution.";
    }
    const delivery = await DeliveryJob.findOne({ foodOrderId: order._id }).session(session);
    const releasedOfferCaptainIds = delivery
      ? await cancelCaptainDispatchOffersForJob({ jobId: String(delivery._id), jobType: "FOOD_DELIVERY", actor: "CUSTOMER", reasonCategory: "CUSTOMER" }, session)
      : [];
    let assignedCaptainId: string | null = null;
    if (delivery && ["SEARCHING_CAPTAIN", "CAPTAIN_ASSIGNED", "CAPTAIN_ARRIVING", "ARRIVED_AT_RESTAURANT"].includes(delivery.status)) {
      const cancelledDelivery = await cancelWaitingSessionBeforePickup(String(delivery._id), session);
      if (cancelledDelivery) {
        cancelledDelivery.status = "CANCELLED"; cancelledDelivery.cancelledAt = new Date(); cancelledDelivery.cancellationReason = body.reason;
        await cancelledDelivery.save({ session });
        if (cancelledDelivery.captainId) {
          const released = await Captain.updateOne({ _id: cancelledDelivery.captainId, activeJobId: cancelledDelivery._id }, { $set: { activeJobId: null, isAvailable: true, lastIdleStartedAt: new Date() } }, { session });
          if (released.modifiedCount !== 1) throw new HttpError(409, "Captain assignment could not be released safely", "CAPTAIN_ASSIGNMENT_CONFLICT");
          assignedCaptainId = String(cancelledDelivery.captainId);
          await recordCaptainDispatchCancellation({ jobId: String(cancelledDelivery._id), jobType: "FOOD_DELIVERY", captainId: assignedCaptainId, actor: "CUSTOMER", reasonCategory: "CUSTOMER" }, session);
        }
      }
    }
    await order.save({ session });
    if (!wasPaid) {
      await ActiveFoodCart.updateOne({ customerId: customer._id, checkoutOrderId: order._id, state: "CHECKOUT_PENDING" }, {
        $set: { state: "ACTIVE", checkoutOrderId: null, checkoutQuoteId: null, checkoutIdempotencyKey: null }, $inc: { version: 1 },
      }, { session });
    }
    return { order, wasPaid, releasedCaptainIds: [...releasedOfferCaptainIds, ...(assignedCaptainId ? [assignedCaptainId] : [])] };
  });
  const { order, wasPaid } = cancelled;
  for (const captainId of new Set(cancelled.releasedCaptainIds)) await syncCaptainGeoMembership(captainId).catch(() => undefined);
  await enqueueOrderAlert(order, "ORDER_CANCELLED");
  if (!wasPaid && order.paymentStatus === "PENDING") {
    const payment = order.paymentId ? await Payment.findById(order.paymentId) : null;
    // Do not release quota while a Razorpay resource may still accept a late payment.
    // The durable reconciler releases it only after a confirmed terminal provider state.
    if (!payment || (payment.status === "FAILED") || (!payment.gatewayOrderId && !payment.qrCodeId && payment.gatewayOrderCreateState === "IDLE")) {
      await releaseCouponReservationForOrder(String(order._id));
    } else if (order.couponCode) {
      const key = `coupon-reservation-recovery:${String(order._id)}`;
      await DurableJob.updateOne({ key }, { $set: { type: "RELEASE_COUPON_RESERVATION", key, payload: { orderId: String(order._id) }, status: "PENDING", dueAt: new Date(), attempts: 0, nextAttemptAt: null, leaseUntil: null }, $unset: { lastError: 1 } }, { upsert: true, setDefaultsOnInsert: true });
    }
  }
  // Cancellation is operational only. It never initiates or claims a gateway refund.
  ok(res, { order, refund: null, paymentStateUnchanged: true, manualResolutionRequired: wasPaid });
}));

// Restaurant workflow — every list and mutation is scoped to the authenticated staff member's selected outlet.
router.get("/restaurant/orders", authenticate, authorize("RESTAURANT_OWNER", "RESTAURANT_MANAGER"), asyncHandler(async (req, res) => {
  const { outlet } = await requireRestaurantOutlet(req, "viewOrders");
  const statuses = String(req.query.status ?? "").split(",").filter(Boolean);
  const query: Record<string, unknown> = { outletId: outlet._id, paymentStatus: { $in: ["PAID", "PARTIALLY_REFUNDED", "REFUNDED"] } };
  if (statuses.length) query.orderStatus = { $in: statuses };
  const orders = await FoodOrder.find(query).sort({ createdAt: -1 }).limit(100).lean();
  const deliveryJobs = orders.length ? await DeliveryJob.find({
    outletId: outlet._id,
    foodOrderId: { $in: orders.map((order: any) => order._id) },
  }).select("foodOrderId status waitingStartedAt waitingStoppedAt waitingElapsedSeconds waitingChargeableMinutes waitingChargePaise waitingStatus pickedUpAt").lean() : [];
  const deliveryByOrder = new Map(deliveryJobs.map((job: any) => [String(job.foodOrderId), job]));
  const rows = orders.map((order: any) => {
    const job: any = deliveryByOrder.get(String(order._id));
    if (!job) return { ...order, delivery: null };
    const waiting = job.waitingStatus === "CANCELLED"
      ? { status: "CANCELLED", waitingStartedAt: job.waitingStartedAt ?? null, waitingStoppedAt: job.waitingStoppedAt ?? null, elapsedSeconds: Number(job.waitingElapsedSeconds ?? 0), chargeableMinutes: 0, waitingChargePaise: 0, freeSecondsRemaining: 0 }
      : getRestaurantWaitingChargeState(job.waitingStartedAt, job.waitingStoppedAt);
    return {
      ...order,
      delivery: {
        status: job.status,
        pickedUpAt: job.pickedUpAt ?? null,
        waiting: { ...waiting, freeGraceSeconds: 180, chargeRatePaisePerStartedMinute: 150 },
        waitingChargePaise: Number(job.waitingStatus === "CANCELLED" ? 0 : (waiting.waitingChargePaise ?? job.waitingChargePaise ?? 0)),
      },
    };
  });
  ok(res, rows);
}));
router.get("/restaurant/pending-order-alerts", authenticate, authorize("RESTAURANT_OWNER", "RESTAURANT_MANAGER"), asyncHandler(async (req, res) => {
  const { outlet } = await requireRestaurantOutlet(req, "viewOrders");
  const orders = await FoodOrder.find({ outletId: outlet._id, orderStatus: "PLACED", paymentStatus: "PAID" }).select("_id orderNumber outletId createdAt").sort({ createdAt: 1 }).lean();
  ok(res, { orderIds: orders.map((o) => String(o._id)), orders });
}));
router.get("/restaurant/orders/:orderId", authenticate, authorize("RESTAURANT_OWNER", "RESTAURANT_MANAGER"), asyncHandler(async (req, res) => {
  const { outlet } = await requireRestaurantOutlet(req, "viewOrders");
  const order = await FoodOrder.findOne({ _id: routeParam(req, "orderId"), outletId: outlet._id, paymentStatus: { $in: ["PAID", "PARTIALLY_REFUNDED", "REFUNDED"] } }).lean();
  if (!order) throw new HttpError(404, "Order not found for this outlet", "ORDER_NOT_FOUND");
  const delivery = await DeliveryJob.findOne({ foodOrderId: order._id, outletId: outlet._id }).select("+restaurantArrivalPinEncrypted").lean();
  const deliveryForRestaurant = delivery ? {
    ...delivery,
    restaurantArrivalPin: canDiscloseRestaurantArrivalPin({
      status: String(delivery.status ?? ""),
      captainId: delivery.captainId,
      orderStatus: String(order.orderStatus ?? ""),
      restaurantArrivalPinVerifiedAt: delivery.restaurantArrivalPinVerifiedAt,
      waitingStartedAt: delivery.waitingStartedAt,
      arrivedAt: delivery.arrivedAt,
      pickedUpAt: delivery.pickedUpAt,
      deliveredAt: delivery.deliveredAt,
      cancelledAt: delivery.cancelledAt,
    }) ? restaurantArrivalPinForStaff(delivery.restaurantArrivalPinEncrypted as string | null) : null,
    waiting: await getDeliveryWaitingSnapshot(String(delivery._id), undefined, String(outlet._id)),
  } : null;
  if (deliveryForRestaurant) { delete (deliveryForRestaurant as any).restaurantArrivalPinEncrypted; delete (deliveryForRestaurant as any).restaurantArrivalPinHash; delete (deliveryForRestaurant as any).restaurantArrivalPinVerifiedAt; }
  const [refundRows, paymentSummary] = await Promise.all([
    Refund.find({ orderId: order._id }).sort({ createdAt: -1 }).lean(),
    order.paymentId ? Payment.findById(order.paymentId).select("amountPaise status refundReservedPaise").lean() : null,
  ]);
  const refunds = refundRows.map((refund: any) => ({
    _id: String(refund._id), amountPaise: Number(refund.amountPaise), reason: refund.reason,
    status: refund.status, refundMethod: refund.refundMethod ?? null, gatewayRefundId: refund.gatewayRefundId ?? null,
    createdAt: refund.createdAt, manualRefundAmountPaise: refund.manualRefundAmountPaise ?? null,
    manualRefundConfirmedAt: refund.manualRefundConfirmedAt ?? null,
    manualRefundExternalReference: refund.manualRefundExternalReference ?? null,
  }));
  ok(res, { ...order, delivery: deliveryForRestaurant, refunds, refundPayment: paymentSummary ? {
    amountPaise: Number(paymentSummary.amountPaise), status: paymentSummary.status,
    refundReservedPaise: Number(paymentSummary.refundReservedPaise ?? 0),
  } : null });
}));
router.post("/restaurant/orders/:orderId/refunds/:refundId/mark-completed", authenticate, authorize("RESTAURANT_OWNER", "RESTAURANT_MANAGER"), asyncHandler(async (req, res) => {
  const { staff, outlet } = await requireRestaurantOutlet(req, "manageOrders");
  const body = z.object({
    amountPaise: z.number().int().positive().max(100_000_000),
    confirmCustomerReceived: z.literal(true),
    idempotencyKey: z.string().min(8).max(120),
    externalReference: z.string().trim().max(120).optional(),
  }).parse(req.body);
  const orderId = routeParam(req, "orderId");
  const refundId = routeParam(req, "refundId");
  const fingerprint = manualRefundFingerprint(body.amountPaise, body.externalReference);
  const { createHash } = await import("node:crypto");
  const requestFingerprint = createHash("sha256").update(fingerprint).digest("hex");
  const result = await inTransaction(async session => {
    const prior = await Refund.findOne({ manualRefundConfirmationKey: body.idempotencyKey }).session(session);
    if (prior) {
      if (!isSameManualRefundIdempotentReplay(prior as any, { orderId, refundId, fingerprint: requestFingerprint })) {
        throw new HttpError(409, "This refund confirmation key was already used for a different request", "IDEMPOTENCY_KEY_REUSED");
      }
      const priorOrder = await FoodOrder.findOne({ _id: orderId, outletId: outlet._id }).session(session);
      if (!priorOrder) throw new HttpError(404, "Order not found for this outlet", "ORDER_NOT_FOUND");
      const currentPayment = await Payment.findById(prior.paymentId).session(session);
      return { refund: prior, gatewayPaymentStatus: currentPayment?.status ?? null, reused: true };
    }

    const liveOrder = await FoodOrder.findOne({ _id: orderId, outletId: outlet._id }).session(session);
    if (!liveOrder) throw new HttpError(404, "Order not found for this outlet", "ORDER_NOT_FOUND");
    const refund = await Refund.findOne({ _id: refundId, orderId: liveOrder._id, customerId: liveOrder.customerId }).session(session);
    if (!refund) throw new HttpError(404, "Refund request not found for this order", "REFUND_NOT_FOUND");
    const payment = liveOrder.paymentId ? await Payment.findOne({
      _id: liveOrder.paymentId, ownerType: "FOOD_ORDER", ownerId: liveOrder._id, customerId: liveOrder.customerId,
    }).session(session) : null;
    if (!payment) throw new HttpError(409, "Captured Food Order payment was not found", "PAYMENT_NOT_CAPTURED");

    const eligible = isManualRestaurantRefundEligible({
      orderStatus: liveOrder.orderStatus, orderPaymentStatus: liveOrder.paymentStatus,
      paymentStatus: payment.status, gatewayPaymentId: payment.gatewayPaymentId,
      ownerType: payment.ownerType, ownerIdMatches: String(payment.ownerId) === String(liveOrder._id),
      refundStatus: refund.status, refundMethod: refund.refundMethod,
      refundHasGatewayId: Boolean(refund.gatewayRefundId),
    });
    if (!eligible) throw new HttpError(409, "This refund is not eligible for Restaurant manual completion", "REFUND_NOT_MANUALLY_COMPLETABLE");

    const completedBefore = await Refund.find({ paymentId: payment._id, status: "REFUNDED" }).session(session).lean();
    const completedBeforePaise = completedBefore.reduce((sum: number, row: any) => sum + Number(row.amountPaise), 0);
    const reserved = Number(payment.refundReservedPaise ?? 0);
    const remainingForThisRequest = Number(payment.amountPaise) - completedBeforePaise - Math.max(0, reserved - Number(refund.amountPaise));
    if (!validateManualRefundAmount({ requestedPaise: Number(refund.amountPaise), actualPaise: body.amountPaise, remainingCapturedPaise: remainingForThisRequest })) {
      throw new HttpError(422, "Actual transfer amount must exactly match this refund request and remain within the captured refundable balance", "REFUND_AMOUNT_INVALID", { requestedPaise: Number(refund.amountPaise), remainingPaise: Math.max(0, remainingForThisRequest) });
    }

    const now = new Date();
    const claimed = await Refund.findOneAndUpdate(
      { _id: refund._id, orderId: liveOrder._id, status: { $in: ["REQUESTED", "UNDER_REVIEW", "APPROVED"] }, refundMethod: "MANUAL_RESTAURANT", gatewayRefundId: { $in: [null, ""] }, manualRefundConfirmationKey: { $exists: false } },
      { $set: {
        status: "REFUNDED", refundMethod: "MANUAL_RESTAURANT", manualRefundAmountPaise: body.amountPaise,
        manualRefundConfirmedBy: staff._id, manualRefundConfirmedAt: now,
        manualRefundExternalReference: body.externalReference || null,
        manualRefundConfirmationKey: body.idempotencyKey,
        manualRefundConfirmationFingerprint: requestFingerprint,
      } }, { new: true, session },
    );
    if (!claimed) throw new HttpError(409, "Refund was completed or changed by another request", "REFUND_COMPLETION_CONFLICT");

    const reservation = await Payment.updateOne(
      { _id: payment._id, refundReservedPaise: { $gte: claimed.amountPaise } },
      { $inc: { refundReservedPaise: -claimed.amountPaise } }, { session },
    );
    if (reservation.modifiedCount !== 1) throw new HttpError(409, "Refund reservation balance is inconsistent; manual reconciliation is required", "REFUND_RESERVATION_MISMATCH");

    const [gatewayCompletedRows, pendingGatewayCount] = await Promise.all([
      Refund.find({ paymentId: payment._id, status: "REFUNDED", refundMethod: { $ne: "MANUAL_RESTAURANT" } }).session(session).lean(),
      Refund.countDocuments({ paymentId: payment._id, status: { $in: ["REQUESTED", "UNDER_REVIEW", "APPROVED", "REFUND_PROCESSING"] }, refundMethod: { $ne: "MANUAL_RESTAURANT" } }).session(session),
    ]);
    const gatewayCompletedPaise = gatewayCompletedRows.reduce((sum: number, row: any) => sum + Number(row.amountPaise), 0);
    const gatewayPaymentStatus = getGatewayPaymentStatusAfterRefund({ capturedAmountPaise: Number(payment.amountPaise), gatewayRefundedPaise: gatewayCompletedPaise, pendingGatewayRefundCount: pendingGatewayCount });
    // Keep Payment.status gateway-specific and leave FoodOrder.paymentStatus unchanged.
    // Manual transfer completion is represented by the Refund record only.
    if (payment.status !== gatewayPaymentStatus) {
      await Payment.updateOne({ _id: payment._id }, { $set: { status: gatewayPaymentStatus } }, { session });
    }
    await resolveIncentivesForRefund(claimed.orderId, claimed._id, "REFUNDED", session);
    await AuditLog.create([{
      actorId: staff._id, actorRole: staff.role, action: "RESTAURANT_MANUAL_REFUND_CONFIRMED",
      entityType: "Refund", entityId: claimed._id, ip: req.ip,
      userAgent: String(req.headers["user-agent"] ?? "").slice(0, 300),
      metadata: { orderId, outletId: String(outlet._id), restaurantId: String(staff.restaurantId), staffId: String(staff._id), previousStatus: refund.status, resultingStatus: "REFUNDED", amountPaise: body.amountPaise, refundMethod: "MANUAL_RESTAURANT", externalReference: body.externalReference ?? null, idempotencyKey: body.idempotencyKey, gatewayRefundInitiated: false },
    }], { session });
    return { refund: claimed, gatewayPaymentStatus, reused: false };
  });
  const affectedOrder: any = await FoodOrder.findById(orderId).select("restaurantId").lean();
  if (affectedOrder?.restaurantId) {
    const { queueRestaurantRankingRefresh } = await import("../services/restaurantRanking.service.js");
    await queueRestaurantRankingRefresh("FOOD_ORDER_REFUND_STATUS_CHANGED", String(affectedOrder.restaurantId), refundId);
  }
  const refundResult: any = result.refund?.toObject ? result.refund.toObject() : result.refund;
  const safeRefund = refundResult ? {
    _id: String(refundResult._id), orderId: String(refundResult.orderId), amountPaise: Number(refundResult.amountPaise),
    reason: refundResult.reason, status: refundResult.status, refundMethod: refundResult.refundMethod ?? null,
    manualRefundAmountPaise: refundResult.manualRefundAmountPaise ?? null,
    manualRefundConfirmedAt: refundResult.manualRefundConfirmedAt ?? null,
    manualRefundExternalReference: refundResult.manualRefundExternalReference ?? null,
  } : null;
  ok(res, { ...result, refund: safeRefund, gatewayRefundInitiated: false, moneyTransferredByByLoop: false });
}));
router.post("/restaurant/orders/:orderId/accept", authenticate, authorize("RESTAURANT_OWNER", "RESTAURANT_MANAGER"), asyncHandler(async (req, res) => {
  const { staff, outlet } = await requireRestaurantOutlet(req, "manageOrders");
  const body = z.object({ preparationTimeMinutes: z.number().int().min(1).max(240), idempotencyKey: z.string().min(8).max(120) }).parse(req.body);
  const now = new Date();
  const scoped = await FoodOrder.findOneAndUpdate(
    { _id: routeParam(req, "orderId"), outletId: outlet._id, paymentStatus: "PAID", orderStatus: "PLACED", preparationConfirmedAt: null },
    { $set: { orderStatus: "ACCEPTED", acceptedBy: staff._id, acceptedAt: now, preparationTimeMinutes: body.preparationTimeMinutes, preparationAcceptanceKey: body.idempotencyKey, preparationConfirmedAt: now, foodEtaUnavailable: true, foodEtaRouteDistanceMeters: null, foodEtaRouteDurationSeconds: null, foodEtaSeconds: null, foodEtaUpdatedAt: now } },
    { new: true },
  );
  if (!scoped) {
    const existing = await FoodOrder.findOne({ _id: routeParam(req, "orderId"), outletId: outlet._id, paymentStatus: "PAID" });
    if (!existing) throw new HttpError(404, "Order not found for this outlet", "ORDER_NOT_FOUND");
    if (existing.orderStatus === "ACCEPTED" && existing.preparationAcceptanceKey === body.idempotencyKey && Number(existing.preparationTimeMinutes) === body.preparationTimeMinutes) {
      let etaResult: any = null;
      if (existing.foodEtaUnavailable || !(Number(existing.foodEtaRouteDurationSeconds) > 0)) {
        try {
          const coordinates = getFoodOrderSnapshotRouteCoordinates(existing as any);
          etaResult = await refreshFoodOrderEta({ orderId: String(existing._id), ...coordinates, acceptanceKey: body.idempotencyKey, repository: mongooseFoodEtaRefreshRepository, routeProvider: getFoodDriveRoute });
        } catch { etaResult = { available: false, retryable: true }; }
      }
      const remainingPreparationSeconds = ["READY", "DELIVERY_JOB_CREATED", "OUT_FOR_DELIVERY"].includes(String(existing.orderStatus)) ? 0 : Math.max(0, Number(existing.preparationTimeMinutes) * 60 - Math.max(0, Math.floor((Date.now() - new Date(existing.preparationConfirmedAt ?? existing.acceptedAt ?? Date.now()).getTime()) / 1000)));
      const available = etaResult?.available === true || (!existing.foodEtaUnavailable && Number(existing.foodEtaRouteDurationSeconds) > 0);
      ok(res, { ...existing.toObject(), eta: !available ? { unavailable: true, retryable: true } : { distanceMeters: etaResult?.distanceMeters ?? existing.foodEtaRouteDistanceMeters, durationSeconds: etaResult?.durationSeconds ?? existing.foodEtaRouteDurationSeconds, remainingPreparationSeconds: etaResult?.remainingPreparationSeconds ?? remainingPreparationSeconds, bufferSeconds: 180, totalSeconds: etaResult?.totalSeconds ?? existing.foodEtaSeconds }, reused: true }); return;
    }
    throw new HttpError(409, "Order is no longer pending acceptance", "ORDER_ACCEPTANCE_CONFLICT");
  }
  let eta: any = { unavailable: true, retryable: true };
  try {
    const coordinates = getFoodOrderSnapshotRouteCoordinates(scoped as any);
    const refreshed = await refreshFoodOrderEta({ orderId: String(scoped._id), ...coordinates, acceptanceKey: body.idempotencyKey, repository: mongooseFoodEtaRefreshRepository, routeProvider: getFoodDriveRoute });
    if (refreshed.available) eta = { distanceMeters: refreshed.distanceMeters, durationSeconds: refreshed.durationSeconds, remainingPreparationSeconds: refreshed.remainingPreparationSeconds, bufferSeconds: 180, totalSeconds: refreshed.totalSeconds };
  } catch {
    // Acceptance is already committed. An unavailable saved route never reverses it or reuses stale checkout traffic.
  }
  const acceptedOrder = await FoodOrder.findById(scoped._id) ?? scoped;
  await enqueueOrderAlert(acceptedOrder, "ORDER_ACCEPTED", 2);
  ok(res, { ...acceptedOrder.toObject(), eta, reused: false });
}));
router.post("/restaurant/orders/:orderId/preparing", authenticate, authorize("RESTAURANT_OWNER", "RESTAURANT_MANAGER"), asyncHandler(async (req, res) => {
  const { outlet } = await requireRestaurantOutlet(req, "manageOrders");
  const order = await FoodOrder.findOne({ _id: routeParam(req, "orderId"), outletId: outlet._id });
  if (!order) throw new HttpError(404, "Order not found", "ORDER_NOT_FOUND");
  ok(res, await transitionFoodOrder(String(order._id), ["ACCEPTED"], "PREPARING"));
}));
router.post("/restaurant/orders/:orderId/ready", authenticate, authorize("RESTAURANT_OWNER", "RESTAURANT_MANAGER"), asyncHandler(async (req, res) => {
  const { staff, outlet } = await requireRestaurantOutlet(req, "manageOrders");
  // RestaurantStaff._id is the membership/audit principal for order records;
  // the Manager JWT subject is now the canonical global ByLoop user ID.
  const order = await markFoodOrderReady(routeParam(req, "orderId"), String(outlet._id), String(staff._id));
  ok(res, order);
}));
router.post("/restaurant/orders/:orderId/reject", authenticate, authorize("RESTAURANT_OWNER", "RESTAURANT_MANAGER"), asyncHandler(async (req, res) => {
  const { staff, outlet } = await requireRestaurantOutlet(req, "manageOrders");
  const body = z.object({ reason: z.enum(["ITEM_OUT_OF_STOCK", "KITCHEN_BUSY", "CLOSING_SOON", "UNABLE_TO_FULFIL_REQUEST", "OTHER"]), note: z.string().max(300).optional() }).parse(req.body);
  const order = await FoodOrder.findOne({ _id: routeParam(req, "orderId"), outletId: outlet._id, paymentStatus: "PAID", orderStatus: { $in: ["PLACED", "ACCEPTED", "PREPARING"] } });
  if (!order) throw new HttpError(409, "Order cannot be rejected in its current state", "ORDER_NOT_REJECTABLE");
  order.orderStatus = "REJECTED";
  order.rejection = { reason: body.reason, note: body.note, rejectedBy: staff._id, rejectedAt: new Date() } as any;
  order.settlementResolutionStatus = "ON_HOLD";
  order.settlementResolutionNote = "Restaurant rejection requires manual customer/restaurant resolution.";
  await order.save();
  await enqueueOrderAlert(order, "ORDER_REJECTED");
  // A rejected order does not automatically trigger a Razorpay refund.
  ok(res, { order, refund: null, paymentStateUnchanged: true, manualResolutionRequired: true });
}));

router.get("/restaurant/delivery-jobs/:jobId", authenticate, authorize("RESTAURANT_OWNER", "RESTAURANT_MANAGER"), asyncHandler(async (req, res) => {
  const { outlet } = await requireRestaurantOutlet(req, "viewOrders");
  const job = await DeliveryJob.findOne({ _id: routeParam(req, "jobId"), outletId: outlet._id }).select("+restaurantArrivalPinEncrypted").lean();
  if (!job) throw new HttpError(404, "Delivery job not found", "DELIVERY_JOB_NOT_FOUND");
  const [collection, waiting, order] = await Promise.all([
    CaptainCollection.findOne({ deliveryJobId: job._id }).lean(),
    getDeliveryWaitingSnapshot(String(job._id), undefined, String(outlet._id)),
    FoodOrder.findOne({ _id: job.foodOrderId, outletId: outlet._id, paymentStatus: "PAID" }).select("orderStatus").lean(),
  ]);
  const response: any = {
    ...job,
    collection,
    waiting,
    restaurantArrivalPin: order && canDiscloseRestaurantArrivalPin({
      status: String(job.status ?? ""),
      captainId: job.captainId,
      orderStatus: String(order.orderStatus ?? ""),
      restaurantArrivalPinVerifiedAt: job.restaurantArrivalPinVerifiedAt,
      waitingStartedAt: job.waitingStartedAt,
      arrivedAt: job.arrivedAt,
      pickedUpAt: job.pickedUpAt,
      deliveredAt: job.deliveredAt,
      cancelledAt: job.cancelledAt,
    }) ? restaurantArrivalPinForStaff(job.restaurantArrivalPinEncrypted as string | null) : null,
  };
  delete response.restaurantArrivalPinEncrypted; delete response.restaurantArrivalPinHash; delete response.restaurantArrivalPinVerifiedAt;
  ok(res, response);
}));
router.post("/restaurant/delivery-jobs/:jobId/collection-confirm", authenticate, authorize("RESTAURANT_OWNER", "RESTAURANT_MANAGER"), asyncHandler(async (req, res) => {
  const { staff, outlet } = await requireRestaurantOutlet(req, "manageOrders");
  if (staff.role !== "RESTAURANT_OWNER") throw new HttpError(403, "Only the Restaurant Owner can confirm restaurant collections", "OWNER_ACCESS_REQUIRED");
  const body = z.object({ amountPaise: z.number().int().nonnegative() }).parse(req.body);
  const { confirmRestaurantCollection } = await import("../services/delivery.service.js");
  ok(res, await confirmRestaurantCollection(routeParam(req, "jobId"), String(outlet._id), body.amountPaise));
}));


router.get("/orders/customer/:orderId/restaurant-review", authenticate, authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  const order = await FoodOrder.findOne({ _id: routeParam(req, "orderId"), customerId: customer._id }).select("_id").lean();
  if (!order) throw new HttpError(404, "Order not found", "ORDER_NOT_FOUND");
  const review = await RestaurantReview.findOne({ foodOrderId: order._id, customerId: customer._id }).lean();
  ok(res, review);
}));
router.post("/orders/customer/:orderId/restaurant-review", authenticate, authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  const body = z.object({ rating: z.number().int().min(1).max(5), comment: z.string().trim().max(1000).optional() }).strict().parse(req.body);
  const order = await FoodOrder.findOne({ _id: routeParam(req, "orderId"), customerId: customer._id, orderStatus: { $in: ["DELIVERED", "COMPLETED"] }, paymentStatus: "PAID", isTestOrder: { $ne: true }, rankingExcludedAt: null, completedAt: { $ne: null } }).select("_id restaurantId outletId completedAt").lean();
  if (!order) throw new HttpError(409, "Only a valid, paid and successfully delivered food order can be rated", "ORDER_NOT_RATABLE");
  const previous = await RestaurantReview.findOne({ foodOrderId: order._id, customerId: customer._id }).select("_id").lean();
  let review: any;
  try {
    review = await RestaurantReview.findOneAndUpdate(
      { foodOrderId: order._id, customerId: customer._id },
      { $set: { rating: body.rating, comment: body.comment ?? "", editedAt: previous ? new Date() : undefined }, $setOnInsert: { foodOrderId: order._id, customerId: customer._id, restaurantId: order.restaurantId, outletId: order.outletId, moderationStatus: "PUBLISHED" } },
      { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true },
    );
  } catch (error: any) {
    if (error?.code !== 11000) throw error;
    review = await RestaurantReview.findOneAndUpdate({ foodOrderId: order._id, customerId: customer._id }, { $set: { rating: body.rating, comment: body.comment ?? "", editedAt: new Date() } }, { new: true, runValidators: true });
  }
  if (!review) throw new HttpError(500, "Review could not be saved", "REVIEW_SAVE_FAILED");
  const { queueRestaurantRankingRefresh } = await import("../services/restaurantRanking.service.js");
  await queueRestaurantRankingRefresh("CUSTOMER_REVIEW_CREATED_OR_EDITED", String(order.restaurantId), String(review._id));
  ok(res, review, previous ? 200 : 201);
}));
export default router;
