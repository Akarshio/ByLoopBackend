import { Router } from "express";
import { z } from "zod";
import { asyncHandler, ok } from "../lib/http.js";
import { sendOtp, verifyOtp, refreshSession, logoutSession, selectRestaurantWorkspace, refreshOnboardingSession, logoutOnboardingSession } from "../services/auth.service.js";
import { authenticate, authenticateOnboarding, authorize, type OnboardingAuthRequest } from "../middleware/auth.js";
import { getAuth } from "../middleware/principal.js";
import { Customer, Captain, RestaurantStaff, AdminUser, OnboardingApplication } from "../models/index.js";

const router = Router();
const sendSchema = z.object({ phone: z.string(), role: z.string().optional(), appId: z.string().optional() });
const verifySchema = sendSchema.extend({ otp: z.string(), deviceId: z.string().max(128).optional() });
router.post("/customer/auth/send-otp", asyncHandler(async (req, res) => ok(res, await sendOtp(sendSchema.parse({ ...req.body, role: "CUSTOMER", appId: "BYLOOP_USER" })), 201)));
router.post("/customer/auth/verify-otp", asyncHandler(async (req, res) => ok(res, await verifyOtp(verifySchema.parse({ ...req.body, role: "CUSTOMER", appId: "BYLOOP_USER" })))));
router.post("/auth/send-otp", asyncHandler(async (req, res) => ok(res, await sendOtp(sendSchema.parse(req.body)), 201)));
router.post("/auth/verify-otp", asyncHandler(async (req, res) => ok(res, await verifyOtp(verifySchema.parse(req.body)))));
router.post("/auth/refresh", asyncHandler(async (req, res) => ok(res, await refreshSession(String(req.body?.refreshToken ?? "")))));
// Onboarding refresh/logout tokens are stored separately from normal AuthSession.
router.post("/auth/onboarding/refresh", asyncHandler(async (req, res) => ok(res, await refreshOnboardingSession(String(req.body?.refreshToken ?? "")))));
router.post("/auth/onboarding/logout", asyncHandler(async (req, res) => { await logoutOnboardingSession(String(req.body?.refreshToken ?? "")); ok(res, { loggedOut: true }); }));
router.get("/auth/onboarding/status", authenticateOnboarding, asyncHandler(async (req, res) => {
  const onboarding = (req as OnboardingAuthRequest).onboardingAuth;
  if (!onboarding) return res.status(401).json({ success: false, code: "ONBOARDING_AUTH_REQUIRED", message: "Onboarding authentication required" });
  const application = await OnboardingApplication.findOne({ phone: onboarding.phone, role: onboarding.role })
    .select("applicationReference status createdAt reviewedAt activatedAt rejectionReason")
    .sort({ createdAt: -1 }).lean();
  if (!application) {
    return ok(res, {
      role: onboarding.role, status: "NOT_RECORDED", isRecorded: false, applicationReference: null,
      message: "ByLoop has not recorded a review application for this mobile number. Google Form responses are reviewed manually; this page updates when ByLoop registers the application.",
    });
  }
  const status = String(application.status);
  const messages: Record<string, string> = {
    APPLICATION: "An application record exists. ByLoop must manually confirm the Google Form response and submit it for review.",
    PENDING_REVIEW: "Your application is registered and is awaiting manual review.",
    APPROVED: "Your application is approved. ByLoop account activation is still pending.",
    REJECTED: "Your application was rejected. Review the reason below and contact ByLoop for the permitted next step.",
    ACTIVE: "Your ByLoop account is active. Sign in again with OTP to obtain normal application access.",
  };
  return ok(res, {
    role: onboarding.role, status, isRecorded: true,
    applicationReference: application.applicationReference,
    createdAt: application.createdAt ?? null, reviewedAt: application.reviewedAt ?? null,
    activatedAt: application.activatedAt ?? null, rejectionReason: application.rejectionReason ?? null,
    message: messages[status] ?? "Your application status is unavailable. Contact ByLoop support.",
  });
}));
router.post("/auth/restaurant/select-workspace", authenticate, authorize("RESTAURANT_MANAGER"), asyncHandler(async (req, res) => {
  const auth = getAuth(req);
  const body = z.object({ membershipId: z.string().regex(/^[a-f\d]{24}$/i) }).parse(req.body);
  ok(res, await selectRestaurantWorkspace(auth.sessionId ?? "", auth.principalId, body.membershipId));
}));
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
  else if (auth.role === "RESTAURANT_OWNER") actor = await RestaurantStaff.findOne({ _id: auth.principalId, role: "RESTAURANT_OWNER", active: true }).select("phone name role restaurantId outletIds active");
  else if (auth.role === "RESTAURANT_MANAGER") {
    if (auth.workspaceSelectionRequired) {
      const { listActiveManagerMembershipsByPhone } = await import("../services/restaurantIdentity.service.js");
      const principal = await listActiveManagerMembershipsByPhone((await RestaurantStaff.findOne({ userId: auth.principalId, role: "RESTAURANT_MANAGER", active: true }).select("phone"))?.phone);
      actor = { principalId: auth.principalId, workspaces: principal.memberships.map((membership: any) => ({ membershipId: String(membership._id), restaurantId: String(membership.restaurantId), outletIds: membership.outletIds?.map(String) ?? [], permissions: membership.permissions ?? {} })) };
    } else actor = await RestaurantStaff.findOne({ _id: auth.membershipId, userId: auth.principalId, role: "RESTAURANT_MANAGER", restaurantId: auth.restaurantId, active: true }).select("phone name role restaurantId outletIds permissions active lastLoginAt createdAt");
  }
  else actor = await AdminUser.findById(auth.principalId).select("phone name active");
  ok(res, { role: auth.role, appId: auth.appId, actor, workspaceSelectionRequired: auth.workspaceSelectionRequired === true });
}));
export default router;
