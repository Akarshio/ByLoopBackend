import { FoodOrder } from "../models/index.js";
import { FOOD_ETA_REFRESHABLE_ORDER_STATUSES, type FoodEtaRefreshRepository } from "./foodEtaRefresh.service.js";

const orderMatch = (orderId: string, acceptanceKey?: string) => ({
  _id: orderId,
  paymentStatus: "PAID",
  orderStatus: { $in: [...FOOD_ETA_REFRESHABLE_ORDER_STATUSES] },
  preparationConfirmedAt: { $ne: null },
  ...(acceptanceKey ? { preparationAcceptanceKey: acceptanceKey } : {}),
});

/** Persists an ETA only while the order is still active and this refresh owns the newest revision. */
export const mongooseFoodEtaRefreshRepository: FoodEtaRefreshRepository = {
  async begin({ orderId, acceptanceKey, now }) {
    const order = await FoodOrder.findOneAndUpdate(
      orderMatch(orderId, acceptanceKey),
      { $inc: { foodEtaRevision: 1 }, $set: { foodEtaUnavailable: true, foodEtaUpdatedAt: now } },
      { new: true },
    ).select("foodEtaRevision orderStatus preparationTimeMinutes preparationConfirmedAt").lean() as any;
    if (!order) return null;
    return { revision: Number(order.foodEtaRevision ?? 0) };
  },
  async readCurrent({ orderId, revision, acceptanceKey }) {
    const order = await FoodOrder.findOne({ ...orderMatch(orderId, acceptanceKey), foodEtaRevision: revision })
      .select("orderStatus preparationTimeMinutes preparationConfirmedAt").lean() as any;
    if (!order) return null;
    return { orderStatus: String(order.orderStatus), preparationTimeMinutes: Number(order.preparationTimeMinutes), preparationConfirmedAt: order.preparationConfirmedAt };
  },
  async complete({ orderId, revision, expectedStatus, acceptanceKey, distanceMeters, durationSeconds, etaSeconds, updatedAt }) {
    const result = await FoodOrder.updateOne(
      { ...orderMatch(orderId, acceptanceKey), orderStatus: expectedStatus, foodEtaRevision: revision },
      { $set: { foodEtaRouteDistanceMeters: distanceMeters, foodEtaRouteDurationSeconds: durationSeconds, foodEtaSeconds: etaSeconds, foodEtaUnavailable: false, foodEtaUpdatedAt: updatedAt } },
    );
    return result.matchedCount === 1;
  },
  async markUnavailable({ orderId, revision, acceptanceKey, updatedAt }) {
    await FoodOrder.updateOne(
      { ...orderMatch(orderId, acceptanceKey), foodEtaRevision: revision },
      { $set: { foodEtaUnavailable: true, foodEtaUpdatedAt: updatedAt } },
    );
  },
};
