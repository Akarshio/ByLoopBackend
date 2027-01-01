import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";

// A deterministic test-only secret allows the real Express middleware and JWT
// verification path to run without loading production credentials.
process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || "test-only-onboarding-auth-secret-32-bytes-minimum";

const [{ default: express }, { default: jwt }, middleware, models, config] = await Promise.all([
  import("express"),
  import("jsonwebtoken"),
  import("../middleware/auth.js"),
  import("../models/index.js"),
  import("../config/env.js"),
]);

function signedOnboardingToken(input: { sessionId: string; role: "CAPTAIN" | "RESTAURANT"; appId: "BYLOOP_CAPTAIN" | "BYLOOP_RESTAURANT" }) {
  return jwt.sign({
    typ: "onboarding_access",
    scope: "BYLOOP_ONBOARDING",
    role: input.role,
    appId: input.appId,
    sid: input.sessionId,
  }, config.env.jwtAccessSecret, { subject: input.sessionId, expiresIn: "5m" });
}

async function withServer<T>(run: (baseUrl: string) => Promise<T>): Promise<T> {
  const app = express();
  app.get("/normal/captain", middleware.authenticate, (req: any, res: any) => res.json({ role: req.auth.role }));
  app.get("/normal/restaurant", middleware.authenticate, (req: any, res: any) => res.json({ role: req.auth.role }));
  app.get("/onboarding/status", middleware.authenticateOnboarding, (req: any, res: any) => res.json({ onboarding: req.onboardingAuth }));
  app.use((error: any, _req: any, res: any, _next: any) => res.status(error.status ?? 500).json({ code: error.code ?? "UNEXPECTED_ERROR" }));
  const server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server did not bind to an IP port");
  try { return await run(`http://127.0.0.1:${address.port}`); }
  finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
}

