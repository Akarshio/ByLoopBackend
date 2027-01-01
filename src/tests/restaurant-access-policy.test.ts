import test from "node:test";
import assert from "node:assert/strict";
import { canAccessRestaurantOutlet, hasRestaurantWideAccess, syncOutletAssignment } from "../lib/restaurantAccessPolicy.js";

test("Restaurant Owner has explicit restaurant-wide access independent of its original primary outlet list", () => {
  const owner = { role: "RESTAURANT_OWNER" as const, outletIds: ["outlet-a"] };
  assert.equal(hasRestaurantWideAccess(owner), true);
  const firstFive = ["outlet-a", "outlet-b", "outlet-c", "outlet-d", "outlet-e"];
  assert.equal(firstFive.every(id => canAccessRestaurantOutlet(owner, id, firstFive)), true);
  const afterSixthOutletIsAdded = [...firstFive, "outlet-f"];
  assert.equal(canAccessRestaurantOutlet(owner, "outlet-f", afterSixthOutletIsAdded), true);
});

test("outlet-only manager cannot access an unassigned outlet or restaurant-wide reports", () => {
  const manager = { role: "RESTAURANT_MANAGER" as const, outletIds: ["outlet-a"], restaurantWideAccess: false };
  assert.equal(hasRestaurantWideAccess(manager), false);
  assert.equal(canAccessRestaurantOutlet(manager, "outlet-a", ["outlet-a", "outlet-b"]), true);
  assert.equal(canAccessRestaurantOutlet(manager, "outlet-b", ["outlet-a", "outlet-b"]), false);
});

test("legacy restaurant-wide flag never grants Managers access to unassigned outlets", () => {
  const manager = { role: "RESTAURANT_MANAGER" as const, outletIds: ["outlet-a"], restaurantWideAccess: true };
  assert.equal(hasRestaurantWideAccess(manager), false);
  assert.equal(canAccessRestaurantOutlet(manager, "outlet-a", ["outlet-a", "outlet-b"]), true);
  assert.equal(canAccessRestaurantOutlet(manager, "outlet-b", ["outlet-a", "outlet-b"]), false);
});

test("owner outlet assignments track added, activated and deactivated outlets idempotently", () => {
  const initial = ["outlet-a", "outlet-b", "outlet-c", "outlet-d", "outlet-e"];
  const withSixth = syncOutletAssignment(initial, "outlet-f", true);
  assert.equal(withSixth.length, 6);
  assert.deepEqual(syncOutletAssignment(withSixth, "outlet-f", true), withSixth);
  const deactivated = syncOutletAssignment(withSixth, "outlet-c", false);
  assert.equal(deactivated.includes("outlet-c"), false);
  assert.equal(syncOutletAssignment(deactivated, "outlet-c", true).includes("outlet-c"), true);
});

test("legacy Manager wide grants never widen the stored outlet assignment", () => {
  const manager = { role: "RESTAURANT_MANAGER" as const, outletIds: ["outlet-a"], restaurantWideAccess: true };
  assert.equal(canAccessRestaurantOutlet(manager, "outlet-a", ["outlet-a", "outlet-b"]), true);
  assert.equal(canAccessRestaurantOutlet(manager, "outlet-b", ["outlet-a", "outlet-b"]), false);
  assert.deepEqual(manager.outletIds, ["outlet-a"]);
});
