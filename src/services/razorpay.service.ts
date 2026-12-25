import axios from "axios";
import { env } from "../config/env.js";
import { HttpError } from "../lib/errors.js";
import { Payment } from "../models/index.js";

function clientConfig() {
  if (!env.razorpayKeyId || !env.razorpayKeySecret) throw new HttpError(503, "Razorpay is not configured", "PAYMENT_PROVIDER_NOT_CONFIGURED");
  return { baseURL: "https://api.razorpay.com/v1", auth: { username: env.razorpayKeyId, password: env.razorpayKeySecret }, timeout: 15000 };
}

const gatewayOrderReceipt = (paymentId: string) => `BLPAY-${paymentId}`;
const ambiguousGatewayFailure = (error: any) => !error?.response || Number(error.response.status) >= 500 || Number(error.response.status) === 429;

async function findOrderByReceipt(receipt: string, expectedAmount: number) {
  const response = await axios.get("/orders", { ...clientConfig(), params: { receipt, count: 100 } });
  const matches = Array.isArray(response.data?.items) ? response.data.items.filter((item: any) => item.receipt === receipt) : [];
  if (matches.length > 1) throw new HttpError(409, "Multiple Razorpay orders share this payment receipt; manual reconciliation is required", "GATEWAY_ORDER_DUPLICATE_RECEIPT");
  if (!matches.length) return null;
  const order = matches[0];
  if (Number(order.amount) !== expectedAmount || String(order.currency) !== "INR") {
    throw new HttpError(409, "Razorpay order receipt exists with an unexpected amount or currency", "GATEWAY_ORDER_AMOUNT_MISMATCH");
  }
  return String(order.id);
}

/**
 * Creates at most one Razorpay order per local Payment. Razorpay does not provide
 * an idempotency key for this endpoint; a stable receipt plus the Orders fetch API
 * is used to reconcile ambiguous timeouts before any retry is allowed.
 */
export async function createGatewayOrder(paymentId: string, amountPaise: number, _receipt: string, notes: Record<string, string> = {}) {
  let payment = await Payment.findById(paymentId);
  if (!payment) throw new HttpError(404, "Payment record not found", "PAYMENT_NOT_FOUND");
  if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0 || amountPaise !== payment.amountPaise) throw new HttpError(400, "Invalid gateway amount", "INVALID_AMOUNT");
  if (payment.gatewayOrderId) return { gatewayOrderId: payment.gatewayOrderId, keyId: env.razorpayKeyId, amountPaise: payment.amountPaise, currency: payment.currency };

  const receipt = String(payment.gatewayOrderReceipt || gatewayOrderReceipt(String(payment._id)));
  const now = new Date();
  const state = String(payment.gatewayOrderCreateState ?? "IDLE");
  const leaseUntil = payment.gatewayOrderCreateLeaseUntil ? new Date(payment.gatewayOrderCreateLeaseUntil) : null;

  if (state === "CREATING" && leaseUntil && leaseUntil > now) {
    throw new HttpError(409, "Razorpay order creation is already in progress; retry shortly", "GATEWAY_ORDER_CREATION_IN_PROGRESS");
  }
  if (state === "UNKNOWN" || state === "CREATING") {
    // A previous request may have succeeded remotely before the connection failed.
    let recoveredId: string | null;
    try { recoveredId = await findOrderByReceipt(receipt, payment.amountPaise); }
    catch (error) { throw error; }
    if (recoveredId) {
      await Payment.updateOne({ _id: payment._id, gatewayOrderId: null }, { $set: { gatewayOrderId: recoveredId, gatewayOrderReceipt: receipt, gatewayOrderCreateState: "CREATED", gatewayOrderCreateLeaseUntil: null, status: "PENDING" } });
      payment = await Payment.findById(payment._id);
      return { gatewayOrderId: recoveredId, keyId: env.razorpayKeyId, amountPaise: payment!.amountPaise, currency: payment!.currency };
    }
    await Payment.updateOne({ _id: payment._id, gatewayOrderId: null }, { $set: { gatewayOrderCreateState: "UNKNOWN", gatewayOrderReceipt: receipt, gatewayOrderCreateLeaseUntil: null } });
    throw new HttpError(503, "Razorpay order creation outcome is not yet confirmed. No duplicate order was created; retry after provider reconciliation.", "GATEWAY_ORDER_RECONCILIATION_PENDING");
  }

  const claimed = await Payment.findOneAndUpdate(
    { _id: payment._id, gatewayOrderId: null, gatewayOrderCreateState: { $in: ["IDLE", null] }, $or: [{ gatewayOrderCreateLeaseUntil: null }, { gatewayOrderCreateLeaseUntil: { $lte: now } }] },
    { $set: { gatewayOrderReceipt: receipt, gatewayOrderCreateState: "CREATING", gatewayOrderCreateLeaseUntil: new Date(now.getTime() + 45_000) } },
    { new: true },
  );
  if (!claimed) {
    payment = await Payment.findById(payment._id);
    if (payment?.gatewayOrderId) return { gatewayOrderId: payment.gatewayOrderId, keyId: env.razorpayKeyId, amountPaise: payment.amountPaise, currency: payment.currency };
    throw new HttpError(409, "Razorpay order creation is being reconciled by another request", "GATEWAY_ORDER_CREATION_IN_PROGRESS");
  }

  try {
    const response = await axios.post("/orders", { amount: payment.amountPaise, currency: "INR", receipt, notes: { ...notes, byloopPaymentId: String(payment._id) } }, clientConfig());
    const gatewayOrderId = String(response.data?.id ?? "");
    if (!gatewayOrderId || String(response.data?.receipt ?? receipt) !== receipt || Number(response.data?.amount ?? payment.amountPaise) !== payment.amountPaise) {
      await Payment.updateOne({ _id: payment._id, gatewayOrderId: null }, { $set: { gatewayOrderCreateState: "UNKNOWN", gatewayOrderCreateLeaseUntil: null } });
      throw new HttpError(502, "Razorpay order response could not be verified", "GATEWAY_ORDER_UNVERIFIED");
    }
    await Payment.updateOne({ _id: payment._id, gatewayOrderId: null }, { $set: { gatewayOrderId, gatewayOrderReceipt: receipt, gatewayOrderCreateState: "CREATED", gatewayOrderCreateLeaseUntil: null, status: "PENDING" } });
    return { gatewayOrderId, keyId: env.razorpayKeyId, amountPaise: payment.amountPaise, currency: payment.currency };
  } catch (error: any) {
    if (ambiguousGatewayFailure(error)) {
      await Payment.updateOne({ _id: payment._id, gatewayOrderId: null }, { $set: { gatewayOrderCreateState: "UNKNOWN", gatewayOrderReceipt: receipt, gatewayOrderCreateLeaseUntil: null } });
    } else {
      await Payment.updateOne({ _id: payment._id, gatewayOrderId: null }, { $set: { gatewayOrderCreateState: "IDLE", gatewayOrderCreateLeaseUntil: null } });
    }
    throw error;
  }
}

