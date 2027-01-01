import test from "node:test";
import assert from "node:assert/strict";
import { getRidePinDisclosureStage, getFoodPinDisclosureStage, canDiscloseRestaurantArrivalPin } from "../lib/arrivalPinDisclosurePolicy.js";

test("Ride exposes only Customer Pickup Arrival PIN before arrival verification", () => {
  assert.equal(getRidePinDisclosureStage({ status: "CAPTAIN_ACCEPTED" }), "PICKUP_ARRIVAL");
  assert.equal(getRidePinDisclosureStage({ status: "CAPTAIN_ARRIVING" }), "PICKUP_ARRIVAL");
});
test("Ride Start PIN is exposed only after verified arrival and before ride start", () => {
  assert.equal(getRidePinDisclosureStage({ status: "CAPTAIN_ARRIVED", pickupArrivalPinVerifiedAt: new Date() }), "RIDE_START");
  assert.equal(getRidePinDisclosureStage({ status: "CAPTAIN_ARRIVED" }), null);
  assert.equal(getRidePinDisclosureStage({ status: "RIDE_STARTED", pickupArrivalPinVerifiedAt: new Date() }), null);
  assert.equal(getRidePinDisclosureStage({ status: "CANCELLED" }), null);
  assert.equal(getRidePinDisclosureStage({ status: "CAPTAIN_ARRIVED", pickupArrivalPinVerifiedAt: new Date(), rideStartPinVerifiedAt: new Date() }), null);
});
test("Food delivery exposes Customer Arrival PIN before arrival verification", () => {
  assert.equal(getFoodPinDisclosureStage({ status: "OUT_FOR_DELIVERY" }), "CUSTOMER_ARRIVAL");
});
test("Food delivery exposes Delivery Completion PIN only after customer arrival verification", () => {
  assert.equal(getFoodPinDisclosureStage({ status: "OUT_FOR_DELIVERY", customerArrivalPinVerifiedAt: new Date() }), "DELIVERY_COMPLETION");
  assert.equal(getFoodPinDisclosureStage({ status: "DELIVERED", customerArrivalPinVerifiedAt: new Date() }), null);
  assert.equal(getFoodPinDisclosureStage({ status: "CANCELLED" }), null);
  assert.equal(getFoodPinDisclosureStage({ status: "OUT_FOR_DELIVERY", customerArrivalPinVerifiedAt: new Date(), deliveryCompletionPinVerifiedAt: new Date() }), null);
});


test("Restaurant Arrival PIN is disclosed only for an assigned, approaching Captain before verification", () => {
  const eligible = { status: "CAPTAIN_ARRIVING", captainId: "captain-1", orderStatus: "DELIVERY_JOB_CREATED" };
  assert.equal(canDiscloseRestaurantArrivalPin(eligible), true);
  assert.equal(canDiscloseRestaurantArrivalPin({ ...eligible, status: "CAPTAIN_ASSIGNED" }), false);
  assert.equal(canDiscloseRestaurantArrivalPin({ ...eligible, orderStatus: "READY" }), false);
  assert.equal(canDiscloseRestaurantArrivalPin({ ...eligible, orderStatus: "OUT_FOR_DELIVERY" }), false);
  assert.equal(canDiscloseRestaurantArrivalPin({ ...eligible, captainId: null }), false);
  assert.equal(canDiscloseRestaurantArrivalPin({ ...eligible, orderStatus: "CANCELLED" }), false);
  assert.equal(canDiscloseRestaurantArrivalPin({ ...eligible, orderStatus: "REJECTED" }), false);
});

test("Restaurant Arrival PIN remains consumed after verification, pickup, delivery or cancellation", () => {
  const eligible = { status: "CAPTAIN_ARRIVING", captainId: "captain-1", orderStatus: "DELIVERY_JOB_CREATED" };
  for (const consumed of [
    { restaurantArrivalPinVerifiedAt: new Date() },
    { waitingStartedAt: new Date() },
    { arrivedAt: new Date() },
    { pickedUpAt: new Date() },
    { deliveredAt: new Date() },
    { cancelledAt: new Date() },
  ]) assert.equal(canDiscloseRestaurantArrivalPin({ ...eligible, ...consumed }), false);
  for (const status of ["ARRIVED_AT_RESTAURANT", "PICKUP_PAYMENT_CONFIRMED", "OUT_FOR_DELIVERY", "DELIVERED", "CANCELLED", "FAILED"]) {
    assert.equal(canDiscloseRestaurantArrivalPin({ ...eligible, status }), false);
  }
});
