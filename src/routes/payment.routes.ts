import { Router } from "express";
import { z } from "zod";
import { authenticate } from "../middleware/auth.js";
import { requireCustomer, requireAdmin } from "../middleware/principal.js";
import { asyncHandler, ok, routeParam } from "../lib/http.js";
import { HttpError } from "../lib/errors.js";
import { holdIncentivesForRefund, resolveIncentivesForRefund } from "../services/incentive.service.js";
import { Payment, FoodOrder, Refund, PaymentWebhookEvent } from "../models/index.js";
import { inTransaction } from "../lib/transaction.js";
import { verifyGatewaySignature, createGatewayQr } from "../services/razorpay.service.js";
import { markFoodPaymentCaptured, markFoodPaymentFailed } from "../services/foodOrder.service.js";
import { verifyHmac, sha256 } from "../lib/crypto.js";
import { env } from "../config/env.js";
import { getGatewayPaymentStatusAfterRefund, getRemainingRefundablePaise, normalizeCustomerRefundReason, buildCustomerRefundRequestFingerprint, isSameCustomerRefundRequestReplay, customerRefundRejectedBeforeCreateOutcome, customerRefundIdempotencyConflictOutcome } from "../lib/manualRestaurantRefundPolicy.js";

const router = Router();
router.post("/payments/razorpay/verify", authenticate, asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  const body = z.object({ paymentId: z.string(), razorpay_order_id: z.string(), razorpay_payment_id: z.string(), razorpay_signature: z.string() }).parse(req.body);
  const payment = await Payment.findOne({ _id: body.paymentId, customerId: customer._id });
  if (!payment || payment.ownerType !== "FOOD_ORDER") throw new HttpError(404, "Food Order payment not found", "PAYMENT_NOT_FOUND");
  if (payment.gatewayOrderId !== body.razorpay_order_id) throw new HttpError(400, "Razorpay order does not match this payment", "PAYMENT_ORDER_MISMATCH");
  const gatewayPayment = await verifyGatewaySignature(body.razorpay_order_id, body.razorpay_payment_id, body.razorpay_signature);
  if (gatewayPayment.order_id !== body.razorpay_order_id || gatewayPayment.amount !== payment.amountPaise || gatewayPayment.status !== "captured") {
    throw new HttpError(409, "Gateway has not confirmed a captured payment", "PAYMENT_NOT_CAPTURED");
  }
  await markFoodPaymentCaptured(String(payment._id), body.razorpay_payment_id);
  ok(res, { verified: true, payment: await Payment.findById(payment._id) });
}));

router.post("/payments/:paymentId/qr", authenticate, asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  const payment = await Payment.findOne({ _id: routeParam(req, "paymentId"), customerId: customer._id });
  if (!payment || payment.ownerType !== "FOOD_ORDER") throw new HttpError(404, "Food Order payment not found", "PAYMENT_NOT_FOUND");
  ok(res, await createGatewayQr(String(payment._id)));
}));
router.get("/payments/:paymentId", authenticate, asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  const payment = await Payment.findOne({ _id: routeParam(req, "paymentId"), customerId: customer._id, ownerType: "FOOD_ORDER" });
  if (!payment) throw new HttpError(404, "Food Order payment not found", "PAYMENT_NOT_FOUND");
  ok(res, payment);
}));