test("onboarding credentials are isolated from normal authentication and restricted to their app role", async () => {
  const originalOnboardingFindOne = models.OnboardingAuthSession.findOne;
  const originalStaffFindOne = models.RestaurantStaff.findOne;
  const originalOnboardingUpdateOne = models.OnboardingAuthSession.updateOne;
  const originalManagerAuditFindOne = models.RestaurantManagerAudit.findOne;
  let queriedFilter: Record<string, unknown> | null = null;
  let revocationWrites = 0;
  try {
    (models.OnboardingAuthSession as any).findOne = (filter: Record<string, unknown>) => {
      queriedFilter = filter;
      return { select: async () => ({ _id: "captain-onboarding-session", phone: "9876543210", role: "CAPTAIN", appId: "BYLOOP_CAPTAIN" }) };
    };
    (models.RestaurantStaff as any).findOne = () => ({ select: async () => null });
    (models.OnboardingAuthSession as any).updateOne = async (_filter: any, update: any) => { if (update?.$set?.revokedAt) revocationWrites += 1; return { modifiedCount: 1 }; };

    await withServer(async baseUrl => {
      const captainToken = signedOnboardingToken({ sessionId: "captain-onboarding-session", role: "CAPTAIN", appId: "BYLOOP_CAPTAIN" });
      const onboardingResponse = await fetch(`${baseUrl}/onboarding/status`, { headers: { Authorization: `Bearer ${captainToken}` } });
      assert.equal(onboardingResponse.status, 200);
      const onboardingBody = await onboardingResponse.json() as any;
      assert.deepEqual(onboardingBody.onboarding, {
        phone: "9876543210", role: "CAPTAIN", appId: "BYLOOP_CAPTAIN", sessionId: "captain-onboarding-session",
      });
      assert.equal((queriedFilter as any)?._id, "captain-onboarding-session");
      assert.equal((queriedFilter as any)?.role, "CAPTAIN");
      assert.equal((queriedFilter as any)?.appId, "BYLOOP_CAPTAIN");
      assert.equal((queriedFilter as any)?.revokedAt, null);
      assert.ok((queriedFilter as any)?.expiresAt?.$gt instanceof Date);

      // The same JWT cannot satisfy the existing normal AuthSession middleware.
      const normalCaptain = await fetch(`${baseUrl}/normal/captain`, { headers: { Authorization: `Bearer ${captainToken}` } });
      assert.equal(normalCaptain.status, 401);
      assert.equal((await normalCaptain.json() as any).code, "INVALID_TOKEN");

      // A full application token is not accepted by the onboarding-only route.
      const normalStyleToken = jwt.sign({ typ: "access", role: "CAPTAIN", appId: "BYLOOP_CAPTAIN", sid: "captain-onboarding-session" }, config.env.jwtAccessSecret, { subject: "captain-onboarding-session", expiresIn: "5m" });
      const wrongScope = await fetch(`${baseUrl}/onboarding/status`, { headers: { Authorization: `Bearer ${normalStyleToken}` } });
      assert.equal(wrongScope.status, 401);
    });

    await withServer(async baseUrl => {
      const wrongAppToken = signedOnboardingToken({ sessionId: "wrong-app-session", role: "CAPTAIN", appId: "BYLOOP_RESTAURANT" as any });
      const wrongApp = await fetch(`${baseUrl}/onboarding/status`, { headers: { Authorization: `Bearer ${wrongAppToken}` } });
      assert.equal(wrongApp.status, 401);
      assert.equal((await wrongApp.json() as any).code, "INVALID_ONBOARDING_TOKEN");

      const expiredToken = jwt.sign({ typ: "onboarding_access", scope: "BYLOOP_ONBOARDING", role: "CAPTAIN", appId: "BYLOOP_CAPTAIN", sid: "expired-session" }, config.env.jwtAccessSecret, { subject: "expired-session", expiresIn: "-1s" });
      const expired = await fetch(`${baseUrl}/onboarding/status`, { headers: { Authorization: `Bearer ${expiredToken}` } });
      assert.equal(expired.status, 401);
      assert.equal((await expired.json() as any).code, "INVALID_ONBOARDING_TOKEN");
    });

    // A correctly signed token is still rejected when its separate server-side
    // onboarding session is missing, expired, or revoked.
    (models.OnboardingAuthSession as any).findOne = () => ({ select: async () => null });
    await withServer(async baseUrl => {
      const revokedToken = signedOnboardingToken({ sessionId: "revoked-onboarding-session", role: "CAPTAIN", appId: "BYLOOP_CAPTAIN" });
      const revoked = await fetch(`${baseUrl}/onboarding/status`, { headers: { Authorization: `Bearer ${revokedToken}` } });
      assert.equal(revoked.status, 401);
      assert.equal((await revoked.json() as any).code, "ONBOARDING_SESSION_REVOKED");
    });

    // The middleware also re-checks Manager membership to prevent an Owner
    // selector from being used to reach the common Restaurant onboarding route.
    (models.OnboardingAuthSession as any).findOne = () => ({ select: async () => ({ _id: "restaurant-onboarding-session", phone: "9876543210", role: "RESTAURANT", appId: "BYLOOP_RESTAURANT" }) });
    (models.RestaurantStaff as any).findOne = () => ({ select: async () => ({ _id: "historical-manager-membership" }) });
    await withServer(async baseUrl => {
      const restaurantToken = signedOnboardingToken({ sessionId: "restaurant-onboarding-session", role: "RESTAURANT", appId: "BYLOOP_RESTAURANT" });
      const blocked = await fetch(`${baseUrl}/onboarding/status`, { headers: { Authorization: `Bearer ${restaurantToken}` } });
      assert.equal(blocked.status, 403);
      assert.equal((await blocked.json() as any).code, "OWNER_ONBOARDING_NOT_ALLOWED");
    });
    assert.equal(revocationWrites, 1);

    // A hard-deleted/deactivated Manager membership is still denied by the
    // immutable manager audit ledger, not only by a live membership lookup.
    (models.RestaurantStaff as any).findOne = () => ({ select: async () => null });
    let auditFilter: any = null;
    (models.RestaurantManagerAudit as any).findOne = (filter: any) => {
      auditFilter = filter;
      return { select: async () => ({ _id: "historical-manager-audit" }) };
    };
    await withServer(async baseUrl => {
      const restaurantToken = signedOnboardingToken({ sessionId: "restaurant-onboarding-session", role: "RESTAURANT", appId: "BYLOOP_RESTAURANT" });
      const blocked = await fetch(`${baseUrl}/onboarding/status`, { headers: { Authorization: `Bearer ${restaurantToken}` } });
      assert.equal(blocked.status, 403);
      assert.equal((await blocked.json() as any).code, "OWNER_ONBOARDING_NOT_ALLOWED");
    });
    assert.deepEqual(auditFilter, { managerPhone: "9876543210" });
    assert.equal(revocationWrites, 2);
  } finally {
    (models.OnboardingAuthSession as any).findOne = originalOnboardingFindOne;
    (models.RestaurantStaff as any).findOne = originalStaffFindOne;
    (models.OnboardingAuthSession as any).updateOne = originalOnboardingUpdateOne;
    (models.RestaurantManagerAudit as any).findOne = originalManagerAuditFindOne;
  }
});
