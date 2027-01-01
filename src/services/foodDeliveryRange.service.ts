import { env } from "../config/env.js";
import { HttpError } from "../lib/errors.js";
import { validateCoordinate, type Coordinate } from "../lib/distance.js";
import { calculateEffectiveFoodDeliveryRadiusKm, createFoodDeliveryRangeQuoteKey } from "../lib/foodDeliveryRangePolicy.js";
import { evaluateRangeUnlockEligibility, type RangeUnlockConfigInput } from "../lib/rangeUnlockPolicy.js";
import { getFoodDriveRoute } from "./foodRouting.service.js";
import { mapWithConcurrency } from "../lib/bounded.js";

export function effectiveFoodDeliveryRadiusKm(
  outlet: { maxDeliveryRadiusKm?: number | null },
  pricing: { maxDeliveryRadiusKm: number },
  serviceabilityMaxRadiusKm?: number | null,
) {
  return calculateEffectiveFoodDeliveryRadiusKm({
    environmentMaxRadiusKm: Number(env.maxFoodDeliveryRadiusKm),
    pricingMaxRadiusKm: Number(pricing.maxDeliveryRadiusKm),
    outletMaxRadiusKm: Number(outlet.maxDeliveryRadiusKm ?? env.maxFoodDeliveryRadiusKm),
    serviceabilityMaxRadiusKm: serviceabilityMaxRadiusKm == null ? null : Number(serviceabilityMaxRadiusKm),
  });
}

/** Validate a platform-wide extended radius against every currently active outlet.
 * The effective normal radius is computed with the same centralized policy used
 * by listing, quote and order creation; unavailable outlet location/config fails closed.
 */
export function validateExtendedFoodDeliveryRadiusForOutlets(input: {
  extendedMaxRadiusKm: number;
  outlets: Array<{ _id?: unknown; latitude?: number | null; longitude?: number | null; maxDeliveryRadiusKm?: number | null }>;
  pricing: { maxDeliveryRadiusKm: number };
  serviceabilityMaxRadiusKm?: number | null;
  platformSafetyMaxRadiusKm?: number;
}) {
  const safetyMax = Number(input.platformSafetyMaxRadiusKm ?? 100);
  const extended = Number(input.extendedMaxRadiusKm);
  if (!Number.isFinite(safetyMax) || safetyMax <= 0 || !Number.isFinite(extended) || extended <= 0 || extended > safetyMax) {
    throw new HttpError(400, `Extended delivery radius must be positive and no greater than ${safetyMax} km`, "INVALID_RANGE_UNLOCK_CONFIGURATION");
  }
  if (!input.outlets.length) {
    throw new HttpError(409, "Range Unlock cannot be enabled until at least one active outlet has a valid delivery configuration", "RANGE_UNLOCK_OUTLET_CONFIGURATION_UNAVAILABLE");
  }
  const outletRadii = input.outlets.map((outlet) => {
    const outletId = outlet._id == null ? null : String(outlet._id);
    if (typeof outlet.latitude !== "number" || !Number.isFinite(outlet.latitude) || typeof outlet.longitude !== "number" || !Number.isFinite(outlet.longitude)) {
      throw new HttpError(409, `Active outlet ${outletId ?? "(unknown)"} has unavailable coordinates; Range Unlock configuration was not saved`, "RANGE_UNLOCK_OUTLET_CONFIGURATION_INVALID", { outletId });
    }
    validateCoordinate({ latitude: outlet.latitude, longitude: outlet.longitude }, `outlet ${outletId ?? "(unknown)"} coordinates`);
    const normalMaxRadiusKm = effectiveFoodDeliveryRadiusKm(outlet, input.pricing, input.serviceabilityMaxRadiusKm);
    return { outletId, normalMaxRadiusKm };
  });
  const maximumEffectiveNormalRadiusKm = Math.max(...outletRadii.map((row) => row.normalMaxRadiusKm));
  if (extended <= maximumEffectiveNormalRadiusKm) {
    throw new HttpError(400, "Extended delivery radius must be greater than the effective normal delivery radius of every active outlet", "INVALID_RANGE_UNLOCK_CONFIGURATION", {
      extendedMaxRadiusKm: extended, maximumEffectiveNormalRadiusKm, outletRadii,
    });
  }
  return { maximumEffectiveNormalRadiusKm, outletRadii, platformSafetyMaxRadiusKm: safetyMax };
}