router.post("/razorpay/webhook", asyncHandler(async (req, res) => {
  const raw = (req as typeof req & { rawBody?: Buffer }).rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}));
  const signature = String(req.header("x-razorpay-signature") ?? "");
  if (!env.razorpayWebhookSecret || !verifyHmac(env.razorpayWebhookSecret, raw, signature)) throw new HttpError(401, "Invalid Razorpay webhook signature", "INVALID_WEBHOOK_SIGNATURE");
  const eventId = String(req.header("x-razorpay-event-id") ?? sha256(raw.toString("utf8")));
  const eventType = String(req.body?.event ?? "");
  const already = await PaymentWebhookEvent.findOne({ provider: "RAZORPAY", eventId });
  if (already) return ok(res, { received: true, duplicate: true });
  const paymentEntity = req.body?.payload?.payment?.entity;
  const refundEntity = req.body?.payload?.refund?.entity;
  if (eventType === "payment.captured" && paymentEntity?.id && paymentEntity?.order_id) {
    const payment = await Payment.findOne({ gatewayOrderId: String(paymentEntity.order_id) });
    if (payment && Number(paymentEntity.amount) === payment.amountPaise && paymentEntity.currency === "INR" && paymentEntity.status === "captured") await markFoodPaymentCaptured(String(payment._id), String(paymentEntity.id));
  } else if (eventType === "qr_code.credited" && paymentEntity?.id) {
    // Razorpay QR credits do not carry a Razorpay order_id; bind the captured payment to our unique QR record.
    const qrId = String(req.body?.payload?.qr_code?.entity?.id ?? "");
    const payment = qrId ? await Payment.findOne({ qrCodeId: qrId }) : null;
    if (payment && Number(paymentEntity.amount) === payment.amountPaise && paymentEntity.currency === "INR" && paymentEntity.status === "captured") {
      await markFoodPaymentCaptured(String(payment._id), String(paymentEntity.id));
    }
  } else if (eventType === "payment.failed" && paymentEntity?.order_id) {
    const payment = await Payment.findOne({ gatewayOrderId: String(paymentEntity.order_id) });
    if (payment) await markFoodPaymentFailed(String(payment._id), String(paymentEntity.error_description ?? "Payment failed"));
  } else if (eventType === "qr_code.closed") {
    const qrId = String(req.body?.payload?.qr_code?.entity?.id ?? "");
    const payment = qrId ? await Payment.findOne({ qrCodeId: qrId }) : null;
    if (payment) await markFoodPaymentFailed(String(payment._id), "Razorpay QR was closed or expired before payment capture");
  } else if ((eventType === "refund.processed" || eventType === "refund.failed") && refundEntity?.id) {
    // Razorpay can deliver a refund webhook before the API response has been persisted.
    const refundIdFromNotes = String(refundEntity.notes?.refundId ?? "");
    let refund = await Refund.findOne({ $or: [{ gatewayRefundId: String(refundEntity.id) }, ...(refundIdFromNotes ? [{ _id: refundIdFromNotes }] : [])] });
    if (!refund && refundEntity.payment_id) {
      // A refund performed manually in the Razorpay dashboard may not contain our notes.
      // It may be matched only when exactly one approved request has the same payment and amount.
      const gatewayPayment = await Payment.findOne({ gatewayPaymentId: String(refundEntity.payment_id) }).select("_id").lean();
      if (gatewayPayment) {
        const candidates = await Refund.find({ paymentId: gatewayPayment._id, amountPaise: Number(refundEntity.amount), status: "APPROVED", refundMethod: { $ne: "MANUAL_RESTAURANT" } }).limit(2);
        const [candidate] = candidates;
        if (candidates.length > 1) throw new HttpError(409, "Multiple approved refund requests match this gateway event; manual reconciliation is required", "REFUND_MAPPING_AMBIGUOUS");
        if (candidate) refund = candidate;
      }
    }
    if (!refund) throw new HttpError(409, "Refund event is not mapped to a ByLoop refund request yet", "REFUND_MAPPING_PENDING");
    if (Number(refundEntity.amount) !== refund.amountPaise) throw new HttpError(409, "Razorpay refund amount does not match the request", "REFUND_AMOUNT_MISMATCH");
    if (!refund.gatewayRefundId || refund.gatewayRefundId === String(refundEntity.id)) {
      const nextStatus = eventType === "refund.processed" ? "REFUNDED" : "REFUND_FAILED";
      const refundPayment = await Payment.findById(refund.paymentId);
      if (!refundPayment || (refundEntity.payment_id && String(refundEntity.payment_id) !== String(refundPayment.gatewayPaymentId))) {
        throw new HttpError(409, "Razorpay refund payment reference does not match", "REFUND_PAYMENT_MISMATCH");
      }
      let rankingRefreshOrderId: string | null = null;
      await inTransaction(async session => {
        const claimed = await Refund.findOneAndUpdate(
          { _id: refund._id, status: { $in: ["APPROVED", "REFUND_PROCESSING"] }, amountPaise: Number(refundEntity.amount), refundMethod: { $ne: "MANUAL_RESTAURANT" } },
          { $set: { status: nextStatus, refundMethod: "GATEWAY", gatewayRefundId: String(refundEntity.id) } },
          { new: true, session },
        );
        if (!claimed) return;
        rankingRefreshOrderId = String(claimed.orderId);
        const payment = await Payment.findById(claimed.paymentId).session(session);
        if (!payment) return;
        // Both provider-confirmed success and failure close the reservation. An
        // Admin approval alone never changes the captured Payment state.
        const reservationRelease = await Payment.updateOne(
          { _id: payment._id, refundReservedPaise: { $gte: claimed.amountPaise } },
          { $inc: { refundReservedPaise: -claimed.amountPaise } },
          { session },
        );
        if (reservationRelease.modifiedCount !== 1) throw new HttpError(409, "Refund reservation balance is inconsistent; manual reconciliation is required", "REFUND_RESERVATION_MISMATCH");
        const [gatewayCompleted, gatewayPendingCount] = await Promise.all([
          Refund.find({ paymentId: payment._id, status: "REFUNDED", refundMethod: { $ne: "MANUAL_RESTAURANT" } }).session(session).lean(),
          Refund.countDocuments({ paymentId: payment._id, status: { $in: ["REQUESTED", "UNDER_REVIEW", "APPROVED", "REFUND_PROCESSING"] }, refundMethod: { $ne: "MANUAL_RESTAURANT" } }).session(session),
        ]);
        const gatewayRefundedPaise = gatewayCompleted.reduce((sum, item: any) => sum + Number(item.amountPaise), 0);
        const gatewayStatus = getGatewayPaymentStatusAfterRefund({ capturedAmountPaise: Number(payment.amountPaise), gatewayRefundedPaise, pendingGatewayRefundCount: gatewayPendingCount });
        await Payment.updateOne({ _id: payment._id }, { $set: { status: gatewayStatus } }, { session });
        await FoodOrder.updateOne({ _id: claimed.orderId }, { $set: { paymentStatus: gatewayStatus === "REFUNDED" ? "REFUNDED" : gatewayStatus === "PARTIALLY_REFUNDED" ? "PARTIALLY_REFUNDED" : "PAID" } }, { session });
        if (nextStatus === "REFUNDED") {
          await resolveIncentivesForRefund(claimed.orderId, claimed._id, "REFUNDED", session);
        } else {
          await resolveIncentivesForRefund(claimed.orderId, claimed._id, "REJECTED_OR_FAILED", session);
        }
      });
      if (rankingRefreshOrderId) {
        const affectedOrder: any = await FoodOrder.findById(rankingRefreshOrderId).select("restaurantId").lean();
        if (affectedOrder?.restaurantId) {
          const { queueRestaurantRankingRefresh } = await import("../services/restaurantRanking.service.js");
          await queueRestaurantRankingRefresh("FOOD_ORDER_REFUND_STATUS_CHANGED", String(affectedOrder.restaurantId), String(refund._id));
        }
      }
    }
  }
  try {
    await PaymentWebhookEvent.create({ provider: "RAZORPAY", eventId, eventType, payloadHash: sha256(raw.toString("utf8")), processedAt: new Date() });
  } catch (error: any) {
    if (error?.code !== 11000) throw error;
    return ok(res, { received: true, duplicate: true });
  }
  ok(res, { received: true });
}));