const RAZORPAY_QR_HOSTS = new Set(["rzp.io", "api.razorpay.com"]);
function validateRazorpayImageUrl(value: unknown) {
  let parsed: URL;
  try { parsed = new URL(String(value ?? "")); } catch { throw new HttpError(502, "Razorpay did not return a valid QR image URL", "GATEWAY_QR_IMAGE_INVALID"); }
  if (parsed.protocol !== "https:" || !RAZORPAY_QR_HOSTS.has(parsed.hostname.toLowerCase()) || parsed.username || parsed.password) {
    throw new HttpError(502, "Razorpay QR image URL failed security validation", "GATEWAY_QR_IMAGE_INVALID");
  }
  return parsed.toString();
}

export function encodeRazorpayQrImage(bytes: Buffer, contentType: string) {
  if (!bytes.length || bytes.length > 3 * 1024 * 1024) throw new HttpError(502, "Razorpay QR image has an invalid size", "GATEWAY_QR_IMAGE_INVALID");
  const declaredMime = (contentType.split(";")[0] ?? "").trim().toLowerCase();
  const detectedMime = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? "image/png" :
    (bytes[0]! === 0xff && bytes[1]! === 0xd8 && bytes[bytes.length - 2]! === 0xff && bytes[bytes.length - 1]! === 0xd9) ? "image/jpeg" :
    (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") ? "image/webp" : "";
  const mime = declaredMime === "application/octet-stream" || !declaredMime ? detectedMime : declaredMime;
  if (!detectedMime || mime !== detectedMime) throw new HttpError(502, "Razorpay QR response was not a supported image", "GATEWAY_QR_IMAGE_INVALID");
  return `data:${mime};base64,${bytes.toString("base64")}`;
}

async function fetchRazorpayQrImage(imageUrl: unknown) {
  let url = validateRazorpayImageUrl(imageUrl);
  for (let redirect = 0; redirect <= 3; redirect += 1) {
    const response = await axios.get(url, { responseType: "arraybuffer", timeout: 15000, maxRedirects: 0, maxContentLength: 3 * 1024 * 1024, maxBodyLength: 3 * 1024 * 1024, validateStatus: (status: number) => status >= 200 && status < 400 });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.location;
      if (!location || redirect === 3) throw new HttpError(502, "Razorpay QR image redirect could not be safely resolved", "GATEWAY_QR_IMAGE_INVALID");
      url = validateRazorpayImageUrl(new URL(location, url).toString());
      continue;
    }
    return encodeRazorpayQrImage(Buffer.from(response.data), String(response.headers["content-type"] ?? ""));
  }
  throw new HttpError(502, "Razorpay QR image could not be retrieved", "GATEWAY_QR_IMAGE_INVALID");
}

