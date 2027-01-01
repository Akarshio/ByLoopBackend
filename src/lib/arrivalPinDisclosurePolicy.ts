/** PIN disclosure is stage-scoped. Only the beneficiary app sees the one PIN
 * that is valid for the current workflow stage; terminal/other stages expose none. */
export type RidePinDisclosureStage = "PICKUP_ARRIVAL" | "RIDE_START" | null;
export type FoodPinDisclosureStage = "CUSTOMER_ARRIVAL" | "DELIVERY_COMPLETION" | null;

export function getRidePinDisclosureStage(input: {
  status: string; pickupArrivalPinVerifiedAt?: Date | string | null; rideStartPinVerifiedAt?: Date | string | null;
}): RidePinDisclosureStage {
  const arrivalVerified = Boolean(input.pickupArrivalPinVerifiedAt);
  const startVerified = Boolean(input.rideStartPinVerifiedAt);
  if (!arrivalVerified && ["CAPTAIN_ACCEPTED", "CAPTAIN_ARRIVING"].includes(input.status)) return "PICKUP_ARRIVAL";
  if (arrivalVerified && !startVerified && input.status === "CAPTAIN_ARRIVED") return "RIDE_START";
  return null;
}

export function getFoodPinDisclosureStage(input: {
  status: string; customerArrivalPinVerifiedAt?: Date | string | null; deliveryCompletionPinVerifiedAt?: Date | string | null;
}): FoodPinDisclosureStage {
  if (input.status !== "OUT_FOR_DELIVERY") return null;
  if (!input.customerArrivalPinVerifiedAt) return "CUSTOMER_ARRIVAL";
  if (!input.deliveryCompletionPinVerifiedAt) return "DELIVERY_COMPLETION";
  return null;
}

export type RestaurantArrivalPinDisclosureInput = {
  status: string;
  captainId?: unknown;
  orderStatus?: string;
  restaurantArrivalPinVerifiedAt?: Date | string | null;
  waitingStartedAt?: Date | string | null;
  arrivedAt?: Date | string | null;
  pickedUpAt?: Date | string | null;
  deliveredAt?: Date | string | null;
  cancelledAt?: Date | string | null;
};

/**
 * The Restaurant Arrival PIN is a one-time secret. It is disclosed only while
 * an assigned Captain is approaching the correct outlet and before verification.
 * Persisted verification/timer timestamps keep it hidden even if a later status
 * correction accidentally moves the delivery job back to CAPTAIN_ARRIVING.
 */
export function canDiscloseRestaurantArrivalPin(input: RestaurantArrivalPinDisclosureInput): boolean {
  if (input.status !== "CAPTAIN_ARRIVING") return false;
  if (!input.captainId) return false;
  // A dispatchable delivery job is created only when its paid FoodOrder has
  // advanced to DELIVERY_JOB_CREATED. Other states, including terminal ones,
  // must not reveal a PIN even if a stale job status says CAPTAIN_ARRIVING.
  if (input.orderStatus !== "DELIVERY_JOB_CREATED") return false;
  if (input.restaurantArrivalPinVerifiedAt || input.waitingStartedAt || input.arrivedAt ||
      input.pickedUpAt || input.deliveredAt || input.cancelledAt) return false;
  return true;
}
