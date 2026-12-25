import { Router } from "express";
import { z } from "zod";
import { authenticate, authorize } from "../middleware/auth.js";
import { requireCustomer, requireRestaurantOutlet } from "../middleware/principal.js";
import { asyncHandler, ok, routeParam } from "../lib/http.js";
import { HttpError } from "../lib/errors.js";
import { CustomerAddress, FoodOrder, Payment, Refund, DurableJob, DeliveryJob, CaptainCollection } from "../models/index.js";
import { releaseCouponReservationForOrder, createFoodOrder, quoteFoodOrder, transitionFoodOrder, markFoodOrderReady, rotateFoodHandoverCode } from "../services/foodOrder.service.js";
import { enqueueOrderAlert } from "../services/orderAlert.service.js";
import { requireOutletByAuth } from "../middleware/principal.js";

const router = Router();
router.post("/orders/quote", authenticate, authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  const body = z.object({ outletId: z.string(), addressId: z.string(), items: z.array(z.object({ menuItemId: z.string(), quantity: z.number().int(), instructions: z.string().optional(), options: z.array(z.string()).optional() })).min(1), couponCode: z.string().optional() }).parse(req.body);
  const quote = await quoteFoodOrder({ ...body, customerId: String(customer._id) });
  ok(res, { outlet: { restaurantName: quote.restaurant.name, outletName: quote.outlet.name, outletId: String(quote.outlet._id) }, distanceKm: Number(quote.distanceKm.toFixed(3)), items: quote.items, subtotalPaise: quote.subtotalPaise, discountPaise: quote.discountPaise, customerDeliveryChargePaise: quote.pricing.customerDeliveryChargePaise, parcelFarePaise: quote.pricing.parcelFarePaise, captainCollectionPaise: quote.pricing.captainCollectionPaise, payablePaise: quote.payablePaise, pricingSnapshot: quote.pricing });
}));
router.post("/orders/customer", authenticate, authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  const body = z.object({ outletId: z.string(), addressId: z.string(), items: z.array(z.object({ menuItemId: z.string(), quantity: z.number().int(), instructions: z.string().optional(), options: z.array(z.string()).optional() })).min(1), couponCode: z.string().optional(), specialInstructions: z.string().max(500).optional() }).parse(req.body);
  const idempotencyKey = String(req.header("Idempotency-Key") ?? "");
  const result = await createFoodOrder({ ...body, customerId: String(customer._id), idempotencyKey });
  ok(res, { order: result.order, payment: result.payment, gateway: result.gateway, ...( "pickupCode" in result && result.pickupCode ? { pickupCode: result.pickupCode } : {}), reused: result.reused }, result.reused ? 200 : 201);
}));
router.get("/orders/customer", authenticate, authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  const orders = await FoodOrder.find({ customerId: customer._id }).sort({ createdAt: -1 }).limit(50).lean();
  ok(res, orders);
}));
router.post("/orders/customer/:orderId/handover-code", authenticate, authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  ok(res, await rotateFoodHandoverCode(routeParam(req, "orderId"), String(customer._id)));
}));
router.get("/orders/customer/:orderId", authenticate, authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  const order = await FoodOrder.findOne({ _id: routeParam(req, "orderId"), customerId: customer._id }).lean();
  if (!order) throw new HttpError(404, "Order not found", "ORDER_NOT_FOUND");
  const [payment, delivery, outlet] = await Promise.all([Payment.findById(order.paymentId).lean(), DeliveryJob.findOne({ foodOrderId: order._id }).populate("captainId", "name photoUrl rating phone upiId location locationUpdatedAt").lean(), (await import("../models/index.js")).RestaurantOutlet.findById(order.outletId).select("name address supportPhone whatsappNumber latitude longitude").lean()]);
  ok(res, { ...order, payment, delivery, restaurantContact: outlet ? { outletName: outlet.name, address: outlet.address, phone: outlet.supportPhone, whatsapp: outlet.whatsappNumber } : null });
}));
router.post("/orders/customer/:orderId/cancel", authenticate, authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  const body = z.object({ reason: z.string().min(2).max(300) }).parse(req.body);
  const order = await FoodOrder.findOne({ _id: routeParam(req, "orderId"), customerId: customer._id });
  if (!order) throw new HttpError(404, "Order not found", "ORDER_NOT_FOUND");
  if (!["PAYMENT_PENDING", "PLACED", "ACCEPTED"].includes(order.orderStatus)) throw new HttpError(409, "This order can no longer be cancelled from the customer app", "ORDER_NOT_CANCELLABLE");
  const wasPaid = order.paymentStatus === "PAID";
  order.orderStatus = "CANCELLED";
  order.cancellation = { reason: body.reason, cancelledBy: customer._id, cancelledAt: new Date() } as any;
  if (wasPaid) {
    order.settlementResolutionStatus = "ON_HOLD";
    order.settlementResolutionNote = "Customer cancellation requires manual restaurant/payment resolution.";
  }
  await order.save();
  const delivery = await DeliveryJob.findOne({ foodOrderId: order._id });
  if (delivery && ["SEARCHING_CAPTAIN", "CAPTAIN_ASSIGNED", "CAPTAIN_ARRIVING", "ARRIVED_AT_RESTAURANT"].includes(delivery.status)) { delivery.status = "CANCELLED"; await delivery.save(); }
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
  const { outlet } = await requireRestaurantOutlet(req);
  const statuses = String(req.query.status ?? "").split(",").filter(Boolean);
  const query: Record<string, unknown> = { outletId: outlet._id, paymentStatus: "PAID" };
  if (statuses.length) query.orderStatus = { $in: statuses };
  const orders = await FoodOrder.find(query).sort({ createdAt: -1 }).limit(100).lean();
  ok(res, orders);
}));
router.get("/restaurant/pending-order-alerts", authenticate, authorize("RESTAURANT_OWNER", "RESTAURANT_MANAGER"), asyncHandler(async (req, res) => {
  const { outlet } = await requireRestaurantOutlet(req);
  const orders = await FoodOrder.find({ outletId: outlet._id, orderStatus: "PLACED", paymentStatus: "PAID" }).select("_id orderNumber outletId createdAt").sort({ createdAt: 1 }).lean();
  ok(res, { orderIds: orders.map((o) => String(o._id)), orders });
}));
router.get("/restaurant/orders/:orderId", authenticate, authorize("RESTAURANT_OWNER", "RESTAURANT_MANAGER"), asyncHandler(async (req, res) => {
  const { outlet } = await requireRestaurantOutlet(req);
  const order = await FoodOrder.findOne({ _id: routeParam(req, "orderId"), outletId: outlet._id, paymentStatus: "PAID" }).lean();
  if (!order) throw new HttpError(404, "Order not found for this outlet", "ORDER_NOT_FOUND");
  const delivery = await DeliveryJob.findOne({ foodOrderId: order._id }).lean();
  ok(res, { ...order, delivery });
}));
router.post("/restaurant/orders/:orderId/accept", authenticate, authorize("RESTAURANT_OWNER", "RESTAURANT_MANAGER"), asyncHandler(async (req, res) => {
  const { staff, outlet } = await requireRestaurantOutlet(req);
  const scoped = await FoodOrder.findOne({ _id: routeParam(req, "orderId"), outletId: outlet._id, paymentStatus: "PAID" });
  if (!scoped) throw new HttpError(404, "Order not found for this outlet", "ORDER_NOT_FOUND");
  const order = await transitionFoodOrder(routeParam(req, "orderId"), ["PLACED"], "ACCEPTED", { acceptedBy: staff._id, acceptedAt: new Date() });
  await enqueueOrderAlert(order, "ORDER_ACCEPTED", 2);
  ok(res, order);
}));
router.post("/restaurant/orders/:orderId/preparing", authenticate, authorize("RESTAURANT_OWNER", "RESTAURANT_MANAGER"), asyncHandler(async (req, res) => {
  const { outlet } = await requireRestaurantOutlet(req);
  const order = await FoodOrder.findOne({ _id: routeParam(req, "orderId"), outletId: outlet._id });
  if (!order) throw new HttpError(404, "Order not found", "ORDER_NOT_FOUND");
  ok(res, await transitionFoodOrder(String(order._id), ["ACCEPTED"], "PREPARING"));
}));
router.post("/restaurant/orders/:orderId/ready", authenticate, authorize("RESTAURANT_OWNER", "RESTAURANT_MANAGER"), asyncHandler(async (req, res) => {
  const { outlet } = await requireRestaurantOutlet(req);
  const order = await markFoodOrderReady(routeParam(req, "orderId"), String(outlet._id), String((req as any).auth?.principalId ?? ""));
  ok(res, order);
}));
router.post("/restaurant/orders/:orderId/reject", authenticate, authorize("RESTAURANT_OWNER", "RESTAURANT_MANAGER"), asyncHandler(async (req, res) => {
  const { staff, outlet } = await requireRestaurantOutlet(req);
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
  const { outlet } = await requireRestaurantOutlet(req);
  const job = await DeliveryJob.findOne({ _id: routeParam(req, "jobId"), outletId: outlet._id }).lean();
  if (!job) throw new HttpError(404, "Delivery job not found", "DELIVERY_JOB_NOT_FOUND");
  const collection = await CaptainCollection.findOne({ deliveryJobId: job._id }).lean();
  ok(res, { ...job, collection });
}));
router.post("/restaurant/delivery-jobs/:jobId/collection-confirm", authenticate, authorize("RESTAURANT_OWNER", "RESTAURANT_MANAGER"), asyncHandler(async (req, res) => {
  const { outlet } = await requireRestaurantOutlet(req);
  const body = z.object({ amountPaise: z.number().int().nonnegative() }).parse(req.body);
  const { confirmRestaurantCollection } = await import("../services/delivery.service.js");
  ok(res, await confirmRestaurantCollection(routeParam(req, "jobId"), String(outlet._id), body.amountPaise));
}));

export default router;
