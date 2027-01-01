import { Router } from "express";
import { randomBytes } from "node:crypto";
import QRCode from "qrcode";
import mongoose from "mongoose";
import { z } from "zod";
import { authenticate, authorize } from "../middleware/auth.js";
import { requireAdmin, requireCaptain, requireRestaurantStaff } from "../middleware/principal.js";
import { asyncHandler, ok, routeParam } from "../lib/http.js";
import { HttpError } from "../lib/errors.js";
import {
  AdminUser, Captain, FoodOrder, IncentiveCaptainCap, IncentiveDispute, IncentiveFinancialLedger,
  IncentiveOffer, IncentivePayout, IncentiveReward, IncentiveSettlementAllocation, Payment, Restaurant,
  RestaurantLedgerEntry, RestaurantSettlement, RestaurantSettlementAudit, RestaurantSettlementOrder, RestaurantSettlementReconciliationItem, Refund,
  RestaurantWaitingChargeSettlementAllocation, SettlementPayment, WeeklyPayout, WeeklyPayoutAdjustment,
  WeeklyPayoutPayment, WeeklyPayoutRewardAllocation, WeeklyPayoutPaymentReversal, WeeklyPayoutPaymentRewardAllocation, IncentivePayoutReversal,
} from "../models/index.js";
import { audit } from "../services/audit.service.js";
import { inTransaction } from "../lib/transaction.js";
import { calculateRestaurantSettlementLine, calculateSettlementTotals, deriveSettlementStatus } from "../services/settlement.service.js";
import { planIncentiveSettlementAllocations, } from "../lib/incentivePolicy.js";
import { releaseIncentiveSettlementAllocations } from "../services/incentive.service.js";
import {
  buildUpiPaymentUri, calculateNetPayout, deriveWeeklyPayoutStatus, getIstWeekBounds, istMidnightFromDate,
  isValidPayoutUpiId, normalizeUtr, previousClosedIstWeek, calculateRestaurantWeeklyBalance,
  getWeeklyPayoutQrExpiry, isWeeklyPayoutQrExpired, isWeeklyPayoutApproved, validateWeeklyPayoutQrPayment, canApproveWeeklyPayout, getWeeklyPayoutStatusAfterQrClose, applyLateRefundToRestaurantPayout, planCaptainPaymentAllocations, planCaptainPaymentReversal,
} from "../lib/weeklyPayoutPolicy.js";

const router = Router();
const adminRouter = Router();
adminRouter.use(authenticate, authorize("ADMIN"));
router.use(authenticate);

const idempotencySchema = z.string().trim().min(8).max(120);
const periodSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const payoutNumber = () => `BLWP-${Date.now().toString(36).toUpperCase()}-${randomBytes(4).toString("hex").toUpperCase()}`;
const normalizeAmount = (value: unknown) => {
  const amount = Number(value ?? 0);
  if (!Number.isSafeInteger(amount) || amount < 0) throw new HttpError(409, "Stored payout amount is invalid", "INVALID_PAYOUT_AMOUNT");
  return amount;
};
const maskUpiId = (value: string | null | undefined) => {
  const [handle, provider] = String(value ?? "").split("@");
  if (!handle || !provider) return "";
  return `${handle.slice(0, 1)}${"*".repeat(Math.max(3, handle.length - 1))}@${provider}`;
};

function closeActiveQr(payout: any, status: "EXPIRED" | "CANCELLED" | "USED" | "SUPERSEDED", reason: string, now = new Date()) {
  const active = payout.activeQr;
  if (!active?.reference) return false;
  const snapshot = { ...active.toObject?.() ?? active, status, closedAt: now, closedReason: reason };
  const history = payout.qrHistory ?? [];
  payout.qrHistory = (history.some((item: any) => item.reference === active.reference)
    ? history.map((item: any) => item.reference === active.reference ? snapshot : item)
    : [...history, snapshot]) as any;
  payout.activeQr = undefined;
  return true;
}

async function expireActivePayoutQr(payout: any, now = new Date()) {
  if (!payout?.activeQr?.reference) return false;
  const expiresAt = payout.activeQr.expiresAt ?? getWeeklyPayoutQrExpiry(payout.activeQr.generatedAt ?? now);
  if (!isWeeklyPayoutQrExpired(expiresAt, now)) return false;
  closeActiveQr(payout, "EXPIRED", "Application-side UPI QR reference expired", now);
  payout.status = getWeeklyPayoutStatusAfterQrClose({ payoutAmountPaise: Number(payout.payoutAmountPaise ?? 0), paidAmountPaise: Number(payout.paidAmountPaise ?? 0), approvedAt: payout.approvedAt, approvedBy: payout.approvedBy });
  payout.version = Number(payout.version ?? 1) + 1;
  await payout.save();
  return true;
}

/**
 * Reconcile refunds finalised after a Restaurant settlement snapshot was created.
 * Unpaid statements are blocked for explicit Admin liability review. Paid statements
 * are immutable; later statements pick up those refunds as next-period adjustments.
 */
async function syncLateRefundsForRestaurantPayout(payoutId: string, session: mongoose.ClientSession) {
  const payout: any = await WeeklyPayout.findById(payoutId).session(session);
  if (!payout || payout.beneficiaryType !== "RESTAURANT" || ["PAID", "CANCELLED"].includes(payout.status) || !payout.restaurantSettlementId) return 0;
  const settlement: any = await RestaurantSettlement.findById(payout.restaurantSettlementId).session(session);
  if (!settlement) return 0;
  const cutoff = settlement.createdAt ?? payout.createdAt ?? new Date(0);
  const lateRefunds = await Refund.find({ status: "REFUNDED", updatedAt: { $gt: cutoff } })
    .select("_id orderId amountPaise createdAt updatedAt").session(session).lean();
  if (!lateRefunds.length) return 0;
  const candidateOrderIds = lateRefunds.map((item: any) => item.orderId);
  const matchingOrders = await FoodOrder.find({ _id: { $in: candidateOrderIds }, restaurantId: payout.restaurantId }).select("_id").session(session).lean();
  const matchingOrderIds = new Set(matchingOrders.map((item: any) => String(item._id)));
  const relevant = lateRefunds.filter((item: any) => matchingOrderIds.has(String(item.orderId)));
  if (!relevant.length) return 0;
  const existing = await RestaurantSettlementReconciliationItem.find({ refundId: { $in: relevant.map((item: any) => item._id) } }).select("refundId").session(session).lean();
  const existingIds = new Set(existing.map((item: any) => String(item.refundId)));
  const fresh = relevant.filter((item: any) => !existingIds.has(String(item._id)));
  if (!fresh.length) return 0;
  const reconciledAt = new Date();
  await RestaurantSettlementReconciliationItem.insertMany(fresh.map((item: any) => ({
    restaurantId: payout.restaurantId, settlementId: settlement._id, weeklyPayoutId: payout._id,
    orderId: item.orderId, refundId: item._id, refundAmountPaise: item.amountPaise,
    sourceEventAt: item.updatedAt, sourceRecordedAt: item.createdAt ?? item.updatedAt,
    reconciledAt, status: "PENDING_REVIEW",
  })), { session, ordered: true });
  if (payout.activeQr?.reference) closeActiveQr(payout, "SUPERSEDED", "A late refund requires settlement reconciliation", reconciledAt);
  if (payout.status !== "ON_HOLD") payout.status = "RECONCILIATION_REQUIRED";
  payout.approvedBy = null; payout.approvedAt = null;
  payout.version = Number(payout.version ?? 1) + 1;
  await payout.save({ session });
  return fresh.length;
}

async function suspendPayoutQrForUpiReview(beneficiaryType: "RESTAURANT" | "CAPTAIN", beneficiaryId: mongoose.Types.ObjectId, session: mongoose.ClientSession) {
  const filter: any = { beneficiaryType, status: { $nin: ["PAID", "CANCELLED"] } };
  filter[beneficiaryType === "RESTAURANT" ? "restaurantId" : "captainId"] = beneficiaryId;
  const payouts = await WeeklyPayout.find(filter).session(session);
  const now = new Date();
  for (const payout of payouts as any[]) {
    if (payout.activeQr?.reference) closeActiveQr(payout, "CANCELLED", "Beneficiary payout UPI details are pending Admin review", now);
    if (["APPROVED", "QR_GENERATED", "PAYMENT_PENDING", "PARTIALLY_PAID"].includes(payout.status)) {
      payout.status = "ON_HOLD";
      payout.holdType = "BENEFICIARY_UPI_REVIEW";
      payout.holdReason = "Beneficiary payout UPI details are pending Admin review";
    }
    payout.version = Number(payout.version ?? 1) + 1;
    await payout.save({ session });
  }
  return payouts.length;
}

