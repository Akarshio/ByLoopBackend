import { Router } from "express";
import { z } from "zod";
import { authenticate, authorize } from "../middleware/auth.js";
import { requireCustomer, requireAdmin, requireRestaurantOutlet } from "../middleware/principal.js";
import { asyncHandler, ok, routeParam } from "../lib/http.js";
import { HttpError } from "../lib/errors.js";
import { Captain, CaptainIncident, CaptainStrike, CaptainStrikePolicy, CaptainSuspension, Complaint, DeliveryJob, FoodOrder, RideBooking } from "../models/index.js";
import { audit } from "../services/audit.service.js";
import { inTransaction } from "../lib/transaction.js";
import { isCaptainIncidentEligible } from "../services/policies.js";
import { syncCaptainGeoMembership } from "../services/captain-geo-membership.service.js";
import { releaseCaptainDispatchReservation } from "../services/captain-dispatch-v2.service.js";

const router = Router();
router.post("/complaints/customer", authenticate, authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  const body = z.object({ orderId: z.string().optional(), rideId: z.string().optional(), deliveryJobId: z.string().optional(), category: z.enum(["FOOD_QUALITY", "MISSING_ITEM", "INCORRECT_ITEM", "DAMAGED_PACKAGE", "LATE_DELIVERY", "CAPTAIN_BEHAVIOUR", "PAYMENT_ISSUE", "OTHER"]), description: z.string().trim().min(5).max(3000), attachments: z.array(z.string().url()).max(8).optional(), refundRequested: z.boolean().optional() }).parse(req.body);
  const linked = [body.orderId, body.rideId, body.deliveryJobId].filter(Boolean);
  if (linked.length !== 1) throw new HttpError(400, "Provide exactly one food order, ride or delivery job reference", "COMPLAINT_REFERENCE_REQUIRED");
  let order: any = null; let ride: any = null; let delivery: any = null;
  if (body.orderId) {
    order = await FoodOrder.findOne({ _id: body.orderId, customerId: customer._id });
    if (!order) throw new HttpError(404, "Order not found", "ORDER_NOT_FOUND");
    if (body.deliveryJobId) throw new HttpError(400, "Invalid complaint reference", "INVALID_COMPLAINT_REFERENCE");
    delivery = await DeliveryJob.findOne({ foodOrderId: order._id });
  } else if (body.rideId) {
    ride = await RideBooking.findOne({ _id: body.rideId, customerId: customer._id });
    if (!ride) throw new HttpError(404, "Ride not found", "RIDE_NOT_FOUND");
  } else {
    delivery = await DeliveryJob.findOne({ _id: body.deliveryJobId, customerId: customer._id });
    if (!delivery) throw new HttpError(404, "Delivery job not found", "DELIVERY_JOB_NOT_FOUND");
    order = await FoodOrder.findById(delivery.foodOrderId);
  }
  // Do not attribute food/restaurant complaints to the assigned Captain by association alone.
  const captainId = body.category === "CAPTAIN_BEHAVIOUR" ? (delivery?.captainId ?? ride?.captainId ?? null) : null;
  if (body.category === "CAPTAIN_BEHAVIOUR" && !captainId) throw new HttpError(422, "There is no assigned captain on this booking to report", "CAPTAIN_NOT_ASSIGNED");
  const complaint = await Complaint.create({
    complaintNumber: `BC-${Date.now().toString(36).toUpperCase()}`, customerId: customer._id,
    orderId: order?._id ?? null, rideId: ride?._id ?? null, deliveryJobId: delivery?._id ?? null,
    restaurantId: order?.restaurantId ?? delivery?.restaurantId ?? null, outletId: order?.outletId ?? delivery?.outletId ?? null,
    captainId, category: body.category, description: body.description, attachments: body.attachments ?? [], refundRequested: body.refundRequested ?? false,
  });
  if (captainId) await CaptainIncident.create({ complaintId: complaint._id, captainId, category: body.category, incidentKey: `complaint:${String(complaint._id)}`, verified: false });
  ok(res, complaint, 201);
}));
router.get("/complaints/customer", authenticate, authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  ok(res, await Complaint.find({ customerId: customer._id }).sort({ createdAt: -1 }).lean());
}));
router.get("/complaints/customer/:complaintId", authenticate, authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  const complaint = await Complaint.findOne({ _id: routeParam(req, "complaintId"), customerId: customer._id }).lean();
  if (!complaint) throw new HttpError(404, "Complaint not found", "COMPLAINT_NOT_FOUND");
  ok(res, complaint);
}));
router.get("/restaurant/complaints", authenticate, authorize("RESTAURANT_OWNER", "RESTAURANT_MANAGER"), asyncHandler(async (req, res) => {
  const { outlet } = await requireRestaurantOutlet(req, "viewOrders");
  const status = typeof req.query.status === "string" ? req.query.status : undefined;
  const filter: Record<string, unknown> = { outletId: outlet._id };
  if (status) filter.status = status;
  ok(res, await Complaint.find(filter).sort({ createdAt: -1 }).limit(200).lean());
}));

