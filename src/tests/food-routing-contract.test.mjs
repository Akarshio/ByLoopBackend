import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const routing = await readFile(new URL("../services/foodRouting.service.ts", import.meta.url), "utf8");
const routesClient = await readFile(new URL("../services/googleFoodRoutesClient.ts", import.meta.url), "utf8");
const foodRange = await readFile(new URL("../services/foodDeliveryRange.service.ts", import.meta.url), "utf8");
const rideRouting = await readFile(new URL("../services/rideRouting.service.ts", import.meta.url), "utf8");
const envExample = await readFile(new URL("../../.env.example", import.meta.url), "utf8");

test("Food Delivery uses Google DRIVE with TRAFFIC_AWARE and the required Routes field mask", () => {
  assert.match(routesClient, /travelMode:\s*"DRIVE"/);
  assert.match(routesClient, /routingPreference:\s*"TRAFFIC_AWARE"/);
  assert.match(routesClient, /routes\.distanceMeters,routes\.duration/);
});

test("Food Delivery range policy consumes Google road distance and has no Haversine fallback", () => {
  assert.match(foodRange, /route\.distanceMeters\s*\/\s*1000/);
  assert.doesNotMatch(foodRange, /haversine/i);
});

test("Bike Ride routing remains on its separate pre-existing routing service", () => {
  assert.match(rideRouting, /haversineKm/);
  assert.match(rideRouting, /STRAIGHT_LINE_ESTIMATE/);
});

test("Google Routes credential is configured through Backend environment only", () => {
  assert.match(envExample, /GOOGLE_ROUTES_API_KEY=/);
});
