import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_MANAGER_PERMISSIONS, hasManagerPermission, normalizeManagerPermissions } from "../lib/managerPermissions.js";

test("new Manager permissions default to outlet operations with owner-only capabilities disabled", () => {
  assert.deepEqual(normalizeManagerPermissions(undefined), DEFAULT_MANAGER_PERMISSIONS);
  assert.equal(DEFAULT_MANAGER_PERMISSIONS.viewOrders, true);
  assert.equal(DEFAULT_MANAGER_PERMISSIONS.viewDashboard, true);
  assert.equal(DEFAULT_MANAGER_PERMISSIONS.manageOrders, false);
  assert.equal(DEFAULT_MANAGER_PERMISSIONS.manageAvailability, false);
  assert.equal(DEFAULT_MANAGER_PERMISSIONS.viewReports, false);
  assert.equal(DEFAULT_MANAGER_PERMISSIONS.manageMenuAvailability, false);
});

test("granting order mutation permission always retains order visibility", () => {
  const permissions = normalizeManagerPermissions({ viewOrders: false, manageOrders: true });
  assert.equal(permissions.manageOrders, true);
  assert.equal(permissions.viewOrders, true);
});

test("unrecognized permission fields cannot be granted", () => {
  const permissions = normalizeManagerPermissions({ viewOrders: false, manageRestaurantFinance: true, manageSettlements: true } as any);
  assert.equal(permissions.viewOrders, false);
  assert.equal((permissions as any).manageRestaurantFinance, undefined);
  assert.equal((permissions as any).manageSettlements, undefined);
});

test("permission check requires an explicit true grant", () => {
  assert.equal(hasManagerPermission({ viewOrders: true }, "viewOrders"), true);
  assert.equal(hasManagerPermission({ viewOrders: false }, "viewOrders"), false);
  assert.equal(hasManagerPermission(undefined, "manageOrders"), false);
});