router.get("/orders/customer/:orderId/refunds", authenticate, asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  const order = await FoodOrder.findOne({ _id: routeParam(req, "orderId"), customerId: customer._id }).select("_id").lean();
  if (!order) throw new HttpError(404, "Order not found", "ORDER_NOT_FOUND");
  ok(res, await Refund.find({ orderId: order._id, customerId: customer._id }).select("_id amountPaise reason status refundMethod manualRefundAmountPaise manualRefundConfirmedAt manualRefundExternalReference gatewayRefundId createdAt updatedAt").sort({ createdAt: -1 }).lean());
}));

router.post("/orders/customer/:orderId/refunds", authenticate, asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  const parsedBody = z.object({
    amountPaise: z.number().int().positive().optional(),
    reason: z.string().min(3).max(500),
    idempotencyKey: z.string().trim().min(8).max(120),
  }).safeParse(req.body);
  // Schema rejection occurs before the transaction and before any financial
  // reservation is attempted, so the client may safely replace this key.
  if (!parsedBody.success) {
    throw new HttpError(400, "The refund request is invalid", "REFUND_REQUEST_VALIDATION_FAILED", customerRefundRejectedBeforeCreateOutcome());
  }
  const body = parsedBody.data;
  const orderId = routeParam(req, "orderId");
  const reason = normalizeCustomerRefundReason(body.reason);
  if (reason.length < 3 || reason.length > 500) throw new HttpError(400, "Refund reason must contain between 3 and 500 characters", "REFUND_REASON_INVALID", customerRefundRejectedBeforeCreateOutcome());
  const requestType = body.amountPaise === undefined ? "FULL" as const : "PARTIAL" as const;
  const replayInput = { customerId: String(customer._id), orderId, ...(body.amountPaise === undefined ? {} : { amountPaise: body.amountPaise }), requestType, reason };
  const order = await FoodOrder.findOne({ _id: orderId, customerId: customer._id });
  if (!order) throw new HttpError(404, "Order not found", "ORDER_NOT_FOUND", customerRefundRejectedBeforeCreateOutcome());

  const resultForReplay = (prior: any) => {
    if (!isSameCustomerRefundRequestReplay(prior, replayInput)) {
      const belongsToThisCustomerAndOrder = String(prior?.customerId ?? "") === String(customer._id)
        && String(prior?.orderId ?? "") === orderId;
      throw new HttpError(
        409,
        "This idempotency key is already linked to another refund request. Refresh refund history and retry only the original request; do not submit a changed request with this key.",
        "IDEMPOTENCY_KEY_REUSED",
        customerRefundIdempotencyConflictOutcome(belongsToThisCustomerAndOrder ? {
          existingRequest: {
            refundId: String(prior._id), amountPaise: Number(prior.amountPaise),
            status: String(prior.status), reason: String(prior.reason ?? ""), createdAt: prior.createdAt,
          },
        } : undefined),
      );
    }
    return { refund: prior, reused: true };
  };

  let result: { refund: any; reused: boolean };
  try {
    result = await inTransaction(async session => {
      const prior = await Refund.findOne({ idempotencyKey: body.idempotencyKey }).session(session);
      if (prior) return resultForReplay(prior);

      const liveOrder = await FoodOrder.findOne({ _id: order._id, customerId: customer._id }).session(session);
      const livePayment = liveOrder?.paymentId ? await Payment.findById(liveOrder.paymentId).session(session) : null;
      if (!liveOrder || !livePayment || !livePayment.gatewayPaymentId || !["CAPTURED", "REFUND_PENDING", "PARTIALLY_REFUNDED"].includes(livePayment.status) || !["PAID", "PARTIALLY_REFUNDED"].includes(liveOrder.paymentStatus)) {
        throw new HttpError(409, "Only orders with an outstanding captured payment balance are eligible for refunds", "REFUND_NOT_ELIGIBLE", customerRefundRejectedBeforeCreateOutcome());
      }
      const completedRefunds = await Refund.find({ paymentId: livePayment._id, status: "REFUNDED" }).session(session).lean();
      const completedPaise = completedRefunds.reduce((sum: number, item: any) => sum + Number(item.amountPaise), 0);
      const reserved = Number(livePayment.refundReservedPaise ?? 0);
      const remaining = getRemainingRefundablePaise({ capturedAmountPaise: Number(livePayment.amountPaise), completedRefundPaise: completedPaise, reservedRefundPaise: reserved });
      const amount = body.amountPaise ?? remaining;
      if (amount <= 0 || amount > remaining) throw new HttpError(422, "Requested refund exceeds the remaining refundable amount", "REFUND_AMOUNT_INVALID", { ...customerRefundRejectedBeforeCreateOutcome(), remainingPaise: remaining });
      const requestFingerprint = buildCustomerRefundRequestFingerprint({
        customerId: String(customer._id), orderId: String(liveOrder._id), amountPaise: amount, requestType, reason,
      });
      const reserveFilter: any = { _id: livePayment._id };
      if (reserved === 0) reserveFilter.$or = [{ refundReservedPaise: 0 }, { refundReservedPaise: { $exists: false } }];
      else reserveFilter.refundReservedPaise = reserved;
      const reserve = await Payment.updateOne(reserveFilter, { $inc: { refundReservedPaise: amount } }, { session });
      if (reserve.modifiedCount !== 1) throw new HttpError(409, "Refund balance changed; refresh the order and correct the requested amount", "REFUND_BALANCE_CHANGED", customerRefundRejectedBeforeCreateOutcome());
      const [created] = await Refund.create([{
        orderId: liveOrder._id, paymentId: livePayment._id, customerId: customer._id,
        amountPaise: amount, reason, idempotencyKey: body.idempotencyKey, status: "REQUESTED",
        refundMethod: "MANUAL_RESTAURANT", requestType, requestFingerprint,
      }], { session });
      if (!created) throw new HttpError(500, "Refund request could not be created", "REFUND_CREATE_FAILED");
      await holdIncentivesForRefund(liveOrder._id, created._id, session);
      return { refund: created, reused: false };
    });
  } catch (error: any) {
    // The unique Refund.idempotencyKey index arbitrates concurrent identical submissions.
    // If another transaction won, return its record only after verifying the full request fingerprint.
    if (error?.code !== 11000) throw error;
    const prior = await Refund.findOne({ idempotencyKey: body.idempotencyKey });
    if (!prior) throw error;
    result = resultForReplay(prior);
  }

  const refund: any = result.refund;
  ok(res, {
    _id: String(refund._id), amountPaise: Number(refund.amountPaise), reason: refund.reason,
    status: refund.status, refundMethod: refund.refundMethod ?? null, createdAt: refund.createdAt,
    reused: result.reused,
  }, result.reused ? 200 : 201);
}));