async function createRestaurantSettlementForWeek(restaurantId: string, startsAt: Date, endsAt: Date, adminId: mongoose.Types.ObjectId, session: mongoose.ClientSession, carryForwardDebitPaise = 0) {
  const periodKey = `${restaurantId}:${startsAt.toISOString()}:${endsAt.toISOString()}`;
  const existing = await RestaurantSettlement.findOne({ periodKey }).session(session);
  if (existing) return existing;
  const orders = await FoodOrder.find({ restaurantId, paymentStatus: "PAID", $or: [
    // Normal settlement event timestamps are strictly bounded to this IST week.
    { orderStatus: { $in: ["DELIVERED", "COMPLETED"] }, completedAt: { $gte: startsAt, $lt: endsAt } },
    { orderStatus: { $in: ["DELIVERED", "COMPLETED"] }, completedAt: null, deliveredAt: { $gte: startsAt, $lt: endsAt } },
    { orderStatus: "CANCELLED", settlementResolutionStatus: "SETTLE_TO_RESTAURANT", "cancellation.cancelledAt": { $gte: startsAt, $lt: endsAt } },
    { orderStatus: "REJECTED", settlementResolutionStatus: "SETTLE_TO_RESTAURANT", "rejection.rejectedAt": { $gte: startsAt, $lt: endsAt } },
    // Source financial events are assigned strictly by their authoritative
    // server event timestamps. Late refunds are reconciled separately below;
    // generic updatedAt is deliberately not used, because profile/status edits
    // must never pull an unrelated historical order into a later statement.
  ] }).sort({ completedAt: 1, deliveredAt: 1, createdAt: 1 }).session(session);
  const orderIds = orders.map(order => order._id);
  const already = orderIds.length ? await RestaurantSettlementOrder.find({ orderId: { $in: orderIds } }).select("orderId").session(session).lean() : [];
  const settledIds = new Set(already.map((row: any) => String(row.orderId)));
  const fresh = orders.filter(order => !settledIds.has(String(order._id)));
  const payments = await Payment.find({ _id: { $in: fresh.map(order => order.paymentId).filter(Boolean) }, status: "CAPTURED" }).session(session).lean();
  const paymentById = new Map(payments.map((row: any) => [String(row._id), row]));
  const lineSnapshots = fresh.map(order => {
    const payment: any = paymentById.get(String(order.paymentId));
    if (!payment || !payment.gatewayPaymentId || payment.amountPaise !== order.payablePaise) throw new HttpError(409, `Order ${order.orderNumber} has no matching captured customer payment`, "ORDER_PAYMENT_NOT_CAPTURED");
    const completedAt = order.completedAt ?? order.deliveredAt ?? order.cancellation?.cancelledAt ?? order.rejection?.rejectedAt ?? order.createdAt;
    let accounting: ReturnType<typeof calculateRestaurantSettlementLine>;
    try { accounting = calculateRestaurantSettlementLine({
      subtotalPaise: Number(order.subtotalPaise ?? 0), discountPaise: Number(order.discountPaise ?? 0),
      discountFundingSource: order.discountFundingSource as any, restaurantFundedDiscountPaise: Number(order.restaurantFundedDiscountPaise ?? 0),
      customerDeliveryChargePaise: Number(order.customerDeliveryChargePaise ?? 0), parcelFarePaise: Number(order.parcelFarePaise ?? 0), captainCollectionPaise: Number(order.captainCollectionPaise ?? 0),
    }); } catch { throw new HttpError(409, `Order ${order.orderNumber} has invalid accounting snapshots`, "INVALID_ORDER_ACCOUNTING"); }
    return { orderId: order._id, orderNumber: order.orderNumber, outletId: order.outletId, paymentId: order.paymentId, completedAt,
      discountFundingSource: String(order.discountFundingSource ?? (Number(order.discountPaise ?? 0) ? "PLATFORM" : "NONE")), ...accounting };
  });
  const gross = calculateSettlementTotals(lineSnapshots, []);
  const waitingDebits = await RestaurantLedgerEntry.find({ restaurantId, foodOrderId: { $in: fresh.map(order => order._id) }, eventType: "RESTAURANT_WAITING_CHARGE_DEBIT" }).session(session).lean();
  const existingWaiting = waitingDebits.length ? await RestaurantWaitingChargeSettlementAllocation.find({ ledgerEntryId: { $in: waitingDebits.map((row: any) => row._id) } }).select("ledgerEntryId").session(session).lean() : [];
  const allocated = new Set(existingWaiting.map((row: any) => String(row.ledgerEntryId)));
  const freshWaiting = waitingDebits.filter((row: any) => !allocated.has(String(row._id)));
  const waitingPaise = freshWaiting.reduce((sum: number, row: any) => sum + Number(row.waitingChargePaise ?? row.amountPaise ?? 0), 0);
  const disputes = await IncentiveDispute.find({ status: { $in: ["OPEN", "UNDER_REVIEW"] } }).select("rewardId").session(session).lean();
  const rewards = await IncentiveReward.find({ restaurantId, _id: { $nin: disputes.map((row: any) => row.rewardId) }, status: { $in: ["EARNED", "PENDING_RESTAURANT_SETTLEMENT"] }, $expr: { $lt: ["$allocatedPaise", "$amountPaise"] } }).sort({ earnedAt: 1, _id: 1 }).session(session).lean();
  const funding = planIncentiveSettlementAllocations(rewards.map((reward: any) => ({ rewardId: String(reward._id), offerId: String(reward.offerId), remainingPaise: Math.max(0, Number(reward.amountPaise) - Number(reward.allocatedPaise ?? 0)) })), Math.max(0, gross.grossPayablePaise - waitingPaise - carryForwardDebitPaise));
  const byId = new Map(rewards.map((reward: any) => [String(reward._id), reward]));
  const byOffer = new Map<string, { title: string; amountPaise: number }>();
  for (const row of funding.allocations) {
    const reward: any = byId.get(row.rewardId);
    const item = byOffer.get(row.offerId) ?? { title: reward?.offerTitle ?? "Captain incentive", amountPaise: 0 };
    item.amountPaise += row.amountPaise; byOffer.set(row.offerId, item);
  }
  const deductions = [
    ...(waitingPaise ? [{ reason: `Captain Waiting Charge — ${freshWaiting.length} orders`, amountPaise: waitingPaise }] : []),
    ...[...byOffer.entries()].map(([offerId, value]) => ({ reason: `Captain incentive — ${value.title} (${offerId.slice(-6)})`, amountPaise: value.amountPaise })),
    ...(carryForwardDebitPaise > 0 ? [{ reason: "Previous weekly outstanding debit carried forward", amountPaise: carryForwardDebitPaise }] : []),
  ];
  const grossTotals = calculateSettlementTotals(lineSnapshots, []);
  const deductionsTotalPaise = deductions.reduce((sum, item) => sum + item.amountPaise, 0);
  const weeklyBalance = calculateRestaurantWeeklyBalance(grossTotals.grossPayablePaise, deductionsTotalPaise, 0);
  const payablePaise = weeklyBalance.payablePaise;
  const negativeBalancePaise = weeklyBalance.carryForwardDebitPaise;
  const [settlement] = await RestaurantSettlement.create([{
    settlementNumber: `BLS-${Date.now().toString(36).toUpperCase()}-${randomBytes(3).toString("hex").toUpperCase()}`,
    periodKey, restaurantId, fromDate: startsAt, toDate: endsAt, orderCount: lineSnapshots.length,
    itemSubtotalPaise: grossTotals.itemSubtotalPaise, restaurantFundedDiscountPaise: grossTotals.restaurantFundedDiscountPaise,
    platformFundedDiscountPaise: grossTotals.platformFundedDiscountPaise, deliveryChargeCreditPaise: grossTotals.deliveryChargeCreditPaise,
    waitingChargeTotalPaise: waitingPaise, negativeBalancePaise, approvedAdjustmentPaise: 0, deductions, deductionsTotalPaise,
    payablePaise, paidAmountPaise: 0, status: "PENDING_MANUAL_SETTLEMENT", createdBy: adminId,
  }], { session });
  if (!settlement) throw new HttpError(500, "Weekly restaurant settlement could not be created", "SETTLEMENT_CREATION_FAILED");
  if (lineSnapshots.length) await RestaurantSettlementOrder.insertMany(lineSnapshots.map(line => ({ ...line, settlementId: settlement._id })), { session, ordered: true });
  // Refund ownership is not inferred from a refund status alone. Late, completed
  // refunds are attached to the next eligible statement as explicit review items;
  // an Admin must classify restaurant liability before the payout can be approved.
  const weekRefunds = await Refund.find({ status: "REFUNDED", updatedAt: { $gte: startsAt, $lt: endsAt } }).select("_id orderId amountPaise createdAt updatedAt").session(session).lean();
  if (weekRefunds.length) {
    const refundOrderIds = weekRefunds.map((row: any) => row.orderId);
    const matchingOrders = await FoodOrder.find({ _id: { $in: refundOrderIds }, restaurantId }).select("_id").session(session).lean();
    const matchingIds = new Set(matchingOrders.map((row: any) => String(row._id)));
    const relevantRefunds = weekRefunds.filter((row: any) => matchingIds.has(String(row.orderId)));
    const existingRefunds = relevantRefunds.length ? await RestaurantSettlementReconciliationItem.find({ refundId: { $in: relevantRefunds.map((row: any) => row._id) } }).select("refundId").session(session).lean() : [];
    const alreadyReconciledRefundIds = new Set(existingRefunds.map((row: any) => String(row.refundId)));
    const newRefunds = relevantRefunds.filter((row: any) => !alreadyReconciledRefundIds.has(String(row._id)));
    if (newRefunds.length) await RestaurantSettlementReconciliationItem.insertMany(newRefunds.map((row: any) => ({ restaurantId, settlementId: settlement._id, orderId: row.orderId, refundId: row._id, refundAmountPaise: row.amountPaise, sourceEventAt: row.updatedAt, sourceRecordedAt: row.createdAt, reconciledAt: new Date(), status: "PENDING_REVIEW" })), { session, ordered: true });
  }
  if (freshWaiting.length) await RestaurantWaitingChargeSettlementAllocation.insertMany(freshWaiting.map((entry: any) => ({ ledgerEntryId: entry._id, deliveryJobId: entry.deliveryJobId, restaurantId: entry.restaurantId, settlementId: settlement._id, amountPaise: Number(entry.waitingChargePaise ?? entry.amountPaise) })), { session, ordered: true });
  for (const row of funding.allocations) {
    const reward: any = byId.get(row.rewardId);
    if (!reward) throw new HttpError(409, "Incentive reward changed during weekly settlement", "INCENTIVE_ALLOCATION_CONFLICT");
    const changed = await IncentiveReward.updateOne({ _id: reward._id, status: { $in: ["EARNED", "PENDING_RESTAURANT_SETTLEMENT"] }, allocatedPaise: { $lte: Number(reward.amountPaise) - row.amountPaise } }, { $inc: { allocatedPaise: row.amountPaise }, $set: { status: "PENDING_RESTAURANT_SETTLEMENT" } }, { session });
    if (changed.modifiedCount !== 1) throw new HttpError(409, "Incentive reward was concurrently allocated", "INCENTIVE_ALLOCATION_CONFLICT");
    const [allocation] = await IncentiveSettlementAllocation.create([{ settlementId: settlement._id, rewardId: reward._id, offerId: reward.offerId, restaurantId: reward.restaurantId, outletId: reward.outletId, captainId: reward.captainId, amountPaise: row.amountPaise, status: "ALLOCATED" }], { session });
    if (!allocation) throw new HttpError(500, "Incentive settlement allocation could not be created", "INCENTIVE_ALLOCATION_CREATE_FAILED");
    await IncentiveFinancialLedger.create([{ operationKey: `incentive:settlement-allocation:${String(allocation._id)}`, entryType: "RESTAURANT_SETTLEMENT_ALLOCATED", restaurantId: reward.restaurantId, outletId: reward.outletId, offerId: reward.offerId, rewardId: reward._id, captainId: reward.captainId, settlementId: settlement._id, amountPaise: row.amountPaise, note: "Captain incentive amount reserved in the restaurant weekly settlement." }], { session });
  }
  await RestaurantSettlementAudit.create([{ settlementId: settlement._id, eventType: "WEEKLY_SETTLEMENT_CREATED", actorId: adminId, details: { startsAt, endsAt, orderCount: lineSnapshots.length, payablePaise: settlement.payablePaise, negativeBalancePaise, carryForwardDebitPaise, waitingChargePaise: waitingPaise, incentiveAllocatedPaise: funding.allocatedPaise } }], { session });
  return settlement;
}

async function createRestaurantWeeklyPayout(restaurant: any, startsAt: Date, endsAt: Date, adminId: mongoose.Types.ObjectId) {
  return inTransaction(async session => {
    const periodKey = `RESTAURANT:${String(restaurant._id)}:${startsAt.toISOString()}`;
    const prior = await WeeklyPayout.findOne({ periodKey }).session(session);
    if (prior) return prior;
    let settlement = await RestaurantSettlement.findOne({ restaurantId: restaurant._id, fromDate: startsAt, toDate: endsAt }).session(session);
    let carryForwardDebitPaise = 0;
    if (!settlement) {
      const previous = await WeeklyPayout.findOne({ beneficiaryType: "RESTAURANT", restaurantId: restaurant._id, weekStartsAt: { $lt: startsAt } }).sort({ weekStartsAt: -1 }).session(session).lean();
      carryForwardDebitPaise = Number(previous?.carryForwardDebitPaise ?? 0);
      settlement = await createRestaurantSettlementForWeek(String(restaurant._id), startsAt, endsAt, adminId, session, carryForwardDebitPaise) as any;
    }
    if (!settlement) return null;
    const paid = normalizeAmount(settlement.paidAmountPaise);
    const amount = normalizeAmount(settlement.payablePaise);
    const upiStatus = String(restaurant.payoutUpiStatus ?? "NOT_SUBMITTED");
    const pendingReconciliations = await RestaurantSettlementReconciliationItem.find({ settlementId: settlement._id, status: "PENDING_REVIEW" }).session(session);
    const [payout] = await WeeklyPayout.create([{
      payoutNumber: payoutNumber(), periodKey, beneficiaryType: "RESTAURANT", restaurantId: restaurant._id,
      restaurantSettlementId: settlement._id, weekStartsAt: startsAt, weekEndsAt: endsAt, timeZone: "Asia/Kolkata",
      lineItems: [
        { category: "ORDER_REVENUE", direction: "CREDIT", amountPaise: Number(settlement.itemSubtotalPaise ?? 0), sourceType: "RESTAURANT_SETTLEMENT", sourceId: String(settlement._id), description: "Eligible settled order item revenue" },
        { category: "DELIVERY_CHARGE_CREDIT", direction: "CREDIT", amountPaise: Number(settlement.deliveryChargeCreditPaise ?? 0), sourceType: "RESTAURANT_SETTLEMENT", sourceId: String(settlement._id), description: "Delivery charge credit included by existing settlement rules" },
        { category: "RESTAURANT_FUNDED_DISCOUNT", direction: "DEBIT", amountPaise: Number(settlement.restaurantFundedDiscountPaise ?? 0), sourceType: "RESTAURANT_SETTLEMENT", sourceId: String(settlement._id), description: "Restaurant-funded discounts" },
        ...(settlement.deductions ?? []).map((item: any) => ({ category: String(item.reason ?? "SETTLEMENT_DEDUCTION"), direction: "DEBIT", amountPaise: Number(item.amountPaise ?? 0), sourceType: "RESTAURANT_SETTLEMENT", sourceId: String(settlement._id), description: String(item.reason ?? "Settlement deduction") })),
      ],
      creditTotalPaise: Number(settlement.itemSubtotalPaise ?? 0) + Number(settlement.deliveryChargeCreditPaise ?? 0),
      deductionTotalPaise: Number(settlement.restaurantFundedDiscountPaise ?? 0) + Number(settlement.deductionsTotalPaise ?? 0),
      payoutAmountPaise: amount, basePaidAmountPaise: paid, paidAmountPaise: paid, outstandingPaise: Math.max(0, amount - paid), carryForwardDebitPaise: Number((settlement as any).negativeBalancePaise ?? 0),
      beneficiarySnapshot: { upiId: String(restaurant.payoutUpiId ?? ""), beneficiaryName: String(restaurant.payoutBeneficiaryName ?? restaurant.name), upiStatus },
      status: pendingReconciliations.length ? "RECONCILIATION_REQUIRED" : "CALCULATED", generatedBy: adminId,
    }], { session });
    if (!payout) throw new HttpError(500, "Restaurant weekly payout could not be created", "WEEKLY_PAYOUT_CREATE_FAILED");
    if (pendingReconciliations.length) {
      for (const item of pendingReconciliations as any[]) { item.weeklyPayoutId = payout._id; await item.save({ session }); }
    }
    await RestaurantSettlementAudit.create([{ settlementId: settlement._id, eventType: "WEEKLY_PAYOUT_CREATED", actorId: adminId, details: { weeklyPayoutId: payout._id, payoutNumber: payout.payoutNumber } }], { session });
    return payout;
  });
}

