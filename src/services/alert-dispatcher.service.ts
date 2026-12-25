import { cert, getApps, initializeApp } from "firebase-admin/app";
import { getMessaging } from "firebase-admin/messaging";
import { env } from "../config/env.js";
import { DeviceRegistration, FoodOrder, OrderAlertOutbox } from "../models/index.js";

function messagingOrNull() {
  if (!env.firebaseServiceAccountJsonBase64) return null;
  if (!getApps().length) {
    const json = JSON.parse(Buffer.from(env.firebaseServiceAccountJsonBase64, "base64").toString("utf8"));
    initializeApp({ credential: cert(json) });
  }
  return getMessaging();
}

export async function dispatchOrderAlert(eventId: string) {
  const outbox = await OrderAlertOutbox.findOne({ eventId });
  if (!outbox || ["SENT", "SKIPPED"].includes(outbox.status)) return { skipped: true };
  const order = await FoodOrder.findById(outbox.orderId).select("orderStatus paymentStatus");
  if (outbox.eventType === "NEW_ORDER" && (!order || order.paymentStatus !== "PAID" || !["PLACED", "ACCEPTED", "PREPARING", "READY"].includes(order.orderStatus))) {
    await OrderAlertOutbox.updateOne({ _id: outbox._id }, { $set: { status: "SKIPPED" } });
    return { skipped: true };
  }
  const tokens = await DeviceRegistration.find({ outletId: outbox.outletId, restaurantId: outbox.restaurantId, active: true }).lean();
  if (!tokens.length) {
    await OrderAlertOutbox.updateOne({ _id: outbox._id }, { $set: { status: "PARTIAL", lastError: "No active outlet devices; will retry" }, $inc: { attempts: 1 } });
    throw new Error("No active devices registered for this outlet");
  }
  const messaging = messagingOrNull();
  if (!messaging) throw new Error("Firebase Admin is not configured (FIREBASE_SERVICE_ACCOUNT_JSON_BASE64)");
  let sent = 0;
  const invalidTokenHashes: string[] = [];
  for (let index = 0; index < tokens.length; index += 500) {
    const chunk = tokens.slice(index, index + 500);
    const response = await messaging.sendEachForMulticast({
      tokens: chunk.map((device: any) => device.token),
      data: {
        type: outbox.eventType,
        eventId: outbox.eventId,
        version: String(outbox.version),
        orderId: String(outbox.orderId),
        orderNumber: outbox.orderNumber,
        outletId: String(outbox.outletId),
        restaurantId: String(outbox.restaurantId),
      },
      android: { priority: "high", ttl: 60 * 60 * 1000 },
    });
    sent += response.successCount;
    response.responses.forEach((item, i) => {
      const device = chunk[i];
      if (!device) return;
      const code = item.error?.code ?? "";
      if (code.includes("registration-token-not-registered") || code.includes("invalid-registration-token")) invalidTokenHashes.push(device.tokenHash);
    });
  }
  if (invalidTokenHashes.length) await DeviceRegistration.updateMany({ tokenHash: { $in: invalidTokenHashes } }, { $set: { active: false } });
  const status = sent === tokens.length ? "SENT" : sent > 0 ? "PARTIAL" : "FAILED";
  await OrderAlertOutbox.updateOne({ _id: outbox._id }, { $set: { status, sentDeviceCount: sent, lastError: status === "SENT" ? null : `Delivered to ${sent}/${tokens.length} active device(s)` }, $inc: { attempts: 1 } });
  if (status !== "SENT") throw new Error(`Order alert delivered to ${sent}/${tokens.length} devices`);
  return { sent, total: tokens.length };
}
