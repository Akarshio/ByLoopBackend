import { createHash } from "node:crypto";
import { HttpError } from "./errors.js";

/** The normal delivery radius is the strictest currently applicable limit. */
export function calculateEffectiveFoodDeliveryRadiusKm(input: {
  environmentMaxRadiusKm: number;
  pricingMaxRadiusKm: number;
  outletMaxRadiusKm: number;
  serviceabilityMaxRadiusKm?: number | null;
}): number {
  const limits = [input.environmentMaxRadiusKm, input.pricingMaxRadiusKm, input.outletMaxRadiusKm];
  if (input.serviceabilityMaxRadiusKm !== undefined && input.serviceabilityMaxRadiusKm !== null) limits.push(input.serviceabilityMaxRadiusKm);
  if (!limits.every((value) => Number.isFinite(value) && value > 0)) {
    throw new HttpError(503, "Food delivery radius configuration is invalid", "DELIVERY_RADIUS_CONFIGURATION_INVALID");
  }
  return Math.min(...limits);
}

export function getFoodDeliveryRangeStatus(input: {
  distanceKm: number;
  normalMaxRadiusKm: number;
  extendedMaxRadiusKm: number | null;
  unlockEnabled: boolean;
}): "SERVICEABLE" | "UNLOCK_REQUIRED" | "OUT_OF_RANGE" {
  if (!Number.isFinite(input.distanceKm) || input.distanceKm < 0 || !Number.isFinite(input.normalMaxRadiusKm) || input.normalMaxRadiusKm <= 0) return "OUT_OF_RANGE";
  if (input.distanceKm <= input.normalMaxRadiusKm) return "SERVICEABLE";
  if (input.unlockEnabled && Number.isFinite(input.extendedMaxRadiusKm) && Number(input.extendedMaxRadiusKm) > input.normalMaxRadiusKm && input.distanceKm <= Number(input.extendedMaxRadiusKm)) return "UNLOCK_REQUIRED";
  return "OUT_OF_RANGE";
}

/** A server-generated, address/outlet/config-bound key requiring fresh customer confirmation when eligibility inputs change. */
export function createFoodDeliveryRangeQuoteKey(input: {
  outletId: string;
  outletUpdatedAt: string | null;
  outletLatitude: number;
  outletLongitude: number;
  outletMaxRadiusKm: number;
  destinationLatitude: number;
  destinationLongitude: number;
  distanceKm: number;
  normalMaxRadiusKm: number;
  pricingVersion: number;
  pricingFingerprint: string;
  serviceabilityVersion: number | null;
  rangeUnlockConfigurationId: string | null;
  rangeUnlockConfigurationVersion: number;
  unlockEnabled: boolean;
  feePaise: number;
  extendedMaxRadiusKm: number | null;
  status: string;
}): string {
  const canonical = [
    input.outletId, input.outletUpdatedAt, input.outletLatitude, input.outletLongitude, input.outletMaxRadiusKm,
    input.destinationLatitude, input.destinationLongitude, input.distanceKm, input.normalMaxRadiusKm,
    input.pricingVersion, input.pricingFingerprint, input.serviceabilityVersion, input.rangeUnlockConfigurationId,
    input.rangeUnlockConfigurationVersion, input.unlockEnabled, input.feePaise, input.extendedMaxRadiusKm, input.status,
  ];
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}