async function createCaptainWeeklyPayout(captain: any, startsAt: Date, endsAt: Date, adminId: mongoose.Types.ObjectId) {
  return inTransaction(async session => {
    const periodKey = `CAPTAIN:${String(captain._id)}:${startsAt.toISOString()}`;
    const prior = await WeeklyPayout.findOne({ periodKey }).session(session);
    if (prior) return prior;
    const disputes = await IncentiveDispute.find({ status: { $in: ["OPEN", "UNDER_REVIEW"] } }).select("rewardId").session(session).lean();
    const rewards = await IncentiveReward.find({ captainId: captain._id, status: "READY_FOR_CAPTAIN_PAYOUT", weeklyPayoutId: null, $or: [
      { readyAt: { $gte: startsAt, $lt: endsAt } },
      { readyAt: null, earnedAt: { $gte: startsAt, $lt: endsAt } },
    ], _id: { $nin: disputes.map((x: any) => x.rewardId) } }).sort({ readyAt: 1, earnedAt: 1, _id: 1 }).session(session).lean();
    if (!rewards.length) return null;
    const rewardTotal = rewards.reduce((sum: number, reward: any) => sum + normalizeAmount(reward.amountPaise), 0);
    if (rewardTotal <= 0) return null;
    const [payout] = await WeeklyPayout.create([{
      payoutNumber: payoutNumber(), periodKey, beneficiaryType: "CAPTAIN", captainId: captain._id,
      weekStartsAt: startsAt, weekEndsAt: endsAt, timeZone: "Asia/Kolkata",
      lineItems: rewards.map((reward: any) => ({ category: "ELIGIBLE_INCENTIVE", direction: "CREDIT", amountPaise: Number(reward.amountPaise), sourceType: "INCENTIVE_REWARD", sourceId: String(reward._id), description: `${reward.offerTitle} · ${reward.eligibleDeliveryCount}/${reward.deliveryTarget} eligible deliveries` })),
      creditTotalPaise: rewardTotal, deductionTotalPaise: 0, payoutAmountPaise: rewardTotal, basePaidAmountPaise: 0,
      paidAmountPaise: 0, outstandingPaise: rewardTotal,
      beneficiarySnapshot: { upiId: String(captain.payoutUpiId ?? ""), beneficiaryName: String(captain.payoutBeneficiaryName ?? captain.name), upiStatus: String(captain.payoutUpiStatus ?? "NOT_SUBMITTED") },
      status: "CALCULATED", generatedBy: adminId,
    }], { session });
    if (!payout) throw new HttpError(500, "Captain weekly payout could not be created", "WEEKLY_PAYOUT_CREATE_FAILED");
    for (const reward of rewards as any[]) {
      const changed = await IncentiveReward.updateOne({ _id: reward._id, status: "READY_FOR_CAPTAIN_PAYOUT", weeklyPayoutId: null }, { $set: { weeklyPayoutId: payout._id } }, { session });
      if (changed.modifiedCount !== 1) throw new HttpError(409, "Incentive reward was concurrently reserved for payout", "WEEKLY_INCENTIVE_RESERVATION_CONFLICT");
      await WeeklyPayoutRewardAllocation.create([{ weeklyPayoutId: payout._id, rewardId: reward._id, captainId: captain._id, amountPaise: reward.amountPaise, status: "RESERVED" }], { session });
    }
    return payout;
  });
}

// Beneficiaries submit an Admin-payout UPI VPA separately from their existing direct collection UPI fields.
router.patch("/captain/payout-upi", authorize("CAPTAIN"), asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  const body = z.object({ upiId: z.string().trim().min(5).max(100), beneficiaryName: z.string().trim().min(2).max(100) }).strict().parse(req.body);
  if (!isValidPayoutUpiId(body.upiId)) throw new HttpError(400, "Enter a valid UPI ID", "INVALID_UPI_ID");
  const submittedAt = new Date();
  const updated = await inTransaction(async session => {
    const current = await Captain.findById(captain._id).session(session);
    if (!current) throw new HttpError(404, "Captain not found", "CAPTAIN_NOT_FOUND");
    current.payoutUpiId = body.upiId.trim(); current.payoutBeneficiaryName = body.beneficiaryName.trim();
    current.payoutUpiStatus = "PENDING_REVIEW"; current.payoutUpiSubmittedAt = submittedAt; current.payoutUpiReviewedAt = null; current.payoutUpiReviewedBy = null; current.payoutUpiReviewNote = "";
    await current.save({ session });
    const heldPayouts = await suspendPayoutQrForUpiReview("CAPTAIN", current._id, session);
    return { current, heldPayouts };
  });
  await audit(req, "CAPTAIN_PAYOUT_UPI_SUBMITTED", "Captain", String(updated.current._id), { payoutUpiIdMasked: maskUpiId(updated.current.payoutUpiId), status: updated.current.payoutUpiStatus, heldPayouts: updated.heldPayouts });
  ok(res, { payoutUpiId: updated.current.payoutUpiId, payoutBeneficiaryName: updated.current.payoutBeneficiaryName, payoutUpiStatus: updated.current.payoutUpiStatus, payoutUpiSubmittedAt: updated.current.payoutUpiSubmittedAt });
}));
router.get("/captain/weekly-payouts", authorize("CAPTAIN"), asyncHandler(async (req, res) => {
  const captain = await requireCaptain(req);
  const rows = await WeeklyPayout.find({ beneficiaryType: "CAPTAIN", captainId: captain._id }).select("payoutNumber weekStartsAt weekEndsAt payoutAmountPaise paidAmountPaise outstandingPaise status beneficiarySnapshot.upiStatus lastPaymentAt paidAt createdAt").sort({ weekStartsAt: -1 }).limit(52).lean();
  const ids = rows.map((row: any) => row._id);
  const payments = ids.length ? await WeeklyPayoutPayment.find({ weeklyPayoutId: { $in: ids } }).select("weeklyPayoutId amountPaise eventType utr qrReference paymentAt recordedBy note createdAt").sort({ createdAt: -1 }).lean() : [];
  const reversals = ids.length ? await WeeklyPayoutPaymentReversal.find({ weeklyPayoutId: { $in: ids } }).select("weeklyPayoutId originalPaymentId amountPaise reference reason createdAt").sort({ createdAt: -1 }).lean() : [];
  const paymentAllocations = ids.length ? await WeeklyPayoutPaymentRewardAllocation.find({ weeklyPayoutId: { $in: ids } }).sort({ createdAt: -1 }).lean() : [];
  ok(res, { payouts: rows, payments, reversals, paymentAllocations, directEarningsExcluded: ["Ride Booking fare paid directly by Customer", "Food Delivery charge paid directly by Restaurant", "Restaurant waiting charge"] });
}));

router.patch("/restaurant/payout-upi", authorize("RESTAURANT_OWNER", "RESTAURANT_MANAGER"), asyncHandler(async (req, res) => {
  const staff = await requireRestaurantStaff(req);
  if (staff.role !== "RESTAURANT_OWNER") throw new HttpError(403, "Only the Restaurant Owner can update payout UPI details", "OWNER_ACCESS_REQUIRED");
  const body = z.object({ upiId: z.string().trim().min(5).max(100), beneficiaryName: z.string().trim().min(2).max(120) }).strict().parse(req.body);
  if (!isValidPayoutUpiId(body.upiId)) throw new HttpError(400, "Enter a valid UPI ID", "INVALID_UPI_ID");
  const submittedAt = new Date();
  const updated = await inTransaction(async session => {
    const current = await Restaurant.findById(staff.restaurantId).session(session);
    if (!current) throw new HttpError(404, "Restaurant not found", "RESTAURANT_NOT_FOUND");
    current.payoutUpiId = body.upiId.trim(); current.payoutBeneficiaryName = body.beneficiaryName.trim();
    current.payoutUpiStatus = "PENDING_REVIEW"; current.payoutUpiSubmittedAt = submittedAt; current.payoutUpiReviewedAt = null; current.payoutUpiReviewedBy = null; current.payoutUpiReviewNote = "";
    await current.save({ session });
    const heldPayouts = await suspendPayoutQrForUpiReview("RESTAURANT", current._id, session);
    return { current, heldPayouts };
  });
  await audit(req, "RESTAURANT_PAYOUT_UPI_SUBMITTED", "Restaurant", String(updated.current._id), { payoutUpiIdMasked: maskUpiId(updated.current.payoutUpiId), status: updated.current.payoutUpiStatus, heldPayouts: updated.heldPayouts });
  ok(res, { payoutUpiId: updated.current.payoutUpiId, payoutBeneficiaryName: updated.current.payoutBeneficiaryName, payoutUpiStatus: updated.current.payoutUpiStatus, payoutUpiSubmittedAt: updated.current.payoutUpiSubmittedAt });
}));
router.get("/restaurant/weekly-payouts", authorize("RESTAURANT_OWNER", "RESTAURANT_MANAGER"), asyncHandler(async (req, res) => {
  const staff = await requireRestaurantStaff(req);
  if (staff.role !== "RESTAURANT_OWNER") throw new HttpError(403, "Only the Restaurant Owner can view consolidated weekly payouts", "OWNER_ACCESS_REQUIRED");
  const rows = await WeeklyPayout.find({ beneficiaryType: "RESTAURANT", restaurantId: staff.restaurantId }).select("payoutNumber weekStartsAt weekEndsAt payoutAmountPaise paidAmountPaise outstandingPaise status beneficiarySnapshot.upiStatus lastPaymentAt paidAt createdAt").sort({ weekStartsAt: -1 }).limit(52).lean();
  const ids = rows.map((row: any) => row._id);
  const payments = ids.length ? await WeeklyPayoutPayment.find({ weeklyPayoutId: { $in: ids } }).select("weeklyPayoutId amountPaise eventType utr qrReference paymentAt note createdAt").sort({ createdAt: -1 }).lean() : [];
  const reversals = ids.length ? await WeeklyPayoutPaymentReversal.find({ weeklyPayoutId: { $in: ids } }).select("weeklyPayoutId originalPaymentId amountPaise reference reason createdAt").sort({ createdAt: -1 }).lean() : [];
  ok(res, { payouts: rows, payments, reversals });
}));

// Admin API: statement generation, beneficiary review, QR generation and manual UTR confirmation.
adminRouter.post("/admin/weekly-payouts/generate", asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req);
  const body = z.object({ weekStartDate: periodSchema.optional(), beneficiaryType: z.enum(["RESTAURANT", "CAPTAIN", "ALL"]).default("ALL"), beneficiaryId: z.string().optional() }).strict().parse(req.body);
  const period = body.weekStartDate ? getIstWeekBounds(body.weekStartDate) : previousClosedIstWeek();
  if (period.endsAt.getTime() > Date.now()) throw new HttpError(409, "A weekly payout can only be generated after the IST week closes", "WEEK_NOT_CLOSED");
  const result: any[] = [];
  if (body.beneficiaryType === "ALL" || body.beneficiaryType === "RESTAURANT") {
    const filter: any = { active: true }; if (body.beneficiaryId) filter._id = body.beneficiaryId;
    const restaurants = await Restaurant.find(filter).select("_id name payoutUpiId payoutBeneficiaryName payoutUpiStatus").lean();
    for (const restaurant of restaurants as any[]) {
      const payout = await createRestaurantWeeklyPayout(restaurant, period.startsAt, period.endsAt, admin._id);
      if (payout) result.push(payout);
    }
  }
  if (body.beneficiaryType === "ALL" || body.beneficiaryType === "CAPTAIN") {
    const filter: any = { status: "ACTIVE", verifiedAt: { $ne: null } }; if (body.beneficiaryId) filter._id = body.beneficiaryId;
    const captains = await Captain.find(filter).select("_id name payoutUpiId payoutBeneficiaryName payoutUpiStatus").lean();
    for (const captain of captains as any[]) {
      const payout = await createCaptainWeeklyPayout(captain, period.startsAt, period.endsAt, admin._id);
      if (payout) result.push(payout);
    }
  }
  await audit(req, "WEEKLY_PAYOUT_STATEMENTS_GENERATED", "WeeklyPayout", undefined, { weekStartsAt: period.startsAt, weekEndsAt: period.endsAt, count: result.length, beneficiaryType: body.beneficiaryType });
  ok(res, { weekStartsAt: period.startsAt, weekEndsAt: period.endsAt, timeZone: "Asia/Kolkata", payouts: result, generatedCount: result.length }, 201);
}));

adminRouter.get("/admin/weekly-payouts/search", asyncHandler(async (req, res) => {
  await requireAdmin(req);
  const query = z.object({
    page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(100).default(25),
    beneficiaryType: z.enum(["RESTAURANT", "CAPTAIN"]).optional(),
    status: z.enum(["CALCULATED", "APPROVED", "QR_GENERATED", "PAYMENT_PENDING", "PARTIALLY_PAID", "PAID", "ON_HOLD", "CANCELLED", "RECONCILIATION_REQUIRED", "FAILED", "EXPIRED", "DISPUTED"]).optional(),
    weekStartDate: periodSchema.optional(), weekEndDate: periodSchema.optional(), beneficiaryId: z.string().trim().min(1).optional(),
  }).strict().parse(req.query);
  const filter: any = {};
  if (query.beneficiaryType) filter.beneficiaryType = query.beneficiaryType;
  if (query.status) filter.status = query.status;
  if (query.weekStartDate || query.weekEndDate) {
    filter.weekStartsAt = {};
    if (query.weekStartDate) filter.weekStartsAt.$gte = getIstWeekBounds(query.weekStartDate).startsAt;
    if (query.weekEndDate) filter.weekStartsAt.$lt = new Date(istMidnightFromDate(query.weekEndDate).getTime() + 86_400_000);
  }
  if (query.beneficiaryId) {
    if (query.beneficiaryType === "RESTAURANT") filter.restaurantId = query.beneficiaryId;
    else if (query.beneficiaryType === "CAPTAIN") filter.captainId = query.beneficiaryId;
    else filter.$or = [{ restaurantId: query.beneficiaryId }, { captainId: query.beneficiaryId }];
  }
  const skip = (query.page - 1) * query.limit;
  const [rows, total] = await Promise.all([
    WeeklyPayout.find(filter).populate("restaurantId", "name").populate("captainId", "name phone status").sort({ weekStartsAt: -1, createdAt: -1 }).skip(skip).limit(query.limit).lean(),
    WeeklyPayout.countDocuments(filter),
  ]);
  ok(res, { rows, pagination: { page: query.page, limit: query.limit, total, pages: Math.ceil(total / query.limit) } });
}));

