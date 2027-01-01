import { PricingConfiguration } from "../models/index.js";
import { env } from "../config/env.js";
import { HttpError } from "../lib/errors.js";
import { findRideTimeWindowAt } from "../lib/ridePolicy.js";

export type Slab = { minKm: number; maxKm: number; amountPaise: number };
export type CartSlab = { minCartPaise: number; maxCartPaise: number | null; amountPaise: number };

function selectSlab<T extends { minKm: number; maxKm: number }>(slabs: T[], km: number, label: string): T {
  const slab = slabs.find((item) => km >= item.minKm && (km < item.maxKm || item.maxKm === Math.max(...slabs.map((s) => s.maxKm)) && km <= item.maxKm));
  if (!slab) throw new HttpError(503, `${label} pricing is not configured for ${km.toFixed(2)} km`, "PRICING_NOT_CONFIGURED");
  return slab;
}
function selectCartSlab(slabs: CartSlab[], cartPaise: number): CartSlab {
  const slab = slabs.find((item) => cartPaise >= item.minCartPaise && (item.maxCartPaise == null || cartPaise < item.maxCartPaise));
  if (!slab) throw new HttpError(503, "Customer delivery charge is not configured for this cart value", "PRICING_NOT_CONFIGURED");
  return slab;
}

export async function getActivePricing(now = new Date(), session?: any) {
  let query = PricingConfiguration.findOne({ active: true, effectiveFrom: { $lte: now }, $or: [{ effectiveTo: null }, { effectiveTo: { $gt: now } }] }).sort({ effectiveFrom: -1, version: -1 });
  if (session) query = query.session(session);
  const config = await query;
  if (!config) throw new HttpError(503, "Admin has not configured active pricing rules", "PRICING_NOT_CONFIGURED");
  return config;
}

export async function quoteFoodPricing(distanceKm: number, cartSubtotalPaise: number, options: { pricingConfig?: any; maxDeliveryRadiusKm?: number } = {}) {
  const config = options.pricingConfig ?? await getActivePricing();
  const radius = Number(options.maxDeliveryRadiusKm ?? Math.min(env.maxFoodDeliveryRadiusKm, Number(config.maxDeliveryRadiusKm)));
  if (!Number.isFinite(distanceKm) || distanceKm < 0 || distanceKm > radius) throw new HttpError(422, "This restaurant is outside the delivery range", "OUT_OF_RANGE", { distanceKm, maxDeliveryRadiusKm: radius });
  const parcelSlab = selectSlab(config.parcelFareSlabs as unknown as Slab[], distanceKm, "Base parcel fare");
  const distanceSlab = selectSlab(config.customerDeliveryDistanceSlabs as unknown as Slab[], distanceKm, "Customer delivery charge");
  const cartSlab = selectCartSlab(config.customerDeliveryCartValueSlabs as unknown as CartSlab[], cartSubtotalPaise);
  const mode = config.customerDeliveryCombineMode;
  if (!mode) throw new HttpError(503, "Admin must select how distance and cart-value delivery slabs are combined", "PRICING_NOT_CONFIGURED");
  const distanceCharge = Number(distanceSlab.amountPaise);
  const cartCharge = Number(cartSlab.amountPaise);
  let deliveryCharge = distanceCharge;
  if (mode === "CART_ONLY") deliveryCharge = cartCharge;
  else if (mode === "SUM") deliveryCharge = distanceCharge + cartCharge;
  else if (mode === "MAX") deliveryCharge = Math.max(distanceCharge, cartCharge);
  // Parcel fare calculation deliberately receives only distance and never reads cart subtotal or coupon discount.
  return {
    version: Number(config.version), effectiveFrom: config.effectiveFrom,
    maxDeliveryRadiusKm: radius,
    parcelFarePaise: Number(parcelSlab.amountPaise),
    customerDeliveryChargePaise: deliveryCharge,
    combinationMode: mode,
    distanceSlab: { minKm: distanceSlab.minKm, maxKm: distanceSlab.maxKm, amountPaise: distanceSlab.amountPaise },
    cartSlab: { minCartPaise: cartSlab.minCartPaise, maxCartPaise: cartSlab.maxCartPaise, amountPaise: cartSlab.amountPaise },
    captainCollectionPaise: Number(parcelSlab.amountPaise) + deliveryCharge,
  };
}

export function calculateRideFare(input: { distanceKm: number; durationMinutes: number; baseFarePaise: number; perKmPaise: number; perMinutePaise: number; minimumFarePaise: number; timeMultiplier?: number; timeAdditionalPaise?: number; roundingRule?: string }) {
  const values = [input.distanceKm, input.durationMinutes, input.baseFarePaise, input.perKmPaise, input.perMinutePaise, input.minimumFarePaise];
  if (values.some(value => !Number.isFinite(value) || value < 0)) throw new HttpError(400, "Ride fare inputs must be finite non-negative values", "INVALID_RIDE_FARE_INPUT");
  const multiplier = input.timeMultiplier ?? 1; const additional = input.timeAdditionalPaise ?? 0;
  if (!Number.isFinite(multiplier) || multiplier <= 0 || !Number.isFinite(additional) || additional < 0) throw new HttpError(400, "Ride time pricing is invalid", "INVALID_RIDE_FARE_INPUT");
  const distanceChargePaise = input.distanceKm * input.perKmPaise;
  const durationChargePaise = input.durationMinutes * input.perMinutePaise;
  const preMinimum = input.baseFarePaise + distanceChargePaise + durationChargePaise;
  const raw = Math.max(input.minimumFarePaise, preMinimum);
  const adjusted = raw * multiplier + additional;
  const roundingRule = input.roundingRule ?? "NEAREST_RUPEE";
  const farePaise = roundingRule === "NEAREST_PAISE" ? Math.round(adjusted) : roundingRule === "CEIL_RUPEE" ? Math.ceil(adjusted / 100) * 100 : Math.round(adjusted / 100) * 100;
  return { farePaise, fareBreakdown: { baseFarePaise: input.baseFarePaise, distanceChargePaise: Math.round(distanceChargePaise), durationChargePaise: Math.round(durationChargePaise), minimumFarePaise: input.minimumFarePaise, timeMultiplier: multiplier, timeAdditionalPaise: additional, roundingRule } };
}

