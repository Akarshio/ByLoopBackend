import type mongoose from "mongoose";
import { DurableJob, FoodOrder, OrderAlertOutbox } from "../models/index.js";
import { inTransaction } from "../lib/transaction.js";

export async function insertOrderAlertEvent(order: any, eventType: "NEW_ORDER" | "ORDER_ACCEPTED" | "ORDER_REJECTED" | "ORDER_CANCELLED", version: number, session: mongoose.ClientSession) {
  const eventId = `food-order:${String(order._id)}:${eventType.toLowerCase()}:v${version}`;
  await OrderAlertOutbox.updateOne({ eventId }, { $setOnInsert: {
    eventId, eventType, orderId: order._id, orderNumber: order.orderNumber, restaurantId: order.restaurantId, outletId: order.outletId, version, dueAt: new Date(), status: "PENDING",
  } }, { upsert: true, session });
  await DurableJob.updateOne({ key: `alert:${eventId}` }, { $setOnInsert: {
    type: "DISPATCH_ORDER_ALERT", key: `alert:${eventId}`, payload: { eventId }, dueAt: new Date(), status: "PENDING",
  } }, { upsert: true, session });
  return eventId;
}

/** Allocate a monotonically increasing per-order event sequence inside a transaction. */
export async function enqueueOrderAlert(order: any, eventType: "ORDER_ACCEPTED" | "ORDER_REJECTED" | "ORDER_CANCELLED", _legacyVersion?: number) {
  return inTransaction(async (session) => {
    const updated = await FoodOrder.findByIdAndUpdate(order._id, { $inc: { alertEventVersion: 1 } }, { new: true, session });
    if (!updated) return null;
    return insertOrderAlertEvent(updated, eventType, Number(updated.alertEventVersion ?? 1), session);
  });
}

export async function enqueueFoodDelivery(orderId: string, readyAt: Date) {
  const order = await FoodOrder.findById(orderId);
  if (!order || order.orderStatus !== "READY" || order.paymentStatus !== "PAID") return null;
  const dueAt = new Date(readyAt.getTime() + 30_000);
  const job = await DurableJob.findOneAndUpdate({ key: `food-delivery:${String(order._id)}` }, { $setOnInsert: {
    type: "CREATE_FOOD_DELIVERY", key: `food-delivery:${String(order._id)}`, payload: { orderId: String(order._id) }, dueAt, status: "PENDING",
  } }, { upsert: true, new: true });
  return job;
}