adminRouter.get("/admin/weekly-payouts", asyncHandler(async (req, res) => {
  await requireAdmin(req);
  const filter: any = {};
  if (typeof req.query.beneficiaryType === "string") filter.beneficiaryType = z.enum(["RESTAURANT", "CAPTAIN"]).parse(req.query.beneficiaryType);
  if (typeof req.query.status === "string") filter.status = z.enum(["CALCULATED", "APPROVED", "QR_GENERATED", "PAYMENT_PENDING", "PARTIALLY_PAID", "PAID", "ON_HOLD", "CANCELLED", "RECONCILIATION_REQUIRED", "FAILED", "EXPIRED", "DISPUTED"]).parse(req.query.status);
  if (typeof req.query.weekStartDate === "string") filter.weekStartsAt = getIstWeekBounds(req.query.weekStartDate).startsAt;
  if (typeof req.query.beneficiaryId === "string") {
    if (filter.beneficiaryType === "RESTAURANT") filter.restaurantId = req.query.beneficiaryId;
    else if (filter.beneficiaryType === "CAPTAIN") filter.captainId = req.query.beneficiaryId;
    else filter.$or = [{ restaurantId: req.query.beneficiaryId }, { captainId: req.query.beneficiaryId }];
  }
  const rows = await WeeklyPayout.find(filter).populate("restaurantId", "name").populate("captainId", "name phone status").sort({ weekStartsAt: -1, createdAt: -1 }).limit(200).lean();
  ok(res, rows);
}));
adminRouter.get("/admin/weekly-payouts/:payoutId", asyncHandler(async (req, res) => {
  await requireAdmin(req);
  await inTransaction(async session => { await syncLateRefundsForRestaurantPayout(routeParam(req, "payoutId"), session); });
  const expiryDoc: any = await WeeklyPayout.findById(routeParam(req, "payoutId"));
  if (expiryDoc) await expireActivePayoutQr(expiryDoc, new Date());
  const payout = await WeeklyPayout.findById(routeParam(req, "payoutId")).populate("restaurantId", "name payoutUpiId payoutBeneficiaryName payoutUpiStatus").populate("captainId", "name phone payoutUpiId payoutBeneficiaryName payoutUpiStatus").lean();
  if (!payout) throw new HttpError(404, "Weekly payout not found", "WEEKLY_PAYOUT_NOT_FOUND");
  const [payments, reversals, adjustments, allocations, paymentRewardAllocations, settlementPayments, settlementOrders, reconciliationItems, waitingChargeAllocations] = await Promise.all([
    WeeklyPayoutPayment.find({ weeklyPayoutId: payout._id }).populate("recordedBy", "name phone").sort({ createdAt: 1 }).lean(),
    WeeklyPayoutPaymentReversal.find({ weeklyPayoutId: payout._id }).populate("recordedBy", "name phone").sort({ createdAt: 1 }).lean(),
    WeeklyPayoutAdjustment.find({ weeklyPayoutId: payout._id }).populate("createdBy", "name phone").sort({ createdAt: 1 }).lean(),
    payout.beneficiaryType === "CAPTAIN" ? WeeklyPayoutRewardAllocation.find({ weeklyPayoutId: payout._id }).populate("rewardId", "offerTitle amountPaise eligibleDeliveryCount deliveryTarget earnedAt readyAt status").sort({ createdAt: 1 }).lean() : [],
    payout.beneficiaryType === "CAPTAIN" ? WeeklyPayoutPaymentRewardAllocation.find({ weeklyPayoutId: payout._id }).sort({ createdAt: 1 }).lean() : [],
    payout.restaurantSettlementId ? SettlementPayment.find({ settlementId: payout.restaurantSettlementId }).populate("recordedBy", "name phone").sort({ transferDate: 1 }).lean() : [],
    payout.restaurantSettlementId ? RestaurantSettlementOrder.find({ settlementId: payout.restaurantSettlementId }).sort({ completedAt: 1 }).lean() : [],
    payout.beneficiaryType === "RESTAURANT" ? RestaurantSettlementReconciliationItem.find({ weeklyPayoutId: payout._id }).populate("refundId", "amountPaise reason status createdAt updatedAt").sort({ sourceEventAt: 1 }).lean() : [],
    payout.restaurantSettlementId ? RestaurantWaitingChargeSettlementAllocation.find({ settlementId: payout.restaurantSettlementId }).sort({ createdAt: 1 }).lean() : [],
  ]);
  const waitingLedgerEntries = waitingChargeAllocations.length ? await RestaurantLedgerEntry.find({ _id: { $in: waitingChargeAllocations.map((item: any) => item.ledgerEntryId) } }).sort({ createdAt: 1 }).lean() : [];
  const rewardIds = allocations.map((item: any) => item.rewardId?._id ?? item.rewardId).filter(Boolean);
  const incentiveLedgerEntries = rewardIds.length ? await IncentiveFinancialLedger.find({ rewardId: { $in: rewardIds } }).sort({ createdAt: 1 }).lean() : [];
  const settlement = payout.restaurantSettlementId ? await RestaurantSettlement.findById(payout.restaurantSettlementId).lean() : null;
  const breakdown = {
    beneficiaryType: payout.beneficiaryType, beneficiaryId: String(payout.beneficiaryType === "RESTAURANT" ? payout.restaurantId?._id ?? payout.restaurantId : payout.captainId?._id ?? payout.captainId),
    week: { startsAt: payout.weekStartsAt, endsAt: payout.weekEndsAt, timeZone: payout.timeZone },
    lineItems: payout.lineItems ?? [], creditTotalPaise: payout.creditTotalPaise, deductionTotalPaise: payout.deductionTotalPaise,
    payoutAmountPaise: payout.payoutAmountPaise, paidAmountPaise: payout.paidAmountPaise, outstandingPaise: payout.outstandingPaise,
    restaurantSettlement: settlement, eligibleOrderSnapshots: settlementOrders,
    captainIncentiveAllocations: allocations, paymentRewardAllocations, waitingChargeAllocations, waitingLedgerEntries, incentiveLedgerEntries,
    directCaptainEarningsExcluded: ["RIDE_BOOKING_DIRECT_CUSTOMER_PAYMENT", "FOOD_DELIVERY_DIRECT_RESTAURANT_PAYMENT", "RESTAURANT_WAITING_CHARGE"],
    waitingChargesRemainSeparate: true,
  };
  ok(res, { payout, breakdown, payments, reversals, adjustments, allocations, paymentRewardAllocations, eligibleOrderSnapshots: settlementOrders, refundReconciliationItems: reconciliationItems, waitingChargeAllocations, waitingLedgerEntries, incentiveLedgerEntries, legacySettlementPayments: settlementPayments });
}));
adminRouter.get("/admin/weekly-payouts/:payoutId/breakdown", asyncHandler(async (req, res) => {
  await requireAdmin(req);
  await inTransaction(async session => { await syncLateRefundsForRestaurantPayout(routeParam(req, "payoutId"), session); });
  const expiryDoc: any = await WeeklyPayout.findById(routeParam(req, "payoutId"));
  if (expiryDoc) await expireActivePayoutQr(expiryDoc, new Date());
  const payout: any = await WeeklyPayout.findById(routeParam(req, "payoutId")).lean();
  if (!payout) throw new HttpError(404, "Weekly payout not found", "WEEKLY_PAYOUT_NOT_FOUND");
  const payments = await WeeklyPayoutPayment.find({ weeklyPayoutId: payout._id }).sort({ createdAt: 1 }).lean();
  const reversals = await WeeklyPayoutPaymentReversal.find({ weeklyPayoutId: payout._id }).sort({ createdAt: 1 }).lean();
  const adjustments = await WeeklyPayoutAdjustment.find({ weeklyPayoutId: payout._id }).sort({ createdAt: 1 }).lean();
  const allocations = payout.beneficiaryType === "CAPTAIN" ? await WeeklyPayoutRewardAllocation.find({ weeklyPayoutId: payout._id }).populate("rewardId", "offerTitle amountPaise eligibleDeliveryCount deliveryTarget earnedAt readyAt status").sort({ createdAt: 1 }).lean() : [];
  const paymentAllocations = payout.beneficiaryType === "CAPTAIN" ? await WeeklyPayoutPaymentRewardAllocation.find({ weeklyPayoutId: payout._id }).sort({ createdAt: 1 }).lean() : [];
  const rewardIds = allocations.map((item: any) => item.rewardId?._id ?? item.rewardId).filter(Boolean);
  const incentiveLedgerEntries = rewardIds.length ? await IncentiveFinancialLedger.find({ rewardId: { $in: rewardIds } }).sort({ createdAt: 1 }).lean() : [];
  const settlement = payout.restaurantSettlementId ? await RestaurantSettlement.findById(payout.restaurantSettlementId).lean() : null;
  const orderSnapshots = payout.restaurantSettlementId ? await RestaurantSettlementOrder.find({ settlementId: payout.restaurantSettlementId }).sort({ completedAt: 1 }).lean() : [];
  const refundReconciliationItems = payout.beneficiaryType === "RESTAURANT" ? await RestaurantSettlementReconciliationItem.find({ weeklyPayoutId: payout._id }).populate("refundId", "amountPaise reason status createdAt updatedAt").sort({ sourceEventAt: 1 }).lean() : [];
  const waitingChargeAllocations = payout.restaurantSettlementId ? await RestaurantWaitingChargeSettlementAllocation.find({ settlementId: payout.restaurantSettlementId }).sort({ createdAt: 1 }).lean() : [];
  const waitingLedgerEntries = waitingChargeAllocations.length ? await RestaurantLedgerEntry.find({ _id: { $in: waitingChargeAllocations.map((item: any) => item.ledgerEntryId) } }).sort({ createdAt: 1 }).lean() : [];
  ok(res, { payout, settlement, orderSnapshots, refundReconciliationItems, allocations, paymentAllocations, incentiveLedgerEntries, waitingChargeAllocations, waitingLedgerEntries, payments, reversals, adjustments,
    accounting: { credits: (payout.lineItems ?? []).filter((x: any) => x.direction === "CREDIT"), deductions: (payout.lineItems ?? []).filter((x: any) => x.direction === "DEBIT"), grossCreditsPaise: payout.creditTotalPaise, grossDeductionsPaise: payout.deductionTotalPaise, netPayablePaise: payout.payoutAmountPaise, amountPaidPaise: payout.paidAmountPaise, outstandingPaise: payout.outstandingPaise },
    explicitExclusions: payout.beneficiaryType === "CAPTAIN" ? ["Ride Booking fare received directly from Customer", "Food Delivery charge received directly from Restaurant", "Restaurant waiting charge"] : []
  });
}));
adminRouter.patch("/admin/weekly-payouts/beneficiaries/:type/:beneficiaryId/upi-review", asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req);
  const type = z.enum(["RESTAURANT", "CAPTAIN"]).parse(routeParam(req, "type"));
  const beneficiaryId = routeParam(req, "beneficiaryId");
  const body = z.object({ decision: z.enum(["APPROVED", "REJECTED"]), note: z.string().trim().max(500).optional() }).strict().parse(req.body);
  const Model: any = type === "RESTAURANT" ? Restaurant : Captain;
  const result = await inTransaction(async session => {
    const beneficiary = await Model.findById(beneficiaryId).session(session);
    if (!beneficiary || !beneficiary.payoutUpiId || beneficiary.payoutUpiStatus !== "PENDING_REVIEW") throw new HttpError(409, "A pending payout UPI submission was not found", "PAYOUT_UPI_REVIEW_NOT_PENDING");
    beneficiary.payoutUpiStatus = body.decision; beneficiary.payoutUpiReviewedAt = new Date(); beneficiary.payoutUpiReviewedBy = admin._id; beneficiary.payoutUpiReviewNote = body.note ?? "";
    await beneficiary.save({ session });
    let refreshedPayouts = 0; let heldPayouts = 0;
    if (body.decision === "APPROVED") {
      const filter: any = { beneficiaryType: type, status: { $nin: ["PAID", "CANCELLED"] } };
      filter[type === "RESTAURANT" ? "restaurantId" : "captainId"] = beneficiary._id;
      const payouts = await WeeklyPayout.find(filter).session(session);
      for (const payout of payouts as any[]) {
        const now = new Date();
        if (payout.activeQr?.reference) closeActiveQr(payout, "CANCELLED", "Beneficiary payout UPI details were reviewed", now);
        if (Number(payout.outstandingPaise ?? 0) > 0 && (payout.status === "CALCULATED" || payout.holdType === "BENEFICIARY_UPI_REVIEW")) {
          payout.beneficiarySnapshot = { upiId: beneficiary.payoutUpiId, beneficiaryName: beneficiary.payoutBeneficiaryName, upiStatus: beneficiary.payoutUpiStatus };
          payout.status = Number(payout.paidAmountPaise ?? 0) > 0 ? "PARTIALLY_PAID" : "CALCULATED";
          payout.holdType = null; payout.holdReason = "";
          payout.approvedBy = null;
          payout.approvedAt = null;
          refreshedPayouts += 1;
        } else if (payout.holdType === "ADMIN") {
          heldPayouts += 1;
        }
        payout.version = Number(payout.version ?? 1) + 1;
        await payout.save({ session });
      }
    }
    return { beneficiary, refreshedPayouts, heldPayouts };
  });
  await audit(req, `PAYOUT_UPI_${body.decision}`, type, String(result.beneficiary._id), { note: body.note ?? "", refreshedPayouts: result.refreshedPayouts, heldPayouts: result.heldPayouts });
  ok(res, { beneficiaryType: type, beneficiaryId: String(result.beneficiary._id), payoutUpiStatus: result.beneficiary.payoutUpiStatus, reviewedAt: result.beneficiary.payoutUpiReviewedAt, note: result.beneficiary.payoutUpiReviewNote, refreshedPayouts: result.refreshedPayouts, heldPayouts: result.heldPayouts });
}));
adminRouter.post("/admin/weekly-payouts/:payoutId/approve", asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req);
  const lateRefundsAdded = await inTransaction(async session => syncLateRefundsForRestaurantPayout(routeParam(req, "payoutId"), session));
  if (lateRefundsAdded) throw new HttpError(409, "Late refunds were added to settlement reconciliation; review them before approval", "PAYOUT_RECONCILIATION_REQUIRED");
  const payout = await inTransaction(async session => {
    const current: any = await WeeklyPayout.findById(routeParam(req, "payoutId")).session(session);
    if (!current) throw new HttpError(404, "Weekly payout not found", "WEEKLY_PAYOUT_NOT_FOUND");
    const pendingReconciliations = current.beneficiaryType === "RESTAURANT"
      ? await RestaurantSettlementReconciliationItem.countDocuments({ weeklyPayoutId: current._id, status: "PENDING_REVIEW" }).session(session)
      : 0;
    if (!canApproveWeeklyPayout({ status: current.status, payoutAmountPaise: Number(current.payoutAmountPaise), outstandingPaise: Number(current.outstandingPaise), pendingReconciliationCount: pendingReconciliations })) {
      throw new HttpError(409, pendingReconciliations ? "Resolve pending settlement reconciliation items before approval" : "Only a positive calculated payout with an outstanding balance can be approved", pendingReconciliations ? "PAYOUT_RECONCILIATION_REQUIRED" : "WEEKLY_PAYOUT_NOT_APPROVABLE");
    }
    const beneficiary: any = current.beneficiaryType === "RESTAURANT"
      ? await Restaurant.findById(current.restaurantId).session(session)
      : await Captain.findById(current.captainId).session(session);
    if (!beneficiary || beneficiary.payoutUpiStatus !== "APPROVED" || beneficiary.payoutUpiId !== current.beneficiarySnapshot.upiId || beneficiary.payoutBeneficiaryName !== current.beneficiarySnapshot.beneficiaryName) {
      throw new HttpError(409, "Beneficiary UPI details are missing, changed or not Admin-approved; review the latest details before approval", "PAYOUT_BENEFICIARY_NOT_APPROVED");
    }
    if (current.activeQr?.reference) closeActiveQr(current, "SUPERSEDED", "Payout was explicitly re-approved; a fresh QR is required", new Date());
    current.status = Number(current.paidAmountPaise ?? 0) > 0 ? "PARTIALLY_PAID" : "APPROVED";
    current.holdType = null; current.holdReason = ""; current.approvedBy = admin._id as any; current.approvedAt = new Date();
    current.version = Number(current.version ?? 1) + 1;
    await current.save({ session });
    return current;
  });
  await audit(req, "WEEKLY_PAYOUT_APPROVED", "WeeklyPayout", String(payout._id), { payoutNumber: payout.payoutNumber, amountPaise: payout.payoutAmountPaise });
  ok(res, payout);
}));
adminRouter.post("/admin/weekly-payouts/:payoutId/qr", asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req);
  const lateRefundsAdded = await inTransaction(async session => syncLateRefundsForRestaurantPayout(routeParam(req, "payoutId"), session));
  if (lateRefundsAdded) throw new HttpError(409, "Late refunds were added to settlement reconciliation; review them before QR generation", "PAYOUT_RECONCILIATION_REQUIRED");
  const reference = `BLW${Date.now().toString(36).toUpperCase()}${randomBytes(3).toString("hex").toUpperCase()}`;
  const result = await inTransaction(async session => {
    const payout: any = await WeeklyPayout.findById(routeParam(req, "payoutId")).session(session);
    if (!payout) throw new HttpError(404, "Weekly payout not found", "WEEKLY_PAYOUT_NOT_FOUND");
    const now = new Date();
    if (payout.activeQr?.reference && isWeeklyPayoutQrExpired(payout.activeQr.expiresAt ?? getWeeklyPayoutQrExpiry(payout.activeQr.generatedAt ?? now), now)) {
      closeActiveQr(payout, "EXPIRED", "Application-side UPI QR reference expired", now);
      payout.status = getWeeklyPayoutStatusAfterQrClose({ payoutAmountPaise: Number(payout.payoutAmountPaise ?? 0), paidAmountPaise: Number(payout.paidAmountPaise ?? 0), approvedAt: payout.approvedAt, approvedBy: payout.approvedBy });
    }
    if (payout.beneficiaryType === "RESTAURANT" && await RestaurantSettlementReconciliationItem.exists({ weeklyPayoutId: payout._id, status: "PENDING_REVIEW" }).session(session)) {
      throw new HttpError(409, "Resolve pending settlement reconciliation items before QR generation", "PAYOUT_RECONCILIATION_REQUIRED");
    }
    if (!isWeeklyPayoutApproved({ status: payout.status, approvedAt: payout.approvedAt, approvedBy: payout.approvedBy })) throw new HttpError(409, "Payout must be explicitly approved by an Admin before QR generation", "WEEKLY_PAYOUT_NOT_APPROVED");
    const outstanding = normalizeAmount(payout.outstandingPaise);
    if (outstanding <= 0 || payout.status === "PAID") throw new HttpError(409, "This payout has no outstanding amount", "NO_OUTSTANDING_PAYOUT");
    const beneficiary: any = payout.beneficiaryType === "RESTAURANT" ? await Restaurant.findById(payout.restaurantId).session(session) : await Captain.findById(payout.captainId).session(session);
    if (!beneficiary || beneficiary.payoutUpiStatus !== "APPROVED" || beneficiary.payoutUpiId !== payout.beneficiarySnapshot.upiId || beneficiary.payoutBeneficiaryName !== payout.beneficiarySnapshot.beneficiaryName) throw new HttpError(409, "The payout UPI details are no longer approved for this beneficiary", "PAYOUT_BENEFICIARY_NOT_APPROVED");
    if (payout.activeQr?.reference) closeActiveQr(payout, "SUPERSEDED", "A replacement QR was generated", now);
    const amountForQr = outstanding;
    const note = `${payout.beneficiaryType === "RESTAURANT" ? "Restaurant" : "Rider incentive"} payout ${payout.payoutNumber}`;
    const payload = buildUpiPaymentUri({ upiId: payout.beneficiarySnapshot.upiId, beneficiaryName: payout.beneficiarySnapshot.beneficiaryName, amountPaise: amountForQr, reference, note });
    const imageDataUrl = await QRCode.toDataURL(payload, { errorCorrectionLevel: "M", margin: 2, width: 512 });
    const version = Number(payout.version ?? 1) + 1;
    const expiresAt = getWeeklyPayoutQrExpiry(now);
    const qrSnapshot = { reference, payload, amountPaise: amountForQr, currency: "INR", upiIdSnapshot: payout.beneficiarySnapshot.upiId, beneficiaryNameSnapshot: payout.beneficiarySnapshot.beneficiaryName, version, status: "ACTIVE", generatedAt: now, expiresAt, generatedBy: admin._id };
    payout.activeQr = { ...qrSnapshot, imageDataUrl } as any;
    payout.qrHistory.push(qrSnapshot as any);
    payout.status = "QR_GENERATED"; payout.version = version; await payout.save({ session });
    return { payout, amountForQr, expiresAt, payload, imageDataUrl };
  });
  const { payout, amountForQr, expiresAt, payload, imageDataUrl } = result;
  await audit(req, "WEEKLY_PAYOUT_QR_GENERATED", "WeeklyPayout", String(payout._id), { reference, amountPaise: amountForQr, expiresAt, version: payout.version });
  ok(res, { payoutId: String(payout._id), payoutNumber: payout.payoutNumber, beneficiary: payout.beneficiarySnapshot.beneficiaryName, upiId: payout.beneficiarySnapshot.upiId, amountPaise: amountForQr, reference, uri: payload, qrCodeDataUrl: imageDataUrl, generatedAt: payout.activeQr.generatedAt, expiresAt, status: "QR_GENERATED", warning: "ByLoop expiry closes this application-side reference only; it cannot revoke a QR already copied into an external UPI app. Scanning does not confirm payment. Record the actual UTR after transfer." }, 201);
}));
adminRouter.post("/admin/weekly-payouts/:payoutId/payments", asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req);
  const body = z.object({ amountPaise: z.number().int().positive().max(1_000_000_000), utr: z.string().trim().min(6).max(120), paymentAt: z.string().datetime(), idempotencyKey: idempotencySchema, qrReference: z.string().trim().min(6).max(80).regex(/^BLW[A-Z0-9]{8,40}$/), note: z.string().trim().max(1000).optional() }).strict().parse(req.body);
  const utr = normalizeUtr(body.utr); const paymentAt = new Date(body.paymentAt);
  if (paymentAt.getTime() > Date.now() + 24 * 60 * 60_000) throw new HttpError(400, "Payment date cannot be in the future", "INVALID_PAYOUT_DATE");
  const priorConfirmedPayment = await WeeklyPayoutPayment.findOne({ weeklyPayoutId: routeParam(req, "payoutId"), idempotencyKey: body.idempotencyKey, eventType: "PAYMENT_CONFIRMED" }).lean();
  if (!priorConfirmedPayment) {
    const lateRefundsAdded = await inTransaction(async session => syncLateRefundsForRestaurantPayout(routeParam(req, "payoutId"), session));
    if (lateRefundsAdded) throw new HttpError(409, "Late refunds require settlement reconciliation before payment confirmation", "PAYOUT_RECONCILIATION_REQUIRED");
  }
  // Expire only the exact QR reference supplied for this payment attempt. A bad
  // or cross-payout reference must not mutate another payout's QR lifecycle.
  const requestedQrOwner: any = await WeeklyPayout.findOne({ "activeQr.reference": body.qrReference });
  if (requestedQrOwner && String(requestedQrOwner._id) === routeParam(req, "payoutId")
    && isWeeklyPayoutQrExpired(requestedQrOwner.activeQr?.expiresAt ?? getWeeklyPayoutQrExpiry(requestedQrOwner.activeQr?.generatedAt ?? new Date()), new Date())) {
    await expireActivePayoutQr(requestedQrOwner, new Date());
    throw new HttpError(409, "The application-side payout QR has expired; generate a new QR for the outstanding balance", "PAYOUT_QR_EXPIRED");
  }
  let result: any;
  try {
    result = await inTransaction(async session => {
      const prior = await WeeklyPayoutPayment.findOne({ idempotencyKey: body.idempotencyKey }).session(session);
      const payoutId = routeParam(req, "payoutId");
      if (prior) {
        if (String(prior.weeklyPayoutId) !== payoutId || prior.eventType !== "PAYMENT_CONFIRMED" || prior.amountPaise !== body.amountPaise || prior.normalizedUtr !== utr || prior.qrReference !== body.qrReference) throw new HttpError(409, "Idempotency key is already used for another payout confirmation", "WEEKLY_PAYOUT_IDEMPOTENCY_CONFLICT");
        return { payment: prior, payout: await WeeklyPayout.findById(payoutId).session(session), reused: true };
      }
      if (await SettlementPayment.exists({ normalizedReference: utr }).session(session) || await IncentivePayout.exists({ normalizedReference: utr }).session(session) || await WeeklyPayoutPayment.exists({ normalizedUtr: utr }).session(session)) throw new HttpError(409, "This UTR has already been recorded", "DUPLICATE_PAYOUT_UTR");
      const payout: any = await WeeklyPayout.findOne({ "activeQr.reference": body.qrReference }).session(session);
      if (!payout) {
        const historicalOwner: any = await WeeklyPayout.findOne({ "qrHistory.reference": body.qrReference }).session(session).lean();
        if (!historicalOwner) throw new HttpError(404, "QR reference was not found", "PAYOUT_QR_REFERENCE_UNKNOWN");
        if (String(historicalOwner._id) !== payoutId) throw new HttpError(409, "QR reference belongs to a different payout", "PAYOUT_QR_PAYOUT_MISMATCH");
        const historicalQr = (historicalOwner.qrHistory ?? []).find((item: any) => item.reference === body.qrReference);
        const historicalCode = validateWeeklyPayoutQrPayment({ requestedReference: body.qrReference, payoutId, qrPayoutId: String(historicalOwner._id), qr: historicalQr, now: new Date(), paymentAmountPaise: body.amountPaise, outstandingPaise: Number(historicalOwner.outstandingPaise ?? 0), expectedUpiId: String(historicalOwner.beneficiarySnapshot?.upiId ?? ""), expectedBeneficiaryName: String(historicalOwner.beneficiarySnapshot?.beneficiaryName ?? "") });
        const historicalMessages: Record<string, string> = {
          PAYOUT_QR_EXPIRED: "This QR has expired; generate a new QR for the outstanding balance",
          PAYOUT_QR_CANCELLED: "This QR was cancelled and cannot be used",
          PAYOUT_QR_SUPERSEDED: "This QR was superseded; use the latest generated QR",
          PAYOUT_QR_ALREADY_USED: "This QR has already been used for a confirmed payment",
        };
        const code = historicalCode ?? "PAYOUT_QR_NOT_ACTIVE";
        throw new HttpError(409, historicalMessages[code] ?? "This QR reference is no longer active", code);
      }
      if (String(payout._id) !== payoutId) throw new HttpError(409, "QR reference belongs to a different payout", "PAYOUT_QR_PAYOUT_MISMATCH");
      if (!payout || !["QR_GENERATED", "PAYMENT_PENDING", "PARTIALLY_PAID"].includes(payout.status)) throw new HttpError(409, "Payout is not awaiting manual payment", "WEEKLY_PAYOUT_NOT_PAYABLE");
      if (payout.beneficiaryType === "RESTAURANT" && await RestaurantSettlementReconciliationItem.exists({ weeklyPayoutId: payout._id, status: "PENDING_REVIEW" }).session(session)) {
        throw new HttpError(409, "Pending settlement reconciliation must be resolved before payment confirmation", "PAYOUT_RECONCILIATION_REQUIRED");
      }
      if (!isWeeklyPayoutApproved({ status: payout.status, approvedAt: payout.approvedAt, approvedBy: payout.approvedBy })) throw new HttpError(409, "Payout approval is missing", "WEEKLY_PAYOUT_NOT_APPROVED");
      const alreadyUsedQr = await WeeklyPayoutPayment.exists({ qrReference: body.qrReference, eventType: "PAYMENT_CONFIRMED" }).session(session);
      const beneficiary: any = payout.beneficiaryType === "RESTAURANT"
        ? await Restaurant.findById(payout.restaurantId).session(session)
        : await Captain.findById(payout.captainId).session(session);
      if (!beneficiary || beneficiary.payoutUpiStatus !== "APPROVED"
        || beneficiary.payoutUpiId !== payout.beneficiarySnapshot?.upiId
        || beneficiary.payoutBeneficiaryName !== payout.beneficiarySnapshot?.beneficiaryName
        || payout.activeQr?.upiIdSnapshot !== beneficiary.payoutUpiId
        || payout.activeQr?.beneficiaryNameSnapshot !== beneficiary.payoutBeneficiaryName) {
        throw new HttpError(409, "QR beneficiary no longer matches the approved payout beneficiary", "PAYOUT_QR_BENEFICIARY_MISMATCH");
      }
      const qrError = validateWeeklyPayoutQrPayment({
        requestedReference: body.qrReference,
        payoutId,
        qrPayoutId: String(payout._id),
        qr: payout.activeQr,
        now: new Date(),
        paymentAmountPaise: body.amountPaise,
        outstandingPaise: normalizeAmount(payout.outstandingPaise),
        expectedUpiId: beneficiary.payoutUpiId,
        expectedBeneficiaryName: beneficiary.payoutBeneficiaryName,
        alreadyUsed: Boolean(alreadyUsedQr),
      });
      if (qrError) {
        const qrMessages: Record<string, string> = {
          PAYOUT_QR_REFERENCE_REQUIRED: "A QR reference is required for successful payout confirmation",
          PAYOUT_QR_REFERENCE_INVALID: "QR reference format is invalid",
          PAYOUT_QR_REFERENCE_UNKNOWN: "QR reference was not found",
          PAYOUT_QR_PAYOUT_MISMATCH: "QR reference belongs to a different payout",
          PAYOUT_QR_BENEFICIARY_MISMATCH: "QR beneficiary does not match the approved payout beneficiary",
          PAYOUT_QR_EXPIRED: "The application-side payout QR has expired; generate a new QR for the outstanding balance",
          PAYOUT_QR_CANCELLED: "This QR was cancelled and cannot be used",
          PAYOUT_QR_SUPERSEDED: "This QR was superseded; use the latest generated QR",
          PAYOUT_QR_ALREADY_USED: "This QR has already been used for a confirmed payment",
          PAYOUT_QR_NOT_ACTIVE: "This QR is not active",
          PAYOUT_QR_AMOUNT_MISMATCH: "Active QR amount does not match the current approved outstanding payout amount",
          PAYOUT_AMOUNT_EXCEEDS_OUTSTANDING: "Actual transfer cannot exceed the active QR or outstanding payout amount",
        };
        throw new HttpError(qrError === "PAYOUT_AMOUNT_EXCEEDS_OUTSTANDING" ? 422 : 409, qrMessages[qrError] ?? "QR validation failed", qrError);
      }
      const [payment] = await WeeklyPayoutPayment.create([{ weeklyPayoutId: payout._id, amountPaise: body.amountPaise, eventType: "PAYMENT_CONFIRMED", method: "UPI", utr: body.utr.trim(), normalizedUtr: utr, qrReference: body.qrReference, paymentAt, recordedBy: admin._id, idempotencyKey: body.idempotencyKey, note: body.note ?? "" }], { session });
      if (!payment) throw new HttpError(500, "Weekly payout payment could not be recorded", "WEEKLY_PAYOUT_PAYMENT_CREATE_FAILED");
      payout.paidAmountPaise = normalizeAmount(payout.paidAmountPaise) + body.amountPaise;
      payout.outstandingPaise = normalizeAmount(payout.payoutAmountPaise) - payout.paidAmountPaise;
      payout.lastPaymentAt = paymentAt;
      payout.status = deriveWeeklyPayoutStatus(payout.payoutAmountPaise, payout.paidAmountPaise);
      if (payout.status === "PAID") payout.paidAt = paymentAt;
      if (payout.activeQr) closeActiveQr(payout, payout.status === "PAID" ? "USED" : "SUPERSEDED", payout.status === "PAID" ? "Payout fully recorded as paid" : "Outstanding amount changed after partial payment", paymentAt);
      await payout.save({ session });
      let settlement: any = null;
      if (payout.beneficiaryType === "RESTAURANT" && payout.restaurantSettlementId) {
        settlement = await RestaurantSettlement.findById(payout.restaurantSettlementId).session(session);
        if (!settlement || Number(settlement.paidAmountPaise ?? 0) + body.amountPaise > Number(settlement.payablePaise)) throw new HttpError(409, "Underlying restaurant settlement balance does not match weekly payout", "RESTAURANT_SETTLEMENT_BALANCE_MISMATCH");
        const normalizedReference = utr;
        const [legacyPayment] = await SettlementPayment.create([{ settlementId: settlement._id, amountPaise: body.amountPaise, transferDate: paymentAt, method: "UPI", reference: body.utr.trim(), normalizedReference, idempotencyKey: `weekly:${body.idempotencyKey}`, recordedBy: admin._id, note: `Weekly payout ${payout.payoutNumber}${body.note ? ` · ${body.note}` : ""}` }], { session });
        if (!legacyPayment) throw new HttpError(500, "Settlement payment record could not be created", "SETTLEMENT_PAYMENT_CREATE_FAILED");
        settlement.paidAmountPaise = Number(settlement.paidAmountPaise ?? 0) + body.amountPaise;
        settlement.status = deriveSettlementStatus(settlement.paidAmountPaise, settlement.payablePaise);
        settlement.lastPaidAt = paymentAt; await settlement.save({ session });
        if (settlement.status === "PAID") await releaseIncentiveSettlementAllocations(String(settlement._id), session, paymentAt);
        await RestaurantSettlementAudit.create([{ settlementId: settlement._id, eventType: "WEEKLY_PAYOUT_PAYMENT_RECORDED", actorId: admin._id, details: { weeklyPayoutId: payout._id, weeklyPaymentId: payment._id, settlementPaymentId: legacyPayment._id, amountPaise: body.amountPaise, utr, status: settlement.status } }], { session });
      } else if (payout.beneficiaryType === "CAPTAIN") {
        const allocations = await WeeklyPayoutRewardAllocation.find({ weeklyPayoutId: payout._id, status: { $in: ["RESERVED", "PARTIALLY_PAID"] } }).sort({ createdAt: 1, _id: 1 }).session(session);
        const planned = planCaptainPaymentAllocations(body.amountPaise, (allocations as any[]).map(allocation => ({ id: String(allocation._id), rewardId: String(allocation.rewardId), amountPaise: Number(allocation.amountPaise), paidAmountPaise: Number(allocation.paidAmountPaise ?? (allocation.status === "PAID" ? allocation.amountPaise : 0)) })));
        for (const chunk of planned) {
          const allocation: any = allocations.find((item: any) => String(item._id) === chunk.allocationId);
          const reward: any = await IncentiveReward.findById(chunk.rewardId).session(session);
          if (!allocation || !reward) throw new HttpError(409, "An allocated incentive is no longer payable", "WEEKLY_INCENTIVE_STATE_MISMATCH");
          const offerChanged = await IncentiveOffer.updateOne({ _id: reward.offerId, budgetReservedPaise: { $gte: chunk.amountPaise } }, { $inc: { budgetReservedPaise: -chunk.amountPaise, budgetPaidPaise: chunk.amountPaise } }, { session });
          const capChanged = await IncentiveCaptainCap.updateOne({ offerId: reward.offerId, captainId: reward.captainId }, { $inc: { paidPaise: chunk.amountPaise } }, { session });
          if (offerChanged.modifiedCount !== 1 || capChanged.modifiedCount !== 1) throw new HttpError(409, "Incentive funding ledger is inconsistent", "WEEKLY_INCENTIVE_LEDGER_CONFLICT");
          const [paymentAllocation] = await WeeklyPayoutPaymentRewardAllocation.create([{ weeklyPayoutId: payout._id, paymentId: payment._id, originalPaymentId: payment._id, rewardAllocationId: allocation._id, rewardId: reward._id, amountPaise: chunk.amountPaise, eventType: "PAID" }], { session });
          if (!paymentAllocation) throw new HttpError(500, "Payout reward allocation could not be created", "PAYOUT_REWARD_ALLOCATION_CREATE_FAILED");
          const paidAmount = Number(allocation.paidAmountPaise ?? 0) + chunk.amountPaise;
          allocation.paidAmountPaise = paidAmount;
          allocation.status = paidAmount >= Number(allocation.amountPaise) ? "PAID" : "PARTIALLY_PAID";
          allocation.paidAt = allocation.status === "PAID" ? paymentAt : undefined;
          await allocation.save({ session });
          if (allocation.status === "PAID") {
            const existingPayout: any = await IncentivePayout.findOne({ rewardId: reward._id, sourceType: "INCENTIVE_REWARD" }).session(session);
            if (!existingPayout) {
              await IncentivePayout.create([{ sourceType: "INCENTIVE_REWARD", rewardId: reward._id, captainId: reward.captainId, restaurantId: reward.restaurantId, outletId: reward.outletId, amountPaise: allocation.amountPaise, method: "UPI", reference: body.utr.trim(), normalizedReference: `${utr}:${String(reward._id).slice(-12)}`, idempotencyKey: `weekly:${String(payout._id)}:${String(reward._id)}`, recordedBy: admin._id, paidAt: paymentAt, note: `Weekly payout ${payout.payoutNumber}` }], { session });
            } else {
              await IncentivePayoutReversal.create([{ operationKey: `weekly-payout-reinstatement:${String(payment._id)}:${String(reward._id)}`, operationType: "REINSTATEMENT", payoutId: existingPayout._id, rewardId: reward._id, amountPaise: chunk.amountPaise, reference: body.utr.trim(), recordedBy: admin._id, note: `Weekly payout ${payout.payoutNumber} reinstated after a recorded reversal.` }], { session });
            }
            reward.status = "PAID"; reward.paidAt = paymentAt; reward.payoutReference = body.utr.trim(); reward.paidByAdminId = admin._id as any;
          } else {
            reward.status = "READY_FOR_CAPTAIN_PAYOUT"; reward.paidAt = null; reward.payoutReference = null; reward.paidByAdminId = null;
          }
          await reward.save({ session });
          await IncentiveFinancialLedger.create([{ operationKey: `incentive:weekly-payout:${String(payment._id)}:${String(reward._id)}:${String(paymentAllocation._id)}`, entryType: "CAPTAIN_PAYOUT_CONFIRMED", restaurantId: reward.restaurantId, outletId: reward.outletId, offerId: reward.offerId, rewardId: reward._id, captainId: reward.captainId, amountPaise: chunk.amountPaise, captainPayoutPaise: chunk.amountPaise, actorId: admin._id, actorRole: "ADMIN", reference: body.utr.trim(), note: `Weekly Admin incentive payment allocation ${payout.payoutNumber}.` }], { session });
        }
      }
      return { payment, payout, settlement, reused: false };
    });
  } catch (error: any) {
    if (error?.code === 11000) throw new HttpError(409, "This UTR, payment idempotency key or settlement reference has already been recorded", "DUPLICATE_PAYOUT_CONFIRMATION");
    throw error;
  }
  if (!result.reused) await audit(req, "WEEKLY_PAYOUT_PAYMENT_CONFIRMED", "WeeklyPayout", routeParam(req, "payoutId"), { paymentId: String(result.payment._id), amountPaise: body.amountPaise, utr, qrReference: body.qrReference });
  ok(res, result, result.reused ? 200 : 201);
}));
adminRouter.post("/admin/weekly-payouts/:payoutId/payment-attempts", asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req);
  const body = z.object({ amountPaise: z.number().int().positive().max(1_000_000_000), idempotencyKey: idempotencySchema, reason: z.string().trim().min(3).max(1000) }).strict().parse(req.body);
  const payout: any = await WeeklyPayout.findById(routeParam(req, "payoutId"));
  if (!payout || ["PAID", "CANCELLED"].includes(payout.status)) throw new HttpError(409, "Payout does not accept new payment attempts", "PAYOUT_NOT_PAYABLE");
  const payment = await WeeklyPayoutPayment.create({ weeklyPayoutId: payout._id, amountPaise: body.amountPaise, eventType: "PAYMENT_FAILED", method: "UPI", recordedBy: admin._id, idempotencyKey: body.idempotencyKey, note: body.reason });
  await audit(req, "WEEKLY_PAYOUT_PAYMENT_FAILED", "WeeklyPayout", String(payout._id), { paymentId: String(payment._id), amountPaise: body.amountPaise, reason: body.reason });
  ok(res, { payment, payout }, 201);
}));

