import { env } from "../config/env.js";
import { createGoogleFoodRoutesClient, type FoodDriveRoute, type GoogleFoodRouteOptions } from "./googleFoodRoutesClient.js";
import type { Coordinate } from "../lib/distance.js";

export type { FoodDriveRoute } from "./googleFoodRoutesClient.js";
const client = createGoogleFoodRoutesClient({ apiKey: () => env.googleRoutesApiKey });

export function getFoodDriveRoute(origin: Coordinate, destination: Coordinate, options: GoogleFoodRouteOptions = {}): Promise<FoodDriveRoute> {
  return client.getFoodDriveRoute(origin, destination, options);
}

/** Dispatch pickup routes only; Ride uses motorcycle routing while Food keeps DRIVE. */
export function getCaptainPickupRoute(origin: Coordinate, destination: Coordinate, travelMode: "DRIVE" | "TWO_WHEELER", options: GoogleFoodRouteOptions = {}) {
  return client.getCaptainPickupRoute(origin, destination, travelMode, options);
}

export function clearFoodDriveRouteCache(): void { client.clearCache(); }

/** Safe in-process route diagnostics for monitoring and staging benchmarks. */
export function getFoodDriveRouteMetrics() { return client.getMetrics(); }