export async function evaluateOutletFoodDeliveryRange(input: {
  outlet: { latitude: number; longitude: number; maxDeliveryRadiusKm?: number | null };
  destination: Coordinate;
  pricing: { maxDeliveryRadiusKm: number };
  serviceabilityMaxRadiusKm?: number | null;
  unlockConfig: RangeUnlockConfigInput;
  signal?: AbortSignal;
  routeProvider?: typeof getFoodDriveRoute;
}) {
  // Both coordinates are validated from authoritative server-side records.
  const pickup = validateCoordinate({ latitude: input.outlet.latitude, longitude: input.outlet.longitude }, "selected outlet coordinates");
  const destination = validateCoordinate(input.destination, "customer delivery coordinates");
  const normalMaxRadiusKm = effectiveFoodDeliveryRadiusKm(input.outlet, input.pricing, input.serviceabilityMaxRadiusKm);
  const route = await (input.routeProvider ?? getFoodDriveRoute)(pickup, destination, { signal: input.signal });
  const distanceKm = route.distanceMeters / 1000;
  const eligibility = evaluateRangeUnlockEligibility({
    distanceKm,
    normalMaxRadiusKm,
    config: input.unlockConfig,
  });
  const status = eligibility.withinNormalRange ? "SERVICEABLE" : eligibility.eligibleForUnlock ? "UNLOCK_REQUIRED" : "OUT_OF_RANGE";
  // Keep the status and fee policy tied to the same underlying decision.
  return {
    distanceKm,
    distanceMeters: route.distanceMeters,
    route,
    normalMaxRadiusKm,
    extendedMaxRadiusKm: input.unlockConfig.extendedMaxRadiusKm,
    status,
    withinNormalRange: eligibility.withinNormalRange,
    eligibleForUnlock: eligibility.eligibleForUnlock,
    blocked: eligibility.blocked,
    feePaise: eligibility.feePaise,
  };
}

export async function mapOutletRangeForListing(input: {
  outlet: { latitude: number; longitude: number; maxDeliveryRadiusKm?: number | null };
  destination: Coordinate | null;
  pricing: { maxDeliveryRadiusKm: number };
  serviceabilityMaxRadiusKm?: number | null;
  unlockConfig: RangeUnlockConfigInput;
  signal?: AbortSignal;
  /** Internal dependency seam for focused service tests; production uses Google Routes. */
  routeProvider?: typeof getFoodDriveRoute;
}) {
  const normalMaxRadiusKm = effectiveFoodDeliveryRadiusKm(input.outlet, input.pricing, input.serviceabilityMaxRadiusKm);
  if (!input.destination) return { distanceKm: null, distanceMeters: null, normalMaxRadiusKm, extendedMaxRadiusKm: input.unlockConfig.extendedMaxRadiusKm, status: "CHECK_REQUIRED" as const, withinNormalRange: false, eligibleForUnlock: false, blocked: false, feePaise: 0 };
  try {
    return await evaluateOutletFoodDeliveryRange({ ...input, destination: input.destination, routeProvider: input.routeProvider });
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code ?? "") : "";
    const name = error && typeof error === "object" && "name" in error ? String((error as { name?: unknown }).name ?? "") : "";
    // Local overload and caller cancellation are not restaurant-specific no-route
    // results. Propagate them so the endpoint can return a retryable response.
    if (["FOOD_ROUTE_CAPACITY_EXCEEDED", "FOOD_ROUTE_QUEUE_TIMEOUT", "FOOD_ROUTE_OPERATION_TIMEOUT", "FOOD_ROUTE_REQUEST_ABORTED"].includes(code) || name === "AbortError") throw error;
    // A genuine invalid/unavailable route remains fail-closed for this outlet.
    return { distanceKm: null, distanceMeters: null, normalMaxRadiusKm, extendedMaxRadiusKm: input.unlockConfig.extendedMaxRadiusKm, status: "ROUTE_UNAVAILABLE" as const, withinNormalRange: false, eligibleForUnlock: false, blocked: true, feePaise: 0 };
  }
}