adminRouter.post("/admin/weekly-payouts/:payoutId/payments/:paymentId/reverse", asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req);
  const body = z.object({ reference: z.string().trim().min(6).max(120), reason: z.string().trim().min(3).max(1000), amountPaise: z.number().int().positive().max(1_000_000_000).optional(), idempotencyKey: idempotencySchema }).strict().parse(req.body);
  const result = await inTransaction(async session => {
    const payout: any = await WeeklyPayout.findById(routeParam(req, "payoutId")).session(session);
    const original: any = await WeeklyPayoutPayment.findOne({ _id: routeParam(req, "paymentId"), weeklyPayoutId: routeParam(req, "payoutId"), eventType: "PAYMENT_CONFIRMED" }).session(session);
    if (!payout || !original) throw new HttpError(404, "Payout payment not found", "PAYOUT_PAYMENT_NOT_FOUND");
    const priorRequest = await WeeklyPayoutPaymentReversal.findOne({ idempotencyKey: body.idempotencyKey }).session(session);
    if (priorRequest) {
      if (String(priorRequest.originalPaymentId) !== String(original._id) || priorRequest.amountPaise !== (body.amountPaise ?? priorRequest.amountPaise)) throw new HttpError(409, "Reversal idempotency key conflicts with an existing reversal", "PAYOUT_REVERSAL_IDEMPOTENCY_CONFLICT");
      return { payout, reversal: priorRequest, reused: true };
    }
    const newReversals = await WeeklyPayoutPaymentReversal.find({ originalPaymentId: original._id }).session(session).lean();
    const legacyReversals = await WeeklyPayoutPayment.find({ originalPaymentId: original._id, eventType: "PAYMENT_REVERSED" }).session(session).lean();
    const alreadyReversed = newReversals.reduce((sum: number, item: any) => sum + Number(item.amountPaise ?? 0), 0) + legacyReversals.reduce((sum: number, item: any) => sum + Number(item.amountPaise ?? 0), 0);
    const remainingOnPayment = Number(original.amountPaise) - alreadyReversed;
    if (remainingOnPayment <= 0) throw new HttpError(409, "This payment has already been fully reversed", "PAYOUT_PAYMENT_ALREADY_REVERSED");
    const normalizedReversalReference = normalizeUtr(body.reference);
    if (await WeeklyPayoutPaymentReversal.exists({ normalizedReference: normalizedReversalReference }).session(session) || await WeeklyPayoutPayment.exists({ normalizedUtr: normalizedReversalReference }).session(session) || await SettlementPayment.exists({ normalizedReference: normalizedReversalReference }).session(session) || await IncentivePayout.exists({ normalizedReference: normalizedReversalReference }).session(session)) throw new HttpError(409, "This reversal reference has already been used", "DUPLICATE_PAYOUT_REVERSAL_REFERENCE");
    const amountToReverse = body.amountPaise ?? remainingOnPayment;
    if (amountToReverse > remainingOnPayment) throw new HttpError(422, "Reversal exceeds the unreversed amount of this payment", "PAYOUT_REVERSAL_EXCEEDS_PAYMENT");
    if (amountToReverse > Number(payout.paidAmountPaise ?? 0)) throw new HttpError(409, "Reversal exceeds the recorded paid payout balance", "PAYOUT_REVERSAL_BALANCE_CONFLICT");
    let paidAllocations: any[] = [];
    let plannedReversals: any[] = [];
    let priorAllocationReversals: any[] = [];
    if (payout.beneficiaryType === "CAPTAIN") {
      paidAllocations = await WeeklyPayoutPaymentRewardAllocation.find({ originalPaymentId: original._id, eventType: "PAID" }).sort({ createdAt: 1, _id: 1 }).session(session).lean();
      // Backward compatibility: infer payment-to-incentive mapping only if one
      // historical confirmed payment exactly funded the whole payout. Otherwise
      // allocation provenance is ambiguous and a manual reconciliation is safer.
      if (!paidAllocations.length) {
        const confirmedPayments = await WeeklyPayoutPayment.countDocuments({ weeklyPayoutId: payout._id, eventType: "PAYMENT_CONFIRMED" }).session(session);
        const oldAllocations = await WeeklyPayoutRewardAllocation.find({ weeklyPayoutId: payout._id, status: "PAID" }).sort({ createdAt: 1, _id: 1 }).session(session);
        const oldTotal = oldAllocations.reduce((sum: number, item: any) => sum + Number(item.amountPaise), 0);
        if (confirmedPayments !== 1 || oldTotal !== Number(original.amountPaise)) throw new HttpError(409, "Legacy payment has no safe payment-wise incentive allocation history; manual reconciliation is required", "PAYOUT_REVERSAL_ALLOCATION_AMBIGUOUS");
        for (const old of oldAllocations as any[]) {
          const [mapped] = await WeeklyPayoutPaymentRewardAllocation.create([{ weeklyPayoutId: payout._id, paymentId: original._id, originalPaymentId: original._id, rewardAllocationId: old._id, rewardId: old.rewardId, amountPaise: old.amountPaise, eventType: "PAID" }], { session });
          if (!mapped) throw new HttpError(500, "Legacy payout allocation mapping could not be created", "PAYOUT_ALLOCATION_MAPPING_CREATE_FAILED");
          paidAllocations.push(mapped.toObject());
        }
      }
      priorAllocationReversals = await WeeklyPayoutPaymentRewardAllocation.find({ originalPaymentId: original._id, eventType: "REVERSED" }).session(session).lean();
      try {
        plannedReversals = planCaptainPaymentReversal(amountToReverse, paidAllocations.map((item: any) => ({ id: String(item._id), allocationId: String(item.rewardAllocationId), rewardId: String(item.rewardId), amountPaise: Number(item.amountPaise) })), priorAllocationReversals.map((item: any) => ({ originalAllocationId: String(item.originalAllocationId), amountPaise: Number(item.amountPaise) })));
      } catch (error: any) {
        throw new HttpError(409, error?.message ?? "Captain payment allocation reversal cannot be reconciled", "PAYOUT_REVERSAL_ALLOCATION_CONFLICT");
      }
    }
    const [reversal] = await WeeklyPayoutPaymentReversal.create([{ weeklyPayoutId: payout._id, originalPaymentId: original._id, amountPaise: amountToReverse, reference: body.reference, normalizedReference: normalizedReversalReference, idempotencyKey: body.idempotencyKey, recordedBy: admin._id, reason: body.reason }], { session });
    if (!reversal) throw new HttpError(500, "Weekly payout reversal could not be recorded", "WEEKLY_PAYOUT_REVERSAL_CREATE_FAILED");
    payout.paidAmountPaise = Number(payout.paidAmountPaise) - amountToReverse;
    payout.outstandingPaise = Number(payout.payoutAmountPaise) - payout.paidAmountPaise;
    payout.status = deriveWeeklyPayoutStatus(payout.payoutAmountPaise, payout.paidAmountPaise);
    payout.paidAt = undefined;
    payout.approvedBy = null; payout.approvedAt = null;
    if (payout.activeQr?.reference) closeActiveQr(payout, "SUPERSEDED", "Outstanding payout balance changed after a payment reversal", new Date());
    await payout.save({ session });
    if (payout.beneficiaryType === "RESTAURANT" && payout.restaurantSettlementId) {
      const settlement: any = await RestaurantSettlement.findById(payout.restaurantSettlementId).session(session);
      if (!settlement || Number(settlement.paidAmountPaise) < amountToReverse) throw new HttpError(409, "Restaurant settlement reversal exceeds recorded paid value", "SETTLEMENT_REVERSAL_CONFLICT");
      settlement.paidAmountPaise = Number(settlement.paidAmountPaise) - amountToReverse; settlement.status = deriveSettlementStatus(settlement.paidAmountPaise, settlement.payablePaise); settlement.lastPaidAt = new Date(); await settlement.save({ session });
      await RestaurantSettlementAudit.create([{ settlementId: settlement._id, eventType: "WEEKLY_PAYOUT_PAYMENT_REVERSED", actorId: admin._id, details: { weeklyPayoutId: payout._id, originalPaymentId: original._id, reversalId: reversal._id, amountPaise: amountToReverse, reason: body.reason } }], { session });
    }
    if (payout.beneficiaryType === "CAPTAIN") {
      for (const chunk of plannedReversals) {
        const rewardAllocation: any = await WeeklyPayoutRewardAllocation.findById(chunk.allocationId).session(session);
        const reward: any = await IncentiveReward.findById(chunk.rewardId).session(session);
        if (!rewardAllocation || !reward) throw new HttpError(409, "Incentive allocation needed for this reversal no longer exists", "WEEKLY_INCENTIVE_REVERSAL_CONFLICT");
        const storedPaid = Number(rewardAllocation.paidAmountPaise ?? 0);
        const paidBefore = rewardAllocation.status === "PAID" && storedPaid === 0 ? Number(rewardAllocation.amountPaise) : storedPaid;
        if (paidBefore < chunk.amountPaise) throw new HttpError(409, "Incentive allocation paid balance is smaller than the requested reversal", "WEEKLY_INCENTIVE_REVERSAL_CONFLICT");
        const offerChanged = await IncentiveOffer.updateOne({ _id: reward.offerId, budgetPaidPaise: { $gte: chunk.amountPaise } }, { $inc: { budgetPaidPaise: -chunk.amountPaise, budgetReservedPaise: chunk.amountPaise } }, { session });
        const capChanged = await IncentiveCaptainCap.updateOne({ offerId: reward.offerId, captainId: reward.captainId, paidPaise: { $gte: chunk.amountPaise } }, { $inc: { paidPaise: -chunk.amountPaise } }, { session });
        if (offerChanged.modifiedCount !== 1 || capChanged.modifiedCount !== 1) throw new HttpError(409, "Incentive funding reversal failed", "WEEKLY_INCENTIVE_REVERSAL_CONFLICT");
        const originalAllocationRow: any = paidAllocations.find((item: any) => String(item._id) === chunk.paidAllocationId);
        await WeeklyPayoutPaymentRewardAllocation.create([{ weeklyPayoutId: payout._id, reversalId: reversal._id, originalPaymentId: original._id, originalAllocationId: originalAllocationRow._id, rewardAllocationId: rewardAllocation._id, rewardId: reward._id, amountPaise: chunk.amountPaise, eventType: "REVERSED" }], { session });
        rewardAllocation.paidAmountPaise = paidBefore - chunk.amountPaise;
        rewardAllocation.status = rewardAllocation.paidAmountPaise <= 0 ? "RESERVED" : rewardAllocation.paidAmountPaise >= rewardAllocation.amountPaise ? "PAID" : "PARTIALLY_PAID";
        rewardAllocation.paidAt = rewardAllocation.status === "PAID" ? rewardAllocation.paidAt : undefined;
        await rewardAllocation.save({ session });
        if (rewardAllocation.status !== "PAID") { reward.status = "READY_FOR_CAPTAIN_PAYOUT"; reward.paidAt = null; reward.payoutReference = null; reward.paidByAdminId = null; await reward.save({ session }); }
        const incentivePayout: any = await IncentivePayout.findOne({ rewardId: reward._id, sourceType: "INCENTIVE_REWARD" }).session(session);
        if (incentivePayout) await IncentivePayoutReversal.create([{ operationKey: `weekly-payout-reversal:${String(reversal._id)}:${String(reward._id)}:${String(rewardAllocation._id)}`, operationType: "REVERSAL", payoutId: incentivePayout._id, rewardId: reward._id, amountPaise: chunk.amountPaise, reference: body.reference, recordedBy: admin._id, note: body.reason }], { session });
        await IncentiveFinancialLedger.create([{ operationKey: `incentive:weekly-payout-reversal:${String(reversal._id)}:${String(reward._id)}:${String(rewardAllocation._id)}`, entryType: "CAPTAIN_PAYOUT_REVERSED", restaurantId: reward.restaurantId, outletId: reward.outletId, offerId: reward.offerId, rewardId: reward._id, captainId: reward.captainId, amountPaise: chunk.amountPaise, captainPayoutPaise: chunk.amountPaise, actorId: admin._id, actorRole: "ADMIN", reference: body.reference, note: body.reason }], { session });
      }
    }
    return { payout, reversal, reused: false };
  });
  if (!result.payout || !result.reversal) throw new HttpError(409, "Recorded payout reversal is no longer available", "PAYOUT_REVERSAL_NOT_FOUND");
  if (!result.reused) await audit(req, "WEEKLY_PAYOUT_PAYMENT_REVERSED", "WeeklyPayout", String(result.payout._id), { paymentId: routeParam(req, "paymentId"), reversalId: String(result.reversal._id), amountPaise: result.reversal.amountPaise, reason: body.reason, reference: body.reference });
  ok(res, result, result.reused ? 200 : 201);
}));
adminRouter.post("/admin/weekly-payouts/:payoutId/reconciliation/:itemId/resolve", asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req);
  const body = z.object({ decision: z.enum(["RESTAURANT_LIABLE", "NOT_RESTAURANT_LIABLE"]), liabilityAmountPaise: z.number().int().min(0).max(1_000_000_000).optional(), reason: z.string().trim().min(3).max(1000), idempotencyKey: idempotencySchema }).strict().parse(req.body);
  const result = await inTransaction(async session => {
    const payout: any = await WeeklyPayout.findOne({ _id: routeParam(req, "payoutId"), beneficiaryType: "RESTAURANT", status: { $in: ["RECONCILIATION_REQUIRED", "CALCULATED", "APPROVED", "QR_GENERATED", "PARTIALLY_PAID"] } }).session(session);
    if (!payout) throw new HttpError(409, "Restaurant payout is not available for refund reconciliation", "PAYOUT_RECONCILIATION_UNAVAILABLE");
    const item: any = await RestaurantSettlementReconciliationItem.findOne({ _id: routeParam(req, "itemId"), weeklyPayoutId: payout._id, status: "PENDING_REVIEW" }).session(session);
    if (!item) throw new HttpError(404, "Pending refund reconciliation item not found", "REFUND_RECONCILIATION_NOT_FOUND");
    if (body.decision === "NOT_RESTAURANT_LIABLE" && Number(body.liabilityAmountPaise ?? 0) !== 0) throw new HttpError(422, "A non-liable refund cannot carry a Restaurant deduction", "INVALID_REFUND_LIABILITY");
    const liability = body.decision === "RESTAURANT_LIABLE" ? (body.liabilityAmountPaise ?? Number(item.refundAmountPaise)) : 0;
    if (liability > Number(item.refundAmountPaise)) throw new HttpError(422, "Restaurant liability cannot exceed the confirmed refund amount", "REFUND_LIABILITY_EXCEEDS_REFUND");
    if (body.decision === "RESTAURANT_LIABLE" && liability <= 0) throw new HttpError(422, "Restaurant liability amount must be positive", "INVALID_REFUND_LIABILITY");
    if (liability > 0) {
      const paidAmount = Number(payout.paidAmountPaise ?? 0);
      // Never rewrite or claw back a payment already recorded. If a late debit
      // exceeds the unpaid balance, preserve the paid floor and carry the excess
      // debt into the next Restaurant settlement as a separate balance.
      const adjusted = applyLateRefundToRestaurantPayout(Number(payout.payoutAmountPaise), paidAmount, Number(payout.carryForwardDebitPaise ?? 0), liability);
      const carryForwardDelta = adjusted.carryForwardDeltaPaise;
      const nextAmount = adjusted.payoutAmountPaise;
      const [adjustment] = await WeeklyPayoutAdjustment.create([{ weeklyPayoutId: payout._id, amountPaise: -liability, category: "LATE_REFUND", reason: body.reason, createdBy: admin._id, idempotencyKey: body.idempotencyKey }], { session });
      if (!adjustment) throw new HttpError(500, "Refund payout adjustment could not be recorded", "PAYOUT_ADJUSTMENT_CREATE_FAILED");
      payout.payoutAmountPaise = nextAmount; payout.outstandingPaise = adjusted.outstandingPaise;
      payout.carryForwardDebitPaise = adjusted.carryForwardDebitPaise;
      payout.deductionTotalPaise = Number(payout.deductionTotalPaise ?? 0) + liability; payout.adjustmentsTotalPaise = Number(payout.adjustmentsTotalPaise ?? 0) - liability;
      payout.lineItems.push({ category: "LATE_REFUND", direction: "DEBIT", amountPaise: liability, sourceType: "REFUND", sourceId: String(item.refundId), description: body.reason } as any);
      const settlement: any = await RestaurantSettlement.findById(payout.restaurantSettlementId).session(session);
      if (!settlement || Number(settlement.paidAmountPaise ?? 0) > nextAmount) throw new HttpError(409, "Refund adjustment conflicts with the underlying Restaurant settlement", "SETTLEMENT_REFUND_ADJUSTMENT_CONFLICT");
      settlement.payablePaise = nextAmount; settlement.negativeBalancePaise = Number(settlement.negativeBalancePaise ?? 0) + carryForwardDelta;
      settlement.deductionsTotalPaise = Number(settlement.deductionsTotalPaise ?? 0) + liability;
      settlement.deductions = [...(settlement.deductions ?? []), { reason: `Late refunded order · ${String(item.orderId)}`, amountPaise: liability }];
      settlement.status = deriveSettlementStatus(Number(settlement.paidAmountPaise ?? 0), nextAmount);
      await settlement.save({ session });
      await RestaurantSettlementAudit.create([{ settlementId: settlement._id, eventType: "WEEKLY_PAYOUT_ADJUSTMENT", actorId: admin._id, details: { weeklyPayoutId: payout._id, refundId: item.refundId, adjustmentId: adjustment._id, amountPaise: liability, carryForwardDeltaPaise: carryForwardDelta, reason: body.reason } }], { session });
    } else if (await WeeklyPayoutAdjustment.exists({ idempotencyKey: body.idempotencyKey }).session(session)) {
      throw new HttpError(409, "Adjustment idempotency key has already been used", "PAYOUT_ADJUSTMENT_IDEMPOTENCY_CONFLICT");
    }
    item.status = body.decision; item.liabilityAmountPaise = liability; item.decisionReason = body.reason; item.decidedBy = admin._id; item.decidedAt = new Date(); await item.save({ session });
    const pending = await RestaurantSettlementReconciliationItem.countDocuments({ weeklyPayoutId: payout._id, status: "PENDING_REVIEW" }).session(session);
    if (payout.activeQr?.reference) closeActiveQr(payout, "SUPERSEDED", "Refund reconciliation changed or confirmed the payout breakdown", new Date());
    // Reconciliation can change payable amount/eligibility. An earlier approval
    // and QR must not survive that financial review; Admin must approve again.
    payout.approvedBy = null; payout.approvedAt = null;
    if (payout.status !== "ON_HOLD") {
      if (pending === 0) {
        payout.status = deriveWeeklyPayoutStatus(Number(payout.payoutAmountPaise), Number(payout.paidAmountPaise ?? 0));
        if (payout.status === "PAID" && !payout.paidAt) payout.paidAt = payout.lastPaymentAt ?? new Date();
      } else payout.status = "RECONCILIATION_REQUIRED";
    }
    payout.version = Number(payout.version ?? 1) + 1; await payout.save({ session });
    return { payout, item, pendingRemaining: pending };
  });
  await audit(req, "WEEKLY_PAYOUT_REFUND_RECONCILIATION_RESOLVED", "WeeklyPayout", String(result.payout._id), { itemId: routeParam(req, "itemId"), decision: body.decision, liabilityAmountPaise: result.item.liabilityAmountPaise, reason: body.reason });
  ok(res, result);
}));

