import { Router } from "express";
import { z } from "zod";
import { asyncHandler, ok } from "../lib/http.js";
import { sendOtp, verifyOtp, refreshSession, logoutSession } from "../services/auth.service.js";
import { authenticate } from "../middleware/auth.js";
import { getAuth } from "../middleware/principal.js";
import { Customer, Captain, RestaurantStaff, AdminUser } from "../models/index.js";

const router = Router();
const sendSchema = z.object({ phone: z.string(), role: z.string().optional(), appId: z.string().optional() });
const verifySchema = sendSchema.extend({ otp: z.string(), deviceId: z.string().max(128).optional() });
router.post("/customer/auth/send-otp", asyncHandler(async (req, res) => ok(res, await sendOtp(sendSchema.parse({ ...req.body, role: "CUSTOMER", appId: "BYLOOP_USER" })), 201)));
router.post("/customer/auth/verify-otp", asyncHandler(async (req, res) => ok(res, await verifyOtp(verifySchema.parse({ ...req.body, role: "CUSTOMER", appId: "BYLOOP_USER" })))));
router.post("/auth/send-otp", asyncHandler(async (req, res) => ok(res, await sendOtp(sendSchema.parse(req.body)), 201)));
router.post("/auth/verify-otp", asyncHandler(async (req, res) => ok(res, await verifyOtp(verifySchema.parse(req.body)))));
router.post("/auth/refresh", asyncHandler(async (req, res) => ok(res, await refreshSession(String(req.body?.refreshToken ?? "")))));
router.post("/customer/auth/refresh", asyncHandler(async (req, res) => ok(res, await refreshSession(String(req.body?.refreshToken ?? "")))));
router.post("/auth/logout", asyncHandler(async (req, res) => { await logoutSession(String(req.body?.refreshToken ?? "")); ok(res, { loggedOut: true }); }));
router.post("/customer/auth/logout", asyncHandler(async (req, res) => { await logoutSession(String(req.body?.refreshToken ?? "")); ok(res, { loggedOut: true }); }));
router.get("/customer/me", authenticate, asyncHandler(async (req, res) => {
  const auth = getAuth(req);
  const actor = auth.role === "CUSTOMER" ? await Customer.findById(auth.principalId).select("phone name email") : null;
  if (!actor) return ok(res, { principalId: auth.principalId, role: auth.role });
  return ok(res, actor);
}));
router.patch("/customer/me", authenticate, asyncHandler(async (req, res) => {
  const auth = getAuth(req);
  if (auth.role !== "CUSTOMER") return res.status(403).json({ success: false, code: "FORBIDDEN", message: "Customer access required" });
  const name = z.object({ name: z.string().trim().min(1).max(100) }).parse(req.body).name;
  const actor = await Customer.findByIdAndUpdate(auth.principalId, { $set: { name } }, { new: true }).select("phone name email");
  ok(res, actor);
}));
router.get("/auth/me", authenticate, asyncHandler(async (req, res) => {
  const auth = getAuth(req); let actor: unknown = null;
  if (auth.role === "CUSTOMER") actor = await Customer.findById(auth.principalId).select("phone name email active");
  else if (auth.role === "CAPTAIN") actor = await Captain.findById(auth.principalId).select("phone name status isAvailable upiId");
  else if (auth.role.startsWith("RESTAURANT_")) actor = await RestaurantStaff.findById(auth.principalId).select("phone name role restaurantId outletIds active");
  else actor = await AdminUser.findById(auth.principalId).select("phone name active");
  ok(res, { role: auth.role, appId: auth.appId, actor });
}));
export default router;
