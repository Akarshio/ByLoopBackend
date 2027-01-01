import { HttpError } from "../lib/errors.js";
import { validateCoordinate, type Coordinate } from "../lib/distance.js";
import { calculateFoodEtaSeconds } from "../lib/foodEtaPolicy.js";
import type { FoodDriveRoute } from "./googleFoodRoutesClient.js";

export const FOOD_ETA_REFRESHABLE_ORDER_STATUSES = [
  "ACCEPTED", "PREPARING", "READY", "DELIVERY_JOB_CREATED", "OUT_FOR_DELIVERY",
] as const;
export type FoodEtaRefreshableOrderStatus = typeof FOOD_ETA_REFRESHABLE_ORDER_STATUSES[number];

export interface FoodEtaOrderSnapshot {
  _id: unknown;
  orderStatus: string;
  paymentStatus: string;
  preparationTimeMinutes: number | null;
  preparationConfirmedAt: Date | string | null;
  preparationAcceptanceKey?: string | null;
  outletSnapshot?: { latitude?: number | null; longitude?: number | null } | null;
  customerAddressSnapshot?: { latitude?: number | null; longitude?: number | null } | null;
}

export function getFoodOrderSnapshotRouteCoordinates(order: FoodEtaOrderSnapshot): { origin: Coordinate; destination: Coordinate } {
  try {
    return {
      origin: validateCoordinate({ latitude: order.outletSnapshot?.latitude as number, longitude: order.outletSnapshot?.longitude as number }, "saved order outlet snapshot"),
      destination: validateCoordinate({ latitude: order.customerAddressSnapshot?.latitude as number, longitude: order.customerAddressSnapshot?.longitude as number }, "saved customer delivery snapshot"),
    };
  } catch {
    throw new HttpError(503, "The saved delivery route coordinates for this order are unavailable. Please contact support if the issue continues.", "FOOD_ROUTE_SNAPSHOT_UNAVAILABLE");
  }
}

export interface FoodEtaRefreshRepository {
  begin(input: { orderId: string; acceptanceKey?: string; now: Date }): Promise<{ revision: number } | null>;
  readCurrent(input: { orderId: string; revision: number; acceptanceKey?: string }): Promise<{
    orderStatus: string; preparationTimeMinutes: number; preparationConfirmedAt: Date | string;
  } | null>;
  complete(input: { orderId: string; revision: number; expectedStatus: string; acceptanceKey?: string; distanceMeters: number; durationSeconds: number; etaSeconds: number; updatedAt: Date }): Promise<boolean>;
  markUnavailable(input: { orderId: string; revision: number; acceptanceKey?: string; updatedAt: Date }): Promise<void>;
}


export async function refreshFoodOrderEta(input: {
  orderId: string;
  origin: Coordinate;
  destination: Coordinate;
  acceptanceKey?: string;
  now?: () => Date;
  repository: FoodEtaRefreshRepository;
  routeProvider: (origin: Coordinate, destination: Coordinate, options: { forceRefresh: true }) => Promise<FoodDriveRoute>;
}): Promise<{ available: true; distanceMeters: number; durationSeconds: number; remainingPreparationSeconds: number; bufferSeconds: 180; totalSeconds: number; updatedAt: Date } | { available: false; retryable: true; stale?: boolean }> {
  const repository = input.repository;
  const now = input.now ?? (() => new Date());
  const startedAt = now();
  const pending = await repository.begin({ orderId: input.orderId, acceptanceKey: input.acceptanceKey, now: startedAt });
  if (!pending) throw new HttpError(409, "Food ETA cannot be refreshed in the current order state", "FOOD_ETA_NOT_REFRESHABLE");
  try {
    const route = await input.routeProvider(input.origin, input.destination, { forceRefresh: true });
    const current = await repository.readCurrent({ orderId: input.orderId, revision: pending.revision, acceptanceKey: input.acceptanceKey });
    if (!current) return { available: false, retryable: true, stale: true };
    const elapsed = Math.max(0, Math.floor((now().getTime() - new Date(current.preparationConfirmedAt).getTime()) / 1000));
    const ready = ["READY", "DELIVERY_JOB_CREATED", "OUT_FOR_DELIVERY"].includes(current.orderStatus);
    const remainingPreparationSeconds = ready ? 0 : Math.max(0, current.preparationTimeMinutes * 60 - elapsed);
    const totalSeconds = calculateFoodEtaSeconds({ preparationMinutes: current.preparationTimeMinutes, elapsedPreparationSeconds: elapsed, routeDurationSeconds: route.durationSeconds, ready });
    const updatedAt = now();
    const committed = await repository.complete({ orderId: input.orderId, revision: pending.revision, expectedStatus: current.orderStatus, acceptanceKey: input.acceptanceKey, distanceMeters: route.distanceMeters, durationSeconds: route.durationSeconds, etaSeconds: totalSeconds, updatedAt });
    if (!committed) return { available: false, retryable: true, stale: true };
    return { available: true, distanceMeters: route.distanceMeters, durationSeconds: route.durationSeconds, remainingPreparationSeconds, bufferSeconds: 180, totalSeconds, updatedAt };
  } catch {
    await repository.markUnavailable({ orderId: input.orderId, revision: pending.revision, acceptanceKey: input.acceptanceKey, updatedAt: now() });
    return { available: false, retryable: true };
  }
}