adminRouter.post("/admin/weekly-payouts/:payoutId/hold", asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req); const body = z.object({ reason: z.string().trim().min(3).max(1000) }).strict().parse(req.body);
  const payout = await inTransaction(async session => {
    const current: any = await WeeklyPayout.findOne({ _id: routeParam(req, "payoutId"), status: { $nin: ["PAID", "CANCELLED"] } }).session(session);
    if (!current) throw new HttpError(409, "Payout cannot be put on hold", "PAYOUT_HOLD_NOT_ALLOWED");
    if (current.activeQr?.reference) closeActiveQr(current, "CANCELLED", body.reason, new Date());
    current.status = "ON_HOLD"; current.holdType = "ADMIN"; current.holdReason = body.reason; current.version += 1;
    await current.save({ session });
    return current;
  });
  await audit(req, "WEEKLY_PAYOUT_PUT_ON_HOLD", "WeeklyPayout", String(payout._id), { reason: body.reason, adminId: String(admin._id) }); ok(res, payout);
}));
adminRouter.post("/admin/weekly-payouts/:payoutId/adjustments", asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req);
  const body = z.object({ amountPaise: z.number().int().min(-1_000_000_000).max(1_000_000_000).refine(value => value !== 0), category: z.string().trim().min(2).max(100), reason: z.string().trim().min(3).max(1000), idempotencyKey: idempotencySchema }).strict().parse(req.body);
  const result = await inTransaction(async session => {
    const existing = await WeeklyPayoutAdjustment.findOne({ idempotencyKey: body.idempotencyKey }).session(session);
    if (existing) return { adjustment: existing, payout: await WeeklyPayout.findById(existing.weeklyPayoutId).session(session), reused: true };
    const payout: any = await WeeklyPayout.findOne({ _id: routeParam(req, "payoutId"), status: { $in: ["CALCULATED", "APPROVED", "QR_GENERATED"] }, paidAmountPaise: 0 }).session(session);
    if (!payout) throw new HttpError(409, "Only an unpaid calculated/approved payout can be adjusted", "PAYOUT_ADJUSTMENT_LOCKED");
    const nextAmount = Number(payout.payoutAmountPaise) + body.amountPaise;
    if (nextAmount < 0) throw new HttpError(422, "Adjustment cannot make the payout negative", "NEGATIVE_PAYOUT_AMOUNT");
    const [adjustment] = await WeeklyPayoutAdjustment.create([{ weeklyPayoutId: payout._id, ...body, createdBy: admin._id }], { session });
    if (!adjustment) throw new HttpError(500, "Weekly payout adjustment could not be recorded", "PAYOUT_ADJUSTMENT_CREATE_FAILED");
    payout.payoutAmountPaise = nextAmount; payout.outstandingPaise = nextAmount; payout.adjustmentsTotalPaise = Number(payout.adjustmentsTotalPaise ?? 0) + body.amountPaise;
    if (body.amountPaise > 0) payout.creditTotalPaise = Number(payout.creditTotalPaise ?? 0) + body.amountPaise;
    else payout.deductionTotalPaise = Number(payout.deductionTotalPaise ?? 0) + Math.abs(body.amountPaise);
    payout.lineItems.push({ category: body.category, direction: body.amountPaise > 0 ? "CREDIT" : "DEBIT", amountPaise: Math.abs(body.amountPaise), sourceType: "ADMIN_ADJUSTMENT", sourceId: String(adjustment._id), description: body.reason } as any);
    if (payout.beneficiaryType === "RESTAURANT" && payout.restaurantSettlementId) {
      const settlement: any = await RestaurantSettlement.findById(payout.restaurantSettlementId).session(session);
      if (!settlement || Number(settlement.paidAmountPaise ?? 0) > nextAmount) throw new HttpError(409, "Adjustment cannot reduce the settlement below amounts already paid", "PAYOUT_ADJUSTMENT_BELOW_PAID");
      settlement.payablePaise = nextAmount;
      settlement.approvedAdjustmentPaise = Number(settlement.approvedAdjustmentPaise ?? 0) + body.amountPaise;
      settlement.negativeBalancePaise = Number(payout.carryForwardDebitPaise ?? 0);
      if (nextAmount > 0) settlement.status = deriveSettlementStatus(Number(settlement.paidAmountPaise ?? 0), nextAmount);
      else settlement.status = "PENDING_MANUAL_SETTLEMENT";
      await settlement.save({ session });
      await RestaurantSettlementAudit.create([{ settlementId: settlement._id, eventType: "WEEKLY_PAYOUT_ADJUSTMENT", actorId: admin._id, details: { weeklyPayoutId: payout._id, adjustmentId: adjustment._id, amountPaise: body.amountPaise, reason: body.reason, payablePaise: nextAmount } }], { session });
    }
    if (payout.activeQr?.reference) {
      const reference = payout.activeQr.reference; const now = new Date();
      payout.qrHistory = (payout.qrHistory ?? []).map((item: any) => item.reference === reference
        ? { ...item.toObject?.() ?? item, status: "SUPERSEDED", closedAt: now, closedReason: "Payout amount changed after an Admin adjustment" }
        : item) as any;
    }
    payout.status = "CALCULATED"; payout.activeQr = undefined; payout.approvedBy = null; payout.approvedAt = null; payout.holdType = null; payout.holdReason = ""; payout.version += 1; await payout.save({ session });
    return { adjustment, payout, reused: false };
  });
  if (!result.reused) await audit(req, "WEEKLY_PAYOUT_ADJUSTED", "WeeklyPayout", routeParam(req, "payoutId"), { amountPaise: body.amountPaise, category: body.category, reason: body.reason });
  ok(res, result, result.reused ? 200 : 201);
}));

