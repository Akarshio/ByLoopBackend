import test from "node:test";
import assert from "node:assert/strict";
import { AdminUser, ByLoopIdentity, Captain, Customer, RestaurantStaff } from "../models/index.js";
import { resolveVerifiedByLoopIdentity } from "../services/restaurantIdentity.service.js";

type IdentityFixtures = {
  customer?: any;
  captain?: any;
  owners?: any[];
  managers?: any[];
  admin?: any;
  alias?: any;
};

type LookupStats = {
  executed: string[];
  sessions: Array<{ name: string; session: unknown }>;
  active: number;
  maxActive: number;
};

function stubIdentityModels(t: any, fixtures: IdentityFixtures = {}) {
  const stats: LookupStats = { executed: [], sessions: [], active: 0, maxActive: 0 };
  const originals = [
    [Customer, "findOne", Customer.findOne],
    [Captain, "findOne", Captain.findOne],
    [RestaurantStaff, "find", RestaurantStaff.find],
    [AdminUser, "findOne", AdminUser.findOne],
    [ByLoopIdentity, "findOne", ByLoopIdentity.findOne],
  ] as const;

  const query = (name: string, value: unknown) => ({
    select() { return this; },
    session(session: unknown) { stats.sessions.push({ name, session }); return this; },
    then(onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
      stats.active += 1;
      stats.maxActive = Math.max(stats.maxActive, stats.active);
      stats.executed.push(name);
      return new Promise(resolve => setTimeout(() => resolve(value), 3))
        .finally(() => { stats.active -= 1; })
        .then(onFulfilled, onRejected);
    },
  });

  (Customer as any).findOne = () => query("customer", fixtures.customer ?? null);
  (Captain as any).findOne = () => query("captain", fixtures.captain ?? null);
  (RestaurantStaff as any).find = (filter: any) => query(
    filter.role === "RESTAURANT_OWNER" ? "owners" : "managers",
    filter.role === "RESTAURANT_OWNER" ? fixtures.owners ?? [] : fixtures.managers ?? [],
  );
  (AdminUser as any).findOne = () => query("admin", fixtures.admin ?? null);
  (ByLoopIdentity as any).findOne = () => query("alias", fixtures.alias ?? null);

  t.after(() => {
    for (const [model, method, original] of originals) (model as any)[method] = original;
  });
  return stats;
}

const phone = "9876543210";

test("an existing active Customer resolves to its canonical user ID", async t => {
  stubIdentityModels(t, { customer: { _id: "customer-id", phone, name: "Customer One", active: true } });
  const result = await resolveVerifiedByLoopIdentity(phone);
  assert.deepEqual(result, { userId: "customer-id", userType: "CUSTOMER", phone, name: "Customer One" });
});

test("an existing active and verified Captain resolves to its canonical user ID", async t => {
  stubIdentityModels(t, { captain: { _id: "captain-id", phone, name: "Captain One", status: "ACTIVE", verifiedAt: new Date() } });
  const result = await resolveVerifiedByLoopIdentity(phone);
  assert.deepEqual(result, { userId: "captain-id", userType: "CAPTAIN", phone, name: "Captain One" });
});

test("an unknown phone number is rejected", async t => {
  stubIdentityModels(t);
  await assert.rejects(() => resolveVerifiedByLoopIdentity(phone), (error: any) => error.code === "INVALID_PHONE_NUMBER");
});

test("an unverified Captain identity is rejected", async t => {
  stubIdentityModels(t, { captain: { _id: "captain-id", phone, name: "Captain One", status: "PENDING", verifiedAt: null } });
  await assert.rejects(() => resolveVerifiedByLoopIdentity(phone), (error: any) => error.code === "IDENTITY_NOT_ELIGIBLE");
});

test("ambiguous matching global identities are rejected", async t => {
  stubIdentityModels(t, {
    customer: { _id: "customer-id", phone, name: "Customer One", active: true },
    captain: { _id: "captain-id", phone, name: "Captain One", status: "ACTIVE", verifiedAt: new Date() },
  });
  await assert.rejects(() => resolveVerifiedByLoopIdentity(phone), (error: any) => error.code === "AMBIGUOUS_IDENTITY");
});

test("transactional identity lookups are sequential and every base query uses the same session", async t => {
  const stats = stubIdentityModels(t, { customer: { _id: "customer-id", phone, name: "Customer One", active: true } });
  const session = { id: "transaction-session" } as any;
  const result = await resolveVerifiedByLoopIdentity(phone, session);

  assert.equal(result.userId, "customer-id");
  assert.equal(stats.maxActive, 1, "only one lookup may be executing at a time within the transaction");
  assert.deepEqual(stats.executed, ["customer", "captain", "owners", "managers", "admin", "alias"]);
  assert.equal(stats.sessions.length, 6, "all six identity queries must be session-bound");
  assert.ok(stats.sessions.every(entry => entry.session === session), "every query must use the exact transaction session");
});

test("identity lookups remain parallel when no transaction session is supplied", async t => {
  const stats = stubIdentityModels(t, { customer: { _id: "customer-id", phone, name: "Customer One", active: true } });
  await resolveVerifiedByLoopIdentity(phone);
  assert.ok(stats.maxActive > 1, "non-transaction lookups should retain parallel execution");
  assert.equal(stats.sessions.length, 0);
});