router.post("/admin/refunds/:refundId/review", authenticate, asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req);
  const body = z.object({ decision: z.enum(["APPROVE_MANUAL_RESOLUTION", "REJECT"]), note: z.string().max(500).optional() }).parse(req.body);
  const existing = await Refund.findById(routeParam(req, "refundId"));
  if (!existing || !["REQUESTED", "UNDER_REVIEW"].includes(existing.status)) throw new HttpError(404, "Refund request not found or already reviewed", "REFUND_NOT_REVIEWABLE");
  const reviewed = await inTransaction(async session => {
    const claimed = await Refund.findOneAndUpdate(
      { _id: existing._id, status: { $in: ["REQUESTED", "UNDER_REVIEW"] } },
      { $set: { status: body.decision === "REJECT" ? "REJECTED" : "APPROVED", reviewNote: body.note ?? "", reviewedBy: admin._id, reviewedAt: new Date() } },
      { new: true, session },
    );
    if (!claimed) throw new HttpError(409, "Refund request was already reviewed", "REFUND_NOT_REVIEWABLE");
    if (body.decision === "REJECT") {
      const released = await Payment.updateOne(
        { _id: claimed.paymentId, refundReservedPaise: { $gte: claimed.amountPaise } },
        { $inc: { refundReservedPaise: -claimed.amountPaise } }, { session },
      );
      if (released.modifiedCount !== 1) throw new HttpError(409, "Refund request reservation is inconsistent", "REFUND_RESERVATION_MISMATCH");
      await resolveIncentivesForRefund(claimed.orderId, claimed._id, "REJECTED_OR_FAILED", session);
    }
    // APPROVED is only permission for the owner to resolve the request manually.
    // Keep its balance reserved so an independently initiated Razorpay Dashboard
    // refund can be reconciled. Approval itself never changes Payment.status.
    return claimed;
  });
  ok(res, { refund: reviewed, gatewayRefundInitiated: false, paymentStateChanged: false, instruction: "No gateway refund was initiated. An eligible Restaurant may record REFUNDED only after the customer confirms receipt of an external manual transfer; gateway refunds are reconciled only from verified provider events." });
}));
export default router;