adminRouter.post("/admin/weekly-payouts/:payoutId/cancel-qr", asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req); const body = z.object({ reason: z.string().trim().min(3).max(500) }).strict().parse(req.body);
  const result = await inTransaction(async session => {
    const payout: any = await WeeklyPayout.findById(routeParam(req, "payoutId")).session(session);
    if (!payout || !payout.activeQr?.reference || payout.status === "PAID") throw new HttpError(409, "No cancellable active QR exists", "QR_NOT_CANCELLABLE");
    const now = new Date(); const reference = payout.activeQr.reference;
    closeActiveQr(payout, "CANCELLED", body.reason, now);
    payout.status = getWeeklyPayoutStatusAfterQrClose({ payoutAmountPaise: Number(payout.payoutAmountPaise ?? 0), paidAmountPaise: Number(payout.paidAmountPaise ?? 0), approvedAt: payout.approvedAt, approvedBy: payout.approvedBy });
    payout.version = Number(payout.version ?? 1) + 1; await payout.save({ session });
    return { payout, reference };
  });
  await audit(req, "WEEKLY_PAYOUT_QR_CANCELLED", "WeeklyPayout", String(result.payout._id), { reference: result.reference, reason: body.reason, adminId: String(admin._id) }); ok(res, result.payout);
}));

router.use(adminRouter);
export default router;
