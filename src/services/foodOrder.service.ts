import crypto from "node:crypto";
import { inTransaction } from "../lib/transaction.js";
import { HttpError } from "../lib/errors.js";
import { validateCoordinate, haversineKm } from "../lib/distance.js";
import { hashOtp, secureCode } from "../lib/crypto.js";
import { Coupon, CouponReservation, CustomerAddress, DeliveryJob, DurableJob, FoodOrder, MenuItem, Payment, Restaurant, RestaurantOutlet, RestaurantLedgerEntry } from "../models/index.js";
import { env } from "../config/env.js";
import { quoteFoodPricing } from "./pricing.service.js";
import { createGatewayOrder } from "./razorpay.service.js";
import { insertOrderAlertEvent } from "./orderAlert.service.js";
import { mayReleaseCouponReservation, mayExpireUnpaidCouponReservation } from "./policies.js";

const createOrderNumber = () => `BL-${new Date().toISOString().slice(2, 10).replace(/-/g, "")}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;

export async function quoteFoodOrder(input: { customerId: string; outletId: string; addressId: string; items: Array<{ menuItemId: string; quantity: number; instructions?: string; options?: string[] }>; couponCode?: string }) {
  const [address, outlet] = await Promise.all([
    CustomerAddress.findOne({ _id: input.addressId, customerId: input.customerId }),
    RestaurantOutlet.findById(input.outletId),
  ]);
  if (!address) throw new HttpError(404, "Saved delivery address not found", "ADDRESS_NOT_FOUND");
  if (!outlet || !outlet.active || !outlet.deliveryEnabled || !outlet.acceptingOrders) throw new HttpError(422, "This restaurant outlet is not accepting delivery orders", "OUTLET_UNAVAILABLE");
  const restaurant = await Restaurant.findOne({ _id: outlet.restaurantId, active: true });
  if (!restaurant) throw new HttpError(422, "Restaurant is not active", "RESTAURANT_UNAVAILABLE");

  const customerLocation = validateCoordinate({ latitude: address.latitude, longitude: address.longitude }, "saved address");
  const distanceKm = haversineKm({ latitude: outlet.latitude, longitude: outlet.longitude }, customerLocation);
  const maxRadius = Math.min(7, env.maxFoodDeliveryRadiusKm, Number(outlet.maxDeliveryRadiusKm ?? 7));
  if (distanceKm > maxRadius) throw new HttpError(422, "This restaurant is OUT OF RANGE for the selected delivery address", "OUT_OF_RANGE", { distanceKm: Number(distanceKm.toFixed(3)), maxDeliveryRadiusKm: maxRadius });

  const uniqueIds = [...new Set(input.items.map((item) => item.menuItemId))];
  if (!uniqueIds.length) throw new HttpError(400, "Add at least one menu item", "EMPTY_CART");
  const menuItems = await MenuItem.find({ _id: { $in: uniqueIds }, outletId: outlet._id, available: true }).lean();
  if (menuItems.length !== uniqueIds.length) throw new HttpError(409, "One or more items are unavailable at the selected outlet", "ITEM_UNAVAILABLE");
  const menuById = new Map(menuItems.map((item) => [String(item._id), item]));
  const items = input.items.map((requested) => {
    if (!Number.isInteger(requested.quantity) || requested.quantity < 1 || requested.quantity > 50) throw new HttpError(400, "Item quantity must be between 1 and 50", "INVALID_QUANTITY");
    const menu = menuById.get(requested.menuItemId)!;
    const selectedOptions = (requested.options ?? []).map((reference) => {
      const option = (menu.options ?? []).find((x: any) => x.active !== false &&
        (String(x._id ?? "") === reference || x.name === reference));
      if (!option) throw new HttpError(400, `Option '${reference}' is not available for ${menu.name}`, "INVALID_MENU_OPTION");
      return { menuOptionId: option._id ?? null, name: option.name, pricePaise: Number(option.pricePaise ?? 0) };
    });
    if (new Set(selectedOptions.map((x) => String(x.menuOptionId ?? x.name))).size !== selectedOptions.length) {
      throw new HttpError(400, `Duplicate option selected for ${menu.name}`, "DUPLICATE_MENU_OPTION");
    }
    const unitPricePaise = Number(menu.pricePaise) + selectedOptions.reduce((sum, option) => sum + option.pricePaise, 0);
    return { menuItemId: menu._id, name: menu.name, quantity: requested.quantity, unitPricePaise, totalPricePaise: unitPricePaise * requested.quantity, instructions: String(requested.instructions ?? "").slice(0, 300), options: selectedOptions };
  });
  const subtotalPaise = items.reduce((sum, item) => sum + item.totalPricePaise, 0);
  let discountPaise = 0;
  let coupon: any = null;
  if (input.couponCode) {
    coupon = await Coupon.findOne({ code: input.couponCode.trim().toUpperCase(), active: true });
    if (!coupon || (coupon.startsAt && coupon.startsAt > new Date()) || (coupon.endsAt && coupon.endsAt < new Date()) || (coupon.usageLimit != null && Number(coupon.usedCount ?? 0) + Number(coupon.reservedCount ?? 0) >= coupon.usageLimit)) throw new HttpError(422, "Coupon is not available", "COUPON_INVALID");
    if (subtotalPaise < coupon.minCartPaise) throw new HttpError(422, "Cart value does not meet the coupon minimum", "COUPON_MINIMUM_NOT_MET");
    discountPaise = coupon.discountType === "FLAT" ? Number(coupon.value) : Math.round(subtotalPaise * Number(coupon.value) / 100);
    if (coupon.maxDiscountPaise != null) discountPaise = Math.min(discountPaise, Number(coupon.maxDiscountPaise));
    discountPaise = Math.min(discountPaise, subtotalPaise);
  }
  const pricing = await quoteFoodPricing(distanceKm, subtotalPaise);
  const payablePaise = subtotalPaise - discountPaise + pricing.customerDeliveryChargePaise;
  if (payablePaise <= 0) throw new HttpError(422, "The payable amount must be greater than zero", "INVALID_ORDER_TOTAL");
  const discountFundingSource = coupon ? (coupon.discountFundingSource ?? "PLATFORM") : "NONE";
  const restaurantFundedDiscountPaise = discountFundingSource === "RESTAURANT" ? discountPaise : 0;
  return { address, outlet, restaurant, distanceKm, items, subtotalPaise, discountPaise, discountFundingSource, restaurantFundedDiscountPaise, coupon, pricing, payablePaise };
}

export async function createFoodOrder(input: { customerId: string; outletId: string; addressId: string; items: Array<{ menuItemId: string; quantity: number; instructions?: string; options?: string[] }>; couponCode?: string; specialInstructions?: string; idempotencyKey: string }) {
  const idem = input.idempotencyKey.trim();
  if (idem.length < 8 || idem.length > 120) throw new HttpError(400, "A valid Idempotency-Key header is required", "IDEMPOTENCY_KEY_REQUIRED");
  const prior = await FoodOrder.findOne({ customerId: input.customerId, idempotencyKey: idem });
  if (prior) {
    const payment = prior.paymentId ? await Payment.findById(prior.paymentId) : null;
    const gateway = payment && payment.status !== "CAPTURED" && prior.orderStatus === "PAYMENT_PENDING"
      ? await createGatewayOrder(String(payment._id), payment.amountPaise, prior.orderNumber, { orderId: String(prior._id), orderNumber: prior.orderNumber })
      : null;
    return { order: prior, payment: payment ? await Payment.findById(payment._id) : null, gateway, reused: true };
  }
  const quote = await quoteFoodOrder(input);
  const pickupCode = crypto.randomInt(0, 10000).toString().padStart(4, "0");
  const pickupCodeHash = hashOtp(input.customerId, "FOOD_PICKUP", pickupCode);
  let orderId: any;
  let createdInThisRequest = true;
  try {
    orderId = await inTransaction(async (session) => {
    const existing = await FoodOrder.findOne({ customerId: input.customerId, idempotencyKey: idem }).session(session);
    if (existing) return existing._id;
    if (quote.coupon) {
      const quotaFilter: any = { _id: quote.coupon._id, active: true };
      if (quote.coupon.usageLimit != null) quotaFilter.$expr = { $lt: [{ $add: ["$usedCount", { $ifNull: ["$reservedCount", 0] }] }, quote.coupon.usageLimit] };
      const reservation = await Coupon.updateOne(quotaFilter, { $inc: { reservedCount: 1 } }, { session });
      if (reservation.modifiedCount !== 1) throw new HttpError(409, "Coupon usage limit has been reached", "COUPON_LIMIT_REACHED");
    }
    const orderNumber = createOrderNumber();
    const created = await FoodOrder.create([{
      orderNumber, customerId: input.customerId, restaurantId: quote.restaurant._id, outletId: quote.outlet._id,
      outletSnapshot: { restaurantName: quote.restaurant.name, outletName: quote.outlet.name, address: quote.outlet.address, latitude: quote.outlet.latitude, longitude: quote.outlet.longitude },
      customerAddressSnapshot: { label: quote.address.label, addressLine: quote.address.addressLine, latitude: quote.address.latitude, longitude: quote.address.longitude, contactName: quote.address.contactName, contactPhone: quote.address.contactPhone },
      items: quote.items, specialInstructions: String(input.specialInstructions ?? "").slice(0, 500), couponCode: quote.coupon?.code ?? null,
      subtotalPaise: quote.subtotalPaise, discountPaise: quote.discountPaise, discountFundingSource: quote.discountFundingSource,
      restaurantFundedDiscountPaise: quote.restaurantFundedDiscountPaise, customerDeliveryChargePaise: quote.pricing.customerDeliveryChargePaise,
      payablePaise: quote.payablePaise, parcelFarePaise: quote.pricing.parcelFarePaise, captainCollectionPaise: quote.pricing.captainCollectionPaise,
      parcelDistanceKm: quote.distanceKm, pricingSnapshot: quote.pricing, orderStatus: "PAYMENT_PENDING", paymentStatus: "PENDING", paymentMethod: "RAZORPAY",
      pickupCodeHash, idempotencyKey: idem,
    }], { session });
    const order = created[0];
    if (!order) throw new HttpError(500, "Food order could not be created", "ORDER_CREATION_FAILED");
    const paymentRows = await Payment.create([{
      ownerType: "FOOD_ORDER", ownerId: order._id, customerId: input.customerId, amountPaise: quote.payablePaise,
      idempotencyKey: `FOOD:${idem}`, status: "CREATED",
    }], { session });
    const payment = paymentRows[0];
    if (!payment) throw new HttpError(500, "Payment record could not be created", "PAYMENT_CREATION_FAILED");
    order.paymentId = payment._id;
    await order.save({ session });
    if (quote.coupon) {
      await CouponReservation.create([{
        couponId: quote.coupon._id, orderId: order._id, paymentId: payment._id,
        status: "RESERVED", expiresAt: new Date(Date.now() + 30 * 60_000),
      }], { session });
      await DurableJob.updateOne({ key: `coupon-reservation-recovery:${String(order._id)}` }, {
        $setOnInsert: { type: "RELEASE_COUPON_RESERVATION", key: `coupon-reservation-recovery:${String(order._id)}`,
          payload: { orderId: String(order._id) }, dueAt: new Date(Date.now() + 30 * 60_000), status: "PENDING" }
      }, { upsert: true, session });
    }
      return order._id;
    });
  } catch (error: any) {
    if (error?.code !== 11000) throw error;
    const concurrentWinner = await FoodOrder.findOne({ customerId: input.customerId, idempotencyKey: idem }).select("_id").lean();
    if (!concurrentWinner) throw error;
    orderId = concurrentWinner._id;
    createdInThisRequest = false;
  }

  const order = await FoodOrder.findById(orderId);
  if (!order) throw new HttpError(500, "Unable to retrieve created order", "ORDER_CREATION_FAILED");
  const payment = order.paymentId ? await Payment.findById(order.paymentId) : null;
  if (!payment) throw new HttpError(500, "Payment record was not created", "PAYMENT_CREATION_FAILED");
  let gateway = null;
  try { gateway = await createGatewayOrder(String(payment._id), payment.amountPaise, order.orderNumber, { orderId: String(order._id), orderNumber: order.orderNumber }); }
  catch (error) {
    // Leave the order in PAYMENT_PENDING; it is not actionable at the restaurant until a verified capture.
    throw error;
  }
  return { order, payment: await Payment.findById(payment._id), gateway, ...(createdInThisRequest ? { pickupCode } : {}), reused: !createdInThisRequest };
}

export async function markFoodPaymentCaptured(paymentId: string, gatewayPaymentId: string) {
  await inTransaction(async (session) => {
    const payment = await Payment.findById(paymentId).session(session);
    if (!payment) throw new HttpError(404, "Payment not found", "PAYMENT_NOT_FOUND");
    if (["CAPTURED", "REFUND_PENDING", "PARTIALLY_REFUNDED", "REFUNDED"].includes(payment.status)) {
      if (payment.gatewayPaymentId && payment.gatewayPaymentId !== gatewayPaymentId) throw new HttpError(409, "A different gateway payment is already linked to this record", "GATEWAY_PAYMENT_MISMATCH");
      return;
    }
    if (payment.ownerType === "RIDE") {
      // Acknowledge obsolete Ride gateway records without changing their state.
      // New Bike Ride payments are direct Cash/UPI and never enter this flow.
      return;
    }
    payment.status = "CAPTURED"; payment.gatewayPaymentId = gatewayPaymentId; payment.capturedAt = new Date(); await payment.save({ session });
    const order = await FoodOrder.findOne({ _id: payment.ownerId, paymentStatus: { $in: ["PENDING", "FAILED"] } }).session(session);
    if (order) {
      const wasAwaitingCheckout = order.orderStatus === "PAYMENT_PENDING";
      order.paymentStatus = "PAID";
      if (wasAwaitingCheckout) order.orderStatus = "PLACED";
      else if (["CANCELLED", "REJECTED", "FAILED"].includes(order.orderStatus)) {
        order.settlementResolutionStatus = "ON_HOLD";
        order.settlementResolutionNote = "Payment was captured after the order became terminal; manual resolution is required.";
      }
      await order.save({ session });
      const reservation = await CouponReservation.findOne({ orderId: order._id, status: { $in: ["RESERVED", "RELEASED"] } }).session(session);
      if (reservation) {
        const wasReserved = reservation.status === "RESERVED";
        const consumed = await CouponReservation.updateOne({ _id: reservation._id, status: reservation.status }, { $set: { status: "CONSUMED", consumedAt: new Date() } }, { session });
        if (consumed.modifiedCount === 1) {
          // If a provider capture webhook races after a timeout/release decision,
          // honour the verified paid order: consume usage, reducing reservedCount
          // only when this reservation was still active.
          const quotaUpdate = wasReserved
            ? await Coupon.updateOne({ _id: reservation.couponId, reservedCount: { $gt: 0 } }, { $inc: { reservedCount: -1, usedCount: 1 } }, { session })
            : await Coupon.updateOne({ _id: reservation.couponId }, { $inc: { usedCount: 1 } }, { session });
          if (quotaUpdate.modifiedCount !== 1) throw new HttpError(409, "Coupon reservation accounting is inconsistent", "COUPON_RESERVATION_MISMATCH");
        }
      }
      if (wasAwaitingCheckout) {
        order.alertEventVersion = Math.max(1, Number(order.alertEventVersion ?? 0));
        await order.save({ session });
        await insertOrderAlertEvent(order, "NEW_ORDER", order.alertEventVersion, session);
      }
      if (Number(order.customerDeliveryChargePaise ?? 0) > 0) {
        await RestaurantLedgerEntry.create([{
          operationKey: `food-payment:${String(payment._id)}:delivery-charge-credit`, eventType: "CUSTOMER_DELIVERY_CHARGE_CREDIT",
          restaurantId: order.restaurantId, outletId: order.outletId, foodOrderId: order._id, paymentId: payment._id,
          amountPaise: order.customerDeliveryChargePaise, parcelFarePaise: order.parcelFarePaise,
          customerDeliveryChargePaise: order.customerDeliveryChargePaise, captainCollectionPaise: order.captainCollectionPaise,
          customerPaymentConfirmedAt: payment.capturedAt, merchantCreditStatus: "NOT_ROUTED",
        }], { session });
      }
    }
  });
}

export async function releaseCouponReservationForOrder(orderId: string, session?: any) {
  const reservation = await CouponReservation.findOneAndUpdate({ orderId, status: "RESERVED" }, { $set: { status: "RELEASED", releasedAt: new Date() } }, { new: true, session });
  if (!reservation) return false;
  const couponUpdate = await Coupon.updateOne({ _id: reservation.couponId, reservedCount: { $gt: 0 } }, { $inc: { reservedCount: -1 } }, { session });
  if (couponUpdate.modifiedCount !== 1) throw new HttpError(409, "Coupon reservation accounting is inconsistent", "COUPON_RESERVATION_MISMATCH");
  return true;
}

export async function markFoodPaymentFailed(paymentId: string, reason?: string) {
  await inTransaction(async session => {
    // A delayed failure event must never downgrade a payment already confirmed as captured.
    const existingPayment = await Payment.findById(paymentId).session(session);
    if (existingPayment?.ownerType === "RIDE") return;
    const payment = await Payment.findOneAndUpdate({ _id: paymentId, ownerType: "FOOD_ORDER", status: { $in: ["CREATED", "PENDING"] } }, { $set: { status: "FAILED", failureReason: String(reason ?? "Payment failed").slice(0, 250) } }, { new: true, session });
    if (payment?.ownerType === "FOOD_ORDER") {
      const order = await FoodOrder.findOne({ _id: payment.ownerId, paymentStatus: { $in: ["PENDING", "FAILED"] } }).session(session);
      if (order) {
        order.paymentStatus = "FAILED";
        if (order.orderStatus === "PAYMENT_PENDING") order.orderStatus = "FAILED";
        await order.save({ session });
        await releaseCouponReservationForOrder(String(order._id), session);
      }
    }
  });
}

export async function rotateFoodHandoverCode(orderId: string, customerId: string) {
  const current = await FoodOrder.findOne({ _id: orderId, customerId, paymentStatus: "PAID", orderStatus: { $in: ["PLACED", "ACCEPTED", "PREPARING", "READY", "DELIVERY_JOB_CREATED", "OUT_FOR_DELIVERY"] } });
  if (!current) throw new HttpError(409, "This order is not eligible for a handover code", "HANDOVER_CODE_UNAVAILABLE");
  const now = new Date();
  if (current.pickupCodeRotatedAt && now.getTime() - current.pickupCodeRotatedAt.getTime() < 30_000) {
    throw new HttpError(429, "Please wait before requesting another handover code", "HANDOVER_CODE_COOLDOWN", { retryAfterSeconds: Math.ceil((30_000 - (now.getTime() - current.pickupCodeRotatedAt.getTime())) / 1000) });
  }
  const code = secureCode();
  const changed = await FoodOrder.findOneAndUpdate(
    { _id: current._id, customerId, paymentStatus: "PAID", orderStatus: current.orderStatus, pickupCodeRotatedAt: current.pickupCodeRotatedAt ?? null },
    { $set: { pickupCodeHash: hashOtp(customerId, "FOOD_PICKUP", code), pickupCodeAttempts: 0, pickupCodeVerifiedAt: null, pickupCodeRotatedAt: now } },
    { new: true },
  );
  if (!changed) throw new HttpError(409, "Order changed while refreshing the handover code", "HANDOVER_CODE_CONFLICT");
  return { pickupCode: code, refreshedAt: now.toISOString() };
}

export async function markFoodOrderReady(orderId: string, outletId: string, staffId: string) {
  return inTransaction(async (session) => {
    const order = await FoodOrder.findOne({ _id: orderId, outletId, paymentStatus: "PAID" }).session(session);
    if (!order) throw new HttpError(404, "Paid order not found for this outlet", "ORDER_NOT_FOUND");
    if (["DELIVERY_JOB_CREATED", "OUT_FOR_DELIVERY", "DELIVERED", "COMPLETED"].includes(order.orderStatus)) return order;
    if (order.orderStatus !== "READY") {
      if (!["ACCEPTED", "PREPARING"].includes(order.orderStatus)) throw new HttpError(409, "Order cannot be marked ready from its current state", "INVALID_ORDER_TRANSITION");
      const now = new Date();
      order.orderStatus = "READY";
      order.readyAt = now;
      order.dispatchAt = new Date(now.getTime() + 30_000);
      order.readyBy = staffId as any;
      await order.save({ session });
    }
    const readyAt = order.readyAt ?? new Date();
    await DurableJob.updateOne(
      { key: `food-delivery:${String(order._id)}` },
      { $setOnInsert: { type: "CREATE_FOOD_DELIVERY", key: `food-delivery:${String(order._id)}`, payload: { orderId: String(order._id) }, dueAt: new Date(readyAt.getTime() + 30_000), status: "PENDING" } },
      { upsert: true, session },
    );
    return order;
  });
}

export async function transitionFoodOrder(orderId: string, allowed: string[], next: string, update: Record<string, unknown> = {}) {
  const order = await FoodOrder.findOneAndUpdate({ _id: orderId, orderStatus: { $in: allowed }, paymentStatus: "PAID" }, { $set: { orderStatus: next, ...update } }, { new: true });
  if (!order) throw new HttpError(409, "Order status changed or the requested transition is not allowed", "INVALID_ORDER_TRANSITION");
  return order;
}


/**
 * Durable coupon reservation recovery. A reservation is released only after a
 * terminal provider outcome or an order that never reached the gateway. Unknown
 * provider outcomes stay reserved and are retried; timeout is not proof of failure.
 */
export async function reconcileCouponReservation(orderId: string): Promise<"DONE" | "DEFER"> {
  const reservation = await CouponReservation.findOne({ orderId, status: "RESERVED" });
  if (!reservation) return "DONE";
  const order = await FoodOrder.findById(orderId).select("orderStatus paymentStatus");
  const payment = await Payment.findById(reservation.paymentId);
  if (!order || !payment) return "DEFER";
  if (payment.status === "CAPTURED") return "DONE";
  if (mayReleaseCouponReservation({
    orderStatus: order.orderStatus,
    paymentStatus: payment.status,
    gatewayOrderState: String(payment.gatewayOrderCreateState ?? "IDLE"),
    hasGatewayOrder: Boolean(payment.gatewayOrderId),
    hasQrCode: Boolean(payment.qrCodeId),
  })) {
    await releaseCouponReservationForOrder(orderId);
    return "DONE";
  }
  const { reconcilePendingGatewayPayment } = await import("./razorpay.service.js");
  const provider = await reconcilePendingGatewayPayment(String(payment._id));
  if (provider.state === "CAPTURED") {
    await markFoodPaymentCaptured(String(payment._id), provider.gatewayPaymentId);
    return "DONE";
  }
  if (provider.state === "FAILED") {
    await markFoodPaymentFailed(String(payment._id), "Razorpay confirmed that the payment resource is closed or failed");
    return "DONE";
  }
  if (mayExpireUnpaidCouponReservation({ orderStatus: order.orderStatus, paymentStatus: payment.status, providerState: provider.state, expiresAt: reservation.expiresAt })) {
    // Expire the local checkout only after a successful provider reconciliation
    // proves that no payment has been captured. Unknown/provider-outage results
    // remain reserved. A later capture is still accepted as a terminal manual hold.
    await inTransaction(async session => {
      const currentPayment = await Payment.findOne({ _id: payment._id, status: { $in: ["CREATED", "PENDING"] } }).session(session);
      const currentOrder = await FoodOrder.findOne({ _id: orderId, paymentStatus: { $in: ["PENDING", "FAILED"] }, orderStatus: { $in: ["PAYMENT_PENDING", "CANCELLED", "REJECTED", "FAILED"] } }).session(session);
      if (!currentPayment || !currentOrder) return;
      if (currentOrder.orderStatus === "PAYMENT_PENDING") {
        currentOrder.orderStatus = "FAILED";
        await currentOrder.save({ session });
      }
      await releaseCouponReservationForOrder(orderId, session);
    });
    return "DONE";
  }
  return "DEFER";
}