export async function quoteRideFare(distanceKm: number, at = new Date(), durationMinutes = 0) {
  if (!Number.isFinite(distanceKm) || distanceKm <= 0 || distanceKm > 100) throw new HttpError(422, "Ride distance estimate is invalid", "INVALID_RIDE_DISTANCE");
  if (!Number.isFinite(durationMinutes) || durationMinutes < 0 || durationMinutes > 24 * 60) throw new HttpError(422, "Ride duration estimate is invalid", "INVALID_RIDE_DURATION");
  const config = await getActivePricing(at);
  let baseFarePaise = Number(config.rideBaseFarePaise ?? NaN);
  let perKmPaise = Number(config.ridePerKmPaise ?? NaN);
  let perMinutePaise = Number(config.ridePerMinutePaise ?? 0);
  let minimumFarePaise = Number(config.rideMinimumFarePaise ?? 0);
  if (!Number.isFinite(baseFarePaise) || !Number.isFinite(perKmPaise)) {
    const slabs = config.rideFareSlabs as unknown as Array<{minKm:number;maxKm:number;baseFarePaise:number;perKmPaise:number}>;
    const slab = slabs?.find(item => distanceKm >= item.minKm && (distanceKm < item.maxKm || item.maxKm === Math.max(...slabs.map(x=>x.maxKm)) && distanceKm <= item.maxKm));
    if (!slab) throw new HttpError(503, "Admin has not configured a complete Bike Ride fare", "PRICING_NOT_CONFIGURED");
    baseFarePaise = Number(slab.baseFarePaise); perKmPaise = Number(slab.perKmPaise);
  }
  if (![baseFarePaise, perKmPaise, perMinutePaise, minimumFarePaise].every(Number.isFinite) || [baseFarePaise, perKmPaise, perMinutePaise, minimumFarePaise].some(x=>x<0)) throw new HttpError(503, "Ride fare configuration is invalid", "PRICING_NOT_CONFIGURED");
  const windows = (config.rideTimeWindows ?? []) as unknown as Array<{daysOfWeek:number[];startMinute:number;endMinute:number;multiplier:number;additionalPaise:number}>;
  const activeWindow = findRideTimeWindowAt(windows, at, env.rideBusinessTimeZone);
  const multiplier = Number(activeWindow?.multiplier ?? 1); const additionalPaise = Number(activeWindow?.additionalPaise ?? 0);
  const roundingRule = String(config.rideRoundingRule ?? "NEAREST_RUPEE");
  const calculated = calculateRideFare({ distanceKm, durationMinutes, baseFarePaise, perKmPaise, perMinutePaise, minimumFarePaise, timeMultiplier: multiplier, timeAdditionalPaise: additionalPaise, roundingRule });
  const farePaise = calculated.farePaise;
  const snapshot = { version: Number(config.version), effectiveFrom: config.effectiveFrom, baseFarePaise, distanceKm, perKmPaise, durationMinutes, perMinutePaise, minimumFarePaise, timeMultiplier: multiplier, timeAdditionalPaise: additionalPaise, roundingRule, currency: String(config.rideCurrency ?? "INR"), businessTimeZone: env.rideBusinessTimeZone, estimatedFarePaise: farePaise };
  return { version: Number(config.version), farePaise, collectionTiming: config.ridePaymentCollectionTiming as "BOOKING" | "COMPLETION" | null, distanceSource: "STRAIGHT_LINE_ESTIMATE", fareBreakdown: calculated.fareBreakdown, snapshot };
}

export function validateSlabs<T extends { minKm: number; maxKm: number; amountPaise: number }>(slabs: T[]) {
  if (!Array.isArray(slabs) || !slabs.length) throw new HttpError(400, "At least one pricing slab is required", "INVALID_PRICING_RULE");
  const sorted = [...slabs].sort((a, b) => a.minKm - b.minKm);
  for (let i = 0; i < sorted.length; i++) {
    const current = sorted[i]!;
    const previous = i > 0 ? sorted[i - 1]! : undefined;
    if (![current.minKm, current.maxKm, current.amountPaise].every(Number.isFinite) || current.minKm < 0 || current.maxKm <= current.minKm || current.amountPaise < 0) throw new HttpError(400, "Pricing slabs have invalid boundaries or amounts", "INVALID_PRICING_RULE");
    if (previous && previous.maxKm !== current.minKm) throw new HttpError(400, "Distance pricing slabs must be contiguous and non-overlapping", "INVALID_PRICING_RULE");
  }
  return sorted;
}