export async function createGatewayQr(paymentId: string) {
  let payment = await Payment.findById(paymentId);
  if (!payment) throw new HttpError(404, "Payment not found", "PAYMENT_NOT_FOUND");
  if (payment.qrImage && payment.qrCodeId) return { qrCodeId: payment.qrCodeId, qrImage: payment.qrImage };

  let qrCodeId = payment.qrCodeId ? String(payment.qrCodeId) : "";
  let imageUrl: unknown;
  if (qrCodeId) {
    const response = await axios.get(`/payments/qr_codes/${encodeURIComponent(qrCodeId)}`, clientConfig());
    imageUrl = response.data?.image_url;
  } else {
    const response = await axios.post("/payments/qr_codes", {
      type: "upi_qr", name: "ByLoop", usage: "single_use", fixed_amount: true,
      payment_amount: payment.amountPaise, description: `ByLoop ${payment.ownerType} payment`, notes: { paymentId: String(payment._id), ownerId: String(payment.ownerId) },
    }, clientConfig());
    qrCodeId = String(response.data?.id ?? "");
    imageUrl = response.data?.image_url;
    if (!qrCodeId || !imageUrl) throw new HttpError(502, "Razorpay QR response was incomplete", "GATEWAY_QR_FAILED");
    // Persist the provider QR ID before downloading the image so retries do not create another QR.
    await Payment.updateOne({ _id: payment._id, qrCodeId: null }, { $set: { qrCodeId } });
  }
  if (!qrCodeId || !imageUrl) throw new HttpError(502, "Razorpay QR image reference is unavailable", "GATEWAY_QR_FAILED");
  const qrImage = await fetchRazorpayQrImage(imageUrl);
  await Payment.updateOne({ _id: payment._id, qrCodeId }, { $set: { qrImage } });
  return { qrCodeId, qrImage };
}

export async function reconcilePendingGatewayPayment(paymentId: string): Promise<{ state: "CAPTURED"; gatewayPaymentId: string } | { state: "FAILED" } | { state: "PENDING" | "UNKNOWN" }> {
  const payment = await Payment.findById(paymentId);
  if (!payment) return { state: "UNKNOWN" };
  if (payment.status === "CAPTURED") return payment.gatewayPaymentId ? { state: "CAPTURED", gatewayPaymentId: payment.gatewayPaymentId } : { state: "UNKNOWN" };
  if (payment.status === "FAILED") return { state: "FAILED" };
  try {
    if (payment.qrCodeId) {
      const qr = await axios.get(`/payments/qr_codes/${encodeURIComponent(payment.qrCodeId)}`, clientConfig());
      const qrStatus = String(qr.data?.status ?? "").toLowerCase();
      if (["closed", "expired"].includes(qrStatus)) return { state: "FAILED" };
    }
    if (payment.gatewayOrderCreateState === "UNKNOWN" || !payment.gatewayOrderId) {
      const recovered = await findOrderByReceipt(String(payment.gatewayOrderReceipt || gatewayOrderReceipt(String(payment._id))), payment.amountPaise);
      if (!recovered) return { state: "UNKNOWN" };
      await Payment.updateOne({ _id: payment._id, gatewayOrderId: null }, { $set: { gatewayOrderId: recovered, gatewayOrderCreateState: "CREATED", status: "PENDING" } });
      payment.gatewayOrderId = recovered;
    }
    if (!payment.gatewayOrderId) return { state: "UNKNOWN" };
    const response = await axios.get(`/orders/${encodeURIComponent(payment.gatewayOrderId)}/payments`, clientConfig());
    const items = Array.isArray(response.data?.items) ? response.data.items : [];
    const captured = items.find((item: any) => item.status === "captured" && Number(item.amount) === payment.amountPaise && item.currency === "INR");
    if (captured?.id) return { state: "CAPTURED", gatewayPaymentId: String(captured.id) };
    const orderResponse = await axios.get(`/orders/${encodeURIComponent(payment.gatewayOrderId)}`, clientConfig());
    if (String(orderResponse.data?.status ?? "").toLowerCase() === "paid") return { state: "UNKNOWN" };
    return { state: "PENDING" };
  } catch {
    // A provider outage is not evidence of payment failure; keep the reservation intact.
    return { state: "UNKNOWN" };
  }
}

export async function verifyGatewaySignature(gatewayOrderId: string, gatewayPaymentId: string, signature: string) {
  const crypto = await import("node:crypto");
  const expected = crypto.createHmac("sha256", env.razorpayKeySecret).update(`${gatewayOrderId}|${gatewayPaymentId}`).digest("hex");
  if (!signature || signature.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) throw new HttpError(400, "Razorpay payment signature is invalid", "INVALID_PAYMENT_SIGNATURE");
  const response = await axios.get(`/payments/${encodeURIComponent(gatewayPaymentId)}`, clientConfig());
  return response.data as { id: string; order_id: string; status: string; amount: number; currency: string };
}