router.post("/restaurant/complaints/:complaintId/respond", authenticate, authorize("RESTAURANT_OWNER", "RESTAURANT_MANAGER"), asyncHandler(async (req, res) => {
  const { staff, outlet } = await requireRestaurantOutlet(req, "manageOrders");
  const body = z.object({ response: z.string().trim().min(2).max(2000), status: z.enum(["RESPONDED", "RESOLVED"]).default("RESPONDED") }).parse(req.body);
  const complaint = await Complaint.findOneAndUpdate({ _id: routeParam(req, "complaintId"), outletId: outlet._id }, { $set: { response: body.response, status: body.status, respondedBy: staff._id, respondedAt: new Date() } }, { new: true });
  if (!complaint) throw new HttpError(404, "Complaint not found for this outlet", "COMPLAINT_NOT_FOUND");
  ok(res, complaint);
}));
router.get("/admin/complaints", authenticate, authorize("ADMIN"), asyncHandler(async (req, res) => {
  await requireAdmin(req);
  const status = typeof req.query.status === "string" ? req.query.status : undefined;
  ok(res, await Complaint.find(status ? { status } : {}).sort({ createdAt: -1 }).limit(200).lean());
}));
router.post("/admin/complaints/:complaintId/review", authenticate, authorize("ADMIN"), asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req);
  const body = z.object({ decision: z.enum(["VERIFY", "UNVERIFIED", "RESOLVE"]), captainResponsible: z.boolean().optional(), note: z.string().max(2000).optional() }).parse(req.body);
  const complaint = await Complaint.findById(routeParam(req, "complaintId"));
  if (!complaint) throw new HttpError(404, "Complaint not found", "COMPLAINT_NOT_FOUND");
  complaint.status = body.decision === "RESOLVE" ? "RESOLVED" : "UNDER_REVIEW";
  if (body.note) complaint.resolution = body.note;
  await complaint.save();
  const explicitlyCaptainRelated = complaint.category === "CAPTAIN_BEHAVIOUR";
  let responsibleCaptainId = complaint.captainId ? String(complaint.captainId) : null;
  if (body.captainResponsible === true && !responsibleCaptainId) {
    if (complaint.deliveryJobId) {
      const delivery = await DeliveryJob.findById(complaint.deliveryJobId).select("captainId").lean();
      responsibleCaptainId = delivery?.captainId ? String(delivery.captainId) : null;
    } else if (complaint.rideId) {
      const ride = await RideBooking.findById(complaint.rideId).select("captainId").lean();
      responsibleCaptainId = ride?.captainId ? String(ride.captainId) : null;
    }
  }
  const mayCountCaptainStrike = isCaptainIncidentEligible(complaint.category, body.captainResponsible === true);
  if (body.decision === "VERIFY" && body.captainResponsible === true && !responsibleCaptainId) {
    throw new HttpError(422, "A Captain cannot be verified as responsible because no assigned Captain exists", "CAPTAIN_NOT_ASSIGNED");
  }
  if (mayCountCaptainStrike && responsibleCaptainId) {
    complaint.captainId = responsibleCaptainId as any;
    await complaint.save();
    let incident = await CaptainIncident.findOne({ complaintId: complaint._id });
    if (!incident) incident = await CaptainIncident.create({
      complaintId: complaint._id, captainId: responsibleCaptainId, category: "CAPTAIN_BEHAVIOUR", incidentKey: `complaint:${String(complaint._id)}`,
    });
    incident.reviewedBy = admin._id; incident.adminDecision = body.decision;
    incident.verified = body.decision === "VERIFY";
    incident.verifiedAt = incident.verified ? new Date() : undefined;
    if (incident.verified && !incident.strikeCounted) {
      try {
        await CaptainStrike.updateOne({ incidentId: incident._id }, { $setOnInsert: { incidentId: incident._id, captainId: incident.captainId, category: incident.category, appliedAt: new Date() } }, { upsert: true });
      } catch (error: any) { if (error?.code !== 11000) throw error; }
      incident.strikeCounted = true;
      await incident.save();
      await applyAutomaticSuspension(String(incident.captainId), incident.category, String(admin._id));
    } else {
      await incident.save();
    }
  } else if (complaint.captainId && !explicitlyCaptainRelated && body.decision === "VERIFY") {
    // Historical incorrectly attributed complaints are not newly counted as Captain incidents.
    complaint.captainId = null;
    await complaint.save();
  }
  await audit(req, `COMPLAINT_${body.decision}`, "Complaint", String(complaint._id), { note: body.note, captainResponsible: body.captainResponsible ?? explicitlyCaptainRelated });
  ok(res, complaint);
}));

async function applyAutomaticSuspension(captainId: string, category: string, adminId: string) {
  await inTransaction(async session => {
    const policy = await CaptainStrikePolicy.findOne({ key: "ACTIVE", active: true }).session(session);
    if (!policy || !policy.categories.includes(category)) return;
    const since = new Date(Date.now() - policy.timeWindowDays * 86_400_000);
    const strikes = await CaptainStrike.countDocuments({ captainId, category, appliedAt: { $gte: since } }).session(session);
    if (strikes < policy.threshold) return;
    const existing = await CaptainSuspension.findOne({ captainId, active: true }).session(session);
    if (existing) return;
    // Only one concurrent verification can move an ACTIVE Captain to SUSPENDED.
    const captain = await Captain.findOneAndUpdate(
      { _id: captainId, status: "ACTIVE" },
      { $set: { status: "SUSPENDED", isAvailable: false, lastIdleStartedAt: null } },
      { new: true, session },
    );
    if (!captain) return;
    const endsAt = policy.suspensionDurationHours > 0 ? new Date(Date.now() + policy.suspensionDurationHours * 3_600_000) : null;
    await CaptainSuspension.create([{
      captainId, category,
      reason: `Verified ${category} complaint threshold reached (${strikes}/${policy.threshold})`,
      source: "AUTOMATIC", active: true, startedAt: new Date(), endsAt, createdBy: adminId,
    }], { session });
  });
  await releaseCaptainDispatchReservation(captainId, "SYSTEM").catch(() => undefined);
  await syncCaptainGeoMembership(captainId).catch(() => undefined);
}
export default router;