export const CUSTOMER_SERVICEABILITY_RANGE_WORKERS = 8;

/** Evaluate the complete serviceability outlet set using bounded, ordered work. */
export async function mapServiceabilityOutletRanges<TOutlet extends { latitude: number; longitude: number; maxDeliveryRadiusKm?: number | null }>(input: {
  outlets: TOutlet[];
  destination: Coordinate;
  pricing: { maxDeliveryRadiusKm: number };
  serviceabilityMaxRadiusKm?: number | null;
  unlockConfig: RangeUnlockConfigInput;
  signal?: AbortSignal;
  routeProvider?: typeof getFoodDriveRoute;
}) {
  return mapWithConcurrency(input.outlets, CUSTOMER_SERVICEABILITY_RANGE_WORKERS, async (outlet, _index, signal) => ({
    outlet,
    range: await mapOutletRangeForListing({
      outlet,
      destination: input.destination,
      pricing: input.pricing,
      serviceabilityMaxRadiusKm: input.serviceabilityMaxRadiusKm,
      unlockConfig: input.unlockConfig,
      signal,
      routeProvider: input.routeProvider,
    }),
  }), input.signal);
}

export function buildOutletFoodDeliveryRangeQuoteKey(input: {
  outlet: { _id: unknown; updatedAt?: Date | string | null; latitude: number; longitude: number; maxDeliveryRadiusKm?: number | null };
  destination: Coordinate;
  pricing: {
    _id?: unknown; version: number; effectiveFrom?: Date | string; effectiveTo?: Date | string | null;
    maxDeliveryRadiusKm?: number; parcelFareSlabs?: unknown; customerDeliveryDistanceSlabs?: unknown;
    customerDeliveryCartValueSlabs?: unknown; customerDeliveryCombineMode?: string | null;
  };
  serviceabilityVersion: number | null;
  rangeConfiguration: { _id?: unknown; version: number; enabled: boolean };
  decision: { distanceKm: number; normalMaxRadiusKm: number; extendedMaxRadiusKm: number | null; status: string; feePaise: number };
}) {
  return createFoodDeliveryRangeQuoteKey({
    outletId: String(input.outlet._id),
    outletUpdatedAt: input.outlet.updatedAt ? new Date(input.outlet.updatedAt).toISOString() : null,
    outletLatitude: Number(input.outlet.latitude), outletLongitude: Number(input.outlet.longitude),
    outletMaxRadiusKm: Number(input.outlet.maxDeliveryRadiusKm ?? env.maxFoodDeliveryRadiusKm),
    destinationLatitude: Number(input.destination.latitude), destinationLongitude: Number(input.destination.longitude),
    distanceKm: Number(input.decision.distanceKm), normalMaxRadiusKm: Number(input.decision.normalMaxRadiusKm),
    pricingVersion: Number(input.pricing.version),
    pricingFingerprint: JSON.stringify({
      id: input.pricing._id ? String(input.pricing._id) : null,
      version: Number(input.pricing.version),
      effectiveFrom: input.pricing.effectiveFrom ? new Date(input.pricing.effectiveFrom).toISOString() : null,
      effectiveTo: input.pricing.effectiveTo ? new Date(input.pricing.effectiveTo).toISOString() : null,
      maxDeliveryRadiusKm: input.pricing.maxDeliveryRadiusKm ?? null,
      parcelFareSlabs: input.pricing.parcelFareSlabs ?? null,
      customerDeliveryDistanceSlabs: input.pricing.customerDeliveryDistanceSlabs ?? null,
      customerDeliveryCartValueSlabs: input.pricing.customerDeliveryCartValueSlabs ?? null,
      customerDeliveryCombineMode: input.pricing.customerDeliveryCombineMode ?? null,
    }),
    serviceabilityVersion: input.serviceabilityVersion,
    rangeUnlockConfigurationId: input.rangeConfiguration._id ? String(input.rangeConfiguration._id) : null,
    rangeUnlockConfigurationVersion: Number(input.rangeConfiguration.version ?? 0),
    unlockEnabled: Boolean(input.rangeConfiguration.enabled),
    feePaise: Number(input.decision.feePaise), extendedMaxRadiusKm: input.decision.extendedMaxRadiusKm,
    status: input.decision.status,
  });
}
